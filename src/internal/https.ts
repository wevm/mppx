import * as Errors from '../Errors.js'
import * as Env from './env.js'

/**
 * Whether the `MPP_REQUIRE_HTTPS` environment variable (`1` or `true`) turns on HTTPS
 * enforcement: servers then refuse to issue Payment Challenges over plain HTTP, and clients refuse
 * to send Payment Credentials over it. Off when unset, and in runtimes without environment
 * variables (browsers).
 */
export function required(): boolean {
  const value = Env.get('requireHttps')?.trim().toLowerCase()
  return value === '1' || value === 'true'
}

/**
 * Whether a URL may carry Payment Credentials when HTTPS is required: any URL but plain `http:`
 * to a host other than loopback (`localhost`, `127.0.0.0/8`, `::1`).
 */
export function allows(url: URL): boolean {
  return url.protocol !== 'http:' || isLoopback(url.hostname)
}

/**
 * Whether a server request arrived over HTTPS or on loopback. A TLS-terminating proxy's
 * `Forwarded` (`proto`, `host`) or `X-Forwarded-Proto` and `X-Forwarded-Host` headers take
 * precedence over the request URL: they describe the request as the first proxy received it.
 */
export function allowsRequest(request: Request): boolean {
  const { headers } = request
  const url = new URL(request.url)
  const forwarded = forwardedParameters(headers.get('forwarded'))
  const proto = forwarded.proto ?? first(headers.get('x-forwarded-proto')) ?? url.protocol
  if (proto.toLowerCase().replace(/:$/, '') === 'https') return true
  const host = forwarded.host ?? first(headers.get('x-forwarded-host'))
  return isLoopback(host === undefined ? url.hostname : hostname(host))
}

/** The 400 a server answers instead of a Challenge to a request that did not use HTTPS. */
export function refusal(): Response {
  const error = new Errors.BadRequestError({ reason: 'Payment requires HTTPS' })
  return new Response(JSON.stringify(error.toProblemDetails()), {
    status: error.status,
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/problem+json' },
  })
}

/**
 * The error a client throws instead of sending a Payment Credential to a plain HTTP URL, or to a
 * relative URL whose scheme it cannot tell.
 */
export function error(url: URL | string): Error {
  if (typeof url === 'string')
    return new Error(
      `Refusing to send payment credential to relative URL "${url}": HTTPS is required and its scheme is unknown. Pass an absolute https: URL.`,
    )
  return new Error(
    `Refusing to send payment credential over plain HTTP to ${url.origin}: HTTPS is required.`,
  )
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host)
}

/** The hostname of a `host[:port]` header value. */
function hostname(host: string): string {
  try {
    return new URL(`http://${host}`).hostname
  } catch {
    return host
  }
}

/**
 * The first value of a comma-separated header. Reads only up to the first comma, so the cost
 * doesn't grow with values a client appends.
 */
function first(value: string | null): string | undefined {
  if (value === null) return undefined
  const end = value.indexOf(',')
  return (end < 0 ? value : value.slice(0, end)).trim() || undefined
}

/**
 * The `host` and `proto` parameters of the first `Forwarded` element (RFC 7239), unquoted, read
 * in one pass over that element alone. The first of each wins.
 */
function forwardedParameters(value: string | null): {
  host?: string | undefined
  proto?: string | undefined
} {
  const element = first(value)
  const parameters: { host?: string | undefined; proto?: string | undefined } = {}
  if (element === undefined) return parameters
  for (const pair of element.split(';')) {
    const index = pair.indexOf('=')
    if (index < 0) continue
    const name = pair.slice(0, index).trim().toLowerCase()
    if ((name !== 'host' && name !== 'proto') || name in parameters) continue
    parameters[name] =
      pair
        .slice(index + 1)
        .trim()
        .replace(/^"(.*)"$/, '$1') || undefined
  }
  return parameters
}
