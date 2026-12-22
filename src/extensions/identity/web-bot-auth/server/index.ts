import { isInnerList, parseDictionary, Token } from 'structured-headers'

import type * as Identity from '../../../../identity/Types.js'
import type * as Store from '../../../../Store.js'
import { Algorithms } from '../../http-signature/Constants.js'
import * as HttpMessageSignature from '../../http-signature/internal/HttpMessageSignature.js'
import * as JwkThumbprint from '../../http-signature/internal/JwkThumbprint.js'
import * as Verification from '../../http-signature/internal/Verification.js'
import type * as SignatureTypes from '../../http-signature/Types.js'
import { Constants } from '../Constants.js'
import * as SignatureAgent from '../internal/SignatureAgent.js'
import type * as Types from '../Types.js'

/**
 * Creates a request-stage identity verifier for the Web Bot Auth HTTPS-directory profile.
 *
 * It requires an `@authority` and signed `Signature-Agent` directory member;
 * direct key configuration and other Web Bot Auth discovery types are outside
 * this adapter's scope. Verification confirms the cryptographic identity of an
 * automated HTTP client. It must not be used on its own as user or payment
 * authorization.
 */
export function verifier(config: verifier.Config): Identity.Verifier<Types.VerifiedRequest> {
  const maxAge = config.maxAge ?? Constants.defaultMaximumSignatureLifetime
  if (!Number.isInteger(maxAge) || maxAge <= 0)
    throw new RangeError('Web Bot Auth maxAge must be a positive integer.')
  return {
    stage: 'request',
    async verify(request) {
      let signatureAgent: string | undefined
      const result = await HttpMessageSignature.verify(request, {
        async keyResolver(parameters) {
          return config.keyResolver({
            ...parameters,
            signatureAgent: signatureAgent!,
          })
        },
        async validateKey(key, input) {
          try {
            return (await JwkThumbprint.fromKey(key)) === input.keyId
              ? undefined
              : 'The Web Bot Auth key does not match its RFC 7638 keyid.'
          } catch {
            return 'The Web Bot Auth key must be an extractable Ed25519 or RSA public key.'
          }
        },
        algorithms: [Algorithms.ed25519, Algorithms.rsaPssSha512],
        maxAge,
        nonceNamespace: Constants.protocol,
        nonceStore: config.nonceStore,
        requiredComponents: Constants.requiredComponents,
        tag: Constants.tag,
        validate(signature, request) {
          if (!JwkThumbprint.is(signature.keyId))
            return 'The Web Bot Auth keyid must be an RFC 7638 SHA-256 JWK thumbprint.'
          const component = signature.components.find(
            (entry) => entry.id === HttpMessageSignature.Constants.components.signatureAgent,
          )
          const key = component?.parameters?.get('key')
          if (typeof key !== 'string')
            return 'The signed Signature-Agent component must identify a dictionary member.'
          const value = request.headers.get(Constants.signatureAgentHeader)
          if (!value) return 'The Signature-Agent header is required.'
          let agents
          try {
            agents = parseDictionary(value)
          } catch {
            return 'The Signature-Agent header must be a structured dictionary.'
          }
          const agent = agents.get(key)
          if (!agent || isInnerList(agent) || typeof agent[0] !== 'string')
            return 'The signed Signature-Agent member must be an HTTPS URL.'
          const type = agent[1].get('type')
          if (
            type !== undefined &&
            (!(type instanceof Token) || type.toString() !== Constants.discoveryType)
          )
            return 'The Signature-Agent discovery type is not supported by this directory profile.'
          const origin = SignatureAgent.directoryOrigin(agent[0])
          if (!origin) return 'The Signature-Agent header must identify a valid HTTPS origin.'
          signatureAgent = origin
          return undefined
        },
      })
      if (result.status !== 'verified') return Verification.fromSignature(result)
      return {
        status: 'valid',
        value: {
          keyId: result.input.keyId,
          nonce: result.input.nonce,
          signatureAgent: signatureAgent!,
        },
      }
    },
  }
}

export declare namespace verifier {
  type Config = {
    /**
     * Resolves a public key for the advertised directory.
     *
     * Apply the origin's trust policy before any network lookup; do not fetch an
     * arbitrary caller-provided `signatureAgent` URL. Returned public keys
     * must be extractable so their RFC 7638 thumbprints can be verified.
     */
    keyResolver: (parameters: {
      algorithm: SignatureTypes.SignatureAlgorithm
      keyId: string
      request: Request
      signatureAgent: string
    }) => Promise<CryptoKey | undefined> | CryptoKey | undefined
    /** Maximum accepted signature lifetime in seconds. @default 86400 */
    maxAge?: number | undefined
    /** Atomically consumes each nonce in shared storage for multi-instance deployments. */
    nonceStore: Store.AtomicStore
  }
}
