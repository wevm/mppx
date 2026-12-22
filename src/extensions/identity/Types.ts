import type * as HttpSignature from './http-signature/Types.js'

/**
 * RFC 9421 algorithms implemented by the HTTP message signature signer and verifier.
 * @deprecated Import `SignatureAlgorithm` from `mppx/extensions/identity/http-signature` instead.
 */
export type SignatureAlgorithm = HttpSignature.SignatureAlgorithm

/**
 * A key pair whose private key stays outside this process.
 * @deprecated Import `Signer` from `mppx/extensions/identity/http-signature` instead.
 */
export type Signer = HttpSignature.Signer

/**
 * A local `CryptoKeyPair`, or a {@link Signer} whose private key stays elsewhere.
 * @deprecated Import `SigningKey` from `mppx/extensions/identity/http-signature` instead.
 */
export type SigningKey = HttpSignature.SigningKey

/**
 * Resolves a trusted public key for a parsed request signature.
 * @deprecated Import `KeyResolver` from `mppx/extensions/identity/http-signature` instead.
 */
export type KeyResolver = HttpSignature.KeyResolver

/**
 * Values shared by every signature on one HTTP attempt.
 * @deprecated Import `SigningContext` from `mppx/extensions/identity/http-signature` instead.
 */
export type SigningContext = HttpSignature.SigningContext
