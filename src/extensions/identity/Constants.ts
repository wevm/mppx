import * as HttpSignature from './http-signature/Constants.js'

/**
 * RFC 9421 signature algorithms supported by HTTP message signatures.
 * @deprecated Import `Algorithms` from `mppx/extensions/identity/http-signature` instead.
 */
export const Algorithms = HttpSignature.Algorithms

/**
 * HTTP headers defined by RFC 9421 for identity signatures.
 * @deprecated Import `Headers` from `mppx/extensions/identity/http-signature` instead.
 */
export const Headers = HttpSignature.Headers
