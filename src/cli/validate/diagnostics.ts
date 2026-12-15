import { fetchWithTimeout } from '../../validation/helpers.js'

type Input = { name: string; in: 'query' | 'body' | 'unknown'; type?: string | undefined }

/** Only project parameter identifiers and scalar types. Never render upstream examples or messages. */
function input(name: unknown, location: Input['in'], type?: unknown): Input[] {
  if (
    typeof name !== 'string' ||
    !/^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(name) ||
    /token|secret|password|credential|authorization|cookie|signature|key|^constructor$|^prototype$/i.test(
      name,
    )
  )
    return []
  return [
    {
      name,
      in: location,
      type:
        typeof type === 'string' && ['integer', 'number', 'string', 'boolean'].includes(type)
          ? type
          : undefined,
    },
  ]
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Bound both bytes and time, including a stalled stream after receipt of the headers. */
async function read(response: Response, limit: number) {
  const reader = response.body?.getReader()
  if (!reader) return {}
  let stopped = false
  const stop = () => {
    stopped = true
    void reader.cancel().catch(() => {})
  }
  const timer = setTimeout(stop, 1500)
  try {
    const mime = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
    if (!mime?.endsWith('/json') && !mime?.endsWith('+json')) return {}
    const data = new Uint8Array(limit)
    let size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done)
        return stopped ? {} : object(JSON.parse(new TextDecoder().decode(data.subarray(0, size))))
      if (size + value.length > limit) return {}
      data.set(value, size)
      size += value.length
    }
  } catch {
    return {}
  } finally {
    clearTimeout(timer)
    stop()
  }
}

async function missing(response: Response) {
  const data = await read(response, 32768)
  const query = object(object(data.input).queryParams)
  if (Array.isArray(data.missing))
    return data.missing.slice(0, 8).flatMap((name) => {
      const known = typeof name === 'string' && Object.hasOwn(query, name)
      return input(name, known ? 'query' : 'unknown', known ? object(query[name]).type : undefined)
    })
  if (Array.isArray(data.detail))
    return data.detail.slice(0, 8).flatMap((item) => {
      const { loc, type } = object(item)
      if (
        !Array.isArray(loc) ||
        loc.length !== 2 ||
        !['query', 'body'].includes(loc[0]) ||
        (type !== 'missing' && type !== 'value_error.missing')
      )
        return []
      return input(loc[1], loc[0])
    })
  return []
}

/** Optional same-origin discovery for exact routes. Never follow a server-provided reference. */
async function discover(url: URL, method: string) {
  try {
    const response = await fetchWithTimeout(new URL('/openapi.json', url), {}, 4000)
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      return
    }
    const doc = await read(response, 512 * 1024)
    const route = object(object(doc.paths)[url.pathname])
    const operation = object(route[method.toLowerCase()])
    const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].filter((m) =>
      Object.hasOwn(route, m.toLowerCase()),
    )
    const params = [route.parameters, operation.parameters].flatMap((a) =>
      Array.isArray(a) ? a : [],
    )
    const fields = params
      .flatMap((item) => {
        const { name, required, schema, in: location } = object(item)
        if (
          location !== 'query' ||
          required !== true ||
          typeof name !== 'string' ||
          url.searchParams.has(name)
        )
          return []
        return input(name, 'query', object(schema).type)
      })
      .slice(0, 8)
    return { fields, methods }
  } catch {
    return
  }
}

/** Classify only the first unpaid response, never a paid retry or a rejection probe. */
export async function diagnoseRequest(
  response: Response,
  url: URL,
  method: string,
  openapi: boolean,
) {
  const status = response.status
  const invalid = status === 400 || status === 422
  if (!invalid) void response.body?.cancel().catch(() => {})
  if (response.ok)
    return {
      code: 'access_granted',
      message: 'This request succeeded without payment. No Challenge to inspect.',
    }
  if (status >= 300 && status < 400) {
    let destination: string | undefined
    try {
      const location = response.headers.get('location')
      if (location) {
        const target = new URL(location, url)
        if (['http:', 'https:'].includes(target.protocol) && !target.username && !target.password)
          destination = target.origin
      }
    } catch {
      /* Ignore invalid locations. */
    }
    return {
      code: 'redirect',
      destination,
      message:
        'Redirect not followed' +
        (destination ? ' (destination origin: ' + destination + ')' : '') +
        '. Inspect the final URL directly.',
    }
  }
  if (status === 401 || status === 403)
    return {
      code: status === 401 ? 'authentication_required' : 'access_denied',
      message: 'Check access and authentication before testing payment.',
    }
  if (status === 429)
    return {
      code: 'rate_limited',
      message: 'Wait for the rate limit to reset before probing again.',
    }
  if (status >= 500)
    return { code: 'server_error', message: 'Check server availability before inspecting payment.' }
  const fields = invalid ? await missing(response) : []
  const doc =
    !fields.length && openapi && (invalid || status === 404 || status === 405)
      ? await discover(url, method)
      : undefined
  if (invalid && !fields.length && doc?.fields.length) fields.push(...doc.fields)
  if (fields.length) {
    const first = fields[0]!
    const query = fields.every((f) => f.in === 'query')
    const code = query ? 'missing_query_parameter' : 'missing_input'
    const names = fields.map((f) => f.name + (f.type ? ' (' + f.type + ')' : '')).join(', ')
    const sample = fields.length === 1 ? example(first) : undefined
    return {
      code,
      example: sample,
      parameter: first.name,
      fields,
      message: `Missing ${query ? 'query parameter' : 'input'}${fields.length > 1 ? 's' : ''}: ${names}.${sample ? ' Example: ' + sample : ''}`,
    }
  }
  if (status === 404 || status === 405)
    return {
      code: status === 404 ? 'not_found' : 'method_not_allowed',
      message: doc?.methods.length
        ? 'Documented methods for this path: ' + doc.methods.join(', ') + '.'
        : 'Check the path and method against the service’s OpenAPI document.',
    }
  return {
    code: invalid ? 'invalid_input' : 'unexpected_status',
    message: invalid
      ? 'Check required inputs. Use --openapi to look up query parameters.'
      : 'Expected an HTTP 402 Payment Challenge.',
  }
}

/** Only suggest local examples for public, read-only query inputs. */
function example(field: Input) {
  if (field.in !== 'query') return
  if (field.name === 'url') return 'https://example.com'
  if (field.name === 'domain') return 'example.com'
  if (field.name === 'q' || field.name === 'query') return 'example'
  return
}
