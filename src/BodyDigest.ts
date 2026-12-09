import { Base64, Bytes, Hash } from 'ox'

import { normalize } from './internal/bodyDigest.js'
import { constantTimeEqual } from './internal/constantTimeEqual.js'

/**
 * A body digest string. `compute` issues the RFC 9530 form "sha-256=:base64hash:"
 * (a structured-field byte sequence); `verify` also accepts the bare
 * "sha-256=base64hash" form earlier versions issued.
 *
 * @example
 * ```ts
 * import { BodyDigest } from 'mppx'
 *
 * const digest: BodyDigest.BodyDigest = 'sha-256=:Bxp4xJtbVfsB9npD5AEWUnIk76Cuv8Au4ECDA+F0biY=:'
 * ```
 */
export type BodyDigest = `sha-256=${string}`

/**
 * Computes a SHA-256 digest of the given body.
 *
 * @param body - The body to digest (string, object or raw bytes).
 * @returns A digest string in the format "sha-256=:base64hash:" (RFC 9530).
 *
 * @example
 * ```ts
 * import { BodyDigest } from 'mppx'
 *
 * const digest = BodyDigest.compute({ amount: '1000' })
 * // => 'sha-256=:Bxp4xJtbVfsB9npD5AEWUnIk76Cuv8Au4ECDA+F0biY=:'
 * ```
 */
export function compute(body: Record<string, unknown> | string | Uint8Array): BodyDigest {
  // Raw bytes are hashed as is, so binary bodies and a leading BOM keep their digest.
  const bytes =
    body instanceof Uint8Array
      ? body
      : Bytes.fromString(typeof body === 'object' ? JSON.stringify(body) : body)
  const hash = Hash.sha256(bytes, { as: 'Bytes' })
  const base64 = Base64.fromBytes(hash)
  return `sha-256=:${base64}:`
}

/**
 * Verifies that a digest matches the given body.
 *
 * @param digest - The digest to verify, in the RFC 9530 form "sha-256=:base64hash:" or the
 *   bare form "sha-256=base64hash".
 * @param body - The body to verify against.
 * @returns True if the digest matches, false otherwise.
 *
 * @example
 * ```ts
 * import { BodyDigest } from 'mppx'
 *
 * const isValid = BodyDigest.verify(digest, '{"amount":"1000"}')
 * ```
 */
export function verify(
  digest: BodyDigest,
  body: Record<string, unknown> | string | Uint8Array,
): boolean {
  return constantTimeEqual(compute(body), normalize(digest))
}
