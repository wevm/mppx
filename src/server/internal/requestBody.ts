/**
 * Why a Fetch `Request` an adapter built does not carry the body as the client sent it, kept
 * beside the request. A check over the body's bytes (a Challenge `digest`, or an RFC 9530
 * `Content-Digest` a signature covers) cannot use such a request, and fails instead of hashing
 * other bytes.
 */
const reasons = new WeakMap<Request, string>()

/** Records why `request` does not carry the body as sent, for this process only. */
export function markUnavailable(request: Request, reason: string): Request {
  reasons.set(request, reason)
  return request
}

/** Returns why `request` does not carry the body as sent, if an adapter recorded it. */
export function unavailable(request: Request): string | undefined {
  return reasons.get(request)
}
