import * as fc from 'fast-check'
import { describe, expect, test } from 'vp/test'

import * as AuthParams from './AuthParams.js'

const tchars = "!#$%&'*+-.^_`|~0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"
const tokenArb = fc.string({ unit: fc.constantFrom(...tchars), minLength: 1, maxLength: 12 })
// Any text a quoted-string can carry: HTAB and printable characters, no other control character.
const textArb = fc.string({ unit: 'binary', maxLength: 40 }).filter((s) => {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if ((code < 32 && code !== 9) || code === 127) return false
  }
  return true
})
const owsArb = fc.string({ unit: fc.constantFrom(' ', '\t'), maxLength: 3 })

describe('parse', () => {
  test('round-trips quoted-string and token values with any OWS', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.tuple(tokenArb, fc.boolean(), textArb, owsArb, owsArb, owsArb), {
          selector: ([name]) => name.toLowerCase(),
          minLength: 1,
          maxLength: 6,
        }),
        ([...entries]) => {
          const input = entries
            .map(([name, quoted, text, a, b, c]) => {
              const value = quoted ? `"${AuthParams.escapeQuoted(text)}"` : name
              return `${name}${a}=${b}${value}${c}`
            })
            .join(',')
          const { params } = AuthParams.parse(input)
          expect(params).toEqual(
            Object.fromEntries(
              entries.map(([name, quoted, text]) => [name.toLowerCase(), quoted ? text : name]),
            ),
          )
        },
      ),
      { numRuns: 5_000 },
    )
  })

  test('never throws anything but an Error and terminates on arbitrary input', () => {
    fc.assert(
      fc.property(fc.string({ unit: 'binary' }), (input) => {
        try {
          AuthParams.parse(input)
          AuthParams.split(input)
          AuthParams.schemeStarts(input, 'Payment')
        } catch (error) {
          expect(error).toBeInstanceOf(Error)
          expect(error).not.toBeInstanceOf(TypeError)
          expect(error).not.toBeInstanceOf(RangeError)
        }
      }),
      { numRuns: 10_000 },
    )
  })

  test('decodes a value dense with quoted-pairs', () => {
    const n = 10_000
    expect(AuthParams.parse(`a="${'\\\\x'.repeat(n)}"`).params.a).toBe('\\x'.repeat(n))
  })

  test('reads quoted-pair as the escaped character', () => {
    expect(AuthParams.parse('a="x\\"y\\\\z"').params).toEqual({ a: 'x"y\\z' })
    expect(AuthParams.parse('a="\\u2014"').params).toEqual({ a: 'u2014' })
  })

  test('flags a legacy unicode escape by name', () => {
    const { params, legacyEscaped } = AuthParams.parse('a="\\u2014", b="\\uzzzz", c=d')
    expect(params).toEqual({ a: 'u2014', b: 'uzzzz', c: 'd' })
    expect([...legacyEscaped]).toEqual(['a'])
  })

  test('stops at the next scheme and rejects malformed input', () => {
    expect(AuthParams.parse('a=b, Bearer x').params).toEqual({ a: 'b' })
    expect(AuthParams.parse('Bearer').params).toEqual({})
    expect(() => AuthParams.parse('a=b a=c')).toThrow('Malformed auth-param.')
    expect(() => AuthParams.parse('a=b, a=c')).toThrow('Duplicate parameter: a')
    expect(() => AuthParams.parse('a="b')).toThrow('Unterminated quoted-string.')
    expect(() => AuthParams.parse('a="b\\')).toThrow('Unterminated quoted-string.')
    expect(() => AuthParams.parse('a="b\nc"')).toThrow('Invalid quoted-string value.')
    expect(() => AuthParams.parse('a="b\\\x00"')).toThrow('Invalid quoted-string value.')
    expect(() => AuthParams.parse('a=')).toThrow('Malformed auth-param.')
    expect(() => AuthParams.parse('a\u00a0= b')).toThrow('Malformed auth-param.')
    expect(() => AuthParams.parse('a =\u00a0b')).toThrow('Malformed auth-param.')
  })

  test('is linear in the input length', () => {
    const n = 200_000
    const inputs = [
      'a="' + '\\"'.repeat(n) + '"',
      ' \t'.repeat(n) + 'a=b',
      ','.repeat(n) + 'a=b',
      Array.from({ length: n / 8 }, (_, i) => `a${i}=b`).join(','),
      'a="' + 'x'.repeat(n),
    ]
    const start = performance.now()
    for (const input of inputs) {
      try {
        AuthParams.parse(input)
      } catch {}
      AuthParams.split(input)
      AuthParams.schemeStarts(input, 'Payment')
    }
    expect(performance.now() - start).toBeLessThan(2_000)
  })
})

describe('split', () => {
  test('keeps commas inside quoted-strings in one member', () => {
    expect(AuthParams.split('a x="1, 2",  b y=3 ').map(({ text }) => text)).toEqual([
      'a x="1, 2"',
      'b y=3',
    ])
    expect(AuthParams.split('a x="1,2", b', { quoted: false }).map(({ text }) => text)).toEqual([
      'a x="1',
      '2"',
      'b',
    ])
  })

  test('omits blank members', () => {
    expect(AuthParams.split(' ,, a ,\t, b ,').map(({ text }) => text)).toEqual(['a', 'b'])
    expect(AuthParams.split(',,,')).toEqual([])
  })

  test('recovers the members it was joined from', () => {
    const member = fc
      .tuple(tokenArb, textArb)
      .map(([scheme, text]) => `${scheme} k="${AuthParams.escapeQuoted(text)}"`)
    fc.assert(
      fc.property(fc.array(member, { minLength: 1, maxLength: 6 }), owsArb, (members, ows) => {
        const split = AuthParams.split(members.join(`${ows},${ows}`))
        expect(split.map(({ text }) => text)).toEqual(members)
        expect(split.every(({ open }) => !open)).toBe(true)
      }),
      { numRuns: 2_000 },
    )
  })

  test('marks a member that ends inside a quoted-string', () => {
    expect(AuthParams.split('a, b x="y')).toMatchObject([{ open: false }, { open: true }])
  })

  test('keeps only members that match keep, with their offsets', () => {
    const value = 'a x="1, b", b y=2, c'
    expect(AuthParams.split(value, { keep: ({ text }) => text.startsWith('b') })).toEqual(
      AuthParams.split(value).filter(({ text }) => text.startsWith('b')),
    )
    expect(
      AuthParams.split('a, b, c', { quoted: false, keep: ({ text }) => text !== 'b' }),
    ).toEqual([
      { start: 0, end: 1, text: 'a', open: false },
      { start: 5, end: 7, text: 'c', open: false },
    ])
  })

  test('splits on every comma with quoted: false', () => {
    fc.assert(
      fc.property(fc.string(), (value) => {
        const expected = value
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean)
        expect(AuthParams.split(value, { quoted: false }).map(({ text }) => text)).toEqual(expected)
      }),
      { numRuns: 2_000 },
    )
  })
})

describe('schemeStarts', () => {
  test('finds schemes at member starts outside quoted-strings', () => {
    const value = 'Bearer x="a, Payment b", payment k=v,  PAYMENT\tz'
    expect(AuthParams.schemeStarts(value, 'Payment')).toEqual([
      value.indexOf('payment'),
      value.indexOf('PAYMENT'),
    ])
    expect(AuthParams.schemeStarts('Payment', 'Payment')).toEqual([])
  })
})

describe('escapeQuoted', () => {
  test('rejects control characters other than HTAB', () => {
    expect(AuthParams.escapeQuoted('a\tb')).toBe('a\tb')
    for (const char of ['\n', '\r', '\x00', '\x7f'])
      expect(() => AuthParams.escapeQuoted(char)).toThrow('Invalid quoted-string value.')
  })
})

describe('isBase64Url', () => {
  test('accepts only unpadded base64url', () => {
    expect(AuthParams.isBase64Url('aB3-_')).toBe(true)
    for (const value of ['', 'a=', 'a+b', 'a/b', 'a b', 'a\n'])
      expect(AuthParams.isBase64Url(value)).toBe(false)
  })
})
