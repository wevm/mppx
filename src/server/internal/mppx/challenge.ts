import * as BodyDigest from '../../../BodyDigest.js'
import * as Challenge from '../../../Challenge.js'
import * as Credential from '../../../Credential.js'
import * as Errors from '../../../Errors.js'
import * as ChallengeMeta from '../../../internal/challengeMeta.js'
import * as CredentialExpiry from '../../../internal/CredentialExpiry.js'
import { warnOnce } from '../../../internal/warnOnce.js'
import * as Method from '../../../Method.js'
import * as PaymentRequest from '../../../PaymentRequest.js'
import * as z from '../../../zod.js'
import * as Transport from '../../Transport.js'
import * as RequestBody from '../requestBody.js'

export function routeRequest(method: Method.AnyServer, request: Record<string, unknown>) {
  try {
    return PaymentRequest.fromMethod(method, request as never)
  } catch (error) {
    if (!(error instanceof z.core.$ZodError)) throw error
    const issues = error.issues
      .map(
        (issue) =>
          (issue.path.length ? `${issue.path.map(pathSegment).join('.')}: ` : '') +
          oneLine(issue.message),
      )
      .join('; ')
    throw new TypeError(`Invalid ${method.name}/${method.intent} route options. ${issues}`, {
      cause: error,
    })
  }
}

/** A path key that's a plain identifier or index as is; anything else quoted, so it stays on one line. */
function pathSegment(segment: PropertyKey): string {
  if (typeof segment === 'number') return String(segment)
  if (typeof segment === 'string' && /^[\w$-]+$/.test(segment)) return segment
  return JSON.stringify(String(segment))
}

/** Escapes line breaks and other control characters, so an issue message can't start a new log line. */
function oneLine(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: escaping them is the point
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, (c) => JSON.stringify(c).slice(1, -1))
}

const defaultRealm = 'MPP Payment'
export const Warnings = {
  realmFallback: 'realm-fallback',
  transportInputSnapshot: 'transport-input-snapshot',
} as const

/**
 * Whether an HTTP request's body matches a Challenge's body digest. Transports without an
 * HTTP request body (MCP) have nothing to compare and match.
 */
export async function matchesBodyDigest(input: unknown, digest: string): Promise<boolean> {
  if (!(input instanceof globalThis.Request)) return true
  try {
    // Compare the request's own bytes: text() would replace invalid UTF-8 and drop a BOM.
    const body = new Uint8Array(await input.clone().arrayBuffer())
    return BodyDigest.verify(digest as BodyDigest.BodyDigest, body)
  } catch {
    // A consumed body cannot be compared, so it cannot prove the digest.
    return false
  }
}

/** Body digests by request, so composed offers hash one request's body once. */
const bodyDigests = new WeakMap<globalThis.Request, Promise<string>>()

/**
 * Computes the body digest a Challenge binds for an HTTP request with a body. Reads a clone, so
 * the body stays available to the route. Throws `OfferUnavailableError` for a request whose
 * adapter recorded that it does not carry the body as the client sent it, since a digest of other
 * bytes would not match the client's: a composed route drops only that offer, and a route with
 * one offer fails.
 */
export async function computeBodyDigest(input: unknown): Promise<string | undefined> {
  if (!(input instanceof globalThis.Request) || input.body === null) return undefined
  const unavailable = RequestBody.unavailable(input)
  if (unavailable)
    throw new Errors.OfferUnavailableError(
      `A route with \`digest\` needs the request body as sent. ${unavailable}`,
    )
  let digest = bodyDigests.get(input)
  if (!digest) {
    if (input.bodyUsed)
      throw new TypeError('A route with `digest` needs a request body that has not been read.')
    digest = input
      .clone()
      .arrayBuffer()
      .then((body) => BodyDigest.compute(new Uint8Array(body)))
    bodyDigests.set(input, digest)
  }
  return digest
}

export function normalizeExpires(expires: z.DatetimeInput | undefined): string | undefined {
  return expires === undefined ? undefined : z.toDatetimeString(expires)
}

/** Extracts hostname from the captured request URL, falling back to a default. */
function resolveRealmFromCapturedRequest(capturedRequest: Method.CapturedRequest): string {
  try {
    const { protocol, hostname } = capturedRequest.url
    if (/^https?:$/.test(protocol) && hostname) return hostname
  } catch {}
  warnOnce(
    Warnings.realmFallback,
    `Could not auto-detect realm from request. Falling back to "${defaultRealm}". Set \`realm\` in Mppx.create() or the MPP_REALM env var.`,
  )
  return defaultRealm
}

/**
 * Longest wait, in milliseconds, for a `rebuildChallengeOnFailure` rebuild of the retry Challenge.
 * The failed-verify `402` and `payment.failed` wait on it, so a `request` hook that stays
 * pending can delay them by at most this long before the original Challenge is used.
 */
const retryChallengeTimeoutMs = 2_000

/** Resolves a retry Challenge rebuild, or `undefined` when it rejects or outlasts the bound. */
export async function withRetryChallengeTimeout<value>(
  promise: Promise<value>,
): Promise<value | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), retryChallengeTimeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}

export async function resolveRouteChallenge(parameters: {
  capturedRequest?: Method.CapturedRequest | undefined
  challengeNonce?: boolean | undefined
  credential?: Credential.Credential | null | undefined
  defaults?: Record<string, unknown> | undefined
  description?: string | undefined
  digest?: string | undefined
  expires?: string | undefined
  header?: string | undefined
  meta?: Record<string, string> | undefined
  method: Method.Method
  realm?: string | undefined
  request?: Method.RequestFn<Method.Method> | undefined
  routeRequest: Record<string, unknown>
  secretKey: string
}): Promise<{
  challenge: Challenge.Challenge
  parsedRequest: Record<string, unknown>
  request: Record<string, unknown>
}> {
  // Resolve the route's canonical request exactly as the handler path does:
  const request = await (async () => {
    // start from defaults + route options, then let the method request hook
    const merged = { ...parameters.defaults, ...parameters.routeRequest }
    // normalize or enrich it using the captured request and credential.
    return parameters.request
      ? ((await parameters.request({
          capturedRequest: parameters.capturedRequest,
          credential: parameters.credential,
          expires: parameters.credential?.challenge.expires ?? parameters.expires,
          request: merged,
        } as never)) as Record<string, unknown>)
      : merged
  })()

  const effectiveRealm =
    parameters.realm ??
    (parameters.capturedRequest
      ? resolveRealmFromCapturedRequest(parameters.capturedRequest)
      : defaultRealm)

  const challenge = Challenge.fromMethod(parameters.method, {
    description: parameters.description,
    digest: parameters.digest,
    expires: parameters.expires,
    header: parameters.header,
    meta: ChallengeMeta.withNonce(
      CredentialExpiry.issuanceMeta(parameters.method, parameters.meta),
      parameters.challengeNonce,
    ),
    realm: effectiveRealm,
    request: request as never,
    secretKey: parameters.secretKey,
  })

  return {
    challenge,
    parsedRequest: challenge.request as Record<string, unknown>,
    request,
  }
}

export function createFallbackChallenge(parameters: {
  capturedRequest?: Method.CapturedRequest | undefined
  challengeNonce?: boolean | undefined
  defaults: Record<string, unknown>
  description?: string | undefined
  digest?: string | undefined
  expires?: string | undefined
  header?: string | undefined
  meta?: Record<string, string> | undefined
  method: Method.Method
  realm?: string | undefined
  routeRequest: Record<string, unknown>
  secretKey: string
}) {
  return Challenge.fromMethod(parameters.method, {
    description: parameters.description,
    digest: parameters.digest,
    expires: parameters.expires,
    header: parameters.header,
    meta: ChallengeMeta.withNonce(
      CredentialExpiry.issuanceMeta(parameters.method, parameters.meta),
      parameters.challengeNonce,
    ),
    realm:
      parameters.realm ??
      (parameters.capturedRequest
        ? resolveRealmFromCapturedRequest(parameters.capturedRequest)
        : defaultRealm),
    request: { ...parameters.defaults, ...parameters.routeRequest } as never,
    secretKey: parameters.secretKey,
  })
}

/**
 * Captures the transport request into a frozen snapshot at the start of the
 * verification flow. This snapshot is threaded through request() → verify() →
 * respond() → respondReceipt() so every hook sees the same authoritative
 * request state — preventing the raw transport input from being re-read or
 * mutated between verification steps.
 *
 * Note: Object.freeze is shallow — it prevents reassigning top-level properties
 * but does not deep-freeze mutable class instances like Headers or URL. This is
 * an accidental-mutation guard for trusted server events, not a security boundary.
 */
export async function captureRequest(
  transport: Transport.AnyTransport,
  input: unknown,
): Promise<Method.CapturedRequest> {
  const capturedRequest = transport.captureRequest
    ? await transport.captureRequest(input)
    : captureRequestFromInput(input)

  return Object.freeze(capturedRequest)
}

function captureRequestFromInput(input: unknown): Method.CapturedRequest {
  const source = input as {
    body?: unknown
    headers?: HeadersInit | undefined
    method?: string | undefined
    url?: string | URL | undefined
  }

  return {
    headers: new Headers(source.headers),
    hasBody: source.body === undefined ? undefined : source.body !== null,
    method: source.method ?? 'POST',
    url: Transport.safeUrl(source.url),
  }
}

export function hydrateCredentialMeta<payload>(
  credential: Credential.Credential<payload>,
): Credential.Credential<payload> {
  const { challenge } = credential
  if (challenge.opaque === undefined) return credential
  const hydratedChallenge = Challenge.Schema.parse({
    ...challenge,
    meta: PaymentRequest.deserialize(challenge.opaque),
  })
  return {
    ...credential,
    challenge: hydratedChallenge,
  }
}

export function withParsedCredentialPayload<payload>(
  credential: Credential.Credential,
  payload: payload,
): Credential.Credential<payload> {
  return {
    ...credential,
    payload,
  }
}
