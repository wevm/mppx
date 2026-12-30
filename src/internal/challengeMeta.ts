import { Base64, Secp256k1 } from 'ox'

import * as PaymentRequest from '../PaymentRequest.js'

/** Reserved metadata key for HMAC-bound, per-issuance challenge randomness. */
export const nonceKey = '_mpp_nonce'

/** Nonce key of earlier mppx releases: still ignored when comparing route metadata. */
const legacyNonceKey = '_mppx_nonce'

/**
 * Adds fresh issuance randomness (16 random bytes, base64url without padding) under
 * `_mpp_nonce` while preserving application and route metadata. With `enabled: false`,
 * returns the metadata unchanged.
 */
export function withNonce(
  meta: Record<string, string> | undefined,
  enabled = true,
): Record<string, string> | undefined {
  if (!enabled) return meta
  // Ox's key generation uses runtime-specific secure randomness, including Node without global
  // Web Crypto; 16 of its 32 uniformly random bytes make the nonce.
  const random = Secp256k1.randomPrivateKey({ as: 'Bytes' }).slice(0, 16)
  const nonce = Base64.fromBytes(random, { url: true, pad: false })
  return { ...meta, [nonceKey]: nonce }
}

/**
 * Whether the challenge carries a per-issuance nonce (`_mpp_nonce`, or `_mppx_nonce` from
 * earlier releases). Reads `opaque` when present, the value the challenge HMAC covers, and
 * `meta` only otherwise.
 */
export function hasNonce(challenge: {
  meta?: Record<string, string> | undefined
  opaque?: string | undefined
}): boolean {
  const { meta, opaque } = challenge
  const has = (value: Record<string, unknown> | undefined) =>
    typeof value?.[nonceKey] === 'string' || typeof value?.[legacyNonceKey] === 'string'
  if (opaque === undefined) return has(meta)
  try {
    return has(PaymentRequest.deserialize(opaque) as Record<string, unknown>)
  } catch {
    return false
  }
}

/**
 * Reserved metadata key marking a challenge whose method accepts some of its credentials for a
 * while after it expires. Bound by the challenge HMAC, so a challenge issued without it, by an
 * earlier release or with no grace configured, never gets that grace.
 */
const expiryGraceKey = '_mppx_expiry_grace'

/**
 * Marker value this release issues. Earlier releases issued `'1'` and held only Zone withdrawal
 * claims through the grace, so only `'2'` grants the grace to `hash` credentials.
 */
const expiryGraceVersion = '2'

/**
 * The marker for a grace: its length in milliseconds when the challenge binds one (`ms=60000`),
 * else this release's version. Earlier releases ignore a marker with a length, so they give no grace.
 */
function expiryGraceMarker(grace: boolean | number): string | undefined {
  if (typeof grace === 'number') return `ms=${grace}`
  return grace ? expiryGraceVersion : undefined
}

/**
 * Sets the expiry grace marker, with a length when `grace` is one in milliseconds, and removes any
 * copy of it when `grace` is false.
 */
export function withExpiryGrace(
  meta: Record<string, string> | undefined,
  grace: boolean | number,
): Record<string, string> | undefined {
  const { [expiryGraceKey]: _, ...rest } = meta ?? {}
  const marker = expiryGraceMarker(grace)
  if (marker) return { ...rest, [expiryGraceKey]: marker }
  return meta === undefined || !(expiryGraceKey in meta) ? meta : rest
}

/** The expiry grace marker's value, read from `opaque` when present and `meta` otherwise. */
function expiryGrace(challenge: {
  meta?: Record<string, string> | undefined
  opaque?: string | undefined
}): unknown {
  const { meta, opaque } = challenge
  if (opaque === undefined) return meta?.[expiryGraceKey]
  try {
    const decoded = PaymentRequest.deserialize(opaque) as Record<string, unknown>
    return decoded?.[expiryGraceKey]
  } catch {
    return undefined
  }
}

/** The grace in milliseconds the challenge was issued with, when its marker binds a length. */
export function expiryGraceMs(challenge: {
  meta?: Record<string, string> | undefined
  opaque?: string | undefined
}): number | undefined {
  const length = /^ms=(\d+)$/.exec(String(expiryGrace(challenge)))?.[1]
  return length === undefined ? undefined : Number(length)
}

/** Whether the challenge carries exactly the marker for `grace`, or none when it is false. */
export function matchesExpiryGrace(
  challenge: { meta?: Record<string, string> | undefined; opaque?: string | undefined },
  grace: boolean | number,
): boolean {
  return expiryGrace(challenge) === expiryGraceMarker(grace)
}

/**
 * Whether the challenge carries the expiry grace marker, from this or an earlier release. Reads
 * `opaque` when present, the value the challenge HMAC covers, and `meta` only otherwise.
 */
export function hasExpiryGrace(challenge: {
  meta?: Record<string, string> | undefined
  opaque?: string | undefined
}): boolean {
  const grace = expiryGrace(challenge)
  return grace === '1' || grace === expiryGraceVersion
}

/**
 * Whether the challenge carries the expiry grace marker this release issues, which an earlier
 * release never did: only such a challenge's transaction hash claims last through the grace.
 */
export function hasHashExpiryGrace(challenge: {
  meta?: Record<string, string> | undefined
  opaque?: string | undefined
}): boolean {
  return expiryGrace(challenge) === expiryGraceVersion
}

/** Issuance-only identity nonce of earlier mppx releases with payment-stage verifiers; still ignored. */
const legacyIdentityKey = '_mppx_identity'

/** Removes issuance-only metadata when comparing stable route requirements. */
export function routeMeta(
  meta: Record<string, string> | undefined,
): Record<string, string> | undefined {
  const {
    [nonceKey]: _,
    [legacyNonceKey]: __,
    [legacyIdentityKey]: ___,
    [expiryGraceKey]: ____,
    ...rest
  } = meta ?? {}
  return Object.keys(rest).length ? rest : undefined
}
