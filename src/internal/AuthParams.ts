/** RFC 9110 auth-param tokenizer for the Payment header parsers. Every scan is linear in the input. */

/** RFC 9110 `tchar`: the characters of a `token`. */
const tchar = /[!#$%&'*+\-.^_`|~0-9A-Za-z]/

/** RFC 9110 OWS member: SP or HTAB, not other Unicode whitespace. */
export function isOws(char: string | undefined): boolean {
  return char === ' ' || char === '\t'
}

/** Returns whether `value` is a non-empty unpadded base64url string (the Payment `token68` profile). */
export function isBase64Url(value: string): boolean {
  return /^[A-Za-z0-9_-]+$/.test(value)
}

/** RFC 9110 allows horizontal tab but no other control characters in quoted strings. */
function assertQuotedCharacter(code: number): void {
  if ((code < 32 && code !== 9) || code === 127) throw new Error('Invalid quoted-string value.')
}

/** Escapes `value` as `quoted-string` content; throws for control characters other than HTAB. */
export function escapeQuoted(value: string): string {
  for (let i = 0; i < value.length; i++) assertQuotedCharacter(value.charCodeAt(i))
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/** A member of a comma-separated field value. */
export type Member = {
  /** Offsets in the field value, up to the member's comma or the end. */
  start: number
  end: number
  /** The member without surrounding whitespace. */
  text: string
  /** Whether the value ends inside an unterminated quoted-string in this member. */
  open: boolean
}

/**
 * Splits a field value into comma-separated members. Commas inside a `quoted-string` (with
 * `quoted-pair` escapes) do not separate members. Pass `quoted: false` to split on every comma,
 * and `keep` to retain only the members a caller matches.
 */
export function split(
  value: string,
  {
    quoted = true,
    keep,
  }: { quoted?: boolean; keep?: ((member: Member) => boolean) | undefined } = {},
): Member[] {
  const members: Member[] = []
  const push = (start: number, end: number, open: boolean) => {
    const text = value.slice(start, end).trim()
    // Skip a blank member: callers never match one.
    if (!text) return
    const member = { start, end, text, open }
    if (!keep || keep(member)) members.push(member)
  }
  if (!quoted) {
    // Without quoted-strings every comma separates, so find them natively.
    let start = 0
    for (let i = value.indexOf(','); i !== -1; i = value.indexOf(',', start)) {
      push(start, i, false)
      start = i + 1
    }
    push(start, value.length, false)
    return members
  }
  let start = 0
  let inQuotes = false
  for (let i = 0; i <= value.length; i++) {
    const char = value[i]
    if (inQuotes) {
      if (char === '\\') i++
      else if (char === '"') inQuotes = false
    } else if (char === '"') inQuotes = true
    else if (char === ',' || i === value.length) {
      push(start, i, false)
      start = i + 1
    }
  }
  if (inQuotes) push(start, value.length, true)
  return members
}

/**
 * Returns the offsets where `scheme` starts a member, ignoring quoted-string contents. Any
 * whitespace after the scheme counts, so a separator other than SP is rejected as malformed.
 */
export function schemeStarts(value: string, scheme: string): number[] {
  const pattern = new RegExp(`(\\s*)${scheme}(?=\\s)`, 'iy')
  return split(value).flatMap(({ start }) => {
    pattern.lastIndex = start
    const match = pattern.exec(value)
    return match ? [start + match[1]!.length] : []
  })
}

/** Reads a quoted-string after its opening quote at `start - 1`. */
function readQuoted(
  input: string,
  start: number,
): { value: string; end: number; legacyEscape: boolean } {
  // Collect segments and join once: repeated `+=` leaves a rope with one node per escape.
  const parts: string[] = []
  let legacyEscape = false
  let segment = start
  for (let i = start; i < input.length; i++) {
    const char = input[i]!
    assertQuotedCharacter(char.charCodeAt(0))
    if (char === '"') {
      parts.push(input.slice(segment, i))
      return { value: parts.join(''), end: i + 1, legacyEscape }
    }
    if (char !== '\\') continue
    // quoted-pair: keep the next character as is, so `\u2014` is the text `u2014`.
    parts.push(input.slice(segment, i))
    i++
    segment = i
    if (i >= input.length) break
    assertQuotedCharacter(input.charCodeAt(i))
    if (input[i] === 'u' && /^[0-9a-fA-F]{4}/.test(input.slice(i + 1, i + 5))) legacyEscape = true
  }
  throw new Error('Unterminated quoted-string.')
}

/**
 * Parses `auth-param *( OWS "," OWS auth-param )` (RFC 9110) with `token` or `quoted-string`
 * values and lowercased names. Stops at a token not followed by `=` (the next auth scheme).
 * Throws for malformed input, an unterminated quoted-string and duplicate names.
 */
export function parse(input: string): {
  /** Values by lowercased name. */
  params: Record<string, string>
  /** Names whose quoted-string carried a legacy `\uXXXX` escape. */
  legacyEscaped: Set<string>
} {
  const params: Record<string, string> = Object.create(null)
  const legacyEscaped = new Set<string>()
  const skipOws = (i: number) => {
    while (isOws(input[i])) i++
    return i
  }
  const skipToken = (i: number) => {
    while (i < input.length && tchar.test(input[i]!)) i++
    return i
  }
  let i = 0

  while (i < input.length) {
    while (isOws(input[i]) || input[i] === ',') i++
    if (i >= input.length) break

    // An auth-param name is a full token (RFC 9110), so scan every tchar.
    const nameEnd = skipToken(i)
    const name = input.slice(i, nameEnd).toLowerCase()
    if (!name) throw new Error('Malformed auth-param.')

    i = nameEnd
    i = skipOws(i)
    if (input[i] !== '=') {
      // A token followed by OWS, a comma or the end starts another auth scheme.
      // Anything else, such as non-OWS whitespace before '=', is malformed.
      const next = input[nameEnd]
      if (next === undefined || isOws(next) || next === ',') break
      throw new Error('Malformed auth-param.')
    }
    i = skipOws(i + 1)

    let value: string
    if (input[i] === '"') {
      const quoted = readQuoted(input, i + 1)
      ;({ value, end: i } = quoted)
      if (quoted.legacyEscape) legacyEscaped.add(name)
    } else {
      // token = 1*tchar (RFC 9110)
      const valueEnd = skipToken(i)
      if (valueEnd === i) throw new Error('Malformed auth-param.')
      value = input.slice(i, valueEnd)
      i = valueEnd
    }

    // A value ends at OWS, then "," or the end.
    i = skipOws(i)
    if (i < input.length && input[i] !== ',') throw new Error('Malformed auth-param.')

    if (name in params) throw new Error(`Duplicate parameter: ${name}`)
    params[name] = value
  }

  return { params, legacyEscaped }
}
