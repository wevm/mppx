import * as Errors from '../Errors.js'
import * as Env from './env.js'

/**
 * Whether the `MPP_REQUIRE_HTTPS` environment variable (`1` or `true`) turns on HTTPS-only
 * mode. Off when unset, and in runtimes without environment variables (browsers).
 */
export function required(): boolean {
  const value = Env.get('requireHttps')?.trim().toLowerCase()
  return value === '1' || value === 'true'
}

/**
 * Throws unless a Credential may be sent to `url` in HTTPS-only mode: `http:` and `ws:` URLs are
 * refused unless their host is loopback (`localhost`, `127.0.0.0/8`, `::1`). A relative URL
 * outside a browser has no scheme, so it is refused too. `subject` names what would be sent.
 */
export function assertSecureUrl(url: string | URL, subject = 'a payment credential'): void {
  let parsed: URL
  try {
    parsed = new URL(url, typeof location === 'undefined' ? undefined : location.href)
  } catch {
    throw new Error(`Refusing to send ${subject} to "${url}": HTTPS is required.`)
  }
  if ((parsed.protocol === 'http:' || parsed.protocol === 'ws:') && !isLoopback(parsed.hostname))
    throw new Error(`Refusing to send ${subject} to ${parsed.origin}: HTTPS is required.`)
}

/**
 * Whether a server request arrived over HTTPS: the first `X-Forwarded-Proto` value is `https`
 * or, without that header, the URL is `https:` or its host is loopback. Behind a
 * TLS-terminating proxy, have the proxy set `X-Forwarded-Proto`.
 */
export function allowsRequest(request: Request): boolean {
  const forwarded = request.headers.get('x-forwarded-proto')
  if (forwarded !== null) return forwarded.split(',', 1)[0]!.trim().toLowerCase() === 'https'
  const url = new URL(request.url)
  return url.protocol === 'https:' || isLoopback(url.hostname)
}

/** The 400 a server answers instead of a Challenge to a request that did not use HTTPS. */
export function refusal(): Response {
  const error = new Errors.BadRequestError({ reason: 'Payment requires HTTPS' })
  return new Response(JSON.stringify(error.toProblemDetails()), {
    status: error.status,
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/problem+json' },
  })
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host)
}
