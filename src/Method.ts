import * as Challenge from './Challenge.js'
import * as Credential from './Credential.js'
import * as Errors from './Errors.js'
import * as ChallengeMeta from './internal/challengeMeta.js'
import * as CredentialExpiry from './internal/CredentialExpiry.js'
import type * as Html from './internal/html/config.js'
import type { DeepReadonly, ExactPartial, LooseOmit, MaybePromise } from './internal/types.js'
import type * as Receipt from './Receipt.js'
import type * as Transport from './server/Transport.js'
import type * as z from './zod.js'

/**
 * A payment method.
 */
export type Method = {
  name: string
  html?: Html.Options | undefined
  intent: string
  schema: {
    credential: {
      payload: z.ZodMiniType
    }
    request: z.ZodMiniType<Record<string, unknown>>
  }
}

/**
 * Creates a payment method.
 *
 * @example
 * ```ts
 * import { z } from 'zod/mini'
 * import { Method } from 'mppx'
 *
 * const tempoCharge = Method.from({
 *   name: 'tempo',
 *   intent: 'charge',
 *   schema: {
 *     credential: {
 *       payload: z.object({
 *         signature: z.string(),
 *         type: z.literal('transaction'),
 *       }),
 *     },
 *     request: z.object({
 *       amount: z.string(),
 *       currency: z.string(),
 *       recipient: z.string(),
 *     }),
 *   },
 * })
 * ```
 */
export function from<const method extends Method>(method: method): method {
  return method
}

/**
 * A client-side configured method with credential creation logic.
 */
export type Client<
  method extends Method = Method,
  context extends z.ZodMiniType | undefined = z.ZodMiniType | undefined,
> = method & {
  canHandleChallenge?: CanHandleChallengeFn | undefined
  context?: context
  rejectionReason?: RejectionReasonFn | undefined
  createCredential: CreateCredentialFn<
    method,
    context extends z.ZodMiniType ? z.output<context> : Record<never, never>
  >
}
export type AnyClient = Client<any, any>

/** Transport-captured request metadata used as the authoritative request snapshot. */
export type CapturedRequest = {
  readonly hasBody?: boolean | undefined
  readonly headers: Headers
  readonly method: string
  readonly url: URL
}

/** Verified challenge + credential pair, bound to the captured request snapshot. */
export type VerifiedChallengeEnvelope<
  request extends Record<string, unknown> = Record<string, unknown>,
  payload = unknown,
  intent extends string = string,
  MethodName extends string = string,
> = {
  readonly capturedRequest: CapturedRequest
  readonly challenge: Challenge.Challenge<request, intent, MethodName>
  readonly credential: Credential.Credential<
    payload,
    Challenge.Challenge<request, intent, MethodName>
  >
  /** The authoritative route request after defaults and request-hook transforms. */
  readonly request: request
}

/** Request hook parameters for a single method. */
export type RequestContext<method extends Method> = {
  capturedRequest?: CapturedRequest
  credential?: Credential.Credential | null
  /** Expiry (ISO 8601) of the challenge being issued, or echoed by `credential`. */
  expires?: string | undefined
  request: z.input<method['schema']['request']>
}

/** Verification hook parameters for a single method. */
export type VerifyContext<method extends Method> = {
  credential: Credential.Credential<
    z.output<method['schema']['credential']['payload']>,
    Challenge.Challenge<z.output<method['schema']['request']>, method['intent'], method['name']>
  >
  envelope?:
    | VerifiedChallengeEnvelope<
        z.output<method['schema']['request']>,
        z.output<method['schema']['credential']['payload']>,
        method['intent'],
        method['name']
      >
    | undefined
  request: z.input<method['schema']['request']>
}

/** Validation hook parameters for a single method. */
export type ValidateContext<method extends Method> = VerifyContext<method> & {
  /** Whether validation is standalone or immediately precedes terminal broadcast. */
  operation?: 'broadcast' | 'validate' | undefined
}

/** Response hook parameters for a single method. */
export type RespondContext<method extends Method> = VerifyContext<method> & {
  input: globalThis.Request
  receipt: Receipt.Receipt
}

/**
 * Non-mutating method-specific validation result.
 *
 * Returned by {@link ValidateFn} and exposed from `mppx.validateCredential()`.
 * This confirms that a credential is currently acceptable to the payment
 * method; it does not settle, reserve, or otherwise consume the payment.
 */
export type Validation<method extends Method = Method, details = unknown> = Readonly<{
  /**
   * The challenge echoed by the credential and accepted by the method.
   *
   * Callers using `Mppx.validateCredential()` receive a challenge whose HMAC,
   * expiry, route binding, and method identity have already been checked.
   * Lower-level `Method.validateCredential()` callers must verify challenge
   * issuance and route binding themselves.
   */
  challenge: Challenge.Challenge<
    z.output<method['schema']['request']>,
    method['intent'],
    method['name']
  >
  /**
   * The submitted credential with its method-specific payload parsed by the
   * selected method schema. This is the exact credential validation examined.
   */
  credential: Credential.Credential<
    z.output<method['schema']['credential']['payload']>,
    Challenge.Challenge<z.output<method['schema']['request']>, method['intent'], method['name']>
  >
  /**
   * Method-defined, non-mutating validation data.
   *
   * Its shape is intentionally method-specific—for example, a recovered payer
   * address or a simulation result. Consumers must not assume a particular
   * shape or use it as a settlement receipt.
   */
  details: details
  /** The validated payment intent, repeated for convenient dispatch. */
  intent: method['intent']
  /** The validated payment method, repeated for convenient dispatch. */
  method: method['name']
  /**
   * Payer identity established by method-specific validation, when the method
   * can determine one (for example, the Tempo address that sent the payment).
   *
   * Unlike `source`, this is derived from the verified credential payload.
   * Its format is method-specific.
   */
  payer?: string | undefined
  /**
   * The validated method request after the method's schema transforms.
   *
   * For `Mppx.validateCredential()` with route options, this is the
   * authoritative route request after defaults and request-hook transforms.
   */
  request: z.output<method['schema']['request']>
  /**
   * Optional payer identity declared by the credential.
   *
   * This is an asserted identity, not independent proof of control; methods
   * that rely on it must validate the relationship to the credential payload.
   */
  source?: string | undefined
}>

/**
 * A server-side configured method with verification logic.
 */
export type Server<
  method extends Method = Method,
  defaults extends ExactPartial<z.input<method['schema']['request']>> = {},
  transportOverride = undefined,
  extensions extends object = {},
  alias extends string | undefined = string | undefined,
> = method &
  ComposableHooks<method> & {
    alias?: alias | undefined
    authorize?: AuthorizeFn<method> | undefined
    defaults?: defaults | undefined
    extensions?: extensions | undefined
    html?: Html.Options | undefined
    /**
     * Internal: mppx's built-in payment methods use this hook. Don't use it in your
     * own methods: it may change or be removed in any release without notice. Listen
     * with `mppx.on('payment.success', handler)` instead.
     *
     * @internal
     */
    onPaymentSuccess?: OnPaymentSuccessFn<method> | undefined
    /**
     * Internal: mppx's built-in payment methods use this hook. Don't use it in your
     * own methods: it may change or be removed in any release without notice.
     *
     * @internal
     */
    preflight?: PreflightFn<method> | undefined
    request?: RequestFn<method> | undefined
    /**
     * Internal: mppx's built-in payment methods use this hook. Don't use it in your
     * own methods: it may change or be removed in any release without notice.
     *
     * @internal
     */
    respond?: RespondFn<method> | undefined
    broadcast: BroadcastFn<method>
    /**
     * Internal: mppx's built-in payment methods use this hook. Don't use it in your
     * own methods: it may change or be removed in any release without notice.
     *
     * @internal
     */
    stableBinding?: StableBindingFn<method> | undefined
    transport?: transportOverride | undefined
    validate?: ValidateFn<method> | undefined
  }
export type AnyServer = Server<any, any, any, any, any>

/**
 * Decides whether a configured method offer is available for an HTTP request.
 *
 * Called once per configured offer during composition. The payment request is
 * schema-normalized and deeply immutable. `input` is cloned so its body can be
 * safely inspected unless the upstream body was already consumed or locked, in
 * which case the clone preserves request metadata without a body. Returning
 * `false` removes only this method's offer. Successfully matched credential
 * dispatch does not invoke this hook.
 */
export type CanOfferFn<method extends Method> = (parameters: {
  input: globalThis.Request
  request: DeepReadonly<z.output<method['schema']['request']>>
}) => MaybePromise<boolean>

/**
 * Per-method hook invoked after a payment succeeds, set on a {@link Server} by mppx's built-in
 * methods (such as `stripe.create()`'s payment recording).
 *
 * @internal
 */
export type OnPaymentSuccessFn<method extends Method> = (parameters: {
  /** Challenge associated with the successful payment. */
  challenge?:
    | DeepReadonly<
        Challenge.Challenge<z.output<method['schema']['request']>, method['intent'], method['name']>
      >
    | undefined
  input?: globalThis.Request
  /** Payer identity verified by the method, when available. See {@link Validation.payer}. */
  payer?: string | undefined
  receipt: DeepReadonly<Receipt.Receipt>
  /** Canonical payment request included in the challenge. */
  request: DeepReadonly<z.output<method['schema']['request']>>
  /**
   * Server-side request after defaults and request hooks, before the method
   * request schema's output transforms. Absent during standalone credential
   * verification when no route options are supplied.
   */
  requestInput?: DeepReadonly<z.input<method['schema']['request']>> | undefined
}) => MaybePromise<void>

/** Hooks supported by every composable server method constructor. */
export type ComposableHooks<method extends Method> = {
  /** Decides whether this method's configured offer is available for an HTTP request. */
  canOffer?: CanOfferFn<method> | undefined
}

/** Credential creation function for a single method. */
export type CreateCredentialFn<method extends Method, context = unknown> = (
  parameters: {
    challenge: Challenge.Challenge<
      z.output<method['schema']['request']>,
      method['intent'],
      method['name']
    >
  } & ([keyof context] extends [never] ? unknown : { context: context }),
) => Promise<string>

/** Predicate used when multiple client implementations share a wire method/intent. */
/**
 * Returns whether a client method can sign a challenge. `context` is the caller's credential
 * context when the caller supplied it before selection, such as an explicit session close.
 */
export type CanHandleChallengeFn = (parameters: {
  challenge: Challenge.Challenge
  context?: unknown
}) => boolean

/**
 * Returns why a client method can't sign a challenge, such as a currency outside the client's
 * `currencies`, or `undefined` when it gives no reason. The client lists the reasons in the
 * error it throws when it can pay none of the offered challenges.
 */
export type RejectionReasonFn = (parameters: {
  challenge: Challenge.Challenge
  context?: unknown
}) => string | undefined

/** Request transform function for a single method. */
export type RequestFn<method extends Method> = (
  options: RequestContext<method>,
) => MaybePromise<z.input<method['schema']['request']>>

/**
 * Optional authorization hook for a server-side method.
 *
 * Called after request normalization but before the 402 challenge path. This lets
 * a server grant access based on existing application state (for example, an
 * active subscription) without requiring a fresh `Payment` credential.
 *
 * Authorization does not emit `payment.success`; use method lifecycle hooks for
 * payments performed during authorization.
 *
 * **HTTP-only.** The `input` parameter is a Fetch `Request`; non-HTTP transports
 * do not invoke this hook.
 *
 * Transports that require credential context for `withReceipt()` should return a
 * `response` from this hook so adapters can short-circuit protected handlers.
 */
export type AuthorizeFn<method extends Method> = (parameters: {
  challenge: Challenge.Challenge<
    z.output<method['schema']['request']>,
    method['intent'],
    method['name']
  >
  input: globalThis.Request
  request: z.output<method['schema']['request']>
}) => MaybePromise<AuthorizeResult | undefined>

/** Successful result returned from an {@link AuthorizeFn}. */
export type AuthorizeResult = {
  receipt: Receipt.Receipt
  response?: globalThis.Response | undefined
}

/**
 * HTTP preflight hook for method-specific management requests.
 *
 * Called before the normal challenge/verification path. Returning a response
 * fully handles the request.
 *
 * Internal: mppx's built-in payment methods use this hook. Don't use it in your
 * own methods: it may change or be removed in any release without notice.
 *
 * @internal
 */
export type PreflightFn<method extends Method> = (parameters: {
  capturedRequest?: CapturedRequest | undefined
  credential: Credential.Credential | null
  expires?: string | undefined
  input: globalThis.Request
  options: z.input<method['schema']['request']>
  realm: string
  /** Secret key that issues Challenges. */
  secretKey: string
  /** Every configured secret key, issuing key first: verify Challenges against all of them. */
  secretKeys: readonly string[]
}) => MaybePromise<globalThis.Response | undefined>

/**
 * Produces the stable request fields used to bind credentials to a route.
 *
 * Methods can override this to opt into additional request fields beyond the
 * default amount/currency/recipient binding used by generic methods.
 *
 * Internal: mppx's built-in payment methods use this hook. Don't use it in your
 * own methods: it may change or be removed in any release without notice.
 *
 * @internal
 */
export type StableBindingFn<method extends Method> = (
  request: z.output<method['schema']['request']>,
) => Record<string, unknown>

/**
 * Non-mutating validation function for a single method.
 *
 * @returns A {@link Validation} record describing the credential that was
 * accepted. It must not settle, reserve, or otherwise consume payment state.
 */
export type ValidateFn<method extends Method> = (
  parameters: ValidateContext<method>,
) => Promise<Validation<method>>

/**
 * Time, in epoch milliseconds, from which no server accepts a Credential for `challenge` again: its
 * expiry plus the `credentialGraceMs` its {@link toServer} method issued it with. `tempo.charge` keeps
 * its own records.
 *
 * Keep the record of a used payment until then, and refuse the Credential when you write that record
 * at or after this time: a request accepted before it may get there only once the record is gone.
 */
export function redeemableUntil(
  challenge: Pick<Challenge.Challenge, 'expires' | 'meta' | 'opaque'>,
): number {
  const expires = Date.parse(challenge.expires ?? '')
  if (Number.isNaN(expires))
    throw new Errors.InvalidChallengeError({ reason: 'missing or malformed expires field' })
  return expires + (ChallengeMeta.expiryGraceMs(challenge) ?? 0)
}

/** Terminal payment function for a single method. */
export type BroadcastFn<method extends Method> = (
  parameters: VerifyContext<method>,
) => Promise<Receipt.Receipt>

/**
 * Validates a credential against one of the configured methods.
 *
 * This checks credential structure, challenge expiry, and method-specific
 * validation. It does not prove that the challenge was issued by a particular
 * server; hosts that issue challenges must verify that binding separately.
 */
export async function validateCredential<const methods extends readonly AnyServer[]>(
  methods: methods,
  input: string | Credential.Credential,
): Promise<Validation<methods[number]>> {
  const prepared = prepareCredential(methods, input)
  if (!prepared.method.validate)
    throw new Errors.VerificationFailedError({
      details: { intent: prepared.method.intent, method: prepared.method.name },
      reason: `${prepared.method.name}/${prepared.method.intent} does not support non-mutating credential validation`,
    })
  return prepared.method.validate({
    credential: prepared.credential,
    operation: 'validate',
    request: prepared.request,
  } as never) as Promise<Validation<methods[number]>>
}

/**
 * Re-validates and performs the terminal payment operation for a credential.
 *
 * This does not prove that the challenge was issued by a particular server;
 * hosts that issue challenges must verify that binding separately.
 */
export async function broadcastCredential<const methods extends readonly AnyServer[]>(
  methods: methods,
  input: string | Credential.Credential,
): Promise<Receipt.Receipt> {
  const prepared = prepareCredential(methods, input)
  const { method } = prepared

  if (method.validate)
    await method.validate({
      credential: prepared.credential,
      operation: 'broadcast',
      request: prepared.request,
    } as never)

  return method.broadcast({ credential: prepared.credential, request: prepared.request } as never)
}

/**
 * Parses a submitted credential into the inputs required for method execution.
 *
 * Dispatch is based on the challenge method and intent. The helper then asserts
 * challenge expiry and parses the method-specific credential payload before
 * returning the selected method and the unmodified challenge request.
 *
 * This intentionally does not verify that the challenge was issued by a
 * particular host, authorize the caller or requested resource, validate the
 * method request, or invoke method lifecycle hooks. Hosts that issue challenges
 * must verify their challenge binding before accepting the credential.
 */
function prepareCredential(
  methods: readonly AnyServer[],
  input: string | Credential.Credential,
): {
  credential: Credential.Credential
  method: AnyServer
  request: Record<string, unknown>
} {
  const credential = typeof input === 'string' ? Credential.deserializeReceived(input) : input
  const candidates = methods.filter(
    (method) =>
      method.name === credential.challenge.method && method.intent === credential.challenge.intent,
  )
  const method = candidates[0]
  if (!method)
    throw new Errors.InvalidChallengeError({
      id: credential.challenge.id,
      reason: `no registered method for ${credential.challenge.method}/${credential.challenge.intent}`,
    })

  CredentialExpiry.assertFor(method, credential)

  let payload: unknown
  try {
    payload = method.schema.credential.payload.parse(credential.payload)
  } catch (error) {
    throw new Errors.InvalidPayloadError(error instanceof Error ? { reason: error.message } : {})
  }

  return {
    credential: { ...credential, payload },
    method,
    request: credential.challenge.request,
  }
}

/**
 * Respond function for a server-side method.
 *
 * Internal: mppx's built-in payment methods use this hook. Don't use it in your
 * own methods: it may change or be removed in any release without notice.
 *
 * Called after payment verification succeeds. If it returns a `Response`, the library
 * treats the request as fully handled (e.g. channel open/close) and
 * `withReceipt()` will short-circuit — returning the management response
 * with the receipt header attached without invoking any user-supplied
 * response or generator. If it returns `undefined`, the server handler
 * is expected to serve content via `withReceipt(response)`.
 *
 * Use `parameters.envelope?.capturedRequest` for any transport-agnostic
 * authorization, billing, or routing decisions. The raw `input` should only
 * be used for transport-specific response shaping (for example, HTTP content
 * negotiation).
 *
 * @internal
 */
export type RespondFn<method extends Method> = (
  parameters: RespondContext<method>,
) => MaybePromise<globalThis.Response | undefined>

/** Partial request type for defaults. */
export type RequestDefaults<method extends Method> = ExactPartial<
  z.input<method['schema']['request']>
>

/** Makes fields optional if they exist in defaults. */
export type WithDefaults<request, defaults> = [keyof defaults] extends [never]
  ? request
  : LooseOmit<request, keyof defaults & string> &
      ExactPartial<Pick<request, keyof defaults & keyof request>>

/**
 * Extends a method with client-side credential creation logic.
 *
 * @example
 * ```ts
 * import { Method } from 'mppx'
 * import { Methods } from 'mppx/tempo'
 *
 * const tempoCharge = Method.toClient(Methods.charge, {
 *   async createCredential({ challenge }) {
 *     return Credential.serialize({ challenge, payload: { ... } })
 *   },
 * })
 * ```
 */
export function toClient<
  const method extends Method,
  const context extends z.ZodMiniType | undefined = undefined,
>(method: method, options: toClient.Options<method, context>): Client<method, context> {
  const { canHandleChallenge, context, createCredential, rejectionReason } = options
  return {
    ...method,
    canHandleChallenge,
    context,
    rejectionReason,
    // Refuse a legacy `\uXXXX`-escaped challenge before the method signs or broadcasts anything.
    async createCredential(this: unknown, parameters: Parameters<typeof createCredential>[0]) {
      Challenge.assertNotLegacyUnicodeEscaped(parameters.challenge)
      return createCredential.call(this, parameters)
    },
  } as Client<method, context>
}

export declare namespace toClient {
  type Options<method extends Method, context extends z.ZodMiniType | undefined = undefined> = {
    canHandleChallenge?: CanHandleChallengeFn | undefined
    context?: context
    createCredential: CreateCredentialFn<
      method,
      context extends z.ZodMiniType ? z.output<context> : Record<never, never>
    >
    rejectionReason?: RejectionReasonFn | undefined
  }
}

/**
 * Extends a method with server-side validation and settlement logic.
 *
 * `validate` checks a Credential without consuming payment state; `broadcast`
 * completes the payment and returns its Receipt.
 *
 * @example
 * ```ts
 * import { Method } from 'mppx'
 * import { Methods } from 'mppx/tempo'
 *
 * const tempoCharge = Method.toServer(Methods.charge, {
 *   async validate({ credential, request }) {
 *     // non-mutating checks
 *     return { challenge: credential.challenge, credential, details: {}, intent: 'charge', method: 'tempo', request }
 *   },
 *   async broadcast({ credential }) {
 *     // settle the payment
 *     return { method: 'tempo', reference: '0x...', status: 'success', timestamp: new Date().toISOString() }
 *   },
 * })
 * ```
 */
export function toServer<
  const method extends Method,
  const defaults extends RequestDefaults<method> = {},
  const transportOverride extends Transport.AnyTransport | undefined = undefined,
  const extensions extends object = {},
  const options extends toServer.Options<
    method,
    defaults,
    transportOverride,
    extensions,
    string | undefined
  > = toServer.Options<method, defaults, transportOverride, extensions, string | undefined>,
>(
  method: method,
  options: options,
): Server<method, defaults, transportOverride, extensions, toServer.Alias<options>> {
  const {
    alias,
    authorize,
    canOffer,
    credentialGraceMs = 0,
    defaults,
    extensions,
    html,
    preflight,
    request,
    respond,
    broadcast,
    stableBinding,
    transport,
    validate,
  } = options
  if (typeof broadcast !== 'function') throw new TypeError(missingBroadcastMessage(method, options))
  if (!Number.isSafeInteger(credentialGraceMs) || credentialGraceMs < 0)
    throw new TypeError(
      `${method.name}/${method.intent}: credentialGraceMs must be a non-negative integer.`,
    )
  assertNoOnPaymentSuccess(`${method.name}/${method.intent}`, options)
  // A configured server method passed as the base keeps none of its internal payment recorder.
  const { onPaymentSuccess: _onPaymentSuccess, ...base } = method as method & {
    onPaymentSuccess?: unknown
  }
  const server = {
    ...base,
    alias,
    authorize,
    canOffer,
    defaults,
    extensions,
    html,
    preflight,
    request,
    respond,
    broadcast,
    stableBinding,
    transport,
    validate,
  } as Server<method, defaults, transportOverride, extensions, toServer.Alias<options>>
  if (credentialGraceMs === 0) return CredentialExpiry.unregister(server)
  return CredentialExpiry.register(server, () => credentialGraceMs, {
    issue: true,
    maxMs: credentialGraceMs,
  })
}

/**
 * Throws when the removed per-method `onPaymentSuccess` option is passed, so a recorder
 * isn't dropped silently.
 *
 * @internal
 */
export function assertNoOnPaymentSuccess(name: string, options: unknown): void {
  assertNoRemovedOptions(name, options, {
    onPaymentSuccess:
      "Listen with mppx.on('payment.success', handler) and filter by context.method.",
  })
}

/**
 * Throws a TypeError when `options` sets a removed option, so stale configuration fails at setup
 * instead of being silently ignored. @internal
 */
export function assertNoRemovedOptions(
  name: string,
  options: unknown,
  removed: Record<string, string>,
): void {
  if (!options || typeof options !== 'object') return
  for (const [key, hint] of Object.entries(removed)) {
    if (key in options && (options as Record<string, unknown>)[key] !== undefined)
      throw new TypeError(name + ': ' + key + ' was removed. ' + hint)
  }
}

/** @internal */
export function missingBroadcastMessage(
  method: { name: string; intent: string },
  options: object | undefined,
): string {
  const hint =
    options && 'verify' in options
      ? ' The combined `verify` hook was removed: split it into `validate` and `broadcast` (see MIGRATING.md).'
      : ''
  return `${method.name}/${method.intent} has no broadcast function.${hint}`
}

export declare namespace toServer {
  type Alias<options> = options extends { alias: infer alias extends string } ? alias : undefined

  type Options<
    method extends Method,
    defaults extends RequestDefaults<method> = {},
    transportOverride extends Transport.AnyTransport | undefined = undefined,
    extensions extends object = {},
    alias extends string | undefined = undefined,
  > = ComposableHooks<method> & {
    alias?: alias | undefined
    authorize?: AuthorizeFn<method> | undefined
    /**
     * How long, in milliseconds, after its Challenge expires the method still accepts a Credential:
     * for a payment made in time whose Credential arrives late, such as a transaction the payer sent
     * itself that was slow to confirm.
     *
     * mppx doesn't check when the payment was made. `validate` or `broadcast` must prove that it
     * completed before `credential.challenge.expires`. `broadcast` must record it as used until
     * `Method.redeemableUntil(credential.challenge)` and refuse it from then on. They can also refuse a Credential sooner, by
     * throwing a `PaymentExpiredError`.
     *
     * Only a Challenge issued with this option set gets a grace, and never a longer one than it was
     * issued with: `Mppx` and `Challenge.fromMethod`, given this method, bind the length in the
     * Challenge's HMAC-bound `opaque` metadata (`_mppx_expiry_grace`). Lowering it also shortens the
     * grace of Challenges already issued.
     *
     * Methods a route composes with the same terms must share their record of used payments: once this
     * option changes on one, another may get the Credentials of Challenges already issued.
     *
     * Not supported on routes with `settle: 'after-handler'`.
     *
     * @default 0 (a Credential is rejected once its Challenge expires)
     */
    credentialGraceMs?: number | undefined
    defaults?: defaults | undefined
    extensions?: extensions | undefined
    html?: Html.Options | undefined
    /**
     * Internal: mppx's built-in payment methods use this hook. Don't use it in your
     * own methods: it may change or be removed in any release without notice.
     *
     * @internal
     */
    preflight?: PreflightFn<method> | undefined
    request?: RequestFn<method> | undefined
    /**
     * Internal: mppx's built-in payment methods use this hook. Don't use it in your
     * own methods: it may change or be removed in any release without notice.
     *
     * @internal
     */
    respond?: RespondFn<method> | undefined
    /**
     * Internal: mppx's built-in payment methods use this hook. Don't use it in your
     * own methods: it may change or be removed in any release without notice.
     *
     * @internal
     */
    stableBinding?: StableBindingFn<method> | undefined
    transport?: transportOverride | Transport.AnyTransport | undefined
    /** Completes the payment and returns its Receipt. */
    broadcast: BroadcastFn<method>
    /** Checks a Credential without consuming payment state; runs again right before `broadcast`. */
    validate?: ValidateFn<method> | undefined
  }
}
