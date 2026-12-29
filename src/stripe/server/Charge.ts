import { Hash, Hex } from 'ox'

import * as Amount from '../../Amount.js'
import type * as Challenge from '../../Challenge.js'
import type * as Credential from '../../Credential.js'
import {
  CredentialReplayedError,
  InternalPaymentError,
  InvalidChallengeError,
  PaymentActionRequiredError,
  StripeChargeError,
  VerificationFailedError,
} from '../../Errors.js'
import * as Expires from '../../Expires.js'
import * as Expiring from '../../internal/expiring.js'
import type * as Html from '../../internal/html/config.ts'
import type { ConfiguredDefaults, LooseOmit, MaybePromise, OneOf } from '../../internal/types.js'
import { sdkIdentifier } from '../../internal/version.js'
import * as Method from '../../Method.js'
import * as Store from '../../Store.js'
import type * as z from '../../zod.js'
import { stripePreviewVersion } from '../internal/constants.js'
import * as PaymentIntent from '../internal/payment-intent.js'
import type {
  StripeClient,
  CreatePaymentMethodFromElements,
  StripeElementsOptionsMode,
  StripePaymentElementOptions,
} from '../internal/types.js'
import * as Methods from '../Methods.js'
import { buildAnalytics } from './internal/analytics.js'

/**
 * Stripe's general minimum charge amounts in each currency's smallest unit.
 * Payment methods with lower provider-specific exceptions remain conservatively
 * subject to the general minimum.
 *
 * @see https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts
 */
const minimumChargeAmountByCurrency: Readonly<Record<string, bigint>> = {
  aed: 200n,
  ars: 50n,
  aud: 50n,
  bgn: 100n,
  brl: 50n,
  cad: 50n,
  chf: 50n,
  cop: 50n,
  czk: 1_500n,
  dkk: 250n,
  eur: 50n,
  gbp: 30n,
  hkd: 400n,
  huf: 17_500n,
  idr: 50n,
  ils: 50n,
  inr: 50n,
  jpy: 50n,
  krw: 50n,
  mxn: 1_000n,
  myr: 200n,
  nok: 300n,
  nzd: 50n,
  php: 50n,
  pln: 200n,
  ron: 200n,
  rub: 50n,
  sek: 300n,
  sgd: 50n,
  thb: 1_000n,
  usd: 50n,
  zar: 50n,
}

/**
 * Creates a Stripe charge method intent for usage on the server.
 *
 * Verifies payment by creating a Stripe PaymentIntent with the provided SPT.
 *
 * Accepts either a `client` (a pre-configured Stripe SDK instance) or a raw
 * `secretKey`. Using `client` is recommended—it lets you configure retries,
 * API version, and other options on the Stripe instance you control.
 *
 * @example
 * ```ts
 * import Stripe from 'stripe'
 * import { stripe } from 'mppx/server'
 *
 * const stripeClient = new Stripe(process.env.STRIPE_SECRET_KEY!)
 * const charge = stripe.charge({ client: stripeClient, networkId: 'internal', paymentMethodTypes: ['card'] })
 * ```
 *
 * @example
 * ```ts
 * import { stripe } from 'mppx/server'
 *
 * const charge = stripe.charge({ secretKey: 'sk_...', networkId: 'internal', paymentMethodTypes: ['card'] })
 * ```
 */
export function charge<const parameters extends charge.Parameters>(parameters: parameters) {
  Method.assertNoOnPaymentSuccess('stripe/charge', parameters)
  const {
    amount,
    canOffer,
    currency,
    decimals,
    description,
    externalId,
    html: { text: htmlText, theme: htmlTheme, ...htmlConfig } = {},
    livemode,
    metadata,
    networkId,
    paymentMethodTypes,
  } = parameters

  const client = 'client' in parameters ? parameters.client : undefined
  const connect = parameters.connect
  const secretKey = 'secretKey' in parameters ? parameters.secretKey : undefined
  const store = (parameters.store ?? Store.memory()) as Store.AtomicStore<charge.StoreItemMap>

  /**
   * Reserves a Credential's charge before it is sent to Stripe. Returns the new `reservation`,
   * or none when an earlier request left the charge pending: the only case in which Stripe's
   * replayed result can pay for this request. `expires` is when the record stops counting, and
   * `stripeAccount` the Connect account the charge was first sent to (none for the platform), and
   * `paymentIntent` the pending charge's PaymentIntent when Stripe returned one. A Credential
   * already served is a replay, one reserved by a request still in flight is already being
   * processed, and a store that can't be written stops the charge before Stripe sees it. A
   * reservation whose lease ran out (its request crashed, or couldn't record a success) counts as
   * pending.
   */
  async function reserve(
    key: ChargeKey,
    expires: number,
    stripeAccount: string | undefined,
  ): Promise<Reserved> {
    const reservation = { lease: Date.now() + leaseMs, owner: globalThis.crypto.randomUUID() }
    const state = await store
      .update<ChargeKey, Reserved | 'mppx:stripe:reserved' | 'mppx:stripe:served'>(
        key,
        (current) => {
          if (!isLive(current))
            return {
              op: 'set',
              value: {
                ...reservation,
                expires,
                sdk: sdkIdentifier,
                ...(stripeAccount && { stripeAccount }),
                type: 'mppx:stripe:reserved',
              },
              result: { expires, reservation, sdk: sdkIdentifier, stripeAccount },
            }
          if (current.type === 'mppx:stripe:reserved' && current.lease <= Date.now())
            return {
              op: 'set',
              value: {
                expires: current.expires,
                ...(sdkOf(current) !== undefined && { sdk: sdkOf(current) }),
                ...(current.stripeAccount && { stripeAccount: current.stripeAccount }),
                type: 'mppx:stripe:pending',
              },
              result: {
                expires: current.expires,
                sdk: sdkOf(current),
                stripeAccount: current.stripeAccount,
              },
            }
          if (current.type === 'mppx:stripe:pending')
            return {
              op: 'noop',
              result: {
                expires: current.expires,
                paymentIntent: current.paymentIntent,
                sdk: sdkOf(current),
                stripeAccount: current.stripeAccount,
              },
            }
          return { op: 'noop', result: current.type }
        },
      )
      .catch((cause: unknown) => {
        throw new InternalPaymentError({ cause })
      })
    if (state === 'mppx:stripe:served')
      throw new CredentialReplayedError({ reason: 'Payment has already been processed' })
    if (state === 'mppx:stripe:reserved')
      throw new CredentialReplayedError({ reason: 'Payment is already being processed' })
    return state
  }

  /**
   * Records in this request's own reservation the SDK identifier its create is sent with. A
   * reservation that is no longer this request's, or a store that can't be written, stops the
   * charge before Stripe sees it.
   */
  async function recordSdk(key: ChargeKey, owner: string, sdk: string | undefined) {
    const recorded = await store
      .update<ChargeKey, boolean>(key, (current) => {
        if (!isLive(current) || current.type !== 'mppx:stripe:reserved' || current.owner !== owner)
          return { op: 'noop', result: false }
        const { sdk: _, ...rest } = current
        return { op: 'set', value: { ...rest, ...(sdk !== undefined && { sdk }) }, result: true }
      })
      .catch((cause: unknown) => {
        throw new InternalPaymentError({ cause })
      })
    if (!recorded)
      throw new InternalPaymentError({
        cause: new Error('The charge reservation was lost before the charge was sent.'),
      })
  }

  /**
   * Deletes a Credential's record once Stripe has definitively not charged for it: this request's
   * own reservation or, when recovering, the pending record.
   */
  async function release(key: ChargeKey, owner: string | undefined) {
    await store
      .update(key, (current) =>
        isLive(current) &&
        (owner
          ? current.type === 'mppx:stripe:reserved' && current.owner === owner
          : current.type === 'mppx:stripe:pending')
          ? { op: 'delete', result: undefined }
          : { op: 'noop', result: undefined },
      )
      .catch(() => {})
  }

  /**
   * Answers a charge whose outcome is unknown with an `InternalPaymentError` caused by it, and
   * records the charge as pending, with its PaymentIntent when known, so the same Credential sent
   * again recovers Stripe's result. It adds `Retry-After` when the record was written and a
   * retry can land before the Challenge or the record expires. A pending record keeps its expiry.
   */
  async function unsettled(
    error: StripeChargeError,
    key: ChargeKey,
    expires: number,
    challengeExpires: string | undefined,
    stripeAccount: string | undefined,
    sentSdk: string | undefined,
  ) {
    const recorded = await store
      .update(key, (current) => {
        if (isLive(current) && current.type === 'mppx:stripe:served')
          return { op: 'noop', result: undefined }
        const kept = isLive(current) ? current.expires : expires
        // The record keeps the account the charge was first sent to, and any PaymentIntent it has.
        const account = isLive(current) ? current.stripeAccount : stripeAccount
        // And the SDK identifier its create was sent with, which a retry must send unchanged, even
        // when the record was lost and is rebuilt here. A record that holds none keeps none: this
        // request may not have sent a create, so its own identifier isn't known to be the first.
        const sdk = isLive(current) ? sdkOf(current) : sentSdk
        const paymentIntent =
          (isLive(current) && current.type === 'mppx:stripe:pending'
            ? current.paymentIntent
            : undefined) ?? error.stripe.paymentIntent
        return {
          op: 'set',
          value: {
            expires: kept,
            ...(paymentIntent && { paymentIntent }),
            // An empty identifier is still the one the create was sent with.
            ...(sdk !== undefined && { sdk }),
            ...(account && { stripeAccount: account }),
            type: 'mppx:stripe:pending',
          },
          result: kept,
        }
      })
      .catch(() => undefined)
    if (recorded === undefined) return unknown(error, undefined, challengeExpires)
    dropExpired(key, recorded)
    return unknown(error, retryAfterSeconds, challengeExpires, recorded)
  }

  /**
   * Claims a success for its request, once: the Credential's record becomes served unless it
   * already is, which makes this request a replay. When the record can't be written, the request
   * gets an internal error with `Retry-After` for when its record can be recovered: after the
   * reservation's lease, or at once when the charge was already pending.
   */
  async function claim(
    key: ChargeKey,
    expires: number,
    pi: { id: string },
    reservation: { lease: number } | undefined,
    challengeExpires: string | undefined,
  ) {
    const claimed = await store
      .update(key, (current) =>
        isLive(current) && current.type === 'mppx:stripe:served'
          ? { op: 'noop', result: false }
          : { op: 'set', value: { expires, type: 'mppx:stripe:served' }, result: true },
      )
      .catch((cause: unknown) => {
        dropExpired(key, expires)
        throw unknown(
          new StripeChargeError({
            cause,
            code: 'stripe.outcome_unknown',
            stripe: { paymentIntent: pi.id, status: 'succeeded' },
          }),
          reservation ? (reservation.lease - Date.now()) / 1000 : retryAfterSeconds,
          challengeExpires,
          expires,
        )
      })
    if (!claimed)
      throw new CredentialReplayedError({ reason: 'Payment has already been processed' })
    await expireServed(key, expires)
  }

  /**
   * Gives a served record its expiry in the store's backend, so the store can reclaim it. Served
   * is final (nothing moves a record out of it), so writing it again can't undo a transition.
   */
  async function expireServed(key: ChargeKey, expires: number) {
    const ttlMs = expires - Date.now()
    if (!(ttlMs > 0)) return
    const options: Expiring.OwnExpiryOptions = { [Expiring.ownExpiry]: true, ttlMs }
    await store
      .put(key, { expires, type: 'mppx:stripe:served' }, options)
      .catch((error: unknown) => console.error('mppx: stripe charge record failed', error))
  }

  /**
   * With the default in-memory store, deletes a record left pending or reserved once it expires.
   * Other stores keep it until the key is written again or their own cleanup runs.
   */
  function dropExpired(key: ChargeKey, expires: number) {
    if (parameters.store) return
    const timer = setTimeout(
      () => {
        // A timer can't wait longer than about 24.8 days; wait again until the record expires.
        if (Date.now() <= expires) return dropExpired(key, expires)
        void store
          .update(key, (current) =>
            current && !isLive(current)
              ? { op: 'delete', result: undefined }
              : { op: 'noop', result: undefined },
          )
          .catch(() => {})
      },
      Math.min(Math.max(0, expires - Date.now()) + 1, maxTimerMs),
    )
    ;(timer as { unref?: () => void }).unref?.()
  }

  type Defaults = charge.DeriveDefaults<parameters>
  return Method.toServer<typeof Methods.charge, Defaults>(Methods.charge, {
    defaults: {
      amount,
      currency,
      decimals,
      description,
      externalId,
      livemode,
      metadata,
      networkId,
      paymentMethodTypes,
    } as unknown as Defaults,

    html:
      'publishableKey' in htmlConfig && htmlConfig.publishableKey && htmlConfig.createTokenUrl
        ? {
            config: htmlConfig,
            content: async () => (await import('./internal/html.gen.js')).html,
            formatAmount: (request: z.output<typeof Methods.charge.schema.request>) => {
              try {
                const formatter = new Intl.NumberFormat('en', {
                  style: 'currency',
                  currency: request.currency,
                  currencyDisplay: 'narrowSymbol',
                })
                const decimals = formatter.resolvedOptions().maximumFractionDigits ?? 2
                return formatter.format(Number(request.amount) / 10 ** decimals)
              } catch {
                return `${request.currency}${request.amount}`
              }
            },
            text: htmlText,
            theme: htmlTheme,
          }
        : undefined,

    async canOffer(context) {
      const minimum = minimumChargeAmountByCurrency[context.request.currency.toLowerCase()]
      if (minimum !== undefined && Amount.fromAtomic(context.request.amount).atomic < minimum)
        return false
      return (await canOffer?.(context)) ?? true
    },

    stableBinding: chargeBinding,

    async broadcast({ credential, envelope, request }) {
      const { challenge } = credential
      const { paymentIntentOptions: paymentIntentOptionsInput, ...methodRequest } = request
      const resolvedRequest = (() => {
        const parsed = Methods.charge.schema.request.safeParse(methodRequest)
        if (parsed.success) return parsed.data
        // broadcastCredential() passes the HMAC-bound challenge request, which is
        // already in canonical output form and should not be transformed again.
        return methodRequest as unknown as z.output<typeof Methods.charge.schema.request>
      })()

      Expires.assert(challenge.expires, challenge.id)

      const parsed = Methods.charge.schema.credential.payload.safeParse(credential.payload)
      if (!parsed.success) throw new Error('Invalid credential payload: missing or malformed spt')
      const { spt, externalId: credentialExternalId } = parsed.data as {
        spt: string
        externalId?: string
      }
      const requestExternalId = resolvedRequest.externalId
      if (requestExternalId !== undefined && credentialExternalId !== requestExternalId) {
        throw new InvalidChallengeError({
          id: challenge.id,
          reason: 'credential externalId does not match this route request',
        })
      }

      const userMetadata = resolvedRequest.methodDetails?.metadata as
        | Record<string, string>
        | undefined
      const settlement = validateConnectSettlement({
        amount: resolvedRequest.amount,
        settlement:
          typeof connect === 'function'
            ? await connect({ challenge, credential, envelope, request: resolvedRequest })
            : connect,
      })
      /** The PaymentIntent options, resolved only when a PaymentIntent is created. */
      const resolvePaymentIntentOptions = async (): Promise<ResolvedPaymentIntentOptions> => {
        const paymentIntentOptions = await PaymentIntent.resolve(paymentIntentOptionsInput, {
          challenge,
          credential,
          envelope,
          request: resolvedRequest,
        })
        const {
          customer,
          hooks,
          metadata: optionMetadata,
          receipt_email,
        } = paymentIntentOptions ?? {}
        return {
          ...(customer !== undefined && { customer }),
          ...(hooks !== undefined && { hooks }),
          metadata: {
            ...buildAnalytics({ challenge }),
            ...userMetadata,
            ...optionMetadata,
            // A retry must send the create's parameters unchanged for Stripe to replay its result,
            // so a recovered charge sends the SDK identifier its record holds, which is the one its
            // create was first sent with, even when the options now set another.
            ...(!owner && recordedSdk !== undefined && { mpp_sdk: recordedSdk }),
          },
          ...(receipt_email !== undefined && { receipt_email }),
        }
      }
      // The same Credential always sends the same idempotency key, so sending it again after an
      // unknown outcome gets Stripe's stored result for the first request instead of a new charge.
      const key = chargeKey(challenge.id, spt)
      const stripeAccount = settlement?.stripeAccount
      const {
        expires,
        paymentIntent: pendingIntent,
        reservation,
        sdk: recordedSdk,
        stripeAccount: recordedAccount,
      } = await reserve(key, recordExpiry(challenge.expires), stripeAccount)
      // This request's reservation, or none when recovering a charge an earlier request left pending.
      const owner = reservation?.owner
      /** The SDK identifier this request's create is sent with, once known. */
      let sentSdk = recordedSdk
      const pending = (error: StripeChargeError) =>
        unsettled(error, key, expires, challenge.expires, stripeAccount, sentSdk)
      /**
       * Reads a PaymentIntent's status again, on the Connect account it was created on (none for
       * the platform); a failed read leaves the outcome unknown.
       */
      const read = async (pi: { id: string; status: string }, account: string | undefined) =>
        (client
          ? retrieveWithClient({ client, id: pi.id, stripeAccount: account })
          : retrieveWithSecretKey({ id: pi.id, secretKey: secretKey!, stripeAccount: account })
        ).catch(async () => {
          throw await pending(statusError(pi))
        })

      // Stripe keeps idempotency keys per account: on another account, sending the charge again
      // would make a new charge instead of returning the first one's result. A pending charge
      // stays pending until its Credential is sent to the account it was first sent to.
      if (!owner && !pendingIntent && recordedAccount !== stripeAccount)
        throw await pending(new StripeChargeError({ code: 'stripe.outcome_unknown' }))
      // A pending charge whose PaymentIntent is known is read from Stripe directly, on the account
      // recorded with it rather than the one this request would charge.
      const pi: { id: string; replayed?: boolean | undefined; status: string } = pendingIntent
        ? {
            id: pendingIntent,
            replayed: true,
            status: await read({ id: pendingIntent, status: 'processing' }, recordedAccount),
          }
        : await (async () => {
            // A failure here sent nothing to Stripe; it is handled below like a refusal.
            const paymentIntentOptions = await resolvePaymentIntentOptions()
            const effectiveSdk = paymentIntentOptions.metadata.mpp_sdk
            // The options can set another `mpp_sdk`: the reservation records the one the create
            // is sent with, before it is sent, so a retry after an unknown outcome sends it too.
            if (owner) {
              if (effectiveSdk !== recordedSdk) await recordSdk(key, owner, effectiveSdk)
              sentSdk = effectiveSdk
            }
            return client
              ? createWithClient({
                  client,
                  challenge,
                  paymentIntentOptions,
                  request: resolvedRequest,
                  spt,
                  settlement,
                })
              : createWithSecretKey({
                  secretKey: secretKey!,
                  challenge,
                  paymentIntentOptions,
                  request: resolvedRequest,
                  spt,
                  settlement,
                })
          })().catch(async (error: unknown) => {
            // An error Stripe replayed answered an earlier request that this server did not leave
            // pending: the Credential is being used again.
            if (owner && error instanceof StripeChargeError && error.stripe.replayed) {
              await release(key, owner)
              throw new CredentialReplayedError({ reason: 'Payment has already been processed' })
            }
            if (error instanceof StripeChargeError && error.outcome === 'unknown')
              throw await pending(error)
            if (owner) {
              // Stripe did not charge for this request: its reservation is released.
              await release(key, owner)
              throw error
            }
            // Recovering: a refusal that settles the earlier request's charge (see `settles`)
            // releases the pending record and is the answer. Stripe keeps idempotency keys per
            // account, so only a refusal from the account the charge was first sent to settles it.
            if (recordedAccount === stripeAccount && settles(error)) {
              await release(key, undefined)
              throw error
            }
            // Any other answer (such as a 429) says nothing about the earlier request's charge,
            // which stays pending. A replayed Stripe 5xx keeps its answer.
            if (error instanceof InternalPaymentError) throw error
            throw await pending(
              new StripeChargeError({
                cause: error,
                code: 'stripe.outcome_unknown',
                stripe: error instanceof StripeChargeError ? error.stripe : {},
              }),
            )
          })

      // Stripe's stored result for an earlier request that this server did not leave pending:
      // the Credential is being used again.
      if (pi.replayed && owner) {
        await release(key, owner)
        throw new CredentialReplayedError({ reason: 'Payment has already been processed' })
      }
      // When recovering, a replayed status that may still change is read again from Stripe, since
      // a replay keeps returning the first response.
      const status =
        pi.replayed &&
        !pendingIntent &&
        pi.status !== 'succeeded' &&
        !notChargedStatuses.has(pi.status)
          ? await read(pi, stripeAccount)
          : pi.status
      if (status === 'requires_action') {
        await release(key, owner)
        throw new PaymentActionRequiredError({ reason: 'Stripe PaymentIntent requires action' })
      }
      if (status !== 'succeeded') {
        const error = statusError({ id: pi.id, status })
        if (error.outcome === 'unknown') throw await pending(error)
        await release(key, owner)
        throw error
      }
      await claim(key, expires, pi, reservation, challenge.expires)

      return {
        method: 'stripe',
        status: 'success',
        timestamp: new Date().toISOString(),
        reference: pi.id,
        ...(requestExternalId !== undefined ? { externalId: requestExternalId } : {}),
      } as const
    },
  })
}

/**
 * Binds a Credential to the Challenge fields that must match the route's current request: the
 * amount, currency and recipient every method binds, plus the Business Network (`networkId`) and
 * custom metadata the Challenge was issued with.
 *
 * @see https://paymentauth.org/draft-stripe-charge-00.html#name-challenge-binding
 */
function chargeBinding(request: z.output<typeof Methods.charge.schema.request>) {
  const { amount, currency, externalId, methodDetails, recipient } = request
  return {
    amount,
    currency,
    externalId,
    metadata: methodDetails?.metadata,
    networkId: methodDetails?.networkId,
    recipient,
  }
}

export declare namespace charge {
  type Defaults = LooseOmit<Method.RequestDefaults<typeof Methods.charge>, 'recipient'>

  /** Records a Stripe charge keeps in its `store`, one per Credential. */
  type StoreItemMap = {
    [key: `mppx:stripe:charge:${string}`]: ChargeRecord
  }

  /**
   * A Credential's charge: `reserved` by the request sending it to Stripe until its lease runs
   * out, `pending` once its outcome is unknown, and `served` once a success pays for a request.
   * Each keeps its own expiry.
   */
  type ChargeRecord =
    | {
        expires: number
        /** The pending charge's PaymentIntent, once Stripe returned one. */
        paymentIntent?: string | undefined
        /** The `mpp_sdk` metadata the charge was first sent with. */
        sdk?: string | undefined
        /** The Connect account the charge was first sent to, when not the platform's. */
        stripeAccount?: string | undefined
        type: 'mppx:stripe:pending'
      }
    | {
        expires: number
        type: 'mppx:stripe:served'
      }
    | {
        expires: number
        /** When the reservation stops standing for its request, in milliseconds since the epoch. */
        lease: number
        /** The request that reserved it. */
        owner: string
        /** The `mpp_sdk` metadata the charge is sent with. */
        sdk?: string | undefined
        /** The Connect account the charge is sent to, when not the platform's. */
        stripeAccount?: string | undefined
        type: 'mppx:stripe:reserved'
      }

  type Parameters = {
    /** Render payment page when Accept header is text/html (e.g. in browsers) */
    html?:
      | ({
          createTokenUrl: string
          elements?:
            | {
                options?: StripeElementsOptionsMode | undefined
                paymentOptions?: StripePaymentElementOptions | undefined
                createPaymentMethodOptions?: CreatePaymentMethodFromElements | undefined
              }
            | undefined
          publishableKey: string
        } & Html.Config)
      | undefined
    /** Optional metadata to include in SPT creation requests. */
    metadata?: Record<string, string> | undefined
    /** Optional server-side Stripe Connect settlement policy. Not included in MPP challenges. */
    connect?: ConnectSettlement | ResolveConnectSettlement | undefined
    /**
     * Atomic store recording each Credential's charge, keyed by its Challenge and a digest of its
     * shared payment token. Each charge is reserved before it is sent to Stripe, so a copy of the
     * Credential sent meanwhile is refused; if that write fails, the request gets a 500 and Stripe
     * is not called. A charge whose outcome is unknown (no response from Stripe, a Stripe 5xx, or
     * a PaymentIntent still `processing`) is recorded as pending and answered with a 500 and
     * `Retry-After`. The same Credential sent again gets Stripe's stored result for the first
     * request (same idempotency key) and, once the PaymentIntent succeeded, pays for that request
     * once. Share one store across instances so a retry can land on any of them. Records stop
     * counting a minute after the Challenge expires; a served record is written with that expiry,
     * a refused charge's record is deleted, and a pending record that is never retried stays in a
     * store other than the default one until your store reclaims it.
     *
     * @default an in-memory store for this method instance
     */
    store?: Store.AtomicStore | undefined
  } & Method.ComposableHooks<typeof Methods.charge> &
    Defaults &
    OneOf<
      | {
          /** Pre-configured Stripe SDK instance. Any object matching the duck-typed `StripeClient` shape works. */
          client: StripeClient
        }
      | {
          /** Stripe secret API key. */
          secretKey: string
        }
    >

  /**
   * Captures only configuration values that are known to exist at runtime.
   *
   * The returned handler requires any remaining request fields. In particular,
   * `decimals` remains required when it was not configured on `stripe.charge()`.
   */
  type DeriveDefaults<parameters extends Parameters> = ConfiguredDefaults<parameters, Defaults>

  type ResolvePaymentIntentOptionsContext = PaymentIntent.ResolveOptionsContext

  /**
   * Server-side Stripe Connect settlement parameters.
   *
   * @see https://docs.stripe.com/connect/destination-charges
   */
  type ConnectSettlement = {
    /** Connected account used as the Stripe account context for the request. */
    stripeAccount?: string | undefined
    /** Platform application fee amount in the smallest currency unit. */
    applicationFeeAmount?: number | undefined
    /** Connected account used as the business of record. */
    onBehalfOf?: string | undefined
    /** Destination transfer created from the PaymentIntent. */
    transferData?: { amount?: number | undefined; destination: string } | undefined
    /** Reconciliation token linking related charges and transfers. */
    transferGroup?: string | undefined
  }

  type ResolveConnectSettlement = (parameters: {
    challenge: Challenge.Challenge<
      z.output<typeof Methods.charge.schema.request>,
      'charge',
      'stripe'
    >
    credential: Credential.Credential<
      z.output<typeof Methods.charge.schema.credential.payload>,
      Challenge.Challenge<z.output<typeof Methods.charge.schema.request>, 'charge', 'stripe'>
    >
    envelope?:
      | Method.VerifiedChallengeEnvelope<
          z.output<typeof Methods.charge.schema.request>,
          z.output<typeof Methods.charge.schema.credential.payload>,
          'charge',
          'stripe'
        >
      | undefined
    request: z.output<typeof Methods.charge.schema.request>
  }) => MaybePromise<ConnectSettlement | undefined>
}

type ResolvedPaymentIntentOptions = PaymentIntent.Options & {
  metadata: Record<string, string>
}

/** Creates a PaymentIntent using the Stripe SDK client. */
async function createWithClient(parameters: {
  client: StripeClient
  challenge: { id: string }
  paymentIntentOptions: ResolvedPaymentIntentOptions
  request: { amount: unknown; currency: unknown }
  settlement: charge.ConnectSettlement | undefined
  spt: string
}): Promise<{ id: string; status: string; replayed: boolean }> {
  const { client, challenge, paymentIntentOptions, request, settlement, spt } = parameters
  const { customer, hooks, metadata, receipt_email } = paymentIntentOptions
  try {
    const paymentIntentParams = {
      amount: Amount.toNumber(Amount.fromAtomic(request.amount as string)),
      automatic_payment_methods: { allow_redirects: 'never', enabled: true },
      confirm: true,
      currency: request.currency as string,
      ...(customer !== undefined && { customer }),
      ...(hooks !== undefined && { hooks }),
      metadata,
      ...(receipt_email !== undefined && { receipt_email }),
      ...(settlement?.applicationFeeAmount !== undefined && {
        application_fee_amount: settlement.applicationFeeAmount,
      }),
      ...(settlement?.onBehalfOf !== undefined && { on_behalf_of: settlement.onBehalfOf }),
      ...(settlement?.transferData !== undefined && {
        transfer_data: {
          destination: settlement.transferData.destination,
          ...(settlement.transferData.amount !== undefined && {
            amount: settlement.transferData.amount,
          }),
        },
      }),
      ...(settlement?.transferGroup !== undefined && { transfer_group: settlement.transferGroup }),
      // `shared_payment_granted_token` is not yet in the Stripe SDK types (SPTs are in private preview).
      shared_payment_granted_token: spt,
    }
    const requestOptions = {
      apiVersion: stripePreviewVersion,
      idempotencyKey: `mpp_${challenge.id}_${spt}`,
      ...(settlement?.stripeAccount !== undefined && { stripeAccount: settlement.stripeAccount }),
    }
    const result = await client.paymentIntents.create(paymentIntentParams as any, requestOptions)
    // https://docs.stripe.com/error-low-level#idempotency
    const replayed = result.lastResponse?.headers?.['idempotent-replayed'] === 'true'
    return { id: result.id, status: result.status, replayed }
  } catch (error) {
    const fields = sdkErrorFields(error)
    // The first request may still complete. A different Challenge would use a different key.
    if (
      fields.statusCode === 409 ||
      fields.code === 'idempotency_key_in_use' ||
      fields.type === 'idempotency_error' ||
      (error &&
        typeof error === 'object' &&
        'type' in error &&
        error.type === 'StripeIdempotencyError')
    )
      throw new CredentialReplayedError({ reason: 'Payment is already being processed' })
    const replayed =
      (error as { headers?: Record<string, string> } | null)?.headers?.['idempotent-replayed'] ===
      'true'
    if (replayed && fields.statusCode !== undefined && fields.statusCode >= 500)
      throw replayedUnknown(fields, error)
    throw chargeError({ ...fields, ...(replayed && { replayed }) }, error)
  }
}

/** Creates a PaymentIntent using a raw secret key and fetch. */
async function createWithSecretKey(parameters: {
  secretKey: string
  challenge: { id: string }
  paymentIntentOptions: ResolvedPaymentIntentOptions
  request: { amount: unknown; currency: unknown }
  settlement: charge.ConnectSettlement | undefined
  spt: string
}): Promise<{ id: string; status: string; replayed: boolean }> {
  const { secretKey, challenge, paymentIntentOptions, request, settlement, spt } = parameters
  const { customer, hooks, metadata, receipt_email } = paymentIntentOptions

  const body = new URLSearchParams({
    amount: request.amount as string,
    'automatic_payment_methods[allow_redirects]': 'never',
    'automatic_payment_methods[enabled]': 'true',
    confirm: 'true',
    currency: request.currency as string,
    ...(customer !== undefined && { customer }),
    ...(receipt_email !== undefined && { receipt_email }),
    shared_payment_granted_token: spt,
  })
  for (const [key, value] of Object.entries(metadata)) {
    body.set(`metadata[${key}]`, value)
  }
  if (hooks !== undefined) body.set('hooks[inputs][tax][calculation]', hooks.inputs.tax.calculation)
  if (settlement?.applicationFeeAmount !== undefined)
    body.set('application_fee_amount', String(settlement.applicationFeeAmount))
  if (settlement?.onBehalfOf !== undefined) body.set('on_behalf_of', settlement.onBehalfOf)
  if (settlement?.transferData !== undefined) {
    body.set('transfer_data[destination]', settlement.transferData.destination)
    if (settlement.transferData.amount !== undefined)
      body.set('transfer_data[amount]', String(settlement.transferData.amount))
  }
  if (settlement?.transferGroup !== undefined) body.set('transfer_group', settlement.transferGroup)

  const headers = {
    Authorization: `Basic ${btoa(`${secretKey}:`)}`,
    'Content-Type': 'application/x-www-form-urlencoded',
    'Idempotency-Key': `mpp_${challenge.id}_${spt}`,
    'Stripe-Version': stripePreviewVersion,
    ...(settlement?.stripeAccount !== undefined && { 'Stripe-Account': settlement.stripeAccount }),
  }

  const response = await fetch('https://api.stripe.com/v1/payment_intents', {
    method: 'POST',
    headers,
    body,
  }).catch((error: unknown) => {
    // No response: Stripe may have created and confirmed the PaymentIntent.
    throw chargeError({}, error)
  })

  if (!response.ok) {
    // Stripe stored a 5xx for this idempotency key: the first request's outcome stays unknown, and
    // sending it again replays the same 5xx, so it is answered without `Retry-After`.
    if (response.status >= 500 && response.headers.get('idempotent-replayed') === 'true') {
      void response.body?.cancel().catch(() => {})
      throw replayedUnknown({
        statusCode: response.status,
        ...(response.headers.get('request-id') && {
          requestId: response.headers.get('request-id')!,
        }),
      })
    }
    if (response.status === 409) {
      // Release the connection without waiting for an unused error body.
      void response.body?.cancel().catch(() => {})
      // The first request is still in flight.
      throw new CredentialReplayedError({ reason: 'Payment is already being processed' })
    }
    // A replayed error is the first request's final answer.
    const replayed = response.headers.get('idempotent-replayed') === 'true'
    const body = await response.text().catch(() => '')
    const error = (() => {
      try {
        return (JSON.parse(body) as { error?: StripeApiError })?.error
      } catch {
        return undefined
      }
    })()
    if (error?.type === 'idempotency_error' || error?.code === 'idempotency_key_in_use')
      throw new CredentialReplayedError({ reason: 'Payment is already being processed' })
    const requestId = response.headers.get('request-id')
    // Without a readable error, nothing shows the request was refused.
    if (!error || typeof error !== 'object')
      throw new StripeChargeError({
        code: 'stripe.outcome_unknown',
        stripe: {
          statusCode: response.status,
          ...(requestId && { requestId }),
          ...(replayed && { replayed }),
        },
      })
    throw chargeError(
      {
        ...apiErrorFields(error),
        statusCode: response.status,
        ...(response.headers.get('request-id') && {
          requestId: response.headers.get('request-id')!,
        }),
        ...(replayed && { replayed }),
      },
      error,
    )
  }
  // https://docs.stripe.com/error-low-level#idempotency
  const replayed = response.headers.get('idempotent-replayed') === 'true'
  const result = (await response.json()) as { id: string; status: string }
  return { ...result, replayed }
}

/**
 * PaymentIntent statuses that hold no charge. Any other status that isn't `succeeded`
 * (`processing`, `requires_capture`, or one this code doesn't know) may still charge.
 */
const notChargedStatuses = new Set(['canceled', 'requires_confirmation', 'requires_payment_method'])

/** Stripe API error object, as in a REST error body. */
type StripeApiError = {
  code?: unknown
  decline_code?: unknown
  param?: unknown
  payment_intent?: { id?: unknown; status?: unknown } | null
  type?: unknown
}

const string = (value: unknown) => (typeof value === 'string' && value ? value : undefined)

/** Stripe's fields from a REST error body's `error` object. */
function apiErrorFields(error: StripeApiError | undefined): StripeChargeError.Stripe {
  if (!error || typeof error !== 'object') return {}
  const fields: StripeChargeError.Stripe = {
    type: string(error.type),
    code: string(error.code),
    declineCode: string(error.decline_code),
    param: string(error.param),
    paymentIntent: string(error.payment_intent?.id),
    status: string(error.payment_intent?.status),
  }
  return Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as StripeChargeError.Stripe
}

/**
 * Stripe's fields from an error the Stripe SDK threw. A `StripeConnectionError` or any error
 * without an HTTP status got no answer from Stripe, so it carries no `statusCode`.
 */
function sdkErrorFields(error: unknown): StripeChargeError.Stripe {
  if (!error || typeof error !== 'object') return {}
  const value = error as Record<string, unknown>
  // The SDK copies the body's fields onto the error and keeps the body as `raw`; either can lack one.
  const raw = {
    ...value,
    ...(value.raw && typeof value.raw === 'object' ? value.raw : {}),
  } as StripeApiError
  const statusCode = typeof value.statusCode === 'number' ? value.statusCode : undefined
  return {
    ...apiErrorFields({ ...raw, type: value.rawType ?? raw.type }),
    ...(statusCode !== undefined && { statusCode }),
    ...(string(value.requestId) && { requestId: string(value.requestId) }),
  }
}

/**
 * Classifies a failed PaymentIntent request. Only a 4xx is a definitive refusal, and only when any
 * PaymentIntent it carries holds no charge; without an HTTP status, with any other status (a 5xx,
 * or a value an SDK error should not carry), or with a PaymentIntent that may still charge (such
 * as `processing`), the request may have charged (`stripe.outcome_unknown`).
 *
 * @see https://docs.stripe.com/error-low-level
 */
function chargeError(stripe: StripeChargeError.Stripe, cause: unknown): StripeChargeError {
  const { code, param, status, statusCode, type } = stripe
  const refused =
    statusCode !== undefined &&
    statusCode >= 400 &&
    statusCode < 500 &&
    type !== 'api_error' &&
    (status === undefined || notChargedStatuses.has(status))
  const reason: StripeChargeError.Code = (() => {
    if (!refused) return 'stripe.outcome_unknown'
    if (code === 'amount_too_small') return 'stripe.amount_too_small'
    if (type === 'card_error') return 'stripe.card_declined'
    if (param?.includes('shared_payment_granted_token')) return 'stripe.token_rejected'
    return 'stripe.request_rejected'
  })()
  return new StripeChargeError({ cause, code: reason, stripe })
}

/**
 * Whether a refusal answering a resent Credential also settles the earlier request's charge as not
 * made: Stripe replayed the earlier request's refusal, or ran this request (a 400 or 402), which it
 * would not do had the earlier request run with the same idempotency key. Other refusals (such as
 * a 429, or a 401 or 403 for the server's own keys) say nothing about the earlier request.
 *
 * @see https://docs.stripe.com/api/idempotent_requests
 */
function settles(error: unknown): error is StripeChargeError {
  if (!(error instanceof StripeChargeError) || error.outcome !== 'not_charged') return false
  const { replayed, statusCode } = error.stripe
  return replayed === true || statusCode === 400 || statusCode === 402
}

/** Seconds a client waits before sending a Credential with an unknown outcome again. */
const retryAfterSeconds = 2

/**
 * How long a reservation stands for its request while it waits on Stripe, longer than the Stripe
 * SDK's 80-second request timeout. Past it, the reservation counts as pending.
 */
const leaseMs = 90_000

/** Store key of one Credential's charge: its Challenge and a digest of its shared payment token. */
function chargeKey(challengeId: string, spt: string) {
  return `mppx:stripe:charge:${Hash.sha256(Hex.fromString(`${challengeId}:${spt}`))}` as const
}
type ChargeKey = ReturnType<typeof chargeKey>

/** A reserved charge: when its record expires, and the pending charge's PaymentIntent or this request's reservation. */
type Reserved = {
  expires: number
  paymentIntent?: string | undefined
  /** The `mpp_sdk` metadata the charge was first sent with, when recorded. */
  sdk?: string | undefined
  stripeAccount?: string | undefined
  reservation?: { lease: number; owner: string } | undefined
}

/**
 * When a charge record expires: a minute after the Challenge does, but no later than 24 hours
 * after the first request, as long as Stripe keeps an idempotency key's result.
 */
function recordExpiry(challengeExpires: string | undefined) {
  const expires = challengeExpires ? Date.parse(challengeExpires) : Number.NaN
  const idempotencyWindow = Date.now() + 24 * 60 * 60 * 1000
  return Number.isFinite(expires)
    ? Math.min(expires + 60_000, idempotencyWindow)
    : idempotencyWindow
}

/** The longest delay `setTimeout` keeps: 2^31 - 1 milliseconds. */
const maxTimerMs = 2_147_483_647

/**
 * The SDK identifier a charge record holds, when it is a string: a record written by another
 * build may hold none or a malformed one, and the charge is then sent with this build's.
 */
function sdkOf(record: charge.ChargeRecord): string | undefined {
  return 'sdk' in record && typeof record.sdk === 'string' ? record.sdk : undefined
}

/** Whether a value is a charge record that hasn't expired. */
function isLive(value: unknown): value is charge.ChargeRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'expires' in value &&
    typeof value.expires === 'number' &&
    value.expires > Date.now() &&
    'type' in value &&
    (value.type === 'mppx:stripe:pending' ||
      value.type === 'mppx:stripe:served' ||
      (value.type === 'mppx:stripe:reserved' &&
        'lease' in value &&
        typeof value.lease === 'number' &&
        'owner' in value &&
        typeof value.owner === 'string'))
  )
}

/**
 * The internal error for a charge whose outcome is unknown, with `Retry-After` when a retry after
 * that many seconds can still land before the Challenge expires and, when given, before the
 * charge's record does.
 */
function unknown(
  error: StripeChargeError,
  retryAfter: number | undefined,
  challengeExpires: string | undefined,
  recordExpires?: number | undefined,
) {
  const challengeDeadline = challengeExpires ? Date.parse(challengeExpires) : Number.NaN
  const deadline = Math.min(
    Number.isFinite(challengeDeadline) ? challengeDeadline : Number.POSITIVE_INFINITY,
    recordExpires ?? Number.POSITIVE_INFINITY,
  )
  const fits =
    retryAfter !== undefined && Date.now() + Math.max(Math.ceil(retryAfter), 0) * 1000 < deadline
  return new InternalPaymentError({ cause: error, ...(fits ? { retryAfter } : {}) })
}

/** The error for a PaymentIntent that did not succeed: unknown while it may still charge. */
function statusError(pi: { id: string; status: string }) {
  return new StripeChargeError({
    code: notChargedStatuses.has(pi.status) ? 'stripe.payment_failed' : 'stripe.outcome_unknown',
    stripe: { paymentIntent: pi.id, status: pi.status },
  })
}

/**
 * The error for a Stripe 5xx replayed for an idempotency key: the outcome is unknown, and sending
 * the Credential again replays the same 5xx, so it carries no `Retry-After`. Reconcile with
 * `stripe.requestId`.
 */
function replayedUnknown(stripe: StripeChargeError.Stripe, cause?: unknown) {
  return new InternalPaymentError({
    cause: new StripeChargeError({ cause, code: 'stripe.outcome_unknown', stripe }),
  })
}

/** Reads a PaymentIntent's current status with the Stripe SDK client, when it can retrieve. */
async function retrieveWithClient(parameters: {
  client: StripeClient
  id: string
  stripeAccount: string | undefined
}): Promise<string> {
  const { client, id, stripeAccount } = parameters
  const retrieve = client.paymentIntents.retrieve
  if (!retrieve) throw new Error('Stripe client cannot retrieve PaymentIntents')
  const result = await retrieve.call(client.paymentIntents, id, undefined, {
    apiVersion: stripePreviewVersion,
    ...(stripeAccount !== undefined && { stripeAccount }),
  })
  return result.status
}

/** Reads a PaymentIntent's current status with a raw secret key. */
async function retrieveWithSecretKey(parameters: {
  id: string
  secretKey: string
  stripeAccount: string | undefined
}): Promise<string> {
  const { id, secretKey, stripeAccount } = parameters
  const response = await fetch(
    `https://api.stripe.com/v1/payment_intents/${encodeURIComponent(id)}`,
    {
      headers: {
        Authorization: `Basic ${btoa(`${secretKey}:`)}`,
        'Stripe-Version': stripePreviewVersion,
        ...(stripeAccount !== undefined && { 'Stripe-Account': stripeAccount }),
      },
    },
  )
  if (!response.ok) throw new Error(`Stripe PaymentIntent retrieve failed: ${response.status}`)
  return ((await response.json()) as { status: string }).status
}

function validateConnectSettlement(parameters: {
  amount: unknown
  settlement: charge.ConnectSettlement | undefined
}): charge.ConnectSettlement | undefined {
  const { amount, settlement } = parameters
  if (settlement === undefined) return undefined

  const paymentAmount = (() => {
    try {
      return Amount.toNumber(Amount.fromAtomic(amount as string))
    } catch {
      throw new VerificationFailedError({ reason: 'Stripe amount must be a non-negative integer.' })
    }
  })()

  validateAccountId(settlement.stripeAccount, 'stripeAccount')
  validateAccountId(settlement.onBehalfOf, 'onBehalfOf')
  validateAmount(settlement.applicationFeeAmount, paymentAmount, 'applicationFeeAmount')

  if (settlement.transferData !== undefined) {
    validateRequiredAccountId(settlement.transferData.destination, 'transferData.destination')
    validateAmount(settlement.transferData.amount, paymentAmount, 'transferData.amount')
  }

  return settlement
}

function validateAccountId(value: string | undefined, name: string) {
  if (value !== undefined && value.length === 0)
    throw new VerificationFailedError({ reason: `Stripe Connect ${name} must be non-empty.` })
}

function validateRequiredAccountId(value: string | undefined, name: string) {
  if (value === undefined || value.length === 0)
    throw new VerificationFailedError({ reason: `Stripe Connect ${name} must be non-empty.` })
}

function validateAmount(value: number | undefined, paymentAmount: number, name: string) {
  if (value === undefined) return
  if (!Number.isSafeInteger(value) || value < 0)
    throw new VerificationFailedError({
      reason: `Stripe Connect ${name} must be a non-negative integer.`,
    })
  if (value > paymentAmount)
    throw new VerificationFailedError({
      reason: `Stripe Connect ${name} must be less than or equal to the PaymentIntent amount.`,
    })
}
