import type * as Challenge from './Challenge.js'

/** Default hint messages for payment errors. */
export const Hints = {
  paymentRequired:
    'Use a supported wallet to pay for this resource using one of the supported payment methods returned in the WWW-Authenticate header. See https://mpp.dev/tools/wallet.md',
  malformedCredential:
    'Use a supported wallet to construct valid credentials for one of the supported payment methods returned in the WWW-Authenticate header. See https://mpp.dev/tools/wallet.md',
  methodUnsupported:
    'Use a supported wallet to pay for this resource using one of the supported payment methods returned in the WWW-Authenticate header. See https://mpp.dev/tools/wallet.md',
} as const

/** Appends where to get funds to an error message. */
function withFundingUrl(message: string, fundingUrl: string | undefined) {
  return fundingUrl ? `${message} Add funds at ${fundingUrl}` : message
}

/**
 * Base class for errors mppx throws with a stable, machine-readable `code`.
 *
 * Match on `code`, with {@link find} or {@link code}, and never on `message`: messages are
 * for people and may change in any release. Codes are lowercase snake case, namespaced with `.`:
 * core payment problems take their RFC 9457 problem type (`verification_failed`,
 * `session.insufficient_balance`), and errors specific to a payment method start with the
 * method's name (`tempo.simulation_failed`, `stripe.card_declined`).
 */
export abstract class MppxError extends Error {
  /** Stable, machine-readable error code. */
  // An abstract accessor, not a field: transforms that emit uninitialized fields as assignments
  // would otherwise set `code` to `undefined` on every instance.
  abstract get code(): string
}

/** Prefix of the problem type URIs of the core payment problems. */
const problemTypePrefix = 'https://paymentauth.org/problems/'

/**
 * Derives a payment problem's code from its type URI: `.../problems/session/channel-not-found`
 * becomes `session.channel_not_found`. A type outside the core problems uses its last path
 * segment (`https://example.com/problems/quota-exceeded` becomes `quota_exceeded`).
 */
function codeFromType(type: string) {
  const slug = type.startsWith(problemTypePrefix)
    ? type.slice(problemTypePrefix.length)
    : type.slice(type.lastIndexOf('/') + 1)
  return slug.replace(/\//g, '.').replace(/-/g, '_')
}

/**
 * Returns the first error in `error`'s `cause` chain, starting with `error` itself, that is an
 * instance of `type`.
 *
 * @example
 * ```ts
 * const failure = Errors.find(error, Errors.VerificationFailedError)
 * if (failure) log({ code: failure.code })
 * ```
 */
export function find<type extends abstract new (...args: any) => Error>(
  error: unknown,
  type: type,
): InstanceType<type> | undefined {
  for (let current = error, depth = 0; current && depth < 16; depth++) {
    if (current instanceof type) return current as InstanceType<type>
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

/**
 * Returns the `code` of the first {@link MppxError} in `error`'s `cause` chain, starting with
 * `error` itself, or `undefined` when the chain holds none.
 *
 * @example
 * ```ts
 * if (Errors.code(error) === 'credential_replayed') return reconcile(credential)
 * ```
 */
export function code(error: unknown): string | undefined {
  return find(error, MppxError)?.code
}

/**
 * Base class for all payment-related errors.
 *
 * Servers answer with its RFC 9457 Problem Details (`toProblemDetails`), which carry its `code`.
 */
export abstract class PaymentError extends MppxError {
  /**
   * Stable, machine-readable code, derived from the problem type unless a subclass narrows it:
   * `verification_failed`, `session.insufficient_balance`. Sent as the Problem Details `code`
   * extension member.
   */
  declare readonly code: string

  /** The code this problem reports unless an instance sets its own: derived from `type`. */
  protected defaultCode(): string {
    return codeFromType(this.type)
  }

  /** Safe method-specific context for diagnostics and relay responses. */
  readonly details: Readonly<Record<string, unknown>> | undefined

  /** RFC 9457 Problem Details type URI. */
  abstract readonly type: string

  /** Human-readable summary for RFC 9457 Problem Details. */
  abstract readonly title: string

  /** HTTP status code. */
  readonly status: number = 402

  /** Actionable hint for resolving the error (RFC 9457 extension member). */
  readonly hint: string | undefined

  /**
   * Page where the payer can get the funds this payment needs, such as the MACH onramp
   * (RFC 9457 extension member).
   */
  readonly fundingUrl: string | undefined

  /**
   * Seconds after which the client may retry, sent as the HTTP `Retry-After` header on the
   * response that carries this error. `undefined` sends no header.
   */
  readonly retryAfter: number | undefined

  protected constructor(message: string, options: PaymentError.Options = {}) {
    super(message)
    this.details = options.details
    this.fundingUrl = options.fundingUrl
    // `Retry-After` takes whole, non-negative seconds (RFC 9110).
    this.retryAfter =
      options.retryAfter !== undefined && Number.isFinite(options.retryAfter)
        ? Math.max(0, Math.ceil(options.retryAfter))
        : undefined
    // Defined manually (non-enumerable, like native `cause`) so consumers on pre-ES2022 libs still typecheck.
    if (options.cause !== undefined)
      Object.defineProperty(this, 'cause', {
        configurable: true,
        value: options.cause,
        writable: true,
      })
  }

  /** Converts the error to RFC 9457 Problem Details format. */
  toProblemDetails(challengeId?: string): PaymentError.ProblemDetails {
    return {
      type: this.type,
      title: this.title,
      status: this.status,
      code: this.code,
      detail: this.message,
      ...(this.details && Object.keys(this.details).length > 0 && { details: this.details }),
      ...(this.hint && { hint: this.hint }),
      ...(this.fundingUrl && { fundingUrl: this.fundingUrl }),
      ...(challengeId && { challengeId }),
    }
  }
}

// `code` is an accessor on the prototype, so it can derive from `type`, which subclasses set
// after the base constructor runs. Assigning it, as a subclass field, a caller or a
// prototype-preserving copy does, gives the instance its own value instead of throwing.
Object.defineProperty(PaymentError.prototype, 'code', {
  configurable: true,
  enumerable: false,
  get(this: PaymentError) {
    return (this as unknown as { defaultCode(): string }).defaultCode()
  },
  set(this: PaymentError, value: string) {
    Object.defineProperty(this, 'code', {
      configurable: true,
      enumerable: true,
      value,
      writable: true,
    })
  },
})

export declare namespace PaymentError {
  type Options = {
    /** Underlying error. Never serialized into Problem Details. */
    cause?: unknown
    details?: Record<string, unknown> | undefined
    /** Page where the payer can get the funds this payment needs. */
    fundingUrl?: string | undefined
    /** Seconds after which the client may retry, sent as the HTTP `Retry-After` header. */
    retryAfter?: number | undefined
  }

  type ProblemDetails = {
    /** RFC 9457 Problem Details type URI. */
    type: string
    /** Human-readable summary. */
    title: string
    /** HTTP status code. */
    status: number
    /**
     * Stable, machine-readable error code (extension member), such as `verification_failed`.
     * Optional when reading a response, since servers before mppx added it omit it.
     */
    code?: string
    /** Human-readable explanation. */
    detail: string
    /** Safe method-specific diagnostic context. */
    details?: Readonly<Record<string, unknown>>
    /** Actionable hint for resolving the error (RFC 9457 extension member). */
    hint?: string
    /** Page where the payer can get the funds this payment needs (RFC 9457 extension member). */
    fundingUrl?: string
    /** Associated challenge ID, if applicable. */
    challengeId?: string
  }
}

/**
 * Credential is malformed (invalid base64url, bad JSON structure).
 */
export class MalformedCredentialError extends PaymentError {
  override readonly name = 'MalformedCredentialError'
  readonly title = 'Malformed Credential'
  override readonly status = 402
  readonly type = 'https://paymentauth.org/problems/malformed-credential'
  override readonly hint = Hints.malformedCredential

  constructor(options: MalformedCredentialError.Options = {}) {
    const { reason } = options
    super(reason ? `Credential is malformed: ${reason}.` : 'Credential is malformed.')
  }
}

export declare namespace MalformedCredentialError {
  type Options = {
    /** Reason the credential is malformed (e.g., "invalid base64url", "invalid JSON"). */
    reason?: string
  }
}

/**
 * Challenge ID is unknown, expired, or already used.
 */
export class InvalidChallengeError extends PaymentError {
  override readonly name: string = 'InvalidChallengeError'
  readonly title = 'Invalid Challenge'
  override readonly status = 402
  readonly type = 'https://paymentauth.org/problems/invalid-challenge'

  constructor(options: InvalidChallengeError.Options = {}) {
    const { id, reason } = options
    const idPart = id ? ` "${id}"` : ''
    const reasonPart = reason ? `: ${reason}` : ''
    super(`Challenge${idPart} is invalid${reasonPart}.`)
  }
}

export declare namespace InvalidChallengeError {
  type Options = {
    /** The invalid challenge ID. */
    id?: string
    /** Reason the challenge is invalid (e.g., "expired", "already used", "unknown"). */
    reason?: string
  }
}

/**
 * Payment proof is invalid or verification failed.
 */
export class VerificationFailedError extends PaymentError {
  override readonly name: string = 'VerificationFailedError'
  readonly title = 'Verification Failed'
  readonly type = 'https://paymentauth.org/problems/verification-failed'

  /**
   * Why verification failed, as passed in, without the message's "Payment verification failed:"
   * prefix and funding link. Server-side diagnostics; clients get it inside `detail`.
   */
  readonly reason: string | undefined

  constructor(options: VerificationFailedError.Options = {}) {
    const { details, fundingUrl, reason, retryAfter } = options
    super(
      withFundingUrl(
        reason ? `Payment verification failed: ${reason}.` : 'Payment verification failed.',
        fundingUrl,
      ),
      { details, fundingUrl, retryAfter },
    )
    this.reason = reason
  }
}

export declare namespace VerificationFailedError {
  type Options = {
    /** Safe method-specific diagnostic context. */
    details?: Record<string, unknown> | undefined
    /** Page where the payer can get the funds the payment lacked. */
    fundingUrl?: string | undefined
    /** Reason verification failed (e.g., "invalid signature", "insufficient amount"). */
    reason?: string
    /**
     * Seconds after which the client may retry, when the failure is temporary (such as a
     * settlement still in progress).
     */
    retryAfter?: number | undefined
  }
}

/**
 * A Stripe charge's PaymentIntent was refused or did not succeed.
 *
 * `code` says why, and `outcome` says whether money may have moved: `not_charged` when Stripe
 * definitively refused the request or the PaymentIntent ended without a charge, `unknown` when
 * the request may have charged (a network failure, a Stripe 5xx, a PaymentIntent still
 * `processing`). A `not_charged` error is answered as a 402 `verification-failed` problem whose
 * detail never includes Stripe's message or decline code. An `unknown` one is the `cause` of the
 * `InternalPaymentError` the server answers with, so the client does not pay again.
 *
 * `stripe` holds Stripe's own fields for server-side logs and support. It is never serialized.
 *
 * @example
 * ```ts
 * const failure = Errors.find(error, Errors.StripeChargeError)
 * if (failure?.outcome === 'not_charged') log({ code: failure.code, decline: failure.stripe.declineCode })
 * ```
 */
export class StripeChargeError extends VerificationFailedError {
  override readonly name = 'StripeChargeError'

  /** Whether Stripe may have charged: `not_charged` is definitive, `unknown` needs reconciling. */
  readonly outcome: StripeChargeError.Outcome
  /** Stripe's own error and PaymentIntent fields. Server-side only; never serialized. */
  readonly stripe: StripeChargeError.Stripe

  /** Why the charge failed, such as `stripe.card_declined`. */
  declare readonly code: StripeChargeError.Code

  constructor(options: StripeChargeError.Options) {
    const { cause, code, stripe = {} } = options
    super({ reason: stripeChargeReasons[code] })
    // Assigning `code` gives this instance its own (see `PaymentError.code`).
    ;(this as { code: string }).code = code
    this.outcome = code === 'stripe.outcome_unknown' ? 'unknown' : 'not_charged'
    this.stripe = stripe
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', { configurable: true, value: cause, writable: true })
  }
}

export declare namespace StripeChargeError {
  /**
   * - `stripe.card_declined`: the card issuer or Stripe declined the payment method.
   * - `stripe.amount_too_small`: the amount is below Stripe's minimum for the payment method.
   * - `stripe.token_rejected`: Stripe refused the shared payment token (unknown, expired, used,
   *   revoked, or outside its usage limits).
   * - `stripe.request_rejected`: Stripe refused the request for another reason (invalid request,
   *   authentication, permissions, rate limit).
   * - `stripe.payment_failed`: the PaymentIntent ended without a charge (`requires_payment_method`,
   *   `requires_confirmation`, `canceled`).
   * - `stripe.outcome_unknown`: the request may have charged: no response, a status other than a
   *   4xx, or a PaymentIntent in any other status, such as `processing` or `requires_capture`.
   */
  type Code =
    | 'stripe.card_declined'
    | 'stripe.amount_too_small'
    | 'stripe.token_rejected'
    | 'stripe.request_rejected'
    | 'stripe.payment_failed'
    | 'stripe.outcome_unknown'

  /** Whether money may have moved. */
  type Outcome = 'not_charged' | 'unknown'

  /** Stripe's fields for a failed charge. */
  type Stripe = {
    /** Stripe error type, such as `card_error` or `invalid_request_error`. */
    type?: string | undefined
    /** Stripe error code, such as `card_declined` or `amount_too_small`. */
    code?: string | undefined
    /** Card issuer's decline reason. Don't show it to the payer. */
    declineCode?: string | undefined
    /** Request parameter the error is about, such as `shared_payment_granted_token`. */
    param?: string | undefined
    /** HTTP status of Stripe's response, when there was one. */
    statusCode?: number | undefined
    /** Stripe request ID, for Stripe support. */
    requestId?: string | undefined
    /** Whether Stripe replayed the stored answer to an earlier request with the same idempotency key. */
    replayed?: boolean | undefined
    /** PaymentIntent the request created or replayed, when known. */
    paymentIntent?: string | undefined
    /** That PaymentIntent's status, when known. */
    status?: string | undefined
  }

  type Options = {
    /** The Stripe error, when Stripe answered with one. Never serialized. */
    cause?: unknown
    code: Code
    stripe?: Stripe | undefined
  }
}

/** Fixed, payer-safe reason for each Stripe charge failure, shown in the problem's detail. */
const stripeChargeReasons: Record<StripeChargeError.Code, string> = {
  'stripe.card_declined': 'Stripe declined the payment method',
  'stripe.amount_too_small': 'the amount is below the Stripe minimum for this payment method',
  'stripe.token_rejected': 'Stripe rejected the shared payment token',
  'stripe.request_rejected': 'Stripe rejected the payment request',
  'stripe.payment_failed': 'the Stripe payment did not succeed',
  'stripe.outcome_unknown': 'the Stripe payment outcome is unknown',
}

/**
 * The payment behind a credential is already used or bound elsewhere: the
 * credential was consumed by an earlier request, is being settled by a
 * concurrent one, or its Challenge was already answered.
 *
 * Answered with 402, a fresh Challenge and problem type `invalid-challenge`,
 * as the core spec specifies for a replayed Credential.
 */
export class CredentialReplayedError extends InvalidChallengeError {
  override readonly name = 'CredentialReplayedError'

  /** `credential_replayed`, narrowing the `invalid_challenge` problem it answers with. */
  protected override defaultCode(): string {
    return 'credential_replayed'
  }

  constructor(options: CredentialReplayedError.Options = {}) {
    const { reason = 'Credential has already been used' } = options
    super({ reason })
  }
}

export declare namespace CredentialReplayedError {
  type Options = {
    /** Reason the credential was rejected (e.g., "Transaction hash has already been used"). */
    reason?: string
  }
}

/**
 * Payment processing failed because of an unexpected internal error.
 *
 * The response stays generic; the original error is only available on `cause`.
 */
export class InternalPaymentError extends PaymentError {
  override readonly name = 'InternalPaymentError'
  readonly title = 'Internal Payment Error'
  override readonly status = 500
  readonly type = 'https://paymentauth.org/problems/internal-payment-error'

  constructor(options: InternalPaymentError.Options = {}) {
    const { cause, retryAfter } = options
    super('An internal payment error occurred.', { cause, retryAfter })
  }
}

export declare namespace InternalPaymentError {
  type Options = {
    /** Original error, for server-side hooks and logging. Never sent to clients. */
    cause?: unknown
    /** Seconds after which the client may retry, when the failure is temporary. */
    retryAfter?: number | undefined
  }
}

/**
 * Payment requires additional action (e.g., 3DS authentication).
 */
export class PaymentActionRequiredError extends PaymentError {
  override readonly name = 'PaymentActionRequiredError'
  readonly title = 'Payment Action Required'
  readonly type = 'https://paymentauth.org/problems/payment-action-required'

  constructor(options: PaymentActionRequiredError.Options = {}) {
    const { reason } = options
    super(reason ? `Payment requires action: ${reason}.` : 'Payment requires action.')
  }
}

export declare namespace PaymentActionRequiredError {
  type Options = {
    /** Reason action is required (e.g., "requires_action"). */
    reason?: string
  }
}

/**
 * Payment has expired.
 */
export class PaymentExpiredError extends PaymentError {
  override readonly name = 'PaymentExpiredError'
  readonly title = 'Payment Expired'
  readonly type = 'https://paymentauth.org/problems/payment-expired'

  constructor(options: PaymentExpiredError.Options = {}) {
    const { expires } = options
    super(expires ? `Payment expired at ${expires}.` : 'Payment has expired.')
  }
}

export declare namespace PaymentExpiredError {
  type Options = {
    /** ISO 8601 expiration timestamp. */
    expires?: string
  }
}

/**
 * A credential was sent, but the payment result could not be confirmed.
 *
 * Reconcile with `credential` (and `transactionHash` when the method can derive it)
 * instead of retrying, which could pay twice.
 */
export class PaymentOutcomeUnknownError extends PaymentError {
  override readonly name = 'PaymentOutcomeUnknownError'
  readonly title = 'Payment Outcome Unknown'
  readonly type = 'https://paymentauth.org/problems/payment-outcome-unknown'

  /** Challenge the credential paid for. */
  readonly challenge: Challenge.Challenge
  /** Serialized credential sent with the paid request. */
  readonly credential: string
  /** On-chain hash the payment will have if it settled, when derivable from the credential. */
  readonly transactionHash: string | undefined

  constructor(options: PaymentOutcomeUnknownError.Options) {
    const { cause, challenge, credential, transactionHash } = options
    super(
      `Payment outcome is unknown after sending a credential for challenge "${challenge.id}". Do not blindly retry.`,
      { cause },
    )
    this.challenge = challenge
    this.credential = credential
    this.transactionHash = transactionHash
  }
}

export declare namespace PaymentOutcomeUnknownError {
  type Options = {
    /** Error thrown by the paid request, when it failed without a response. */
    cause?: unknown
    /** Challenge the credential paid for. */
    challenge: Challenge.Challenge
    /** Serialized credential sent with the paid request. */
    credential: string
    /** On-chain hash the payment will have if it settled. */
    transactionHash?: string | undefined
  }
}

/**
 * A server broadcast a payment transaction, the broadcast failed in a way that does not say whether
 * the node accepted it, and no receipt appeared before settlement stopped polling. The transaction
 * may still be included until `validBefore`.
 *
 * A `tempo.charge` client also throws it when a Zone withdrawal it sent to pay a challenge has no
 * send response or receipt: the withdrawal may have moved funds, so the client's spending limits
 * keep counting the payment, and retrying the challenge resumes it rather than withdrawing again.
 *
 * Settle it by looking up the receipt for `transactionHash`: once `validBefore` has passed, the
 * transaction can no longer be included, so one lookup after it is final. This is not a
 * `PaymentError`: HTTP handlers answer with a 402 `PaymentOutcomeUnknownError`, whose `cause` is
 * this error, and no Challenge, so a client sends the same Credential again rather than paying
 * twice.
 */
export class BroadcastOutcomeUnknownError extends MppxError {
  override readonly name = 'BroadcastOutcomeUnknownError'
  readonly code = 'broadcast_outcome_unknown'

  /** Hash of the broadcast transaction, as it will appear on chain if it is included. */
  readonly transactionHash: `0x${string}`
  /** Unix time in seconds after which the transaction can no longer be included, when it expires. */
  readonly validBefore: number | undefined

  constructor(options: BroadcastOutcomeUnknownError.Options) {
    const { cause, transactionHash, validBefore } = options
    super(
      `Broadcast outcome is unknown for transaction ${transactionHash}. Look up its receipt before retrying.`,
    )
    this.transactionHash = transactionHash
    this.validBefore = validBefore
    // Defined manually (non-enumerable, like native `cause`) so consumers on pre-ES2022 libs still typecheck.
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', { configurable: true, value: cause, writable: true })
  }
}

export declare namespace BroadcastOutcomeUnknownError {
  type Options = {
    /** The broadcast error that left the outcome unknown. */
    cause?: unknown
    /** Hash of the broadcast transaction. */
    transactionHash: `0x${string}`
    /** Unix time in seconds after which the transaction can no longer be included. */
    validBefore?: number | undefined
  }
}

/**
 * An x402 facilitator answered with a non-2xx status (such as a 401 for a missing or wrong API
 * key, or a 5xx outage) or with a body that is not a facilitator result.
 *
 * It says nothing about the payment itself, so it is not a `PaymentError`: HTTP handlers answer
 * with a generic 500 `InternalPaymentError`, whose `cause` is this error, rather than a 402 that
 * would tell the client its payment was invalid. A `/verify` or `/settle` error response whose
 * body is a failed result (`isValid: false`, `success: false`) is read as that result instead.
 */
export class FacilitatorResponseError extends MppxError {
  override readonly name = 'FacilitatorResponseError'
  readonly code = 'x402.facilitator_response_invalid'

  /** First 200 characters of the response body, for server-side logs. Never sent to clients. */
  readonly body: string
  /** Facilitator path that failed. */
  readonly path: 'settle' | 'supported' | 'verify'
  /** HTTP status of the facilitator response. */
  readonly status: number

  constructor(options: FacilitatorResponseError.Options) {
    const { cause, path, status } = options
    const body = excerpt(options.body)
    super(`x402 facilitator /${path} failed (${status}): ${body}`)
    this.body = body
    this.path = path
    this.status = status
    // Defined manually (non-enumerable, like native `cause`) so consumers on pre-ES2022 libs still typecheck.
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', { configurable: true, value: cause, writable: true })
  }
}

export declare namespace FacilitatorResponseError {
  type Options = {
    /** Response body. Truncated to 200 characters. */
    body: string
    /** Parse error, when the body is not a facilitator result. */
    cause?: unknown
    /** Facilitator path that failed. */
    path: 'settle' | 'supported' | 'verify'
    /** HTTP status of the facilitator response. */
    status: number
  }
}

function excerpt(text: string, limit = 200): string {
  const compact = text.trim().replace(/\s+/g, ' ')
  if (!compact) return '<empty response>'
  return compact.length <= limit ? compact : `${compact.slice(0, limit - 3)}...`
}

/**
 * A pre-broadcast simulation of a fee-sponsored payment failed, so the payment was not broadcast.
 *
 * `phase` says which simulation failed: `sender` runs the sender's calls before sponsorship, and
 * `sponsored` runs the final envelope billed to `feePayer`. Callers use it, with `sender`,
 * `feePayer` and `paymentToken`, to tell a payer's insufficient balance from a sponsor's without
 * matching node messages. The node's error is the `cause`. This is not a `PaymentError`: HTTP
 * handlers still answer with a generic 500 `InternalPaymentError`, whose `cause` is this error.
 */
export class PaymentSimulationError extends MppxError {
  override readonly name = 'PaymentSimulationError'
  readonly code = 'tempo.simulation_failed'

  /** Fee payer the sponsored simulation billed. Set only in the `sponsored` phase. */
  readonly feePayer: `0x${string}` | undefined
  /** TIP-20 token of a single `transfer` or `transferWithMemo` call, when the transaction is one. */
  readonly paymentToken: `0x${string}` | undefined
  /** Simulation that failed. */
  readonly phase: PaymentSimulationError.Phase
  /** Sender of the simulated transaction. */
  readonly sender: `0x${string}` | undefined

  constructor(options: PaymentSimulationError.Options) {
    const { cause, feePayer, paymentToken, phase, sender } = options
    super('Payment simulation failed')
    this.feePayer = feePayer
    this.paymentToken = paymentToken
    this.phase = phase
    this.sender = sender
    // Defined manually (non-enumerable, like native `cause`) so consumers on pre-ES2022 libs still typecheck.
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', { configurable: true, value: cause, writable: true })
  }
}

export declare namespace PaymentSimulationError {
  /** `sender`: the sender's calls before sponsorship. `sponsored`: the final sponsored envelope. */
  type Phase = 'sender' | 'sponsored'

  type Options = {
    /** The simulation error. */
    cause?: unknown
    /** Fee payer of the sponsored simulation. */
    feePayer?: `0x${string}` | undefined
    /** TIP-20 token of a single transfer call. */
    paymentToken?: `0x${string}` | undefined
    /** Simulation that failed. */
    phase: Phase
    /** Sender of the simulated transaction. */
    sender?: `0x${string}` | undefined
  }
}

/**
 * The server escaped an HMAC-bound challenge parameter (such as `realm`) as `\\uXXXX`, as mppx
 * servers before quoted-pair parsing did for characters above U+00FF. The client reads that
 * escape as different text than the server bound into the challenge ID, so the server would
 * reject the credential, possibly after the payment moved funds. The client stops before it
 * creates, signs or broadcasts anything.
 *
 * Upgrade the server, or keep bound parameters within Latin-1.
 */
export class LegacyUnicodeEscapedChallengeError extends MppxError {
  override readonly name = 'LegacyUnicodeEscapedChallengeError'
  readonly code = 'legacy_unicode_escaped_challenge'

  constructor() {
    super(
      'Legacy unicode-escaped challenge: the server escaped a bound parameter as \\uXXXX; upgrade the server.',
    )
  }
}

/**
 * A `tempo/session` client would open a channel whose vouchers a TIP-1166 configurable account
 * signs, but the server's challenge does not advertise `configurableVouchers`, so the server
 * would reject those vouchers. The client stops before it locks a deposit.
 *
 * Pay with a primitive account or access key, or ask the server operator to enable
 * `configurableVouchers` once the chain runs T15.
 */
export class ConfigurableVouchersUnsupportedError extends MppxError {
  override readonly name = 'ConfigurableVouchersUnsupportedError'
  readonly code = 'tempo.configurable_vouchers_unsupported'

  /** Configurable account that would sign the channel's vouchers. */
  readonly signer: `0x${string}`

  constructor(options: ConfigurableVouchersUnsupportedError.Options) {
    const { signer } = options
    super(
      `Configurable account ${signer} signs vouchers with TIP-1166 configurable account signatures, but the session challenge does not advertise \`configurableVouchers\`, so the channel was not opened.`,
    )
    this.signer = signer
  }
}

export declare namespace ConfigurableVouchersUnsupportedError {
  type Options = {
    /** Configurable account that would sign the channel's vouchers. */
    signer: `0x${string}`
  }
}

/**
 * A `tempo/session` top-up would revert because the channel signer's TIP-1166 config changed
 * since the channel opened, so the client did not sign it.
 *
 * The escrow reverts a nonzero top-up with `SignerConfigChanged(signer)` when the config
 * commitment recorded at open differs from the signer's current one, or with
 * `RootKeyRetired(signer)` when the signer had no commitment at open and has one now. Vouchers
 * already signed for the channel still settle, since the escrow checks them against the commitment
 * recorded at open, but the channel takes no new funds: close it and open a new one. The
 * simulation error is the `cause`.
 */
export class SignerConfigChangedError extends MppxError {
  override readonly name = 'SignerConfigChangedError'
  readonly code = 'tempo.signer_config_changed'

  /** Channel whose signer config changed. */
  readonly channelId: `0x${string}`
  /** Escrow error that reverted the top-up. */
  readonly reason: SignerConfigChangedError.Reason
  /** Voucher signer of the channel. */
  readonly signer: `0x${string}`

  constructor(options: SignerConfigChangedError.Options) {
    const { cause, channelId, reason, signer } = options
    super(
      `Signer ${signer} of channel ${channelId} changed its account config since the channel opened, so the top-up was not signed. Close the channel and open a new one.`,
    )
    this.channelId = channelId
    this.reason = reason
    this.signer = signer
    // Defined manually (non-enumerable, like native `cause`) so consumers on pre-ES2022 libs still typecheck.
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', { configurable: true, value: cause, writable: true })
  }
}

export declare namespace SignerConfigChangedError {
  /** `SignerConfigChanged`: the commitment recorded at open differs. `RootKeyRetired`: the signer had none at open. */
  type Reason = 'SignerConfigChanged' | 'RootKeyRetired'

  type Options = {
    /** The simulation error. */
    cause?: unknown
    /** Channel whose signer config changed. */
    channelId: `0x${string}`
    /** Escrow error that reverted the top-up. */
    reason: Reason
    /** Voucher signer of the channel. */
    signer: `0x${string}`
  }
}

/**
 * The access key that signs a Tempo payment has less spending limit left than the payment needs,
 * so the client did not sign it.
 *
 * The client simulates a payment before it signs. On chain the transaction would revert with the
 * account keychain's `SpendingLimitExceeded()` error, and a fee payer would still pay for it.
 * Raise the key's limit, wait for its period to reset, or pay with another key. The simulation
 * error is the `cause`.
 */
export class SpendingLimitExceededError extends MppxError {
  override readonly name = 'SpendingLimitExceededError'
  readonly code = 'tempo.spending_limit_exceeded'

  /** Access key that signs the payment, when the account is an access key. */
  readonly accessKey: `0x${string}` | undefined
  /** Account that pays. */
  readonly account: `0x${string}`

  constructor(options: SpendingLimitExceededError.Options) {
    const { accessKey, account, cause } = options
    super(
      `Access key spending limit exceeded: ${accessKey ? `key ${accessKey} of ` : ''}account ${account} cannot pay this amount, so the payment was not signed.`,
    )
    this.accessKey = accessKey
    this.account = account
    // Defined manually (non-enumerable, like native `cause`) so consumers on pre-ES2022 libs still typecheck.
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', { configurable: true, value: cause, writable: true })
  }
}

export declare namespace SpendingLimitExceededError {
  type Options = {
    /** Access key that signs the payment. */
    accessKey?: `0x${string}` | undefined
    /** Account that pays. */
    account: `0x${string}`
    /** The simulation error. */
    cause?: unknown
  }
}

/**
 * A client withdrew from a Zone to pay a challenge, but the withdrawal did not settle on Tempo
 * before the client stopped waiting. The withdrawal cannot be undone and may still settle.
 *
 * Retry the same challenge with the same `tempo.charge` client to resume waiting without
 * withdrawing again, or find the settlement with `senderTag` (or one of `senderTags`) on the Zone's portal.
 * A new challenge for the same payment never starts a second withdrawal: from the origin that
 * issued `challengeId`, it resumes this withdrawal and returns a credential for that challenge;
 * otherwise it throws this error again.
 */
export class ZoneSettlementPendingError extends MppxError {
  override readonly name = 'ZoneSettlementPendingError'
  readonly code = 'tempo.zone_settlement_pending'

  /** ID of the challenge the withdrawal pays. */
  readonly challengeId: string
  /**
   * Sender tag of the withdrawal, as the portal's `WithdrawalProcessed` event carries it.
   * `undefined` when a Zone RPC hid it and more than one candidate remains: see `senderTags`.
   */
  readonly senderTag: `0x${string}` | undefined
  /** Sender tags the withdrawal may carry: its tag alone when known, else every candidate. Empty when not yet read. */
  readonly senderTags: readonly `0x${string}`[]
  /**
   * Whether the withdrawal settled on Tempo after its challenge could no longer be redeemed. It
   * paid the recipient, but no server accepts its credential any more, so the payment is
   * reported for reconciliation instead of paid again. It is reported once: a new challenge
   * after this one pays again.
   */
  readonly settled: boolean
  /** ID of the Zone the withdrawal left. */
  readonly zoneId: number

  constructor(options: ZoneSettlementPendingError.Options) {
    const { cause, challengeId, settled = false, zoneId } = options
    const senderTags = options.senderTags ?? (options.senderTag ? [options.senderTag] : [])
    const senderTag = senderTags.length === 1 ? senderTags[0] : undefined
    const withdrawal =
      senderTag ?? (senderTags.length ? `with sender tag ${senderTags.join(' or ')}` : undefined)
    super(
      settled
        ? `Zone ${zoneId} withdrawal ${withdrawal ? `${withdrawal} ` : ''}for challenge "${challengeId}" settled on Tempo after that challenge could no longer be redeemed, so this payment was not made again. Reconcile it with the server; a new challenge pays again.`
        : `Zone ${zoneId} withdrawal ${withdrawal ? `${withdrawal} ` : ''}for challenge "${challengeId}" has not settled on Tempo yet. Retry the challenge to resume waiting instead of paying again.`,
    )
    this.challengeId = challengeId
    this.senderTag = senderTag
    this.senderTags = senderTags
    this.settled = settled
    this.zoneId = zoneId
    // Defined manually (non-enumerable, like native `cause`) so consumers on pre-ES2022 libs still typecheck.
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', { configurable: true, value: cause, writable: true })
  }
}

export declare namespace ZoneSettlementPendingError {
  type Options = {
    /** The error that ended the wait. */
    cause?: unknown
    /** ID of the challenge the withdrawal pays. */
    challengeId: string
    /** Sender tag of the withdrawal. */
    senderTag?: `0x${string}` | undefined
    /** Sender tags the withdrawal may carry, when a Zone RPC hid its tag. */
    senderTags?: readonly `0x${string}`[] | undefined
    /** Whether the withdrawal settled after its challenge could no longer be redeemed. */
    settled?: boolean | undefined
    /** ID of the Zone the withdrawal left. */
    zoneId: number
  }
}

/**
 * A payment is over the client's `maxPayment` or its budget, or it cannot be checked against
 * them, so the client did not create or sign a credential.
 *
 * `reason` is `amount` when the payment is larger than the limit allows, and `asset` when the
 * limit cannot count it: no per-asset limit names its asset, or a currency limit meets a token
 * whose currency and decimals the client did not configure. Currency limits never trust the
 * currency or decimals a server sends, so add the token to the client's `tokens`, set a
 * per-asset limit, or raise the limit.
 *
 * `reason` is `credential` when a credential an event handler or `onChallenge` returned cannot
 * be read or bound to exactly one challenge the response offered, so it was not used; `limit` is
 * then `maxPayment` when it is set, else `budget`.
 *
 * `reason` is `intent` when the selected challenge is not a `charge`: spending options bound one
 * payment, while a session or subscription keeps paying after it is checked, so the client refuses
 * every other intent while `maxPayment`, `authorize` or `funders` is set.
 *
 * `reason` is `count` when an MCP tool call reached its `maxPayments` or `maxResends`, which
 * `limit` names. The server's answer is the `cause`, or a {@link PaymentOutcomeUnknownError} when
 * the payment already sent may still settle, or the error that left a payment pending.
 */
export class PaymentLimitExceededError extends MppxError {
  override readonly name = 'PaymentLimitExceededError'
  readonly code = 'payment_limit_exceeded'

  /**
   * Serialized credential the tool call sent last, or created without sending, to reconcile its
   * payment. Set when `reason` is `count` and the call has one.
   */
  readonly credential: string | undefined
  /** The limit that refused the payment. */
  readonly limit: PaymentLimitExceededError.Limit
  /** Why the limit refused it. */
  readonly reason: PaymentLimitExceededError.Reason

  constructor(options: PaymentLimitExceededError.Options) {
    const { cause, credential, limit, reason } = options
    const name = limit === 'budget' ? 'the remaining budget' : 'maxPayment'
    super(
      reason === 'amount'
        ? `Payment exceeds ${name}, so no credential was created.`
        : reason === 'credential'
          ? `Credential cannot be checked against ${name}: it is unreadable or pays no single challenge the response offered, so it was not used.`
          : reason === 'intent'
            ? `Payment intent cannot be checked against ${name}: spending options accept only charges, so no credential was created.`
            : reason === 'count'
              ? limit === 'maxResends'
                ? 'Tool call reached maxResends, so the credential was not sent again.'
                : 'Tool call reached maxPayments, so no new credential was sent.'
              : `Payment asset cannot be checked against ${name}: no limit names it, or the client does not configure its currency and decimals. No credential was created.`,
    )
    this.credential = credential
    this.limit = limit
    this.reason = reason
    // Defined manually (non-enumerable, like native `cause`) so consumers on pre-ES2022 libs still typecheck.
    if (cause !== undefined)
      Object.defineProperty(this, 'cause', { configurable: true, value: cause, writable: true })
  }
}

export declare namespace PaymentLimitExceededError {
  /**
   * `maxPayment`: the per-payment limit. `budget`: a `Budget` passed as `authorize`.
   * `maxPayments` and `maxResends`: the limits on one MCP tool call's new and resent credentials.
   */
  type Limit = 'maxPayment' | 'budget' | 'maxPayments' | 'maxResends'
  /**
   * `amount`: over the limit. `asset`: the limit cannot count the payment's asset. `credential`:
   * a credential an event handler or `onChallenge` returned cannot be read, or pays no single
   * challenge the response offered, so its payment cannot be checked. `intent`: the challenge is
   * not a `charge`, such as a session or subscription, which a limit cannot bound. `count`: an MCP
   * tool call reached its number of new or resent credentials.
   */
  type Reason = 'amount' | 'asset' | 'count' | 'credential' | 'intent'

  type Options = {
    /** The server's answer the refused payment responds to. */
    cause?: unknown
    /** Serialized credential the tool call sent last, or created without sending. */
    credential?: string | undefined
    /** The limit that refused the payment. */
    limit: Limit
    /** Why the limit refused it. */
    reason: Reason
  }
}

/**
 * A payment method can't offer a charge for this request, such as a Stripe crypto charge whose
 * quoted amount is under 0.01. A route made with `compose()` drops only that offer and serves the
 * others. A route with one method fails the request with this error.
 */
export class OfferUnavailableError extends MppxError {
  override readonly name = 'OfferUnavailableError'
  readonly code = 'offer_unavailable'
}

/**
 * No credential was provided but payment is required.
 */
export class PaymentRequiredError extends PaymentError {
  override readonly name = 'PaymentRequiredError'
  readonly title = 'Payment Required'
  readonly type = 'https://paymentauth.org/problems/payment-required'
  override readonly hint = Hints.paymentRequired

  constructor(options: PaymentRequiredError.Options = {}) {
    const { description } = options
    const parts = ['Payment is required']
    if (description) parts.push(`(${description})`)
    super(`${parts.join(' ')}.`)
  }
}

export declare namespace PaymentRequiredError {
  type Options = {
    /** Human-readable description of the payment. */
    description?: string | undefined
  }
}

/**
 * Credential payload does not match the expected schema.
 */
export class InvalidPayloadError extends PaymentError {
  override readonly name = 'InvalidPayloadError'
  readonly title = 'Invalid Payload'
  readonly type = 'https://paymentauth.org/problems/invalid-payload'

  constructor(options: InvalidPayloadError.Options = {}) {
    const { reason } = options
    super(reason ? `Credential payload is invalid: ${reason}.` : 'Credential payload is invalid.')
  }
}

export declare namespace InvalidPayloadError {
  type Options = {
    /** Reason the payload is invalid (e.g., "missing signature field"). */
    reason?: string
  }
}

/**
 * Request is malformed or contains invalid parameters.
 */
export class BadRequestError extends PaymentError {
  override readonly name: string = 'BadRequestError'
  readonly title = 'Bad Request'
  override readonly status = 400
  readonly type = 'https://paymentauth.org/problems/bad-request'

  constructor(options: BadRequestError.Options = {}) {
    const { reason } = options
    super(reason ? `Bad request: ${reason}.` : 'Bad request.')
  }
}

export declare namespace BadRequestError {
  type Options = {
    /** Reason the request is invalid. */
    reason?: string
  }
}

/**
 * The request carries more than one Payment credential (across `Authorization` and
 * `Payment-Authorization`, or comma-joined in one field). Answered with 400 and no
 * Challenge, as the core spec requires.
 */
export class MultipleCredentialsError extends BadRequestError {
  override readonly name = 'MultipleCredentialsError'

  /** `multiple_credentials`, narrowing the `bad_request` problem it answers with. */
  protected override defaultCode(): string {
    return 'multiple_credentials'
  }

  constructor() {
    super({ reason: 'request carries more than one Payment credential' })
  }
}

/**
 * Payment amount is insufficient (too low).
 */
export class PaymentInsufficientError extends PaymentError {
  override readonly name = 'PaymentInsufficientError'
  readonly title = 'Payment Insufficient'
  readonly type = 'https://paymentauth.org/problems/payment-insufficient'

  constructor(options: PaymentInsufficientError.Options = {}) {
    const { reason } = options
    super(reason ? `Payment insufficient: ${reason}.` : 'Payment amount is insufficient.')
  }
}

export declare namespace PaymentInsufficientError {
  type Options = {
    /** Reason the payment is insufficient (e.g., "expected 1000, received 500"). */
    reason?: string
  }
}

/**
 * Payment method is not supported by the server.
 */
export class PaymentMethodUnsupportedError extends PaymentError {
  override readonly name = 'PaymentMethodUnsupportedError'
  readonly title = 'Method Unsupported'
  override readonly status = 400
  readonly type = 'https://paymentauth.org/problems/method-unsupported'
  override readonly hint = Hints.methodUnsupported

  constructor(options: PaymentMethodUnsupportedError.Options = {}) {
    const { method } = options
    super(
      method ? `Payment method "${method}" is not supported.` : 'Payment method is not supported.',
    )
  }
}

export declare namespace PaymentMethodUnsupportedError {
  type Options = {
    /** The unsupported method identifier. */
    method?: string
  }
}

/**
 * Insufficient balance in the payment channel.
 */
export class InsufficientBalanceError extends PaymentError {
  override readonly name = 'InsufficientBalanceError'
  readonly title = 'Insufficient Balance'
  override readonly status = 402
  readonly type = 'https://paymentauth.org/problems/session/insufficient-balance'

  /** Atomic balance the payer holds of `token`, when known. Not sent in Problem Details. */
  declare readonly available: bigint | undefined
  /** Atomic amount of `token` the payment requires, when known. Not sent in Problem Details. */
  declare readonly required: bigint | undefined
  /** Address of the token the payer is short of, when known. Not sent in Problem Details. */
  declare readonly token: `0x${string}` | undefined

  constructor(options: InsufficientBalanceError.Options = {}) {
    const { available, cause, fundingUrl, reason, required, token } = options
    super(
      withFundingUrl(
        reason ? `Insufficient balance: ${reason}.` : 'Insufficient balance.',
        fundingUrl,
      ),
      { cause, fundingUrl },
    )
    // Not enumerable, so `JSON.stringify(error)` doesn't throw on a bigint.
    Object.defineProperties(this, {
      available: { configurable: true, value: available, writable: true },
      required: { configurable: true, value: required, writable: true },
      token: { configurable: true, value: token, writable: true },
    })
  }
}

export declare namespace InsufficientBalanceError {
  type Options = {
    /** Atomic balance the payer holds of `token`. */
    available?: bigint | undefined
    /** Underlying error, such as the failed simulation. Never serialized into Problem Details. */
    cause?: unknown
    /** Page where the payer can get the funds, such as the MACH onramp. */
    fundingUrl?: string | undefined
    /** Reason for insufficient balance. */
    reason?: string
    /** Atomic amount of `token` the payment requires. */
    required?: bigint | undefined
    /** Address of the token the payer is short of. */
    token?: `0x${string}` | undefined
  }
}

/**
 * Voucher or close request signature is invalid.
 */
export class InvalidSignatureError extends PaymentError {
  override readonly name = 'InvalidSignatureError'
  readonly title = 'Invalid Signature'
  override readonly status = 402
  readonly type = 'https://paymentauth.org/problems/session/invalid-signature'

  constructor(options: InvalidSignatureError.Options = {}) {
    const { reason } = options
    super(reason ? `Invalid signature: ${reason}.` : 'Invalid signature.')
  }
}

export declare namespace InvalidSignatureError {
  type Options = {
    reason?: string
  }
}

/**
 * Recovered signer is not authorized for this channel.
 */
export class SignerMismatchError extends PaymentError {
  override readonly name = 'SignerMismatchError'
  readonly title = 'Signer Mismatch'
  override readonly status = 402
  readonly type = 'https://paymentauth.org/problems/session/signer-mismatch'

  constructor(options: SignerMismatchError.Options = {}) {
    const { reason } = options
    super(reason ? `Signer mismatch: ${reason}.` : 'Signer is not authorized for this channel.')
  }
}

export declare namespace SignerMismatchError {
  type Options = {
    reason?: string
  }
}

/**
 * Voucher cumulative amount exceeds the channel deposit.
 */
export class AmountExceedsDepositError extends PaymentError {
  override readonly name = 'AmountExceedsDepositError'
  readonly title = 'Amount Exceeds Deposit'
  override readonly status = 402
  readonly type = 'https://paymentauth.org/problems/session/amount-exceeds-deposit'

  constructor(options: AmountExceedsDepositError.Options = {}) {
    const { reason } = options
    super(reason ? `Amount exceeds deposit: ${reason}.` : 'Voucher amount exceeds channel deposit.')
  }
}

export declare namespace AmountExceedsDepositError {
  type Options = {
    reason?: string
  }
}

/**
 * Voucher amount increase is below the minimum delta.
 */
export class DeltaTooSmallError extends PaymentError {
  override readonly name = 'DeltaTooSmallError'
  readonly title = 'Delta Too Small'
  override readonly status = 402
  readonly type = 'https://paymentauth.org/problems/session/delta-too-small'

  constructor(options: DeltaTooSmallError.Options = {}) {
    const { reason } = options
    super(reason ? `Delta too small: ${reason}.` : 'Amount increase below minimum voucher delta.')
  }
}

export declare namespace DeltaTooSmallError {
  type Options = {
    reason?: string
  }
}

/**
 * No channel with this ID exists.
 */
export class ChannelNotFoundError extends PaymentError {
  override readonly name = 'ChannelNotFoundError'
  readonly title = 'Channel Not Found'
  override readonly status = 410
  readonly type = 'https://paymentauth.org/problems/session/channel-not-found'

  constructor(options: ChannelNotFoundError.Options = {}) {
    const { reason } = options
    super(reason ? `Channel not found: ${reason}.` : 'No channel with this ID exists.')
  }
}

export declare namespace ChannelNotFoundError {
  type Options = {
    reason?: string
  }
}

/**
 * Channel is closed or finalized.
 */
export class ChannelClosedError extends PaymentError {
  override readonly name = 'ChannelClosedError'
  readonly title = 'Channel Closed'
  override readonly status = 410
  readonly type = 'https://paymentauth.org/problems/session/channel-finalized'

  constructor(options: ChannelClosedError.Options = {}) {
    const { reason } = options
    super(reason ? `Channel closed: ${reason}.` : 'Channel is closed.')
  }
}

export declare namespace ChannelClosedError {
  type Options = {
    /** Reason the channel is closed. */
    reason?: string
  }
}
