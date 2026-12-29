import { isDeepStrictEqual } from 'node:util'

import * as Challenge from '../../../Challenge.js'
import * as Errors from '../../../Errors.js'
import * as BodyDigest_internal from '../../../internal/bodyDigest.js'
import * as ChallengeMeta from '../../../internal/challengeMeta.js'
import { constantTimeEqual } from '../../../internal/constantTimeEqual.js'
import * as Method from '../../../Method.js'
import { matchesBodyDigest } from './challenge.js'
import type { ConfiguredHandler } from './types.js'

const coreBindingFields = ['amount', 'currency', 'externalId', 'recipient'] as const
const methodBindingFields = ['chainId', 'memo', 'sessionProtocol', 'splits', 'unitType'] as const
const pinnedRequestBindingFields = [...coreBindingFields, ...methodBindingFields] as const

type CoreBindingField = (typeof coreBindingFields)[number]
type MethodBindingField = (typeof methodBindingFields)[number]
type PinnedRequestBindingField = (typeof pinnedRequestBindingFields)[number]
type PinnedChallengeField = 'method' | 'intent' | 'realm' | 'opaque' | PinnedRequestBindingField
type StableBinding = Record<string, unknown>

/** Why a Credential's echoed Challenge is not accepted for a route. */
export type BindingFailure = {
  error: Errors.InvalidChallengeError
  /**
   * `issuer`: this server did not issue the echoed Challenge. `route`: its terms differ from the
   * route's. `body`: the request body does not match its digest.
   */
  kind: 'body' | 'issuer' | 'route'
}

/**
 * Binds a Credential to a route. The one place that decides whether a Credential's echoed
 * Challenge is acceptable, so it runs before any method-specific verification, and methods then
 * work from the route's own request, never the echo.
 *
 * It checks, in order, that
 * 1. the echoed Challenge `id` is this server's HMAC over the echo, which authenticates every echoed
 *    field, `expires`, `digest` and `opaque` included
 *    ({@link https://paymentauth.org/draft-httpauth-payment-00.html#section-5.1.2.1.1});
 * 2. the echo agrees with `expected`, the Challenge the route issues now, on method, intent, realm,
 *    `opaque` and the request fields the method pins (amount, currency, recipient, `externalId`,
 *    memo, splits, chain and the rest of its stable binding). `expires` is not compared: it is
 *    per issuance and the HMAC authenticates it, and `CredentialExpiry` enforces it;
 * 3. the body digest the echo carries matches the request body, and a route that binds the body
 *    accepts no Credential without one.
 *
 * Without `expected`, only the first check runs. Without `body`, the third does not.
 *
 * @returns The failure, or `undefined` when the Credential is bound to the route.
 */
export async function verifyBinding(parameters: {
  /** The request body's digest, when the route binds the body, and the request to compare it with. */
  body?: { digest: string | undefined; input: unknown } | undefined
  credentialChallenge: Challenge.Challenge
  /** The Challenge the route issues for this request. */
  expected?: Challenge.Challenge | undefined
  secretKeys: readonly string[]
  stableBinding?: Method.StableBindingFn<Method.Method> | undefined
}): Promise<BindingFailure | undefined> {
  const { body, credentialChallenge, expected, secretKeys, stableBinding } = parameters
  const { id } = credentialChallenge
  const fail = (kind: BindingFailure['kind'], reason: string): BindingFailure => ({
    error: new Errors.InvalidChallengeError({ id, reason }),
    kind,
  })

  if (!Challenge.verify(credentialChallenge, { secretKey: secretKeys }))
    return fail('issuer', 'challenge was not issued by this server')
  if (!expected) return undefined

  const mismatch = getChallengeBindingMismatch(expected, credentialChallenge, stableBinding)
  if (mismatch)
    return fail('route', `credential ${mismatch} does not match this route's requirements`)

  if (!body) return undefined
  const submitted = credentialChallenge.digest
  const matches =
    submitted === undefined
      ? body.digest === undefined
      : body.digest !== undefined
        ? constantTimeEqual(body.digest, BodyDigest_internal.normalize(submitted))
        : await matchesBodyDigest(body.input, submitted)
  if (!matches) return fail('body', 'request body does not match the challenge digest')
  return undefined
}

export function getChallengeBindingMismatch(
  expectedChallenge: Challenge.Challenge,
  actualChallenge: Challenge.Challenge,
  stableBinding?: Method.StableBindingFn<Method.Method> | undefined,
): string | undefined {
  if (!stableBinding) return getPinnedChallengeMismatch(expectedChallenge, actualChallenge)

  for (const field of ['method', 'intent', 'realm'] as const) {
    if (actualChallenge[field] !== expectedChallenge[field]) return field
  }

  if (!opaqueValuesMatch(expectedChallenge.meta, actualChallenge.meta)) return 'opaque'

  return getRequestBindingMismatch(
    getStableBinding(expectedChallenge.request as Record<string, unknown>, stableBinding),
    getStableBinding(actualChallenge.request as Record<string, unknown>, stableBinding),
  )
}

/**
 * Compares only the fields that MUST be stable across request-hook transforms.
 *
 * This is NOT the primary integrity check — the HMAC binding (Challenge.verify)
 * already covers every challenge field including opaque, digest, and the full
 * serialized request. This function exists as a secondary safety net for the
 * case where the `request()` hook produces credential-dependent output, causing
 * the recomputed challenge to differ from the original in non-economic fields
 * (e.g. `feePayer`). We only need to verify that the economically significant
 * subset hasn't drifted.
 */
function getPinnedChallengeMismatch(
  expectedChallenge: Challenge.Challenge,
  actualChallenge: Challenge.Challenge,
): PinnedChallengeField | undefined {
  for (const field of ['method', 'intent', 'realm'] as const) {
    if (actualChallenge[field] !== expectedChallenge[field]) return field
  }

  if (!opaqueValuesMatch(expectedChallenge.meta, actualChallenge.meta)) return 'opaque'

  return getPinnedRequestBindingMismatch(
    expectedChallenge.request as Record<string, unknown>,
    actualChallenge.request as Record<string, unknown>,
  )
}

/** Matches standalone credentials against the configured portion of a method's stable binding. */
export function matchesStandaloneMethod(
  method: Method.AnyServer,
  request: Record<string, unknown>,
  routeRequest?: Record<string, unknown>,
): boolean {
  try {
    const configured = { ...method.defaults, ...routeRequest }
    const parsed = method.schema.request.safeParse(configured)
    // Standalone callers may omit route-only inputs such as amount. In that
    // case, constrain selection by the defaults we have rather than parsing
    // the echoed wire request as input and applying its transforms twice.
    const expectedRequest = parsed.success ? parsed.data : configured
    const binding = (value: Record<string, unknown>) => {
      if (method.stableBinding) return getStableBinding(value, method.stableBinding as never)
      const { coreBinding, methodBinding } = getPinnedRequestBinding(value)
      return { ...coreBinding, ...methodBinding }
    }
    const expected = binding(expectedRequest)
    const actual = binding(request)
    return Object.entries(expected).every(
      ([key, value]) =>
        value === undefined ||
        isDeepStrictEqual(normalizeComparable(value), normalizeComparable(actual[key])),
    )
  } catch {
    return false
  }
}

function getPinnedRequestBindingMismatch(
  expectedRequest: Record<string, unknown>,
  actualRequest: Record<string, unknown>,
): PinnedRequestBindingField | undefined {
  const expected = getPinnedRequestBinding(expectedRequest)
  const actual = getPinnedRequestBinding(actualRequest)

  return (
    getCoreBindingMismatch(expected.coreBinding, actual.coreBinding) ??
    getMethodBindingMismatch(expected.methodBinding, actual.methodBinding)
  )
}

/**
 * Compares a credential with a composed handler's route request when dispatching. The route
 * request lacks method details that the handler's `request()` hook adds (for example a session's
 * `chainId` and `sessionProtocol`), so only the method fields it defines are compared. The
 * selected handler still checks every pinned field against its full challenge.
 */
export function getConfiguredRequestBindingMismatch(
  configuredRequest: Record<string, unknown>,
  actualRequest: Record<string, unknown>,
): PinnedRequestBindingField | undefined {
  const expected = getPinnedRequestBinding(configuredRequest)
  const actual = getPinnedRequestBinding(actualRequest)

  // Like the method fields, `externalId` is compared only when the route request sets it: its
  // `request()` hook may add one per issuance.
  return (
    coreBindingFields.find(
      (field) =>
        (field !== 'externalId' || expected.coreBinding[field] !== undefined) &&
        !isDeepStrictEqual(expected.coreBinding[field], actual.coreBinding[field]),
    ) ??
    methodBindingFields.find(
      (field) =>
        expected.methodBinding[field] !== undefined &&
        !isDeepStrictEqual(expected.methodBinding[field], actual.methodBinding[field]),
    )
  )
}

function getCoreBindingMismatch(
  expected: CoreBinding,
  actual: CoreBinding,
): CoreBindingField | undefined {
  return coreBindingFields.find((field) => !isDeepStrictEqual(expected[field], actual[field]))
}

function getMethodBindingMismatch(
  expected: MethodBinding,
  actual: MethodBinding,
): MethodBindingField | undefined {
  return methodBindingFields.find((field) => !isDeepStrictEqual(expected[field], actual[field]))
}

function getPinnedRequestBinding(request: Record<string, unknown>): PinnedRequestBinding {
  const methodDetails = (request.methodDetails ?? {}) as Record<string, unknown>
  const amount = normalizeScalar(request.amount ?? methodDetails.amount)
  const chainId = normalizeScalar(request.chainId ?? methodDetails.chainId)
  // Hex addresses compare case-insensitively, so a Challenge issued with a checksummed address
  // still binds to a request that now carries it in lowercase.
  const currency = normalizeAddress(request.currency ?? methodDetails.currency)
  const externalId = normalizeScalar(request.externalId)
  const memo = normalizeHex(methodDetails.memo)
  const recipient = normalizeAddress(request.recipient ?? methodDetails.recipient)
  const sessionProtocol = normalizeScalar(methodDetails.sessionProtocol)
  const splits = normalizeComparable(methodDetails.splits)
  const unitType = normalizeScalar(request.unitType ?? methodDetails.unitType)

  return {
    coreBinding: {
      ...(amount !== undefined ? { amount } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...(externalId !== undefined ? { externalId } : {}),
      ...(recipient !== undefined ? { recipient } : {}),
    },
    methodBinding: {
      ...(chainId !== undefined ? { chainId } : {}),
      ...(memo !== undefined ? { memo } : {}),
      ...(sessionProtocol !== undefined ? { sessionProtocol } : {}),
      ...(splits !== undefined ? { splits } : {}),
      ...(unitType !== undefined ? { unitType } : {}),
    },
  }
}

/**
 * Compares a credential with a composed handler's stable route binding when dispatching. The route
 * request lacks fields its `request()` hook adds, so only the fields it defines are compared; the
 * selected handler still checks the full binding against its challenge.
 */
export function getConfiguredStableBindingMismatch(
  expected: StableBinding,
  actual: StableBinding,
): string | undefined {
  return Object.keys(expected).find(
    (field) =>
      expected[field] !== undefined &&
      !isDeepStrictEqual(normalizeComparable(expected[field]), normalizeComparable(actual[field])),
  )
}

/**
 * How a Credential's echoed request matches an offer when a composed route dispatches it: `exact`
 * when the whole binding agrees, fields the offer leaves unset included, and `configured` when only
 * the fields the offer sets agree (its `request()` hook may add the rest). An offer that is an
 * exact match is preferred, so a twin that leaves a field unset cannot take its Credentials.
 */
export function getDispatchBindingMatch(
  internal: Pick<ConfiguredHandler['_internal'], '_canonicalRequest' | '_stableBinding'>,
  request: Record<string, unknown>,
): 'exact' | 'configured' | undefined {
  if (internal._stableBinding) {
    const expected = getStableBinding(internal._canonicalRequest, internal._stableBinding)
    const actual = getStableBinding(request, internal._stableBinding)
    if (getConfiguredStableBindingMismatch(expected, actual)) return undefined
    return getRequestBindingMismatch(expected, actual) ? 'configured' : 'exact'
  }
  if (getConfiguredRequestBindingMismatch(internal._canonicalRequest, request)) return undefined
  return getPinnedRequestBindingMismatch(internal._canonicalRequest, request)
    ? 'configured'
    : 'exact'
}

function getRequestBindingMismatch(
  expected: StableBinding,
  actual: StableBinding,
): string | undefined {
  const fields = [
    ...Object.keys(expected),
    ...Object.keys(actual).filter((key) => !(key in expected)),
  ]

  return fields.find(
    (field) =>
      !isDeepStrictEqual(normalizeComparable(expected[field]), normalizeComparable(actual[field])),
  )
}

export function getStableBinding(
  request: Record<string, unknown>,
  stableBinding: Method.StableBindingFn<Method.Method>,
): StableBinding {
  return stableBinding(request as never)
}

/** Top-level economic fields that should never drift after challenge issuance. */
type CoreBinding = {
  [field in CoreBindingField]?: string
}

/** Method-specific fields that are pinned by the fallback binding check. */
type MethodBinding = {
  [field in MethodBindingField]?: unknown
}

/** Normalized request subset used when a method does not provide a custom stable binding. */
type PinnedRequestBinding = {
  coreBinding: CoreBinding
  methodBinding: MethodBinding
}

function normalizeScalar(value: unknown): string | undefined {
  return value === undefined ? undefined : String(value)
}

/** Lowercases an EVM address (0x and 40 hex digits); any other value compares as given. */
function normalizeAddress(value: unknown): string | undefined {
  const normalized = normalizeScalar(value)
  return normalized && /^0x[0-9a-fA-F]{40}$/.test(normalized)
    ? normalized.toLowerCase()
    : normalized
}

function normalizeHex(value: unknown): string | undefined {
  if (value === undefined) return undefined

  const normalized = String(value)
  return normalized.startsWith('0x') ? normalized.toLowerCase() : normalized
}

function normalizeComparable(value: unknown): unknown {
  if (value === undefined) return undefined
  if (Array.isArray(value)) return value.map(normalizeComparable)

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, normalizeComparable(nested)]),
    )
  }

  return typeof value === 'string' ? normalizeHex(value) : value
}

export function opaqueValuesMatch(
  expected: Record<string, string> | undefined,
  actual: Record<string, string> | undefined,
): boolean {
  // The echoed nonce is authenticated by the challenge HMAC, but is not a
  // stable route requirement. Every other metadata field remains pinned.
  return isDeepStrictEqual(ChallengeMeta.routeMeta(expected), ChallengeMeta.routeMeta(actual))
}
