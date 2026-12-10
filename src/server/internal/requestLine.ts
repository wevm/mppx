/**
 * The request line a Node adapter received, kept beside the Fetch `Request` built from it.
 *
 * Fetch normalizes a request's URL and method: it percent-encodes characters such as `'` in the
 * query and uppercases the standard methods. Signatures over request components (RFC 9421
 * `@method`, `@path`, `@query`) cover the request as sent, so a verifier reads them from here
 * when an adapter attached them.
 */
const requestLines = new WeakMap<Request, RequestLine>()

/** The request each copy was made from, so a per-request cache can treat the copies as one. */
const origins = new WeakMap<Request, Request>()

/** The method and origin-form request target (path and query) as received. */
export type RequestLine = {
  /** The request method as received. */
  method: string
  /** The origin-form request target as received, such as `/items?q='a'`. */
  target: string
}

/**
 * Attaches the received request line to a Request for this process only. A target that is not in
 * origin form (it does not start with a single `/`) or holds anything but visible ASCII, or a
 * method that is not an HTTP token, is not attached, so the request's own URL and method are used.
 */
export function attach(request: Request, line: RequestLine): Request {
  const { method, target } = line
  if (/^\/(?!\/)[\x21-\x7e]*$/.test(target) && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method))
    requestLines.set(request, { method, target })
  return request
}

/**
 * Attaches the request line received for `from` to `to`, a copy of the same request (such as one
 * rebuilt to replay its buffered body), records `from`'s origin as `to`'s, and returns `to`.
 */
export function copy(from: Request, to: Request): Request {
  const line = requestLines.get(from)
  if (line) requestLines.set(to, line)
  origins.set(to, origins.get(from) ?? from)
  return to
}

/**
 * Returns the request a copy was made from with `copy`, or the request itself, as the key for a
 * cache of checks on the same request.
 */
export function origin(request: Request): Request {
  return origins.get(request) ?? request
}

/** Returns the received method, path and query (with its `?`, or `?` when absent), if attached. */
export function get(request: Request): { method: string; path: string; query: string } | undefined {
  const line = requestLines.get(request)
  if (!line) return undefined
  const index = line.target.indexOf('?')
  return {
    method: line.method,
    path: index === -1 ? line.target : line.target.slice(0, index),
    query: index === -1 ? '?' : line.target.slice(index),
  }
}
