import type * as Identity from '../../../../identity/Types.js'
import * as HttpMessageSignature from '../../http-signature/internal/HttpMessageSignature.js'
import * as Signer from '../../http-signature/internal/Signer.js'
import type { SigningKey } from '../../http-signature/Types.js'
import { Constants } from '../Constants.js'

/**
 * Creates a TAP identity prover.
 *
 * The prover signs each in-scope attempt, including MPP payment retries, with
 * an RFC 9421 HTTP message signature carrying TAP's `agent-browser-auth` or
 * `agent-payer-auth` tag.
 *
 * @example
 * ```ts
 * Mppx.create({ identity: [Tap.Client.prover({ intent: 'payment', key, keyId, scope: ['https://shop.example'] })], methods })
 * ```
 */
export function prover(config: prover.Config): Identity.Prover {
  const tag =
    config.intent === Constants.intents.payment ? Constants.tags.payment : Constants.tags.browse
  const expiresIn = config.expiresIn ?? Constants.defaultSignatureLifetime
  Signer.resolve(config.key)
  const components = [...Constants.requiredComponents, ...(config.components ?? [])]
  if (
    !Number.isInteger(expiresIn) ||
    expiresIn <= 0 ||
    expiresIn > Constants.maximumSignatureLifetime
  )
    throw new RangeError(
      `TAP expiresIn must be an integer from 1 to ${Constants.maximumSignatureLifetime}.`,
    )
  return {
    scope: config.scope,
    async prove(request, context) {
      return HttpMessageSignature.sign(
        components.includes(HttpMessageSignature.Constants.components.contentDigest)
          ? await HttpMessageSignature.withContentDigest(request)
          : request,
        {
          components,
          context,
          expiresIn,
          key: config.key,
          keyId: config.keyId,
          label: config.label ?? Constants.label,
          tag,
        },
      )
    },
  }
}

export declare namespace prover {
  type Config = {
    /** TAP signature type for the request. */
    intent: (typeof Constants.intents)[keyof typeof Constants.intents]
    /**
     * Ed25519, ECDSA P-256/SHA-256, ECDSA P-384/SHA-384, or RSA-PSS SHA-512 key pair,
     * or a {@link SigningKey | Signer} for a remote key, provisioned to the agent provider.
     */
    key: SigningKey
    /** Identifier the merchant uses to resolve the signing public key. */
    keyId: string
    /** Origins that receive TAP signatures, or `'*'` for any origin. */
    scope: Identity.Prover['scope']
    /** Signature lifetime in seconds. TAP permits at most eight minutes. @default 480 */
    expiresIn?: number | undefined
    /**
     * Components to cover beyond TAP's required `@authority` and `@path`, such as `@method`,
     * `@query` or `content-digest`. With `content-digest`, the prover adds a SHA-256
     * `Content-Digest` header of the body when the request has none.
     */
    components?: readonly string[] | undefined
    /** RFC 9421 dictionary label. @default 'tap' */
    label?: string | undefined
  }
}
