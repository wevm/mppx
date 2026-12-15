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
import type * as Html from '../../internal/html/config.ts'
import type { ConfiguredDefaults, LooseOmit, MaybePromise, OneOf } from '../../internal/types.js'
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
  const {
    amount,
    canOffer,
    onPaymentSuccess,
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
   * Answers a charge that may have succeeded with an `InternalPaymentError` caused by it, and
   * records the Challenge so the same Credential sent again after `Retry-After` can take Stripe's
   * replayed result once (see `takePending`). Other errors pass through.
   */
  async function unsettled(
    error: unknown,
    challenge: { id: string; expires?: string | undefined },
  ) {
    if (!(error instanceof StripeChargeError) || error.outcome !== 'unknown') return error
    const ttlMs = Math.max(
      (challenge.expires ? Date.parse(challenge.expires) : Number.NaN) - Date.now(),
      0,
    )
    await store
      .put(
        pendingKey(challenge.id),
        { type: 'mppx:stripe:pending' },
        { ttlMs: Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs + 60_000 : pendingTtlMs },
      )
      .catch(() => {})
    return new InternalPaymentError({ cause: error, retryAfter: retryAfterSeconds })
  }

  /** Takes the record of an unknown outcome for a Challenge, once. */
  function takePending(challengeId: string) {
    return store
      .update(pendingKey(challengeId), (current) =>
        current ? { op: 'delete', result: true } : { op: 'noop', result: false },
      )
      .catch(() => false)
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
      if (minimum !== undefined && BigInt(context.request.amount) < minimum) return false
      return (await canOffer?.(context)) ?? true
    },

    onPaymentSuccess,

    stableBinding: chargeBinding,

    async verify({ credential, envelope, request }) {
      const { challenge } = credential
      const { paymentIntentOptions: paymentIntentOptionsInput, ...methodRequest } = request
      const resolvedRequest = (() => {
        const parsed = Methods.charge.schema.request.safeParse(methodRequest)
        if (parsed.success) return parsed.data
        // verifyCredential() passes the HMAC-bound challenge request, which is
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
      const resolvedPaymentIntentOptions: ResolvedPaymentIntentOptions = {
        ...(customer !== undefined && { customer }),
        ...(hooks !== undefined && { hooks }),
        metadata: {
          ...buildAnalytics({ challenge }),
          ...userMetadata,
          ...optionMetadata,
        },
        ...(receipt_email !== undefined && { receipt_email }),
      }
      // The same Credential always sends the same idempotency key, so sending it again after an
      // unknown outcome gets Stripe's stored result for the first request instead of a new charge.
      const pi = await (
        client
          ? createWithClient({
              client,
              challenge,
              paymentIntentOptions: resolvedPaymentIntentOptions,
              request: resolvedRequest,
              spt,
              settlement,
            })
          : createWithSecretKey({
              secretKey: secretKey!,
              challenge,
              paymentIntentOptions: resolvedPaymentIntentOptions,
              request: resolvedRequest,
              spt,
              settlement,
            })
      ).catch(async (error: unknown) => {
        throw await unsettled(error, challenge)
      })

      if (pi.replayed) {
        // Stripe's stored result for a Credential this server answered with an unknown outcome:
        // a success pays for this request once, and a PaymentIntent still pending stays unknown.
        // Any other replay is a Credential used again.
        if (pendingStatuses.has(pi.status) && (await store.get(pendingKey(challenge.id))))
          throw await unsettled(statusError(pi), challenge)
        if (pi.status !== 'succeeded' || !(await takePending(challenge.id)))
          throw new CredentialReplayedError({ reason: 'Payment has already been processed' })
      }

      if (pi.status === 'requires_action') {
        throw new PaymentActionRequiredError({ reason: 'Stripe PaymentIntent requires action' })
      }
      if (pi.status !== 'succeeded') throw await unsettled(statusError(pi), challenge)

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
  const { amount, currency, methodDetails, recipient } = request
  return {
    amount,
    currency,
    metadata: methodDetails?.metadata,
    networkId: methodDetails?.networkId,
    recipient,
  }
}

export declare namespace charge {
  type Defaults = LooseOmit<Method.RequestDefaults<typeof Methods.charge>, 'recipient'>

  /** Records a Stripe charge keeps in its `store`. */
  type StoreItemMap = {
    [key: `mppx:stripe:pending:${string}`]: { type: 'mppx:stripe:pending' }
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
     * Atomic store that records charges answered with an unknown outcome (no response from
     * Stripe, a Stripe 5xx, or a PaymentIntent still `processing`). Those are answered with a 500
     * and `Retry-After`, and the same Credential sent again gets Stripe's stored result for the
     * first request (same idempotency key): a success pays for that request once, instead of being
     * rejected as a replay. Share one store across instances so a retry can land on any of them.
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
      amount: Number(request.amount),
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
    // The first request may still complete. A different Challenge would use a different key.
    if (
      error &&
      typeof error === 'object' &&
      (('statusCode' in error && error.statusCode === 409) ||
        ('code' in error && error.code === 'idempotency_key_in_use') ||
        ('type' in error && error.type === 'StripeIdempotencyError'))
    )
      throw new CredentialReplayedError({ reason: 'Payment is already being processed' })
    const fields = sdkErrorFields(error)
    const replayed =
      (error as { headers?: Record<string, string> } | null)?.headers?.['idempotent-replayed'] ===
      'true'
    if (replayed && fields.statusCode !== undefined && fields.statusCode >= 500)
      throw replayedUnknown(fields, error)
    throw chargeError(fields, error)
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
    if (response.status === 409 || response.headers.get('idempotent-replayed') === 'true') {
      // Release the connection without waiting for an unused error body.
      void response.body?.cancel().catch(() => {})
      // A 409 means the first request is still in flight; a replayed error is its final answer.
      throw new CredentialReplayedError({
        reason:
          response.status === 409
            ? 'Payment is already being processed'
            : 'Payment has already been processed',
      })
    }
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
    throw chargeError(
      {
        ...apiErrorFields(error),
        statusCode: response.status,
        ...(response.headers.get('request-id') && {
          requestId: response.headers.get('request-id')!,
        }),
      },
      error,
    )
  }
  // https://docs.stripe.com/error-low-level#idempotency
  const replayed = response.headers.get('idempotent-replayed') === 'true'
  const result = (await response.json()) as { id: string; status: string }
  return { ...result, replayed }
}

/** PaymentIntent statuses that may still end in a charge. */
const pendingStatuses = new Set(['processing', 'requires_capture'])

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
  const raw = (value.raw && typeof value.raw === 'object' ? value.raw : value) as StripeApiError
  const statusCode = typeof value.statusCode === 'number' ? value.statusCode : undefined
  return {
    ...apiErrorFields({ ...raw, type: value.rawType ?? raw.type }),
    ...(statusCode !== undefined && { statusCode }),
    ...(string(value.requestId) && { requestId: string(value.requestId) }),
  }
}

/**
 * Classifies a failed PaymentIntent request. Without an HTTP status, or with a Stripe 5xx, the
 * request may have charged (`stripe.outcome_unknown`). Any 4xx is a definitive refusal.
 *
 * @see https://docs.stripe.com/error-low-level
 */
function chargeError(stripe: StripeChargeError.Stripe, cause: unknown): StripeChargeError {
  const { code, param, statusCode, type } = stripe
  const reason: StripeChargeError.Code = (() => {
    if (statusCode === undefined || statusCode >= 500 || type === 'api_error')
      return 'stripe.outcome_unknown'
    if (code === 'amount_too_small') return 'stripe.amount_too_small'
    if (type === 'card_error') return 'stripe.card_declined'
    if (param?.includes('shared_payment_granted_token')) return 'stripe.token_rejected'
    return 'stripe.request_rejected'
  })()
  return new StripeChargeError({ cause, code: reason, stripe })
}

/** Seconds a client waits before sending a Credential with an unknown outcome again. */
const retryAfterSeconds = 2

/** How long an unknown outcome is kept for a Challenge without an expiry: Stripe keeps idempotent results 24 hours. */
const pendingTtlMs = 24 * 60 * 60 * 1000

/** Store key recording that a Challenge's charge was answered with an unknown outcome. */
function pendingKey(challengeId: string) {
  return `mppx:stripe:pending:${challengeId}` as const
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

/** The error for a PaymentIntent that did not succeed: unknown while it may still charge. */
function statusError(pi: { id: string; status: string }) {
  return new StripeChargeError({
    code: pendingStatuses.has(pi.status) ? 'stripe.outcome_unknown' : 'stripe.payment_failed',
    stripe: { paymentIntent: pi.id, status: pi.status },
  })
}

function validateConnectSettlement(parameters: {
  amount: unknown
  settlement: charge.ConnectSettlement | undefined
}): charge.ConnectSettlement | undefined {
  const { amount, settlement } = parameters
  if (settlement === undefined) return undefined

  const paymentAmount = Number(amount)
  if (!Number.isSafeInteger(paymentAmount) || paymentAmount < 0)
    throw new VerificationFailedError({ reason: 'Stripe amount must be a non-negative integer.' })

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
