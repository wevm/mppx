import type * as Challenge from '../../Challenge.js'
import * as Credential from '../../Credential.js'
import * as Method from '../../Method.js'
import * as z from '../../zod.js'
import type { StripeJs } from '../internal/types.js'
import * as Methods from '../Methods.js'

/**
 * Creates a Stripe charge method intent for usage on the client.
 *
 * Accepts a `createToken` callback that handles SPT creation (requires
 * a secret key, so typically proxied through a server endpoint) and
 * returns a credential for retrying the request.
 *
 * The `paymentMethod` (e.g. from Stripe Elements) can be provided at
 * initialization or at credential-creation time via `context`.
 *
 * Optionally accepts a `client` (a Stripe.js instance from `@stripe/stripe-js`)
 * which is forwarded to the `createToken` callback for use with Elements.
 *
 * A wallet that already holds an SPT can pass `spt` instead of `createToken`
 * and `paymentMethod`: a string, or a callback given the challenge's terms.
 *
 * @example
 * ```ts
 * import { loadStripe } from '@stripe/stripe-js'
 * import { stripe } from 'mppx/client'
 *
 * const stripeJs = await loadStripe('pk_...')
 *
 * const charge = stripe.charge({
 *   client: stripeJs,
 *   createToken: async ({ amount, currency, expiresAt, metadata, networkId, paymentMethod }) => {
 *     const res = await fetch('/api/create-spt', {
 *       method: 'POST',
 *       headers: { 'Content-Type': 'application/json' },
 *       body: JSON.stringify({ paymentMethod, amount, currency, networkId, expiresAt, metadata }),
 *     })
 *     const { spt } = await res.json()
 *     return spt
 *   },
 * })
 *
 * // With an SPT the wallet already holds
 * const charge = stripe.charge({ spt: async ({ challenge }) => getSpt(challenge) })
 * ```
 */
export function charge(parameters: charge.Parameters) {
  const {
    client,
    createToken,
    externalId,
    livemode,
    paymentMethod: defaultPaymentMethod,
    spt,
  } = parameters
  if (spt === undefined && createToken === undefined)
    throw new Error('stripe.charge() requires either `createToken` or `spt`')

  return Method.toClient(Methods.charge, {
    context: z.object({
      paymentMethod: z.optional(z.string()),
    }),

    async createCredential({ challenge, context }) {
      const amount = challenge.request.amount as string
      const currency = challenge.request.currency as string
      const requestExternalId =
        typeof challenge.request.externalId === 'string' ? challenge.request.externalId : undefined
      const networkId = challenge.request.methodDetails?.networkId as string | undefined
      if (!networkId) throw new Error('networkId is required in challenge.methodDetails')
      const challengeLivemode = challenge.request.methodDetails?.livemode as boolean | undefined
      if (
        livemode !== undefined &&
        challengeLivemode !== undefined &&
        livemode !== challengeLivemode
      )
        throw new Error(
          `This client pays in ${mode(livemode)} mode, but the challenge is for ${mode(challengeLivemode)} mode.`,
        )
      const metadata = challenge.request.methodDetails?.metadata as
        | Record<string, string>
        | undefined
      if (metadata?.externalId) {
        throw new Error(
          'methodDetails.metadata.externalId is reserved; use credential externalId instead',
        )
      }

      const expiresAt = challenge.expires
        ? Math.floor(new Date(challenge.expires).getTime() / 1000)
        : Math.floor(Date.now() / 1000) + 3600

      const terms = {
        amount,
        challenge,
        currency,
        expiresAt,
        livemode: challengeLivemode,
        metadata,
        networkId,
      }
      let token: string
      if (spt !== undefined) {
        token = typeof spt === 'string' ? spt : await spt(terms)
      } else {
        const paymentMethod = context?.paymentMethod ?? defaultPaymentMethod
        if (!paymentMethod) {
          throw new Error('paymentMethod is required (pass via context or parameters)')
        }
        token = await createToken!({ ...terms, client, paymentMethod })
      }
      if (typeof token !== 'string' || token === '') throw new Error('An SPT is required to pay')

      const payloadExternalId = requestExternalId ?? externalId

      return Credential.serialize({
        challenge,
        payload: {
          spt: token,
          ...(payloadExternalId !== undefined ? { externalId: payloadExternalId } : {}),
        },
      })
    },
  })
}

/** Names a Stripe mode in errors. */
function mode(livemode: boolean) {
  return livemode ? 'live' : 'test'
}

export declare namespace charge {
  type Parameters = TokenParameters | SptParameters

  type TokenParameters = {
    /** Stripe.js instance from `@stripe/stripe-js`. Forwarded to `createToken` for use with Elements. */
    client?: StripeJs | undefined
    /** Called when a Stripe challenge is received. Create an SPT to retry. */
    createToken: (parameters: OnChallengeParameters) => Promise<string>
    /** Optional fallback external reference ID. A request-bound externalId is echoed and takes precedence. */
    externalId?: string | undefined
    /**
     * Whether this client pays with live (`true`) or test (`false`) SPTs. A challenge that says
     * it is for the other mode is refused before any SPT is created.
     */
    livemode?: boolean | undefined
    /** Default payment method ID. Overridden by `context.paymentMethod`. */
    paymentMethod?: string | undefined
    spt?: undefined
  }

  /** For a wallet that already holds an SPT, such as one issued after the user approved the payment. */
  type SptParameters = {
    client?: undefined
    createToken?: undefined
    /** Optional fallback external reference ID. A request-bound externalId is echoed and takes precedence. */
    externalId?: string | undefined
    /**
     * Whether this client pays with live (`true`) or test (`false`) SPTs. A challenge that says
     * it is for the other mode is refused before any SPT is created.
     */
    livemode?: boolean | undefined
    paymentMethod?: undefined
    /** The SPT to pay with, or a callback that returns it for the challenge's terms. */
    spt: string | ((parameters: SptTerms) => string | Promise<string>)
  }

  /** The challenge's payment terms, given to an `spt` callback. */
  type SptTerms = Omit<OnChallengeParameters, 'client' | 'paymentMethod'>

  type OnChallengeParameters = {
    /** Payment amount (in smallest currency unit). */
    amount: string
    challenge: Challenge.Challenge<
      z.output<typeof Methods.charge.schema.request>,
      typeof Methods.charge.intent,
      typeof Methods.charge.name
    >
    /** Stripe.js instance, if provided to `stripe.charge()`. */
    client?: StripeJs | undefined
    /** Three-letter ISO currency code. */
    currency: string
    /** SPT expiration as a Unix timestamp (seconds). */
    expiresAt: number
    /** Whether the seller's Stripe account is in live mode, when the challenge says. */
    livemode?: boolean | undefined
    /** Optional metadata to associate with the SPT. */
    metadata?: Record<string, string> | undefined
    /** Stripe Business Network profile ID. */
    networkId: string | undefined
    /** Stripe payment method ID (e.g. from Stripe Elements). */
    paymentMethod?: string | undefined
  }
}
