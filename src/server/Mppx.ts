import type { IncomingMessage, ServerResponse } from 'node:http'
import { isDeepStrictEqual } from 'node:util'

import * as BodyDigest from '../BodyDigest.js'
import * as Challenge from '../Challenge.js'
import * as Constants from '../Constants.js'
import * as Credential from '../Credential.js'
import * as Errors from '../Errors.js'
import * as Expires from '../Expires.js'
import * as IdentityRequirements from '../identity/internal/Requirements.js'
import * as IdentityServer from '../identity/Server.js'
import type * as Identity from '../identity/Types.js'
import * as AcceptPayment from '../internal/AcceptPayment.js'
import * as BodyDigest_internal from '../internal/bodyDigest.js'
import * as ChallengeMeta from '../internal/challengeMeta.js'
import { constantTimeEqual } from '../internal/constantTimeEqual.js'
import * as CredentialExpiry from '../internal/CredentialExpiry.js'
import * as Env from '../internal/env.js'
import * as Html from '../internal/html/config.js'
import { serviceWorker } from '../internal/html/serviceWorker.gen.js'
import * as Https from '../internal/https.js'
import * as PaymentReplay from '../internal/PaymentReplay.js'
import * as PaymentStage from '../internal/PaymentStage.js'
import type { DeepReadonly, MaybePromise } from '../internal/types.js'
import { warnOnce } from '../internal/warnOnce.js'
import * as x402_Header from '../internal/x402/Header.js'
import * as x402_Siwx from '../internal/x402/Siwx.js'
import * as x402_Types from '../internal/x402/Types.js'
import * as Mcp from '../Mcp.js'
import * as Method from '../Method.js'
import * as PaymentRequest from '../PaymentRequest.js'
import type * as Receipt from '../Receipt.js'
import * as z from '../zod.js'
import * as MethodEvents from './internal/methodEvents.js'
import * as Problem from './internal/problem.js'
import * as RequestLine from './internal/requestLine.js'
import * as Scope from './internal/scope.js'
import * as SecretKey from './internal/SecretKey.js'
import * as NodeListener from './NodeListener.js'
import * as Request from './Request.js'
import * as Transport from './Transport.js'

export type Methods = readonly (Method.AnyServer | readonly Method.AnyServer[])[]

type ReceiptWrapper = (response?: unknown) => unknown

const streamingReceiptWrappers = new WeakSet<ReceiptWrapper>()
const deferredReceiptWrappers = new WeakSet<ReceiptWrapper>()

/**
 * Returns whether a successful payment result settles in `withReceipt()` (`settle:
 * 'after-handler'`), so it must get the handler's real response, not a placeholder. @internal
 */
export function settlesAfterHandler(result: { withReceipt: ReceiptWrapper }): boolean {
  return deferredReceiptWrappers.has(result.withReceipt)
}

/** Returns whether a successful payment result accepts streaming receipt responses. @internal */
export function supportsStreamingReceipts(result: { withReceipt: ReceiptWrapper }): boolean {
  return streamingReceiptWrappers.has(result.withReceipt)
}

export type ServerEventMap<
  methods extends readonly Method.Method[] = readonly Method.Method[],
  transport extends Transport.AnyTransport = Transport.AnyTransport,
> = {
  'challenge.created': ChallengeContext<methods[number], transport>
  'payment.failed': PaymentFailedContext<methods[number], transport>
  'payment.success': PaymentSuccessContext<methods[number], transport>
  'settlement.failed': SettlementFailedContext<methods[number]>
  'settlement.success': SettlementSuccessContext<methods[number]>
}

export type ServerEventName<
  methods extends readonly Method.Method[] = readonly Method.Method[],
  transport extends Transport.AnyTransport = Transport.AnyTransport,
> = keyof ServerEventMap<methods, transport> | '*'

export type ServerEventEnvelope<
  methods extends readonly Method.Method[] = readonly Method.Method[],
  transport extends Transport.AnyTransport = Transport.AnyTransport,
> = {
  [name in keyof ServerEventMap<methods, transport>]: Readonly<{
    name: name
    payload: ServerEventMap<methods, transport>[name]
  }>
}[keyof ServerEventMap<methods, transport>]

export type ServerEventPayload<
  methods extends readonly Method.Method[] = readonly Method.Method[],
  transport extends Transport.AnyTransport = Transport.AnyTransport,
  name extends ServerEventName<methods, transport> = ServerEventName<methods, transport>,
> = name extends '*'
  ? ServerEventEnvelope<methods, transport>
  : name extends keyof ServerEventMap<methods, transport>
    ? ServerEventMap<methods, transport>[name]
    : never

/**
 * Server event handler.
 *
 * Handlers are awaited inline and sequentially on the payment request path.
 * Errors are swallowed so observers cannot change payment control flow, but
 * slow handlers still delay the response.
 */
export type ServerEventHandler<
  methods extends readonly Method.Method[] = readonly Method.Method[],
  transport extends Transport.AnyTransport = Transport.AnyTransport,
  name extends ServerEventName<methods, transport> = ServerEventName<methods, transport>,
> = (context: ServerEventPayload<methods, transport, name>) => MaybePromise<void>

/** Removes a registered server event handler. */
export type Unsubscribe = () => void

/** Inert method descriptor exposed to server event handlers. */
export type ServerMethodDescriptor<
  method extends Pick<Method.Method, 'intent' | 'name'> = Method.Method,
> = Readonly<{
  intent: method['intent']
  name: method['name']
}>

/** A configured payment offer exposed to the server's `selectOffers` hook. */
export type ServerOffer<method extends Method.Method = Method.Method> = method extends unknown
  ? ServerOfferFor<method>
  : never

type ServerOfferFor<method extends Method.Method> = Readonly<{
  /** Canonical wire key for the configured method. */
  key: `${method['name']}/${method['intent']}`
  /** Immutable method metadata for this offer. */
  method: ServerOfferMethodDescriptor<method>
  /** Schema-normalized request configured for this offer. */
  request: DeepReadonly<z.output<method['schema']['request']>>
}>

/** Immutable method metadata exposed to offer-selection hooks. */
export type ServerOfferMethodDescriptor<method extends Method.Method = Method.Method> = Readonly<{
  /** Optional public alias used to register this server method. */
  alias?: method extends { alias?: infer alias } ? alias : string
  intent: method['intent']
  name: method['name']
}>

/**
 * Selects a subset of configured offers before payment challenges are issued.
 *
 * The hook must select at least one offer. Returned offers must come from the input,
 * contain no duplicates, and preserve their original order. Offers and their
 * normalized requests are deeply immutable. The incoming request is cloned so
 * the hook may safely inspect its body when it has not already been consumed.
 */
export type SelectOffers<methods extends readonly Method.Method[]> = (
  offers: readonly ServerOffer<methods[number]>[],
  context: Readonly<{ request: globalThis.Request }>,
) => MaybePromise<readonly ServerOffer<methods[number]>[]>

/**
 * Context passed to `settlement.success` handlers: an on-chain settlement or close
 * transaction of a payment channel, such as a Tempo session's, was confirmed. It can fire
 * outside any payment request, such as for a scheduled settlement.
 */
export type SettlementSuccessContext<method extends Method.Method = Method.Method> = Readonly<{
  /** Cumulative amount settled on-chain to the payee (raw token units). */
  amount: bigint
  /** Channel that was settled. */
  channelId: `0x${string}`
  /** Incremental amount settled in this transaction (raw token units). */
  delta: bigint
  method: ServerMethodDescriptor<method>
  /** What caused the settlement. */
  trigger: 'settle' | 'close' | 'scheduled'
  /** On-chain transaction hash. */
  txHash: `0x${string}`
}>

/**
 * Context passed to `settlement.failed` handlers: a scheduled settlement or close transaction
 * of a payment channel, such as a Tempo session's, failed.
 */
export type SettlementFailedContext<method extends Method.Method = Method.Method> = Readonly<{
  /** Chain ID of the channel. */
  chainId: number
  /** Channel whose settlement or close failed. */
  channelId: `0x${string}`
  /** Error thrown by the settlement or close. */
  error: unknown
  method: ServerMethodDescriptor<method>
  /** `close` for a failed close transaction; `scheduled` for a failed scheduled settlement. */
  trigger: 'close' | 'scheduled'
}>

/** Context passed to `onChallengeCreated`. */
export type ChallengeContext<
  method extends Method.Method = Method.Method,
  transport extends Transport.AnyTransport = Transport.AnyTransport,
> = Readonly<{
  capturedRequest?: Method.CapturedRequest | undefined
  challenge: Challenge.Challenge
  credential?: Credential.Credential | null | undefined
  error?: Errors.PaymentError | undefined
  input?: Transport.InputOf<transport> | undefined
  method: ServerMethodDescriptor<method>
  request: z.output<method['schema']['request']>
}>

/** Context passed to `onPaymentFailed`. */
export type PaymentFailedContext<
  method extends Method.Method = Method.Method,
  transport extends Transport.AnyTransport = Transport.AnyTransport,
> = Readonly<{
  capturedRequest?: Method.CapturedRequest | undefined
  challenge: Challenge.Challenge
  credential: Credential.Credential | null
  error: Errors.PaymentError
  input?: Transport.InputOf<transport> | undefined
  method: ServerMethodDescriptor<method>
  request: z.output<method['schema']['request']>
  retryChallenge?: Challenge.Challenge | undefined
  /**
   * The verification step that raised the failure, when the method names it, such as Tempo
   * charge's `tryClaim`, `simulateTempoTransaction`, `preflightSponsorship`,
   * `prepareSponsoredTransaction`, `fillHostedFeePayerTransaction`, `assertTransactionPolicy`
   * or `sendRawTransaction`. Read the original failure from `error` and its `cause` chain.
   */
  stage?: string | undefined
  submittedChallenge?: Challenge.Challenge | undefined
}>

/** Context passed to `onPaymentSuccess`. */
export type PaymentSuccessContext<
  method extends Method.Method = Method.Method,
  transport extends Transport.AnyTransport = Transport.AnyTransport,
> = Readonly<{
  capturedRequest?: Method.CapturedRequest | undefined
  challenge: Challenge.Challenge<
    z.output<method['schema']['request']>,
    method['intent'],
    method['name']
  >
  credential?:
    | Credential.Credential<
        z.output<method['schema']['credential']['payload']>,
        Challenge.Challenge<z.output<method['schema']['request']>, method['intent'], method['name']>
      >
    | undefined
  envelope?:
    | Method.VerifiedChallengeEnvelope<
        z.output<method['schema']['request']>,
        z.output<method['schema']['credential']['payload']>,
        method['intent'],
        method['name']
      >
    | undefined
  input?: Transport.InputOf<transport> | undefined
  method: ServerMethodDescriptor<method>
  /**
   * Payer identity verified by the method before settlement (for example, the
   * Tempo sender address). Absent when the method does not report one.
   */
  payer?: string | undefined
  receipt: Receipt.Receipt
  /** Canonical request represented by the challenge. */
  request: z.output<method['schema']['request']>
  /**
   * Resolved method input before request-schema output transforms. Absent during
   * standalone credential verification when no route options are supplied.
   */
  requestInput?: z.input<method['schema']['request']> | undefined
}>

/** Options for standalone credential verification. */
export type VerifyCredentialOptions = {
  capturedRequest?: Method.CapturedRequest | undefined
  meta?: Record<string, string> | undefined
  realm?: string | undefined
  /** Route input used for binding checks and disambiguating configured methods before schema transforms. */
  request?: Record<string, unknown> | undefined
  /** Optional expected route/resource scope bound via challenge `opaque`. */
  scope?: string | undefined
}

/**
 * Payment handler.
 */
export type Mppx<
  methods extends Methods = Methods,
  transport extends Transport.AnyTransport = Transport.Http,
> = {
  /** Methods to configure. */
  methods: FlattenMethods<methods>
  /** Server realm (e.g., hostname). */
  realm: string
  /** The transport used. */
  transport: transport
  /** Register a server event handler by canonical event name. */
  on<name extends ServerEventName<FlattenMethods<methods>, transport>>(
    name: name,
    handler: ServerEventHandler<FlattenMethods<methods>, transport, name>,
  ): Unsubscribe
  /**
   * Register a handler for issued payment challenges.
   *
   * @deprecated Use `mppx.on('challenge.created', handler)`. Will be removed in a later release.
   */
  onChallengeCreated(
    handler: ServerEventHandler<FlattenMethods<methods>, transport, 'challenge.created'>,
  ): Unsubscribe
  /**
   * Register a handler for failed submitted payment credentials.
   *
   * @deprecated Use `mppx.on('payment.failed', handler)`. Will be removed in a later release.
   */
  onPaymentFailed(
    handler: ServerEventHandler<FlattenMethods<methods>, transport, 'payment.failed'>,
  ): Unsubscribe
  /**
   * Register a handler for successful verified payments.
   *
   * @deprecated Use `mppx.on('payment.success', handler)`. Will be removed in a later release.
   */
  onPaymentSuccess(
    handler: ServerEventHandler<FlattenMethods<methods>, transport, 'payment.success'>,
  ): Unsubscribe
} & (transport extends Transport.Http | Transport.Mcp | Transport.McpSdk
  ? {
      /**
       * Combines multiple method handlers into a single route handler that presents
       * all methods through HTTP headers or an MCP payment-required challenge list.
       *
       * Each entry is a `[method, options]` tuple where `method` is one of the
       * server methods passed to `Mppx.create()`, looked up by object identity.
       * String keys use the named handler; function references use their configured method.
       *
       * Available on HTTP, MCP JSON-RPC, and MCP SDK transports. MCP handlers
       * accept the transport's input and return its challenge and receipt types.
       * No-credential authorize hooks run in entry order; the first 200 response
       * wins, and earlier hooks may have already run side effects.
       *
       * @example
       * ```ts
       * import { Mppx, tempo, stripe } from 'mppx/server'
       *
       * const mppx = Mppx.create({
       *   methods: [
       *     tempo.charge({ currency: USDC, recipient: '0x...' }),
       *     stripe.charge({
       *       client: stripeClient,
       *       networkId: 'internal',
       *       currency: 'usd',
       *       decimals: 2,
       *       paymentMethodTypes: ['card'],
       *     }),
       *   ],
       *   secretKey,
       * })
       *
       * app.get('/api/resource', async (req) => {
       *   const result = await mppx.compose(
       *     ['tempo/charge', { amount: '100' }],
       *     ['stripe/charge', { amount: '100' }],
       *   )(req)
       *   if (result.status === 402) return result.challenge
       *   return result.withReceipt(new Response('OK'))
       * })
       * ```
       */
      compose(...entries: ComposeEntry<FlattenMethods<methods>>[]): ComposedHandler<transport>
    }
  : {}) &
  Handlers<FlattenMethods<methods>, transport> & {
    /**
     * Generate Challenge objects for registered methods without going through
     * the HTTP 402 request lifecycle. Uses the same options, defaults, and
     * schema transforms as the corresponding intent handler.
     *
     * @example
     * ```ts
     * const challenge = await mppx.challenge.tempo.charge({ amount: '25.92' })
     * ```
     */
    challenge: ChallengeHandlers<FlattenMethods<methods>>

    /**
     * Verify a credential string or object end-to-end: deserialize,
     * HMAC-check, match to a registered method, validate payload schema,
     * check expiry, and call the method's broadcast or legacy verify function.
     *
     * Method verification can broadcast payments and persist state. For example,
     * subscription credentials may activate or renew a subscription. Failed
     * standalone verification emits `payment.failed` once a credential challenge
     * can be parsed; strings that cannot be deserialized have no challenge
     * context to report.
     *
     * Requires a configured realm or trusted route context.
     * @deprecated Use `broadcastCredential()` instead. This legacy name maps
     * to the same mutating operation and does not provide validation-only
     * semantics.
     *
     * @example
     * ```ts
     * const receipt = await mppx.verifyCredential('eyJjaGFsbGVuZ2...')
     * const receipt = await mppx.verifyCredential(credential)
     * const receipt = await mppx.verifyCredential(credential, { request: { amount: '1000' } })
     * ```
     */
    verifyCredential(
      credential: string | Credential.Credential,
      options?: VerifyCredentialOptions | undefined,
    ): Promise<Receipt.Receipt>
    /**
     * Validate a credential without consuming or broadcasting it.
     * Requires a configured/explicit realm or a trusted captured request URL.
     *
     * This is an advisory pre-check. Methods that support it must not write
     * replay state, sign fee-payer transactions, broadcast, or otherwise
     * mutate payment state. Use `broadcastCredential()` when accepting payment.
     */
    validateCredential(
      credential: string | Credential.Credential,
      options?: VerifyCredentialOptions | undefined,
    ): Promise<Method.Validation>
    /**
     * Re-validates and broadcasts a credential, returning a receipt.
     * Requires a configured/explicit realm or a trusted captured request URL.
     *
     * `verifyCredential()` is retained as a backwards-compatible alias for
     * this mutating path.
     */
    broadcastCredential(
      credential: string | Credential.Credential,
      options?: VerifyCredentialOptions | undefined,
    ): Promise<Receipt.Receipt>
  }

/** Extracts the transport override from a method, if any. */
type TransportOverrideOf<mi> = mi extends { transport?: infer transport }
  ? Exclude<transport, undefined> extends Transport.AnyTransport
    ? Exclude<transport, undefined>
    : never
  : never

/** Resolves the effective transport for a method: override if present, else global default. */
type EffectiveTransportOf<mi, defaultTransport extends Transport.AnyTransport> = [
  TransportOverrideOf<mi>,
] extends [never]
  ? defaultTransport
  : TransportOverrideOf<mi>

const reservedMppxKeyValues = [
  'challenge',
  'compose',
  'methods',
  'on',
  'onChallengeCreated',
  'onPaymentFailed',
  'onPaymentSuccess',
  'realm',
  'broadcastCredential',
  'transport',
  'validateCredential',
  'verifyCredential',
] as const

/** Public instance keys that payment method names and shorthand intents cannot shadow. */
export type ReservedKey = (typeof reservedMppxKeyValues)[number]

/** Public instance keys that payment method names and shorthand intents cannot shadow. */
export const reservedMppxKeys: ReadonlySet<ReservedKey> = new Set(reservedMppxKeyValues)

/** True when exactly one method has the given intent (no name collision). */
type IsUniqueIntent<methods extends readonly Method.AnyServer[], intent extends string> =
  Extract<methods[number], { intent: intent }> extends infer M
    ? M extends M
      ? [Exclude<Extract<methods[number], { intent: intent }>, M>] extends [never]
        ? true
        : false
      : never
    : never

/** Shorthand intent handlers. Single-method intents get direct handlers;
 *  multi-method intents get an implicit compose wrapper. */
type IntentHandlers<
  methods extends readonly Method.AnyServer[],
  transport extends Transport.AnyTransport,
> = {
  [
    intent in methods[number]['intent'] as intent extends ReservedKey ? never : intent
  ]: IsUniqueIntent<methods, intent> extends true
    ? MethodFn<
        Extract<methods[number], { intent: intent }>,
        EffectiveTransportOf<Extract<methods[number], { intent: intent }>, transport>,
        NonNullable<Extract<methods[number], { intent: intent }>['defaults']>
      > &
        MethodExtensions<Extract<methods[number], { intent: intent }>>
    : MultiMethodFn<Extract<methods[number], { intent: intent }>, transport>
}

/**
 * Route identity option. HTTP routes accept identity verifiers, all of which must be valid
 * (use `Identity.anyOf` to accept one of several protocols), or `{ request, payment }` with an
 * experimental payment check. Other transports reject it.
 */
type RouteIdentity<transport extends Transport.AnyTransport> =
  Transport.InputOf<transport> extends Request
    ? Transport.ChallengeOutputOf<transport> extends Response
      ? { identity?: Identity.Route | undefined }
      : { identity?: never }
    : { identity?: never }

/** Handler for an intent with multiple methods - takes the intersection of all methods' options. */
type MultiMethodFn<methods extends Method.AnyServer, transport extends Transport.AnyTransport> = {
  (
    options: MultiMethodOptions<methods> & RouteIdentity<transport> & { settle: 'after-handler' },
  ): (input: Transport.InputOf<transport>) => Promise<MethodFn.DeferredResponse>
  (
    options: MultiMethodOptions<methods> & RouteIdentity<transport>,
  ): (input: Transport.InputOf<transport>) => Promise<MethodFn.Response<transport>>
}

/**
 * Intersected options of every method for an intent. When a method's options can't be inferred,
 * the intersection is `unknown`; fall back to any object (interfaces included) so `RouteIdentity`
 * doesn't turn it into an object that rejects every option but `identity`.
 */
type MultiMethodOptions<methods extends Method.AnyServer> =
  UnionToIntersection<MultiMethodFnDistribute<methods>> extends infer options
    ? unknown extends options
      ? Record<string, any>
      : options
    : never

type MultiMethodFnDistribute<M> =
  M extends Method.Server<infer method, infer defaults, any, any, any>
    ? MethodFn.Options<method, NonNullable<defaults>>
    : never

type UnionToIntersection<U> = (U extends any ? (x: U) => void : never) extends (x: infer I) => void
  ? I
  : never

/** Nested handlers: `mppx.tempo.charge(...)`, grouped by method name then intent. */
type PublicAlias<method extends Method.AnyServer> = method extends {
  alias?: infer alias
}
  ? Exclude<alias, undefined> extends infer definedAlias
    ? definedAlias extends string
      ? string extends definedAlias
        ? never
        : definedAlias
      : never
    : never
  : never

type PublicIntent<method extends Method.AnyServer> = [PublicAlias<method>] extends [never]
  ? method extends { intent: infer intent extends string }
    ? intent
    : never
  : PublicAlias<method>

type NestedHandlers<
  methods extends readonly Method.AnyServer[],
  transport extends Transport.AnyTransport,
> = {
  [name in methods[number]['name'] as name extends ReservedKey ? never : name]: {
    [mi in Extract<methods[number], { name: name }> as PublicIntent<mi>]: MethodFn<
      mi,
      EffectiveTransportOf<mi, transport>,
      NonNullable<mi['defaults']>
    > &
      MethodExtensions<mi> & { _method: mi }
  }
}

type Handlers<
  methods extends readonly Method.AnyServer[],
  transport extends Transport.AnyTransport,
> = {
  [mi in methods[number] as `${mi['name']}/${mi['intent']}`]: MethodFn<
    mi,
    EffectiveTransportOf<mi, transport>,
    NonNullable<mi['defaults']>
  > &
    MethodExtensions<mi>
} & IntentHandlers<methods, transport> &
  NestedHandlers<methods, transport> & {
    [
      mi in methods[number] as PublicAlias<mi> extends string
        ? `${mi['name']}/${PublicAlias<mi>}`
        : never
    ]: MethodFn<mi, EffectiveTransportOf<mi, transport>, NonNullable<mi['defaults']>> &
      MethodExtensions<mi>
  }

type MethodExtensions<method extends Method.AnyServer> = method extends {
  extensions?: (infer extensions) | undefined
}
  ? NonNullable<extensions> extends object
    ? NonNullable<extensions>
    : {}
  : {}

/** Nested challenge generators: `mppx.challenge.tempo.charge(...)`. */
type ChallengeHandlers<methods extends readonly Method.AnyServer[]> = {
  [name in methods[number]['name']]: {
    [mi in Extract<methods[number], { name: name }> as PublicIntent<mi>]: ChallengeFn<
      mi,
      NonNullable<mi['defaults']>
    >
  }
}

/** A function that generates a Challenge object from intent options. */
type ChallengeFn<method extends Method.Method, defaults extends Record<string, unknown>> = (
  options: MethodFn.Options<method, defaults>,
) => Promise<Challenge.Challenge>

/**
 * Creates a server-side payment handler from methods.
 *
 * It is highly recommended to set a `secretKey` to bind challenges to their contents,
 * and allow the server to verify that incoming credentials match challenges it issued.
 *
 * @example
 * ```ts
 * import { Mppx, tempo } from 'mppx/server'
 *
 * const payment = Mppx.create({
 *   methods: [tempo()],
 *   secretKey: process.env.PAYMENT_SECRET_KEY,
 * })
 * ```
 */
export function create<
  const methods extends Methods,
  const transport extends Transport.AnyTransport = Transport.Http,
>(config: create.Config<methods, transport>): Mppx<methods, transport> {
  const {
    challengeNonce = true,
    requiresAuth,
    realm = Env.get('realm'),
    requireHttps = Https.required(),
    selectOffers,
    secretKey: secretKeyOption = Env.get('secretKey'),
    transport = Transport.http({ requiresAuth }) as transport,
  } = config
  // Challenges are issued with the first key and verified against every key, so a rotated key
  // keeps unexpired Challenges valid.
  const secretKeys =
    typeof secretKeyOption === 'string' ? [secretKeyOption] : [...(secretKeyOption ?? [])]
  const secretKey = secretKeys[0]
  const credentialHeader = requiresAuth ? Constants.Headers.paymentAuthorization : undefined
  if ('attestation' in config)
    throw new TypeError(
      'Mppx server `attestation` was replaced by per-route `identity`: pass `identity: [verifier]` to each route.',
    )
  // Identity is configured per route; a top-level option would otherwise be ignored (fail open).
  if ('identity' in config)
    throw new TypeError(
      'Mppx server identity is configured per route: pass `identity: [verifier]` to each route.',
    )

  if (!secretKey) {
    throw new Error(
      'Missing secret key. Set the MPP_SECRET_KEY environment variable or pass `secretKey` to Mppx.create().',
    )
  }
  for (const key of secretKeys) SecretKey.assert(key)
  const methods = config.methods.flat() as unknown as FlattenMethods<methods>
  // Fail at startup rather than on every 402: a challenge can't carry these values. MCP
  // transports return the Challenge as JSON, so only a header-emitting transport needs the realm check.
  for (const mi of methods) Challenge.assertMethod(mi.name)
  const emitsHeader = (methods as readonly Method.AnyServer[]).some((mi) => {
    const name = (mi.transport ?? transport).name
    return name !== 'mcp' && name !== 'mcp-sdk'
  })
  if (realm !== undefined && emitsHeader) Challenge.assertRealm(realm)
  const serverEvents = createServerEventDispatcher<FlattenMethods<methods>, transport>()

  const handlers: Record<string, unknown> = {}
  const methodHandlers = new Map<Method.AnyServer, AnyMethodFn>()
  const intentCount: Record<string, number> = {}

  function composeConfigured(configured: ConfiguredHandler[]) {
    if (transport.name === 'mcp' || transport.name === 'mcp-sdk')
      return composeMcpHandlers(
        configured as unknown as ConfiguredHandler<Transport.Mcp | Transport.McpSdk>[],
        transport as Transport.Mcp | Transport.McpSdk,
      )
    return composeHandlers(
      configured,
      undefined,
      selectOffers as SelectOffers<readonly Method.AnyServer[]> | undefined,
    )
  }

  function createGroupedHandler(group: readonly Method.AnyServer[]) {
    return (options: Record<string, unknown>) => {
      // Types can't tell one method from several here (`tempo({ currencies })` gives either).
      if (
        options.settle === 'after-handler' &&
        group.some((method) => !requestSchemaHasKey(method.schema.request, 'settle'))
      )
        throw new TypeError(
          `settle: 'after-handler' needs a route with one method, but ${group[0]!.intent}() offers ${group.length}: ${group.map((method) => `${method.name}/${method.intent}`).join(', ')}. Use one of them, such as mppx['${group[0]!.name}/${group[0]!.intent}'](), instead.`,
        )
      return composeConfigured(
        group.map((method) => methodHandlers.get(method)!(options)) as ConfiguredHandler[],
      )
    }
  }

  for (const mi of methods) {
    intentCount[mi.intent] = (intentCount[mi.intent] ?? 0) + 1
  }
  assertNoReservedMppxKeys(methods as readonly Method.AnyServer[])

  for (const mi of methods) {
    MethodEvents.get(mi)?.subscribe(serverEvents as never, mi)
    const fn = createMethodFn({
      authorize: mi.authorize as never,
      challengeNonce,
      credentialHeader,
      defaults: mi.defaults,
      method: mi,
      realm,
      events: serverEvents as never,
      preflight: mi.preflight as never,
      rebuildChallengeOnFailure: mi.rebuildChallengeOnFailure,
      request: mi.request as never,
      requireHttps,
      respond: mi.respond as never,
      broadcast: mi.broadcast as never,
      secretKey,
      secretKeys,
      stableBinding: mi.stableBinding as never,
      transport: (mi.transport ?? transport) as never,
      validate: mi.validate as never,
      verify: mi.verify as never,
    })
    const wireKey = `${mi.name}/${mi.intent}`
    const aliasKey = mi.alias ? `${mi.name}/${mi.alias}` : undefined
    if (mi.extensions) Object.assign(fn, mi.extensions)
    Object.assign(fn, { _method: mi })
    methodHandlers.set(mi, fn as AnyMethodFn)
    if (!aliasKey || !handlers[wireKey]) handlers[wireKey] = fn
    if (aliasKey) handlers[aliasKey] = fn
  }

  // Set shorthand intent key: single method gets direct handler,
  // multiple methods get an implicit compose wrapper.
  const processedIntents = new Set<string>()
  for (const mi of methods) {
    if (processedIntents.has(mi.intent)) continue
    processedIntents.add(mi.intent)

    if (intentCount[mi.intent] === 1) {
      handlers[mi.intent] = handlers[`${mi.name}/${mi.intent}`]
    } else {
      const intentMethods = (methods as readonly Method.AnyServer[]).filter(
        (m) => m.intent === mi.intent,
      )
      const grouped = createGroupedHandler(intentMethods)
      // Offers built together (for example one per currency) share one extensions object.
      const extensions = intentMethods[0]!.extensions
      if (extensions && intentMethods.every((m) => m.extensions === extensions))
        Object.assign(grouped, extensions)
      handlers[mi.intent] = grouped
    }
  }

  // Preserve distinct configured offers sharing a wire method, including nested handlers.
  for (const key of new Set(methods.filter((m) => !m.alias).map((m) => `${m.name}/${m.intent}`))) {
    const matching = methods.filter((m) => !m.alias && `${m.name}/${m.intent}` === key)
    if (matching.length < 2) continue
    const composed = createGroupedHandler(matching)
    Object.assign(composed, matching[0]!.extensions)
    handlers[key] = composed
  }

  // Build nested handlers: mppx.tempo.charge(...)
  for (const mi of methods) {
    if (!handlers[mi.name]) handlers[mi.name] = {}
    const key = mi.alias ? `${mi.name}/${mi.alias}` : `${mi.name}/${mi.intent}`
    const fn = handlers[key] as AnyMethodFn & { _method?: Method.AnyServer }
    fn._method ??= mi
    ;(handlers[mi.name] as Record<string, unknown>)[mi.alias ?? mi.intent] = fn
  }

  // Build challenge generators: mppx.challenge.tempo.charge(...)
  const challengeHandlers: Record<string, Record<string, unknown>> = {}
  for (const mi of methods) {
    if (!challengeHandlers[mi.name]) challengeHandlers[mi.name] = {}
    if (challengeHandlers[mi.name]![mi.alias ?? mi.intent]) continue
    challengeHandlers[mi.name]![mi.alias ?? mi.intent] = createChallengeFn({
      challengeNonce,
      credentialHeader,
      defaults: mi.defaults,
      method: mi,
      realm,
      request: mi.request as never,
      secretKey,
    })
  }

  async function prepareStandaloneCredential(
    input: string | Credential.Credential,
    options: VerifyCredentialOptions | undefined,
    parameters: { emitFailures?: boolean | undefined; requireValidate?: boolean | undefined } = {},
  ) {
    const credential = hydrateCredentialMeta(
      typeof input === 'string' ? Credential.deserializeReceived(input) : input,
    )

    const emitFailures = parameters.emitFailures === true
    const { method: credMethod, intent: credIntent } = credential.challenge
    const methodCandidates = (methods as readonly Method.AnyServer[]).filter(
      (m) => m.name === credMethod && m.intent === credIntent,
    )
    let mi = methodCandidates[0]
    const eventMethod =
      mi ?? ({ intent: credIntent, name: credMethod } satisfies ServerMethodDescriptor)

    const emitStandalonePaymentFailed = async (failure: {
      challenge: Challenge.Challenge
      credential: Credential.Credential | null
      error: Errors.PaymentError
      request: Record<string, unknown>
      submittedChallenge?: Challenge.Challenge | undefined
    }) => {
      if (!emitFailures) return
      await serverEvents.emit(
        'payment.failed',
        createPaymentFailedContext({
          capturedRequest: options?.capturedRequest,
          challenge: failure.challenge,
          credential: failure.credential,
          error: failure.error,
          method: eventMethod,
          request: failure.request,
          submittedChallenge: failure.submittedChallenge,
        }) as never,
      )
    }

    const fail = async (
      error: Errors.PaymentError,
      failure: {
        credential?: Credential.Credential | null | undefined
        request?: Record<string, unknown> | undefined
        submittedChallenge?: Challenge.Challenge | undefined
      } = {},
      thrown: unknown = error,
    ): Promise<never> => {
      await emitStandalonePaymentFailed({
        challenge: credential.challenge,
        credential: failure.credential ?? credential,
        error,
        request: failure.request ?? (credential.challenge.request as Record<string, unknown>),
        submittedChallenge: failure.submittedChallenge ?? credential.challenge,
      })
      throw thrown
    }

    if (!mi) {
      await fail(
        new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason: `no registered method for ${credMethod}/${credIntent}`,
        }),
      )
    }

    if (!Challenge.verify(credential.challenge, { secretKey: secretKeys })) {
      await fail(
        new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason: 'challenge was not issued by this server',
        }),
      )
    }

    if (methodCandidates.length > 1) {
      const matches = narrowToChallengeCurrency(
        [
          ...new Set(
            methodCandidates.filter((candidate) =>
              matchesStandaloneMethod(candidate, credential.challenge.request, options?.request),
            ),
          ),
        ],
        credential.challenge.request,
      )
      if (matches.length !== 1)
        await fail(
          new Errors.InvalidChallengeError({
            id: credential.challenge.id,
            reason:
              matches.length === 0
                ? 'no configured method matches the challenge request'
                : 'multiple configured methods match the challenge request; use a configured route handler',
          }),
        )
      mi = matches[0]!
    }

    // Checked against the method that matched: only it knows how long after expiry it accepts
    // the credential.
    try {
      CredentialExpiry.assertFor(mi, credential)
    } catch (e) {
      if (e instanceof Errors.PaymentError) await fail(e)
      throw e
    }

    if (parameters.requireValidate && !mi.validate)
      await fail(
        new Errors.VerificationFailedError({
          details: { intent: credIntent, method: credMethod },
          reason: `${credMethod}/${credIntent} does not support non-mutating credential validation`,
        }),
      )

    let parsedCredential!: Credential.Credential
    try {
      parsedCredential = withParsedCredentialPayload(
        credential,
        mi.schema.credential.payload.parse(credential.payload),
      )
    } catch (e) {
      await fail(new Errors.InvalidPayloadError(), {}, e)
    }

    const expectedMeta = Scope.merge({ meta: options?.meta, scope: options?.scope })

    if (options?.scope !== undefined && Scope.read(credential.challenge.meta) !== options.scope) {
      await fail(
        new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason: "credential scope does not match this route's requirements",
        }),
        { credential: parsedCredential },
      )
    }

    const shouldValidateRoute =
      options?.capturedRequest !== undefined ||
      options?.meta !== undefined ||
      options?.realm !== undefined ||
      options?.request !== undefined
    const expectedRealm = options?.realm ?? realm

    if (
      (expectedRealm === undefined && options?.capturedRequest === undefined) ||
      (expectedRealm !== undefined && credential.challenge.realm !== expectedRealm)
    )
      await fail(
        new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason:
            'standalone verification requires a matching configured realm or trusted route context',
        }),
        { credential: parsedCredential },
      )

    let parsedRequest = credential.challenge.request as Record<string, unknown>
    let request: z.input<typeof mi.schema.request>
    try {
      request = shouldValidateRoute
        ? await resolveRouteChallenge({
            capturedRequest: options?.capturedRequest,
            credential: parsedCredential,
            defaults: mi.defaults,
            expires: credential.challenge.expires,
            header: credential.challenge.header,
            meta: expectedMeta,
            method: mi,
            realm: expectedRealm,
            request: mi.request as never,
            routeRequest: options?.request ?? {},
            secretKey: secretKey!,
          }).then((resolved) => {
            const mismatch = getChallengeBindingMismatch(
              resolved.challenge,
              credential.challenge,
              mi.stableBinding as never,
            )
            if (mismatch)
              throw new Errors.InvalidChallengeError({
                id: credential.challenge.id,
                reason: `credential ${mismatch} does not match this route's requirements`,
              })

            parsedRequest = resolved.parsedRequest
            return resolved.request as z.input<typeof mi.schema.request>
          })
        : (credential.challenge.request as z.input<typeof mi.schema.request>)
    } catch (e) {
      if (e instanceof Errors.PaymentError)
        await fail(e, {
          credential: parsedCredential,
          request: credential.challenge.request as Record<string, unknown>,
        })
      throw e
    }

    const envelope = options?.capturedRequest
      ? ({
          capturedRequest: options.capturedRequest,
          challenge: credential.challenge,
          credential: parsedCredential,
          request: parsedRequest,
        } as Method.VerifiedChallengeEnvelope)
      : undefined

    return {
      credential,
      envelope,
      eventMethod,
      method: mi,
      parsedCredential,
      parsedRequest,
      request,
      requestInput: shouldValidateRoute ? request : undefined,
    }
  }

  async function validateCredentialFn(
    input: string | Credential.Credential,
    options?: VerifyCredentialOptions,
  ): Promise<Method.Validation> {
    const prepared = await prepareStandaloneCredential(input, options, { requireValidate: true })
    return prepared.method.validate!({
      credential: prepared.parsedCredential,
      envelope: prepared.envelope,
      operation: 'validate',
      request: prepared.request,
    } as never)
  }

  // broadcastCredential: single-call end-to-end validation and broadcast
  async function broadcastCredentialFn(
    input: string | Credential.Credential,
    options?: VerifyCredentialOptions,
  ): Promise<Receipt.Receipt> {
    const prepared = await prepareStandaloneCredential(input, options, { emitFailures: true })
    const {
      method: mi,
      parsedCredential,
      parsedRequest,
      request,
      requestInput,
      envelope,
    } = prepared

    const emitStandalonePaymentFailed = async (parameters: {
      challenge: Challenge.Challenge
      credential: Credential.Credential | null
      error: Errors.PaymentError
      request: Record<string, unknown>
      submittedChallenge?: Challenge.Challenge | undefined
    }) => {
      await serverEvents.emit(
        'payment.failed',
        createPaymentFailedContext({
          capturedRequest: options?.capturedRequest,
          challenge: parameters.challenge,
          credential: parameters.credential,
          error: parameters.error,
          method: prepared.eventMethod,
          request: parameters.request,
          submittedChallenge: parameters.submittedChallenge,
        }) as never,
      )
    }

    let receipt: Receipt.Receipt
    let validation: Method.Validation | undefined
    try {
      if (mi.broadcast && mi.validate)
        validation = await mi.validate({
          credential: parsedCredential,
          envelope,
          operation: 'broadcast',
          request,
        } as never)
      const broadcast = mi.broadcast ?? mi.verify
      receipt = await broadcast({ credential: parsedCredential, envelope, request } as never)
    } catch (e) {
      const error =
        e instanceof Errors.PaymentError ? e : new Errors.InternalPaymentError({ cause: e })
      await emitStandalonePaymentFailed({
        challenge: prepared.credential.challenge,
        credential: parsedCredential,
        error,
        request: parsedRequest,
        submittedChallenge: prepared.credential.challenge,
      })
      throw e
    }

    await serverEvents.emit(
      'payment.success',
      createPaymentSuccessContext({
        capturedRequest: options?.capturedRequest,
        challenge: prepared.credential.challenge,
        credential: parsedCredential,
        envelope,
        method: mi,
        payer: validation?.payer,
        receipt,
        request: parsedRequest,
        ...(requestInput !== undefined && { requestInput }),
      }) as never,
      mi,
    )

    return receipt
  }

  const verifyCredentialFn = broadcastCredentialFn

  function composeFn(
    ...entries: readonly [
      Method.AnyServer | AnyMethodFnWithMethod | string,
      Record<string, unknown>,
    ][]
  ) {
    const isMcp = transport.name === 'mcp' || transport.name === 'mcp-sdk'
    if (transport.name !== 'http' && !isMcp)
      throw new Error('compose() only supports HTTP and MCP transports')
    if (entries.length === 0) throw new Error('compose() requires at least one entry')
    const configured = entries.map(([methodOrKey, options]) => {
      const method =
        typeof methodOrKey === 'string'
          ? undefined
          : typeof methodOrKey === 'function'
            ? methodOrKey._method
            : methodOrKey
      const key =
        typeof methodOrKey === 'string'
          ? methodOrKey
          : `${method!.name}/${method!.alias ?? method!.intent}`
      const handlerFn =
        typeof methodOrKey === 'function' && handlers[key] === methodOrKey
          ? methodOrKey
          : method
            ? methodHandlers.get(method)
            : (handlers[key] as AnyMethodFn | undefined)
      if (!handlerFn)
        throw new Error(`No handler for "${key}". Is this method in your methods array?`)
      const configuredMethod = (handlerFn as AnyMethodFnWithMethod)._method
      if (
        isMcp &&
        configuredMethod?.transport &&
        configuredMethod.transport.name !== transport.name
      )
        throw new Error('MCP compose() requires methods using the configured MCP transport')
      if (isMcp && configuredMethod?.canOffer)
        throw new Error('MCP compose() does not support HTTP canOffer hooks')
      return handlerFn(options)
    })
    if (isMcp)
      return composeMcpHandlers(
        configured as ConfiguredHandler<Transport.Mcp | Transport.McpSdk>[],
        transport as Transport.Mcp | Transport.McpSdk,
      )
    return composeHandlers(
      configured as ConfiguredHandler[],
      undefined,
      selectOffers as SelectOffers<readonly Method.AnyServer[]> | undefined,
    )
  }

  function onChallengeCreated(
    handler: ServerEventHandler<FlattenMethods<methods>, transport, 'challenge.created'>,
  ) {
    return serverEvents.on('challenge.created', handler)
  }

  function onPaymentFailed(
    handler: ServerEventHandler<FlattenMethods<methods>, transport, 'payment.failed'>,
  ) {
    return serverEvents.on('payment.failed', handler)
  }

  function onPaymentSuccess(
    handler: ServerEventHandler<FlattenMethods<methods>, transport, 'payment.success'>,
  ) {
    return serverEvents.on('payment.success', handler)
  }

  return {
    methods,
    challenge: challengeHandlers,
    compose: composeFn,
    on: serverEvents.on,
    onChallengeCreated,
    onPaymentFailed,
    onPaymentSuccess,
    realm: realm as string | undefined,
    broadcastCredential: broadcastCredentialFn,
    transport,
    validateCredential: validateCredentialFn,
    verifyCredential: verifyCredentialFn,
    ...handlers,
  } as never
}

export declare namespace create {
  type Config<
    methods extends Methods = Methods,
    transport extends Transport.AnyTransport = Transport.Http,
  > = {
    /**
     * Adds a fresh random nonce to every Challenge's `opaque` under `_mpp_nonce`, so each
     * Challenge gets a unique ID. Route matching ignores it.
     *
     * With `false`, requests for the same route with the same `expires` get the same Challenge
     * ID, so a payment bound to that ID could be redeemed by whichever requester presents it
     * first. Tempo charge then accepts only pull (`transaction`) credentials and rejects push
     * (`hash`, Zone) and proof credentials, so set its `supportedModes` to `['pull']`.
     * @default true
     */
    challengeNonce?: boolean | undefined
    /** Array of configured methods. @example [tempo()] */
    methods: methods
    /**
     * Answers 400 instead of issuing a Challenge or accepting a Credential when the request didn't
     * arrive over HTTPS. Loopback hosts (`localhost`, `127.0.0.0/8`, `::1`) stay allowed. Behind a
     * TLS-terminating proxy, have it set `X-Forwarded-Proto`: its first value then decides.
     * @default true when the `MPP_REQUIRE_HTTPS` environment variable is `1` or `true`, else false
     */
    requireHttps?: boolean | undefined
    /** Uses `Payment-Authorization` for Payment credentials so `Authorization` remains available for application authentication. */
    requiresAuth?: transport extends Transport.Http ? boolean | undefined : never
    /** Server realm (e.g., hostname). Resolution order: explicit value > env vars (`MPP_REALM`, `FLY_APP_NAME`, `VERCEL_URL`, etc.) > request URL hostname > `"MPP Payment"`. */
    realm?: string | undefined
    /**
     * Secret key for HMAC-bound challenge IDs for stateless verification. Must be at least 32 bytes. Auto-detected from `MPP_SECRET_KEY` environment variable.
     *
     * To rotate the key, pass an array with the new key first and the previous keys after it:
     * Challenges are issued with the first key and verified against every key, so Challenges
     * issued before the rotation stay valid until they expire.
     *
     * @example [newSecretKey, previousSecretKey]
     */
    secretKey?: string | readonly string[] | undefined
    /** Selects a subset of composed HTTP offers before challenges are issued. Authenticated Payment credentials bypass this hook; native transport credentials must remain eligible. */
    selectOffers?: transport extends Transport.Http
      ? SelectOffers<FlattenMethods<methods>> | undefined
      : never
    /** Transport to use. @default Transport.http() */
    transport?: transport | undefined
  }
}

/**
 * Parses a route's payment options when the route is defined. A Zod error's message is its issue
 * array as JSON, so rethrow it as one readable line naming the route's method and each bad field.
 */
/**
 * Whether a request schema (an object, possibly piped, optional or intersected) declares `key`
 * itself.
 */
function requestSchemaHasKey(schema: unknown, key: string, depth = 0): boolean {
  const def = (schema as any)?._zod?.def
  if (!def || depth > 8) return false
  if (def.type === 'object') return Object.hasOwn(def.shape ?? {}, key)
  if (def.type === 'pipe') return requestSchemaHasKey(def.in, key, depth + 1)
  if (def.type === 'optional' || def.type === 'nullable')
    return requestSchemaHasKey(def.innerType, key, depth + 1)
  if (def.type === 'intersection')
    return (
      requestSchemaHasKey(def.left, key, depth + 1) ||
      requestSchemaHasKey(def.right, key, depth + 1)
    )
  return false
}

/** Adds `private` to a `Cache-Control` value, as the HTTP transport does for a Receipt. */
function withPrivateCacheControl(value: string | null): string {
  if (!value) return 'private'
  const directives = value.split(',').map((directive) => directive.trim().toLowerCase())
  return directives.includes('private') ? value : `${value}, private`
}

/** Seconds an after-handler authorization must stay valid past admission, to settle it later. */
const afterHandlerMinValidSeconds = 60n

/** Most pending claims, and most settled claims, kept at once (each key is under 200 bytes). */
const maxAfterHandlerClaims = 100_000

/**
 * Process-local claims on Credentials answered by `settle: 'after-handler'` routes, so one
 * Credential runs the paid handler once. Shared by every route in the process, since framework
 * middleware defines its route again on each request. A claim ends when it is released (nothing
 * was charged) or when its Challenge expires (default: 15 minutes).
 */
const afterHandlerClaims = createCredentialClaims()

/**
 * Pending claims (handler not settled yet) are never evicted: when they are full, new Credentials
 * are refused until some finish. Settled claims are evicted oldest first, since the token has spent
 * their nonce and the facilitator's `/verify` refuses a copy anyway. @internal
 */
export function createCredentialClaims(maxClaims = maxAfterHandlerClaims) {
  const pending = new Map<string, number>()
  const settled = new Map<string, number>()
  // Expired claims are swept at most once a minute, so a claim costs O(1) on average.
  let nextSweep = 0
  let nextFullSweep = 0
  const sweep = (now: number) => {
    for (const claims of [pending, settled])
      for (const [key, until] of claims) if (until <= now) claims.delete(key)
  }
  return {
    /** Returns `'replayed'` for a live claim, `'full'` when too many claims are pending. */
    claim(id: string, expires: string | undefined): true | 'full' | 'replayed' {
      const now = Date.now()
      if (now >= nextSweep) {
        sweep(now)
        nextSweep = now + 60_000
      }
      for (const claims of [pending, settled]) {
        const until = claims.get(id)
        if (until === undefined) continue
        if (until > now) return 'replayed'
        claims.delete(id)
      }
      // When full, expired claims are swept at most once a second, so refusing stays O(1) on average.
      if (pending.size >= maxClaims && now >= nextFullSweep) {
        sweep(now)
        nextFullSweep = now + 1_000
      }
      if (pending.size >= maxClaims) return 'full'
      const until = expires ? Date.parse(expires) : Number.NaN
      pending.set(id, Number.isFinite(until) && until > now ? until : now + 15 * 60_000)
      return true
    },
    /** Marks a claim as settled, which lets it be evicted once settled claims are full. */
    settle(id: string) {
      const until = pending.get(id)
      if (until === undefined) return
      pending.delete(id)
      settled.set(id, until)
      if (settled.size <= maxClaims) return
      // Evicts the oldest tenth in one pass, so eviction costs O(1) per claim on average.
      let evict = Math.max(1, Math.floor(maxClaims / 10))
      for (const key of settled.keys()) {
        if (evict-- <= 0) break
        settled.delete(key)
      }
    },
    release(id: string) {
      pending.delete(id)
    },
  }
}

function routeRequest(method: Method.AnyServer, request: Record<string, unknown>) {
  try {
    return PaymentRequest.fromMethod(method, request as never)
  } catch (error) {
    if (!(error instanceof z.core.$ZodError)) throw error
    const issues = error.issues
      .map(
        (issue) =>
          (issue.path.length ? `${issue.path.map(pathSegment).join('.')}: ` : '') +
          oneLine(issue.message),
      )
      .join('; ')
    throw new TypeError(`Invalid ${method.name}/${method.intent} route options. ${issues}`, {
      cause: error,
    })
  }
}

/** A path key that's a plain identifier or index as is; anything else quoted, so it stays on one line. */
function pathSegment(segment: PropertyKey): string {
  if (typeof segment === 'number') return String(segment)
  if (typeof segment === 'string' && /^[\w$-]+$/.test(segment)) return segment
  return JSON.stringify(String(segment))
}

/** Escapes line breaks and other control characters, so an issue message can't start a new log line. */
function oneLine(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: escaping them is the point
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, (c) => JSON.stringify(c).slice(1, -1))
}

function createMethodFn<
  method extends Method.Method,
  transport extends Transport.AnyTransport,
  defaults extends Record<string, unknown>,
>(
  parameters: createMethodFn.Parameters<method, transport, defaults>,
): createMethodFn.ReturnType<method, transport, defaults>
// biome-ignore lint/correctness/noUnusedVariables: _
function createMethodFn(parameters: createMethodFn.Parameters): createMethodFn.ReturnType {
  const {
    authorize,
    challengeNonce,
    credentialHeader,
    defaults,
    events,
    method,
    preflight,
    realm,
    rebuildChallengeOnFailure,
    requireHttps,
    respond,
    secretKey,
    secretKeys,
    broadcast,
    stableBinding,
    transport,
    validate,
    verify,
  } = parameters

  // One implementation for both overloads: the `settle` option picks the response shape at runtime.
  return ((routeOptions: Parameters<createMethodFn.ReturnType>[0]) => {
    const { identity, ...options } = routeOptions as typeof routeOptions & {
      identity?: Identity.Route | undefined
    }
    const identityRoute = IdentityServer.route(identity)
    const paymentCheck = identityRoute.payment
    const identityRequirements = paymentCheck?.requires ?? []
    const hasIdentity = identityRoute.request.length > 0 || paymentCheck !== undefined
    // A verifier that reads Authorization would lose its credential to the Payment Credential.
    if (
      (identityRoute.request.some((verifier) => verifier.authorization) ||
        paymentCheck?.authorization) &&
      credentialHeader !== Constants.Headers.paymentAuthorization
    )
      throw new TypeError(
        'An identity verifier on this route reads Authorization: create the server with requiresAuth: true.',
      )
    // Preflight hooks (e.g. session bootstrap) issue and settle their own challenges, which
    // the payment check cannot see; reject the combination instead of skipping identity.
    if (paymentCheck && preflight)
      throw new TypeError(
        `Payment-stage identity is not supported on ${method.name}/${method.intent} routes with a preflight hook.`,
      )
    // The HTML checkout cannot answer identity requirements, and it pays before resubmitting, so
    // a browser would pay and then be rejected.
    if (paymentCheck && method.html)
      throw new TypeError(
        `Payment-stage identity is not supported on ${method.name}/${method.intent} routes with the HTML checkout.`,
      )
    const { description, meta, scope, ...rest } = options
    // A boolean `digest` is the route option; any other value is a custom Method's own `digest`
    // request input, which stays in the request.
    const digest = typeof rest.digest === 'boolean' ? rest.digest : undefined
    if (digest !== undefined) delete rest.digest
    // `settle` is the route option unless the Method's request has a `settle` input of its own.
    const settleOption =
      'settle' in rest && !requestSchemaHasKey(method.schema.request, 'settle')
        ? rest.settle
        : undefined
    if ('settle' in rest && settleOption !== undefined) delete rest.settle
    if (
      settleOption !== undefined &&
      settleOption !== 'after-handler' &&
      settleOption !== 'before-handler'
    )
      throw new TypeError(
        `Invalid settle option ${JSON.stringify(settleOption)}: use 'before-handler' or 'after-handler'.`,
      )
    const settleAfterHandler = settleOption === 'after-handler'
    if (settleAfterHandler) {
      // Only mppx's own evm charge with an x402 facilitator: its `/verify` checks the payer can
      // pay before the handler runs. Sessions, management Credentials (`respond`) and custom
      // settlers can't wait for the handler.
      if (
        method.name !== 'evm' ||
        method.intent !== 'charge' ||
        !(method as { _verifiesBeforeSettle?: boolean })._verifiesBeforeSettle ||
        !(broadcast && validate) ||
        respond
      )
        throw new TypeError(
          `${method.name}/${method.intent} can't settle after the handler: settle: 'after-handler' supports evm charges settled by an x402 facilitator only.`,
        )
      // The HTTP transport, or the evm charge's own HTTP transport (`evm-http`).
      if (transport.name !== 'http' && transport.name !== 'evm-http')
        throw new TypeError("settle: 'after-handler' needs the HTTP transport.")
      // x402 clients sign for `maxTimeoutSeconds`: leave room for signing, the trip and the handler
      // beyond the validity the route requires, or no Credential could be admitted.
      const maxTimeoutSeconds = (method as { _maxTimeoutSeconds?: number })._maxTimeoutSeconds
      if (
        maxTimeoutSeconds !== undefined &&
        maxTimeoutSeconds < Number(afterHandlerMinValidSeconds) * 2
      )
        throw new TypeError(
          `settle: 'after-handler' needs x402 maxTimeoutSeconds of at least ${Number(afterHandlerMinValidSeconds) * 2}, but the evm charge has ${maxTimeoutSeconds}.`,
        )
    }
    const staticMeta = Scope.merge({ meta, scope })
    const internal = {
      ...method,
      ...defaults,
      ...options,
      ...(staticMeta !== undefined ? { meta: staticMeta } : {}),
      name: method.name,
      intent: method.intent,
      html: method.html,
      credentialHeaders: [
        ...new Set([
          credentialHeader ?? Constants.Headers.authorization,
          ...(transport.credentialHeaders ?? []),
        ]),
      ],
      _canonicalRequest: routeRequest(method, { ...defaults, ...rest }),
      _digest: digest === true,
      _settleAfterHandler: settleAfterHandler,
      _identity: hasIdentity,
      _identityHeaders: IdentityServer.headersOf([...identityRoute.request, paymentCheck]),
      _paymentCheck: paymentCheck,
      _requireHttps: requireHttps,
      _stableBinding: stableBinding as never,
      _transport: transport,
    } as unknown as ConfiguredHandler['_internal']
    Object.defineProperty(internal, '_method', { value: method })

    const handler = async (
      input: Transport.InputOf,
      context?: unknown,
    ): Promise<MethodFn.Response> => {
      // Challenges and Credentials don't cross plain HTTP when HTTPS is required.
      if (requireHttps && input instanceof globalThis.Request && !Https.allowsRequest(input))
        return { challenge: Https.refusal(), status: 402 } as MethodFn.Response
      // `compose` passes one identity context to every offer it calls, so each verifier runs
      // at most once per request; a route called directly creates its own.
      const identityContext = IdentityServer.contextOf(context)
      if (hasIdentity && !(input instanceof globalThis.Request))
        throw new TypeError('Route identity requires the HTTP transport.')
      let identityState = IdentityServer.transition(IdentityServer.initial, {
        type: 'verified',
        outcome:
          identityRoute.request.length > 0
            ? await IdentityServer.verify(
                identityContext,
                input as globalThis.Request,
                identityRoute.request,
              )
            : IdentityServer.none,
      })
      if (identityState.phase === 'rejected')
        return identityRejection(identityState, {
          credential: Transport.paymentCredentialCount((input as globalThis.Request).headers) > 0,
        })
      // Runs the payment check (if any) for a Challenge: on the paid retry with its Credential,
      // or without one before `authorize`.
      const checkIdentity = async (
        challenge: Challenge.Challenge,
        credential: Credential.Credential | undefined,
        options: { readonly challengeFromTransport?: boolean } = {},
      ) => {
        identityState = IdentityServer.transition(identityState, {
          type: 'pay',
          challenge,
          credential,
        })
        identityState = IdentityServer.transition(identityState, {
          type: 'checked',
          outcome: !paymentCheck
            ? IdentityServer.none
            : options.challengeFromTransport
              ? // Fails closed before settlement: the client proved nothing bound to this Challenge.
                IdentityServer.decide([
                  {
                    status: 'invalid',
                    reason: "This route's identity payment check does not accept x402 credentials.",
                  },
                ])
              : await IdentityServer.check(identityContext, paymentCheck, {
                  challenge,
                  credential,
                  request: input as globalThis.Request,
                }),
        })
        return identityState
      }

      if (method.html && isServiceWorkerRequest(input))
        return {
          status: 402,
          challenge: createServiceWorkerResponse(),
        } as MethodFn.Response<Transport.Http>

      let expires =
        'expires' in options
          ? normalizeExpires(options.expires as z.DatetimeInput | undefined)
          : Expires.minutes(5)
      const capturedRequest = await captureRequest(transport, input)
      const effectiveMeta =
        scope === undefined && input instanceof globalThis.Request
          ? Scope.merge({ meta: staticMeta, scope: Scope.get(input) })
          : staticMeta
      const challengeMeta = effectiveMeta

      // Extract credential once — getCredential may have side effects (e.g. SSE transports).
      let [credential, credentialError] = (() => {
        try {
          const credential = transport.getCredential(input) as Credential.Credential | null
          return [credential ? hydrateCredentialMeta(credential) : null, undefined] as const
        } catch (e) {
          return [null, e as Error] as const
        }
      })()

      // More than one Payment credential is a bad request (400, no Challenge), even on routes
      // whose preflight would otherwise answer a credential-less request with its own Challenge.
      if (
        preflight &&
        !(credentialError instanceof Errors.MultipleCredentialsError) &&
        input instanceof globalThis.Request
      ) {
        const response = await preflight({
          capturedRequest,
          credential,
          expires,
          input,
          options: { ...defaults, ...rest },
          realm: realm ?? new URL(input.url).hostname ?? 'MPP Payment',
          secretKey,
          secretKeys,
        } as never)
        if (response) {
          if (response.status === 402) return { challenge: response, status: 402 }
          return {
            status: 200,
            identity: IdentityServer.results(identityState),
            withReceipt() {
              return response
            },
          } as MethodFn.Response
        }
      }

      const emitChallenge = async (parameters: {
        challenge: Challenge.Challenge
        credential?: Credential.Credential | null | undefined
        error?: Errors.PaymentError | undefined
        html?: Method.Method['html'] | undefined
        request: Record<string, unknown>
      }) => {
        let response = await transport.respondChallenge({
          challenge: parameters.challenge,
          input,
          ...(parameters.error && { error: parameters.error }),
          ...(parameters.html && { html: parameters.html }),
        })
        // A route with a payment check rejects x402 Credentials, so it does not offer x402.
        if (
          paymentCheck &&
          response instanceof globalThis.Response &&
          response.headers.has(x402_Types.paymentRequiredHeader)
        )
          response = withoutX402Offer(response) as typeof response
        // Every 402 of a route with a payment check lists the identities it requires.
        const challenged = IdentityServer.transition(identityState, {
          type: 'challenge',
          requirements: identityRequirements,
        })
        identityState = challenged
        if (
          challenged.phase === 'challenged' &&
          challenged.requirements.length > 0 &&
          response instanceof globalThis.Response
        )
          response = withIdentityRequirements(response, challenged.requirements) as typeof response
        // The payment check's own 402 headers, even when it lists no identity requirements.
        if (response instanceof globalThis.Response)
          response = (await withPaymentCheckHeaders(response, paymentCheck)) as typeof response
        if (isIssuedChallengeResponse(response))
          await events.emit(
            'challenge.created',
            createChallengeContext({
              capturedRequest,
              challenge: parameters.challenge,
              credential: parameters.credential,
              error: parameters.error,
              input,
              method,
              request: parameters.request,
            }) as never,
          )
        return response
      }

      const emitPaymentFailed = async (parameters: {
        challenge: Challenge.Challenge
        credential: Credential.Credential | null
        error: Errors.PaymentError
        request: Record<string, unknown>
        retryChallenge?: Challenge.Challenge | undefined
        submittedChallenge?: Challenge.Challenge | undefined
      }) => {
        await events.emit(
          'payment.failed',
          createPaymentFailedContext({
            capturedRequest,
            challenge: parameters.challenge,
            credential: parameters.credential,
            error: parameters.error,
            input,
            method,
            request: parameters.request,
            retryChallenge: parameters.retryChallenge,
            submittedChallenge: parameters.submittedChallenge,
          }) as never,
        )
      }

      // More than one Payment credential gets a 400 without a Challenge, so its body is not hashed.
      const bodyDigest =
        digest && !(credentialError instanceof Errors.MultipleCredentialsError)
          ? await computeBodyDigest(input)
          : undefined
      // The default expiry counts from when the body has arrived, not from before its upload.
      if (bodyDigest !== undefined && !('expires' in options)) expires = Expires.minutes(5)
      const routeChallenge = await resolveRouteChallenge({
        capturedRequest,
        challengeNonce,
        credential,
        defaults,
        description,
        digest: bodyDigest,
        expires,
        header: credentialHeader,
        meta: challengeMeta,
        method,
        realm,
        request: parameters.request,
        routeRequest: rest,
        secretKey,
      }).catch(async (e) => {
        if (!(e instanceof Errors.PaymentError)) throw e
        const challenge = createFallbackChallenge({
          capturedRequest,
          challengeNonce,
          defaults: defaults ?? {},
          description,
          digest: bodyDigest,
          expires,
          header: credentialHeader,
          meta: challengeMeta,
          method,
          realm,
          routeRequest: rest,
          secretKey,
        })
        if (credential)
          await emitPaymentFailed({
            challenge,
            credential,
            error: e,
            request: challenge.request,
            retryChallenge: challenge,
            submittedChallenge: credential.challenge,
          })
        const response = await emitChallenge({
          challenge,
          credential,
          request: challenge.request,
          error: e,
          html: method.html,
        })
        return { response }
      })
      if ('response' in routeChallenge) return { challenge: routeChallenge.response, status: 402 }
      const { challenge, parsedRequest, request } = routeChallenge

      // A transport that builds the Credential's Challenge itself (x402, whose Credentials name
      // no Challenge) leaves nothing the client proved a payment check against.
      let challengeFromTransport = false
      if (credential && transport.bindCredential) {
        const submitted = credential.challenge
        try {
          credential = hydrateCredentialMeta(
            (await transport.bindCredential({
              challenge,
              credential,
              input,
            })) as Credential.Credential,
          )
          challengeFromTransport = credential.challenge.id !== submitted.id
        } catch (e) {
          credential = null
          credentialError = e as Error
        }
      }

      // Credential was provided but malformed
      if (credentialError) {
        const reason = getSafeCredentialReason(credentialError)
        const error =
          credentialError instanceof Errors.PaymentError
            ? credentialError
            : reason
              ? new Errors.MalformedCredentialError({ reason: reason.replace(/\.$/, '') })
              : new Errors.InternalPaymentError({ cause: credentialError })
        await emitPaymentFailed({
          challenge,
          credential: null,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
        })
        const response = await emitChallenge({
          challenge,
          credential: null,
          request: parsedRequest,
          error,
          html: method.html,
        })
        return { challenge: response, status: 402 }
      }

      const success = (
        receiptData: Receipt.Receipt,
        options: {
          challengeId?: string | undefined
          credentialForReceipt?: Credential.Credential | undefined
          envelopeForReceipt?: Method.VerifiedChallengeEnvelope | undefined
          managementResponse?: globalThis.Response | undefined
        } = {},
      ): MethodFn.Response => {
        const {
          challengeId = challenge.id,
          credentialForReceipt = { challenge, payload: {} } as Credential.Credential,
          envelopeForReceipt,
          managementResponse,
        } = options

        const result = {
          status: 200,
          challenge,
          identity: IdentityServer.results(identityState),
          withReceipt<response>(response?: response) {
            if (managementResponse) {
              return transport.respondReceipt({
                challengeId,
                credential: credentialForReceipt,
                ...(envelopeForReceipt ? { envelope: envelopeForReceipt } : {}),
                input,
                receipt: receiptData,
                response: managementResponse as never,
              }) as response
            }
            if (!response) throw new MissingReceiptResponseError()
            return transport.respondReceipt({
              challengeId,
              credential: credentialForReceipt,
              ...(envelopeForReceipt ? { envelope: envelopeForReceipt } : {}),
              input,
              receipt: receiptData,
              response: response as never,
            }) as response
          },
        } as const
        if (transport.supportsStreamingReceipts) streamingReceiptWrappers.add(result.withReceipt)
        return result
      }

      // No credential provided—issue challenge
      if (!credential) {
        // Authorization without a payment credential still requires the payment check: it runs
        // without a Credential, and only a valid result lets authorize run; otherwise the route
        // issues its 402.
        if (
          authorize &&
          input instanceof globalThis.Request &&
          (await checkIdentity(challenge, undefined)).phase === 'accepted'
        ) {
          try {
            const authorized = await authorize({
              challenge,
              input,
              request: challenge.request,
            } as never)
            if (authorized) {
              return success(authorized.receipt, {
                managementResponse: authorized.response,
              })
            }
          } catch (e) {
            if (!(e instanceof Errors.PaymentError))
              console.error('mppx: internal authorization error', e)
            const error =
              e instanceof Errors.PaymentError ? e : new Errors.InternalPaymentError({ cause: e })
            await emitPaymentFailed({
              challenge,
              credential: null,
              error,
              request: parsedRequest,
              retryChallenge: challenge,
            })
            const response = await emitChallenge({
              challenge,
              request: parsedRequest,
              error,
              html: method.html,
            })
            return { challenge: response, status: 402 }
          }
        }

        const error = new Errors.PaymentRequiredError({ description })
        const response = await emitChallenge({
          challenge,
          credential: null,
          request: parsedRequest,
          error,
          html: method.html,
        })
        return { challenge: response, status: 402 }
      }

      // ── Tier 1: HMAC provenance check (primary gate) ──────────────────
      //
      // Recompute the HMAC-SHA256 over the credential's echoed challenge
      // parameters (realm|method|intent|request|expires|digest|opaque) and
      // compare to the echoed `id`. This proves the challenge was issued by
      // this server with these exact parameters — including opaque/meta,
      // expires, and the full serialized request blob.
      //
      // This is the authoritative binding per §5.1.2.1.1 of the spec
      // (https://paymentauth.org/draft-httpauth-payment-00.html#section-5.1.2.1.1).
      // No database lookup is needed; the HMAC is stateless verification.
      if (!Challenge.verify(credential.challenge, { secretKey: secretKeys })) {
        const error = new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason: 'challenge was not issued by this server',
        })
        await emitPaymentFailed({
          challenge,
          credential,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
          submittedChallenge: credential.challenge,
        })
        const response = await emitChallenge({
          challenge,
          credential,
          request: parsedRequest,
          error,
          html: method.html,
        })
        return { challenge: response, status: 402 }
      }

      // ── Tier 2: Pinned field safety net ──────────────────────────────
      //
      // The HMAC check above (Tier 1) is the primary gate — it already
      // covers ALL challenge fields including opaque, digest, and the full
      // serialized request. So why this second check?
      //
      // The `request()` hook can produce credential-dependent output: for
      // example, `feePayer` may differ between the 402 challenge call (no
      // credential) and the credential-bearing call. This means the
      // recomputed challenge here has a different `request` blob — and
      // thus a different HMAC — than the original challenge the client
      // echoes back. The HMAC check above verifies the *echoed* challenge
      // was signed by us, but it cannot verify that the echoed challenge
      // matches *this route's current configuration* when the request
      // hook transforms fields between calls.
      //
      // This check compares the fields that MUST be stable across both
      // calls. That includes the economically significant request fields
      // plus `opaque`, which can carry route-scoping metadata (for example,
      // sibling route identity) that must not be replayable across handlers.
      // `expires` still is not pinned here because its default is generated
      // per invocation, and `digest` is already bound by the echoed HMAC.
      {
        const mismatch = getChallengeBindingMismatch(
          challenge,
          credential.challenge,
          stableBinding as never,
        )
        if (mismatch) {
          const error = new Errors.InvalidChallengeError({
            id: credential.challenge.id,
            reason: `credential ${mismatch} does not match this route's requirements`,
          })
          await emitPaymentFailed({
            challenge,
            credential,
            error,
            request: parsedRequest,
            retryChallenge: challenge,
            submittedChallenge: credential.challenge,
          })
          const response = await emitChallenge({
            challenge,
            credential,
            request: parsedRequest,
            error,
            html: method.html,
          })
          return { challenge: response, status: 402 }
        }
      }

      // A body digest bound into the Challenge must match this request's body, and a route that
      // binds the body accepts no Credential without one. A route that already hashed the body
      // compares against that digest rather than hashing it again.
      const submittedDigest = credential.challenge.digest
      if (
        submittedDigest === undefined
          ? bodyDigest !== undefined
          : bodyDigest !== undefined
            ? !constantTimeEqual(bodyDigest, BodyDigest_internal.normalize(submittedDigest))
            : !(await matchesBodyDigest(input, submittedDigest))
      ) {
        const error = new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason: 'request body does not match the challenge digest',
        })
        await emitPaymentFailed({
          challenge,
          credential,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
          submittedChallenge: credential.challenge,
        })
        // No payment page: the credential may already have paid, so clients need the
        // machine-readable problem to stop rather than pay the fresh Challenge.
        const response = await emitChallenge({
          challenge,
          credential,
          request: parsedRequest,
          error,
        })
        return { challenge: response, status: 402 }
      }

      const rejectExpiry = async (error: Errors.PaymentError) => {
        await emitPaymentFailed({
          challenge,
          credential,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
          submittedChallenge: credential.challenge,
        })
        const response = await emitChallenge({
          challenge,
          credential,
          request: parsedRequest,
          error,
        })
        return { challenge: response, status: 402 } as const
      }
      // Whether a Credential sent again after its payment settled (such as when its response was
      // lost) gets the original Receipt once, without settling again.
      const recoverable = PaymentReplay.applies(input, credential.challenge)
      // Reject credentials without expires (fail-closed) or with expired timestamp, unless this
      // same Credential already paid for this request: then it is recovered after the identity
      // check.
      let expired: Errors.PaymentExpiredError | undefined
      try {
        CredentialExpiry.assertFor(method, credential)
      } catch (error) {
        if (
          !recoverable ||
          !(error instanceof Errors.PaymentExpiredError) ||
          !(await PaymentReplay.recover(method, { capturedRequest, credential, take: false }))
        )
          return rejectExpiry(error as Errors.PaymentError)
        expired = error
      }
      // Validate payload structure against method schema
      let parsedCredential: Credential.Credential
      try {
        parsedCredential = withParsedCredentialPayload(
          credential,
          method.schema.credential.payload.parse(credential.payload),
        )
      } catch {
        const error = new Errors.InvalidPayloadError()
        await emitPaymentFailed({
          challenge,
          credential,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
          submittedChallenge: credential.challenge,
        })
        const response = await emitChallenge({
          challenge,
          credential,
          request: parsedRequest,
          error,
        })
        return { challenge: response, status: 402 }
      }

      const fields = {
        capturedRequest,
        challenge: credential.challenge,
        credential: parsedCredential,
        request: parsedRequest,
      }
      const envelope: Method.VerifiedChallengeEnvelope = Object.freeze(
        recoverable ? PaymentReplay.recoverable(fields) : fields,
      )

      // The payment check runs once against the answered Challenge, before settlement.
      const checked = await checkIdentity(credential.challenge, parsedCredential, {
        challengeFromTransport,
      })
      if (checked.phase === 'rejected') {
        const error = new Errors.VerificationFailedError({ reason: checked.rejection.reason })
        await emitPaymentFailed({
          challenge,
          credential: parsedCredential,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
          submittedChallenge: credential.challenge,
        })
        // The client may already have pushed this payment, so a fresh 402 would invite it to
        // pay again. Reject without a Challenge, like a replayed Credential.
        return identityRejection(checked, { credential: true })
      }

      const replay = (receipt: Receipt.Receipt) =>
        success(receipt, {
          challengeId: credential.challenge.id,
          credentialForReceipt: parsedCredential,
          envelopeForReceipt: envelope,
        })
      if (expired) {
        // Takes the one replay only after the identity check passed, so a failed check leaves it
        // for a retry.
        const recovered = await PaymentReplay.recover(method, {
          capturedRequest,
          credential,
          take: true,
        })
        return recovered ? replay(recovered) : rejectExpiry(expired)
      }

      // Answers a failed verification: re-issue the challenge so the client can retry.
      const fail = async (
        e: unknown,
        options: { recover?: boolean } = {},
      ): Promise<MethodFn.Response> => {
        // A duplicate of a Credential whose payment already settled for this request gets that
        // payment's Receipt once instead of the replay error, or the expiry error when its
        // Challenge expired while it was being verified.
        if (
          recoverable &&
          options.recover !== false &&
          (e instanceof Errors.CredentialReplayedError || e instanceof Errors.PaymentExpiredError)
        ) {
          const settled = await PaymentReplay.recover(method, {
            capturedRequest,
            credential,
            take: true,
          })
          if (settled) return replay(settled)
        }
        if (!(e instanceof Errors.PaymentError))
          console.error('mppx: internal verification error', e)
        const error =
          e instanceof Errors.PaymentError ? e : new Errors.InternalPaymentError({ cause: e })
        // Verify can retire what the request hook offered (a single-use recipient, a quote), so a
        // method that opts in rebuilds the retry Challenge without the Credential, as a fresh 402
        // would. Others reuse the original: their hooks can have side effects (minting keys).
        // A rebuild that fails or outlasts `retryChallengeTimeoutMs` falls back to the original.
        const retry =
          rebuildChallengeOnFailure && parameters.request
            ? await withRetryChallengeTimeout(
                resolveRouteChallenge({
                  capturedRequest,
                  challengeNonce,
                  credential: null,
                  defaults,
                  description,
                  digest: bodyDigest,
                  expires,
                  header: credentialHeader,
                  meta: challengeMeta,
                  method,
                  realm,
                  request: parameters.request,
                  routeRequest: rest,
                  secretKey,
                }),
              )
            : undefined
        const retryChallenge = retry?.challenge ?? challenge
        const retryRequest = retry?.parsedRequest ?? parsedRequest
        await emitPaymentFailed({
          challenge,
          credential: parsedCredential,
          error,
          request: parsedRequest,
          retryChallenge,
          submittedChallenge: credential.challenge,
        })
        const response = await emitChallenge({
          challenge: retryChallenge,
          credential: parsedCredential,
          request: retryRequest,
          error,
        })
        return { challenge: response, status: 402 }
      }

      // User-provided verification (e.g., check signature, submit tx, verify payment).
      const settle = async (): Promise<MethodFn.Response> => {
        let receiptData: Receipt.Receipt
        let validation: Method.Validation | undefined
        try {
          if (broadcast && validate)
            validation = await validate({
              credential: parsedCredential,
              envelope,
              operation: 'broadcast',
              request,
            } as never)
          const broadcastCredential = broadcast ?? verify
          receiptData = await broadcastCredential({
            credential: parsedCredential,
            envelope,
            request,
          } as never)
        } catch (e) {
          return fail(e)
        }

        // If the method's `respond` hook returns a Response, it means this
        // request is a management action (e.g. channel open, voucher POST)
        // and the user's route handler should NOT run. `withReceipt()` will
        // return the management response directly. If undefined, `withReceipt()`
        // expects the caller to pass the user handler's response instead.
        const managementResponse = respond
          ? await respond({
              credential: parsedCredential,
              envelope,
              input,
              receipt: receiptData,
              request,
            } as never)
          : undefined

        await events.emit(
          'payment.success',
          createPaymentSuccessContext({
            capturedRequest,
            challenge: credential.challenge,
            credential: parsedCredential,
            envelope,
            input,
            method,
            payer: validation?.payer,
            receipt: receiptData,
            request: parsedRequest,
            requestInput: request,
          }) as never,
          method,
        )

        return success(receiptData, {
          challengeId: credential.challenge.id,
          credentialForReceipt: parsedCredential,
          envelopeForReceipt: envelope,
          managementResponse,
        })
      }

      if (!settleAfterHandler) return settle()

      // settle: 'after-handler': check the Credential now without spending it, and settle only
      // when the handler's response is a success, so a failing handler charges nothing.
      // The Credential is claimed before the handler runs, so a copy of it, sent again or
      // concurrently, can't run the paid handler while this one is in flight or after it settled.
      // The claim lives in this process: across instances, settlement still accepts it only once.
      // Keyed on what the token itself spends once (chain, token, payer and EIP-3009 nonce), which
      // a copy repeats however its payload is re-encoded or its Challenge rebuilt (x402).
      const authorization = parsedCredential.payload as {
        from?: unknown
        nonce?: unknown
        validBefore?: unknown
      }
      const { currency, methodDetails } = parsedCredential.challenge.request as {
        currency?: unknown
        methodDetails?: { chainId?: unknown }
      }
      const claimKey = [
        'evm/charge',
        methodDetails?.chainId,
        currency,
        authorization?.from,
        authorization?.nonce,
      ]
        .map((part) => String(part).toLowerCase())
        .join(':')
      // The authorization must outlive the handler, or it could expire before it settles and the
      // handler would have run unpaid.
      let validBefore: bigint | undefined
      try {
        validBefore = BigInt(String(authorization?.validBefore))
      } catch {}
      if (
        validBefore === undefined ||
        validBefore < BigInt(Math.floor(Date.now() / 1000)) + afterHandlerMinValidSeconds
      )
        return fail(
          new Errors.VerificationFailedError({
            reason: `authorization must stay valid at least ${afterHandlerMinValidSeconds} seconds to settle after the handler`,
          }),
          { recover: false },
        )
      // A copy gets no Receipt replay either, which would run the handler without settling.
      const claimed = afterHandlerClaims.claim(claimKey, credential.challenge.expires)
      if (claimed === 'replayed')
        return fail(new Errors.CredentialReplayedError(), { recover: false })
      if (claimed === 'full')
        return fail(new Errors.InternalPaymentError({ retryAfter: 1 }), { recover: false })
      try {
        await validate!({
          credential: parsedCredential,
          envelope,
          operation: 'validate',
          request,
        } as never)
      } catch (e) {
        afterHandlerClaims.release(claimKey)
        return fail(e)
      }
      let settled: Promise<globalThis.Response> | undefined
      const withReceipt = (response?: unknown) => {
        // Answered synchronously, like a settled route's `withReceipt`, so callers that probe for
        // a management response with `withReceipt()` can catch it.
        if (!response) throw new MissingReceiptResponseError()
        const handlerResponse = response as globalThis.Response
        if (handlerResponse.status >= 400) {
          // Nothing was charged, so the Credential can be used again.
          if (!settled) afterHandlerClaims.release(claimKey)
          // Answered for one payer, like a settled route's response: keep it out of shared caches.
          const headers = new Headers(handlerResponse.headers)
          headers.set('Cache-Control', withPrivateCacheControl(headers.get('Cache-Control')))
          return Promise.resolve(
            new globalThis.Response(handlerResponse.body, {
              headers,
              status: handlerResponse.status,
              statusText: handlerResponse.statusText,
            }),
          )
        }
        settled ??= settle().then((result) => {
          if (result.status === 402) {
            afterHandlerClaims.release(claimKey)
            // The handler's response is replaced, so stop a body it already started.
            handlerResponse.body?.cancel().catch(() => {})
            return result.challenge as globalThis.Response
          }
          afterHandlerClaims.settle(claimKey)
          return result.withReceipt(handlerResponse as never) as globalThis.Response
        })
        return settled
      }
      deferredReceiptWrappers.add(withReceipt)
      return {
        status: 200,
        challenge,
        identity: IdentityServer.results(identityState),
        withReceipt,
      } as unknown as MethodFn.Response
    }

    return Object.assign(handler, { _internal: internal })
  }) as createMethodFn.ReturnType
}

/**
 * Creates a challenge generator for a single method+intent.
 * Applies the same defaults and request transform as createMethodFn,
 * but returns a Challenge object directly instead of a request handler.
 */
function createChallengeFn(parameters: {
  challengeNonce?: boolean | undefined
  credentialHeader?: string | undefined
  defaults?: Record<string, unknown>
  method: Method.Method
  realm: string | undefined
  request?: Method.RequestFn<Method.Method>
  secretKey: string
}): (options: Record<string, unknown>) => Promise<Challenge.Challenge> {
  const { challengeNonce, credentialHeader, defaults, method, realm, secretKey } = parameters

  return async (options) => {
    const {
      description,
      identity: _,
      meta,
      scope,
      ...rest
    } = options as {
      description?: string
      expires?: z.DatetimeInput
      identity?: unknown
      meta?: Record<string, string>
      scope?: string
      [key: string]: unknown
    }
    const effectiveMeta = Scope.merge({ meta, scope })
    const expires =
      'expires' in options
        ? normalizeExpires(options.expires as z.DatetimeInput | undefined)
        : Expires.minutes(5)

    return resolveRouteChallenge({
      challengeNonce,
      defaults,
      description,
      expires,
      header: credentialHeader,
      meta: effectiveMeta,
      method,
      realm,
      request: parameters.request,
      routeRequest: rest,
      secretKey,
    }).then((resolved) => resolved.challenge)
  }
}

declare namespace createMethodFn {
  type Parameters<
    method extends Method.Method = Method.Method,
    transport extends Transport.AnyTransport = Transport.Http,
    defaults extends Record<string, unknown> = Record<string, unknown>,
  > = {
    authorize?: Method.AuthorizeFn<method>
    challengeNonce?: boolean | undefined
    credentialHeader?: string | undefined
    defaults?: defaults
    method: method
    events: ServerEventDispatcher<readonly [method], transport>
    preflight?: Method.PreflightFn<method>
    realm: string | undefined
    rebuildChallengeOnFailure?: boolean | undefined
    request?: Method.RequestFn<method>
    requireHttps?: boolean | undefined
    respond?: Method.RespondFn<method>
    broadcast?: Method.BroadcastFn<method>
    secretKey: string
    secretKeys: readonly string[]
    stableBinding?: Method.StableBindingFn<method>
    transport: transport
    validate?: Method.ValidateFn<method>
    verify: Method.VerifyFn<method>
  }

  type ReturnType<
    method extends Method.Method = Method.Method,
    transport extends Transport.AnyTransport = Transport.Http,
    defaults extends Record<string, unknown> = Record<string, unknown>,
  > = MethodFn<method, transport, defaults>
}

type ServerEventDispatcher<
  methods extends readonly Method.Method[],
  transport extends Transport.AnyTransport,
> = {
  emit<name extends keyof ServerEventMap<methods, transport>>(
    name: name,
    context: ServerEventMap<methods, transport>[name],
    method?: Method.AnyServer,
  ): Promise<void>
  on<name extends ServerEventName<methods, transport>>(
    name: name,
    handler: ServerEventHandler<methods, transport, name>,
  ): Unsubscribe
}

const dispatcherKey = Symbol('dispatcher')

/** Dispatches instance events and scopes success hooks to the supplied configured method. */
function createServerEventDispatcher<
  methods extends readonly Method.Method[],
  transport extends Transport.AnyTransport,
>(): ServerEventDispatcher<methods, transport> {
  const handlers = {
    '*': new Set<ServerEventHandler<methods, transport, '*'>>(),
    'challenge.created': new Set<ServerEventHandler<methods, transport, 'challenge.created'>>(),
    'payment.failed': new Set<ServerEventHandler<methods, transport, 'payment.failed'>>(),
    'payment.success': new Set<ServerEventHandler<methods, transport, 'payment.success'>>(),
    'settlement.failed': new Set<ServerEventHandler<methods, transport, 'settlement.failed'>>(),
    'settlement.success': new Set<ServerEventHandler<methods, transport, 'settlement.success'>>(),
  }

  const on: ServerEventDispatcher<methods, transport>['on'] = (name, handler) => {
    switch (name) {
      case '*':
      case 'challenge.created':
      case 'payment.failed':
      case 'payment.success':
      case 'settlement.failed':
      case 'settlement.success':
        handlers[name].add(handler as never)
        return () => handlers[name].delete(handler as never)
      default:
        throw new Error(`Unknown server event "${String(name)}".`)
    }
  }

  const dispatcher: ServerEventDispatcher<methods, transport> = {
    async emit(name, context, method) {
      if (name === 'payment.success' && method?.onPaymentSuccess) {
        const success = context as PaymentSuccessContext
        try {
          await method.onPaymentSuccess({
            challenge: success.challenge,
            input: success.input,
            ...(success.payer !== undefined && { payer: success.payer }),
            receipt: success.receipt,
            request: success.request,
            ...(success.requestInput !== undefined && { requestInput: success.requestInput }),
          })
        } catch {
          // Per-method hooks are isolated just like instance event handlers.
        }
      }
      await emitServerEventHandlers(handlers[name], context)
      await emitServerEventHandlers(handlers['*'], toServerEventEnvelope(name, context))
    },
    on,
  }
  // Methods hold this dispatcher weakly to forward settlement events. `on` and every unsubscribe
  // it returns reach `handlers`, so this keeps the dispatcher alive while anyone can still listen.
  Object.defineProperty(handlers, dispatcherKey, { value: dispatcher })
  return dispatcher
}

function toServerEventEnvelope<
  methods extends readonly Method.Method[],
  transport extends Transport.AnyTransport,
  name extends keyof ServerEventMap<methods, transport>,
>(
  name: name,
  payload: ServerEventMap<methods, transport>[name],
): ServerEventPayload<methods, transport, '*'> {
  return Object.freeze({ name, payload }) as ServerEventPayload<methods, transport, '*'>
}

async function emitServerEventHandlers(
  handlers: ReadonlySet<(context: never) => MaybePromise<void>>,
  context: unknown,
): Promise<void> {
  for (const handler of handlers) {
    try {
      await handler(context as never)
    } catch {
      // Errors are isolated, but handlers are still awaited inline.
    }
  }
}

function assertNoReservedMppxKeys(methods: readonly Method.AnyServer[]) {
  for (const method of methods) {
    if (reservedMppxKeys.has(method.name as ReservedKey))
      throw new Error(`Method name "${method.name}" conflicts with a reserved Mppx property.`)
    if (reservedMppxKeys.has(method.intent as ReservedKey))
      throw new Error(`Method intent "${method.intent}" conflicts with a reserved Mppx property.`)
  }
}

function createChallengeContext(parameters: {
  capturedRequest?: Method.CapturedRequest | undefined
  challenge: Challenge.Challenge
  credential?: Credential.Credential | null | undefined
  error?: Errors.PaymentError | undefined
  input?: unknown
  method: Method.Method | ServerMethodDescriptor
  request: Record<string, unknown>
}): ChallengeContext {
  return Object.freeze({
    ...(parameters.capturedRequest
      ? { capturedRequest: snapshotCapturedRequest(parameters.capturedRequest) }
      : {}),
    challenge: snapshotValue(parameters.challenge),
    credential:
      parameters.credential === undefined
        ? undefined
        : snapshotNullableValue(parameters.credential),
    error: snapshotError(parameters.error),
    ...snapshotInputProperty(parameters.input),
    method: snapshotMethod(parameters.method),
    request: snapshotValue(parameters.request),
  }) as never
}

function createPaymentFailedContext(parameters: {
  capturedRequest?: Method.CapturedRequest | undefined
  challenge: Challenge.Challenge
  credential: Credential.Credential | null
  error: Errors.PaymentError
  input?: unknown
  method: Method.Method | ServerMethodDescriptor
  request: Record<string, unknown>
  retryChallenge?: Challenge.Challenge | undefined
  submittedChallenge?: Challenge.Challenge | undefined
}): PaymentFailedContext {
  const stage = PaymentStage.of(parameters.error)
  return Object.freeze({
    ...(parameters.capturedRequest
      ? { capturedRequest: snapshotCapturedRequest(parameters.capturedRequest) }
      : {}),
    challenge: snapshotValue(parameters.challenge),
    credential: snapshotNullableValue(parameters.credential),
    error: snapshotError(parameters.error),
    ...snapshotInputProperty(parameters.input),
    method: snapshotMethod(parameters.method),
    request: snapshotValue(parameters.request),
    ...(parameters.retryChallenge
      ? { retryChallenge: snapshotValue(parameters.retryChallenge) }
      : {}),
    ...(stage ? { stage } : {}),
    ...(parameters.submittedChallenge
      ? { submittedChallenge: snapshotValue(parameters.submittedChallenge) }
      : {}),
  }) as never
}

function createPaymentSuccessContext(parameters: {
  capturedRequest?: Method.CapturedRequest | undefined
  challenge: Challenge.Challenge
  credential?: Credential.Credential | undefined
  envelope?: Method.VerifiedChallengeEnvelope | undefined
  input?: unknown
  method: Method.Method | ServerMethodDescriptor
  payer?: string | undefined
  receipt: Receipt.Receipt
  request: Record<string, unknown>
  requestInput?: Record<string, unknown> | undefined
}): PaymentSuccessContext {
  return Object.freeze({
    ...(parameters.capturedRequest
      ? { capturedRequest: snapshotCapturedRequest(parameters.capturedRequest) }
      : {}),
    challenge: snapshotValue(parameters.challenge),
    ...(parameters.credential ? { credential: snapshotValue(parameters.credential) } : {}),
    ...(parameters.envelope ? { envelope: snapshotVerifiedEnvelope(parameters.envelope) } : {}),
    ...snapshotInputProperty(parameters.input),
    method: snapshotMethod(parameters.method),
    ...(parameters.payer !== undefined && { payer: parameters.payer }),
    receipt: snapshotValue(parameters.receipt),
    request: snapshotValue(parameters.request),
    ...(parameters.requestInput !== undefined && {
      requestInput: snapshotValue(parameters.requestInput),
    }),
  }) as never
}

function snapshotMethod<method extends Pick<Method.Method, 'intent' | 'name'>>(
  method: method,
): ServerMethodDescriptor<method> {
  return Object.freeze({
    intent: method.intent,
    name: method.name,
  }) as ServerMethodDescriptor<method>
}

function snapshotError<error extends Errors.PaymentError | undefined>(error: error): error {
  if (!error) return error
  const snapshot = Object.assign(Object.create(Object.getPrototypeOf(error)), error)
  Object.defineProperties(snapshot, {
    ...('cause' in error && { cause: { value: error.cause, enumerable: false } }),
    message: { value: error.message, enumerable: false },
    name: { value: error.name, enumerable: false },
  })
  return Object.freeze(snapshot) as error
}

function snapshotVerifiedEnvelope(
  envelope: Method.VerifiedChallengeEnvelope,
): Method.VerifiedChallengeEnvelope {
  return Object.freeze({
    capturedRequest: snapshotCapturedRequest(envelope.capturedRequest),
    challenge: snapshotValue(envelope.challenge),
    credential: snapshotValue(envelope.credential),
    request: snapshotValue(envelope.request),
  }) as Method.VerifiedChallengeEnvelope
}

function snapshotCapturedRequest(capturedRequest: Method.CapturedRequest): Method.CapturedRequest {
  return Object.freeze({
    headers: new Headers(capturedRequest.headers),
    hasBody: capturedRequest.hasBody,
    method: capturedRequest.method,
    url: new URL(capturedRequest.url),
  })
}

function snapshotNullableValue<value>(value: value | null): value | null {
  if (value === null) return null
  return snapshotValue(value)
}

function snapshotValue<value>(value: value): value {
  try {
    return freezeSnapshot(structuredClone(value))
  } catch {
    return freezeSnapshot(cloneSnapshotFallback(value))
  }
}

/**
 * Copies object containers when `structuredClone` rejects callable values.
 * Functions remain callable references, while their containing request data is
 * detached so snapshot freezing and nested writes cannot affect hook-owned
 * objects.
 */
function cloneSnapshotFallback<value>(value: value, seen = new WeakMap<object, unknown>()): value {
  if (!value || typeof value !== 'object') return value

  const existing = seen.get(value)
  if (existing) return existing as value

  if (value instanceof Date) return new Date(value) as value
  if (value instanceof RegExp) return new RegExp(value.source, value.flags) as value
  if (value instanceof URL) return new URL(value) as value
  if (value instanceof Headers) return new Headers(value) as value
  if (value instanceof ArrayBuffer) return value.slice(0) as value
  if (ArrayBuffer.isView(value)) {
    const buffer = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer
    if (value instanceof DataView) return new DataView(buffer) as value
    const Constructor = value.constructor as new (buffer: ArrayBuffer) => value
    return new Constructor(buffer)
  }

  if (value instanceof Map) {
    const snapshot = new Map()
    seen.set(value, snapshot)
    for (const [key, entry] of value)
      snapshot.set(cloneSnapshotFallback(key, seen), cloneSnapshotFallback(entry, seen))
    return snapshot as value
  }

  if (value instanceof Set) {
    const snapshot = new Set()
    seen.set(value, snapshot)
    for (const entry of value) snapshot.add(cloneSnapshotFallback(entry, seen))
    return snapshot as value
  }

  const snapshot = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value))
  seen.set(value, snapshot)
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor) continue
    if ('value' in descriptor) descriptor.value = cloneSnapshotFallback(descriptor.value, seen)
    Object.defineProperty(snapshot, key, descriptor)
  }
  return snapshot as value
}

function snapshotInputProperty(input: unknown): { input: unknown } | {} {
  if (input === undefined) return {}
  const snapshot = snapshotTransportInput(input)
  return snapshot === undefined ? {} : { input: snapshot }
}

function snapshotTransportInput<input>(input: input): input | undefined {
  if (input instanceof globalThis.Request) {
    try {
      return new globalThis.Request(input.url, {
        headers: new Headers(input.headers),
        method: input.method,
      }) as input
    } catch {
      return undefined
    }
  }
  try {
    return freezeSnapshot(structuredClone(input))
  } catch {
    warnOnce(
      Warnings.transportInputSnapshot,
      'Could not clone server event input; omitting `context.input`. Use `capturedRequest` for request correlation.',
    )
    return undefined
  }
}

// Event payloads are cloned before listeners see them; shallow freezing keeps
// the guard simple while preventing top-level mutation of receipts/challenges.
function freezeSnapshot<value>(value: value): value {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  return value
}

function isServiceWorkerRequest(input: unknown): input is Request {
  return (
    input instanceof globalThis.Request &&
    new URL(input.url).searchParams.has(Html.params.serviceWorker)
  )
}

function createServiceWorkerResponse() {
  return new Response(serviceWorker, {
    status: 200,
    headers: {
      'Content-Type': 'application/javascript',
      'Cache-Control': 'no-store',
    },
  })
}

function isIssuedChallengeResponse(response: unknown): boolean {
  return !(response instanceof globalThis.Response) || response.status === 402
}

function getSafeCredentialReason(error: unknown): string | undefined {
  if (error instanceof Credential.InvalidCredentialEncodingError) return error.message
  if (error instanceof Credential.MissingAuthorizationHeaderError) return error.message
  if (error instanceof Credential.MissingPaymentSchemeError) return error.message
  return undefined
}

const defaultRealm = 'MPP Payment'
const Warnings = {
  realmFallback: 'realm-fallback',
  transportInputSnapshot: 'transport-input-snapshot',
} as const
const missingReceiptResponseErrorName = 'MissingReceiptResponseError'
const missingReceiptResponseErrorMessage = 'withReceipt() requires a response argument'

/** Error thrown when `withReceipt()` needs a response but none was provided. */
export class MissingReceiptResponseError extends Error {
  override name = missingReceiptResponseErrorName

  constructor() {
    super(missingReceiptResponseErrorMessage)
  }
}

/** Returns true when an error is the typed `withReceipt()` no-response sentinel. */
export function isMissingReceiptResponseError(
  error: unknown,
): error is MissingReceiptResponseError {
  if (error instanceof MissingReceiptResponseError) return true
  if (!error || typeof error !== 'object') return false
  const value = error as { message?: unknown; name?: unknown }
  return (
    value.name === missingReceiptResponseErrorName &&
    value.message === missingReceiptResponseErrorMessage
  )
}

/**
 * Whether an HTTP request's body matches a Challenge's body digest. Transports without an
 * HTTP request body (MCP) have nothing to compare and match.
 */
async function matchesBodyDigest(input: unknown, digest: string): Promise<boolean> {
  if (!(input instanceof globalThis.Request)) return true
  try {
    // Compare the request's own bytes: text() would replace invalid UTF-8 and drop a BOM.
    const body = new Uint8Array(await input.clone().arrayBuffer())
    return BodyDigest.verify(digest as BodyDigest.BodyDigest, body)
  } catch {
    // A consumed body cannot be compared, so it cannot prove the digest.
    return false
  }
}

/** Body digests by request, so composed offers hash one request's body once. */
const bodyDigests = new WeakMap<globalThis.Request, Promise<string>>()

/**
 * Computes the body digest a Challenge binds for an HTTP request with a body. Reads a clone, so
 * the body stays available to the route.
 */
async function computeBodyDigest(input: unknown): Promise<string | undefined> {
  if (!(input instanceof globalThis.Request) || input.body === null) return undefined
  let digest = bodyDigests.get(input)
  if (!digest) {
    if (input.bodyUsed)
      throw new TypeError('A route with `digest` needs a request body that has not been read.')
    digest = input
      .clone()
      .arrayBuffer()
      .then((body) => BodyDigest.compute(new Uint8Array(body)))
    bodyDigests.set(input, digest)
  }
  return digest
}

function normalizeExpires(expires: z.DatetimeInput | undefined): string | undefined {
  return expires === undefined ? undefined : z.toDatetimeString(expires)
}

/** Extracts hostname from the captured request URL, falling back to a default. */
function resolveRealmFromCapturedRequest(capturedRequest: Method.CapturedRequest): string {
  try {
    const { protocol, hostname } = capturedRequest.url
    if (/^https?:$/.test(protocol) && hostname) return hostname
  } catch {}
  warnOnce(
    Warnings.realmFallback,
    `Could not auto-detect realm from request. Falling back to "${defaultRealm}". Set \`realm\` in Mppx.create() or the MPP_REALM env var.`,
  )
  return defaultRealm
}

/**
 * Longest wait, in milliseconds, for a `rebuildChallengeOnFailure` rebuild of the retry Challenge.
 * The failed-verify `402` and `payment.failed` wait on it, so a `request` hook that stays
 * pending can delay them by at most this long before the original Challenge is used.
 */
const retryChallengeTimeoutMs = 2_000

/** Resolves a retry Challenge rebuild, or `undefined` when it rejects or outlasts the bound. */
async function withRetryChallengeTimeout<value>(
  promise: Promise<value>,
): Promise<value | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timeout = setTimeout(() => resolve(undefined), retryChallengeTimeoutMs)
      }),
    ])
  } finally {
    clearTimeout(timeout)
  }
}

async function resolveRouteChallenge(parameters: {
  capturedRequest?: Method.CapturedRequest | undefined
  challengeNonce?: boolean | undefined
  credential?: Credential.Credential | null | undefined
  defaults?: Record<string, unknown> | undefined
  description?: string | undefined
  digest?: string | undefined
  expires?: string | undefined
  header?: string | undefined
  meta?: Record<string, string> | undefined
  method: Method.Method
  realm?: string | undefined
  request?: Method.RequestFn<Method.Method> | undefined
  routeRequest: Record<string, unknown>
  secretKey: string
}): Promise<{
  challenge: Challenge.Challenge
  parsedRequest: Record<string, unknown>
  request: Record<string, unknown>
}> {
  // Resolve the route's canonical request exactly as the handler path does:
  const request = await (async () => {
    // start from defaults + route options, then let the method request hook
    const merged = { ...parameters.defaults, ...parameters.routeRequest }
    // normalize or enrich it using the captured request and credential.
    return parameters.request
      ? ((await parameters.request({
          capturedRequest: parameters.capturedRequest,
          credential: parameters.credential,
          expires: parameters.credential?.challenge.expires ?? parameters.expires,
          request: merged,
        } as never)) as Record<string, unknown>)
      : merged
  })()

  const effectiveRealm =
    parameters.realm ??
    (parameters.capturedRequest
      ? resolveRealmFromCapturedRequest(parameters.capturedRequest)
      : defaultRealm)

  const challenge = Challenge.fromMethod(parameters.method, {
    description: parameters.description,
    digest: parameters.digest,
    expires: parameters.expires,
    header: parameters.header,
    meta: ChallengeMeta.withNonce(
      CredentialExpiry.issuanceMeta(parameters.method, parameters.meta),
      parameters.challengeNonce,
    ),
    realm: effectiveRealm,
    request: request as never,
    secretKey: parameters.secretKey,
  })

  return {
    challenge,
    parsedRequest: challenge.request as Record<string, unknown>,
    request,
  }
}

function createFallbackChallenge(parameters: {
  capturedRequest?: Method.CapturedRequest | undefined
  challengeNonce?: boolean | undefined
  defaults: Record<string, unknown>
  description?: string | undefined
  digest?: string | undefined
  expires?: string | undefined
  header?: string | undefined
  meta?: Record<string, string> | undefined
  method: Method.Method
  realm?: string | undefined
  routeRequest: Record<string, unknown>
  secretKey: string
}) {
  return Challenge.fromMethod(parameters.method, {
    description: parameters.description,
    digest: parameters.digest,
    expires: parameters.expires,
    header: parameters.header,
    meta: ChallengeMeta.withNonce(
      CredentialExpiry.issuanceMeta(parameters.method, parameters.meta),
      parameters.challengeNonce,
    ),
    realm:
      parameters.realm ??
      (parameters.capturedRequest
        ? resolveRealmFromCapturedRequest(parameters.capturedRequest)
        : defaultRealm),
    request: { ...parameters.defaults, ...parameters.routeRequest } as never,
    secretKey: parameters.secretKey,
  })
}

/**
 * Captures the transport request into a frozen snapshot at the start of the
 * verification flow. This snapshot is threaded through request() → verify() →
 * respond() → respondReceipt() so every hook sees the same authoritative
 * request state — preventing the raw transport input from being re-read or
 * mutated between verification steps.
 *
 * Note: Object.freeze is shallow — it prevents reassigning top-level properties
 * but does not deep-freeze mutable class instances like Headers or URL. This is
 * an accidental-mutation guard for trusted server events, not a security boundary.
 */
async function captureRequest(
  transport: Transport.AnyTransport,
  input: unknown,
): Promise<Method.CapturedRequest> {
  const capturedRequest = transport.captureRequest
    ? await transport.captureRequest(input)
    : captureRequestFromInput(input)

  return Object.freeze(capturedRequest)
}

function captureRequestFromInput(input: unknown): Method.CapturedRequest {
  const source = input as {
    body?: unknown
    headers?: HeadersInit | undefined
    method?: string | undefined
    url?: string | URL | undefined
  }

  return {
    headers: new Headers(source.headers),
    hasBody: source.body === undefined ? undefined : source.body !== null,
    method: source.method ?? 'POST',
    url: Transport.safeUrl(source.url),
  }
}

const coreBindingFields = ['amount', 'currency', 'recipient'] as const
const methodBindingFields = ['chainId', 'memo', 'sessionProtocol', 'splits', 'unitType'] as const
const pinnedRequestBindingFields = [...coreBindingFields, ...methodBindingFields] as const

type CoreBindingField = (typeof coreBindingFields)[number]
type MethodBindingField = (typeof methodBindingFields)[number]
type PinnedRequestBindingField = (typeof pinnedRequestBindingFields)[number]
type PinnedChallengeField = 'method' | 'intent' | 'realm' | 'opaque' | PinnedRequestBindingField
type StableBinding = Record<string, unknown>

function getChallengeBindingMismatch(
  expectedChallenge: Challenge.Challenge,
  actualChallenge: Challenge.Challenge,
  stableBinding?: Method.StableBindingFn<Method.Method> | undefined,
): string | undefined {
  if (!stableBinding) return getPinnedChallengeMismatch(expectedChallenge, actualChallenge)

  for (const field of ['method', 'intent', 'realm'] as const) {
    if (actualChallenge[field] !== expectedChallenge[field]) return field
  }

  if (!opaqueValuesMatch(expectedChallenge.meta, actualChallenge.meta)) return 'opaque'

  return getRequestBindingMismatch(
    getStableBinding(expectedChallenge.request as Record<string, unknown>, stableBinding),
    getStableBinding(actualChallenge.request as Record<string, unknown>, stableBinding),
  )
}

/**
 * Compares only the fields that MUST be stable across request-hook transforms.
 *
 * This is NOT the primary integrity check — the HMAC binding (Challenge.verify)
 * already covers every challenge field including opaque, digest, and the full
 * serialized request. This function exists as a secondary safety net for the
 * case where the `request()` hook produces credential-dependent output, causing
 * the recomputed challenge to differ from the original in non-economic fields
 * (e.g. `feePayer`). We only need to verify that the economically significant
 * subset hasn't drifted.
 */
function getPinnedChallengeMismatch(
  expectedChallenge: Challenge.Challenge,
  actualChallenge: Challenge.Challenge,
): PinnedChallengeField | undefined {
  for (const field of ['method', 'intent', 'realm'] as const) {
    if (actualChallenge[field] !== expectedChallenge[field]) return field
  }

  if (!opaqueValuesMatch(expectedChallenge.meta, actualChallenge.meta)) return 'opaque'

  return getPinnedRequestBindingMismatch(
    expectedChallenge.request as Record<string, unknown>,
    actualChallenge.request as Record<string, unknown>,
  )
}

/** Matches standalone credentials against the configured portion of a method's stable binding. */
/**
 * A pinned route currency overrides every candidate's default currency, so currency offers that
 * differ only by that default all match. Prefer the offer configured for the challenge currency.
 */
function narrowToChallengeCurrency(
  matches: readonly Method.AnyServer[],
  request: Record<string, unknown>,
): readonly Method.AnyServer[] {
  if (matches.length < 2 || typeof request.currency !== 'string') return matches
  const currency = request.currency.toLowerCase()
  const native = matches.filter((method) => {
    const configured = (method.defaults as { currency?: unknown } | undefined)?.currency
    return typeof configured === 'string' && configured.toLowerCase() === currency
  })
  return native.length === 1 ? native : matches
}

function matchesStandaloneMethod(
  method: Method.AnyServer,
  request: Record<string, unknown>,
  routeRequest?: Record<string, unknown>,
): boolean {
  try {
    const configured = { ...method.defaults, ...routeRequest }
    const parsed = method.schema.request.safeParse(configured)
    // Standalone callers may omit route-only inputs such as amount. In that
    // case, constrain selection by the defaults we have rather than parsing
    // the echoed wire request as input and applying its transforms twice.
    const expectedRequest = parsed.success ? parsed.data : configured
    const binding = (value: Record<string, unknown>) => {
      if (method.stableBinding) return getStableBinding(value, method.stableBinding as never)
      const { coreBinding, methodBinding } = getPinnedRequestBinding(value)
      return { ...coreBinding, ...methodBinding }
    }
    const expected = binding(expectedRequest)
    const actual = binding(request)
    return Object.entries(expected).every(
      ([key, value]) =>
        value === undefined ||
        isDeepStrictEqual(normalizeComparable(value), normalizeComparable(actual[key])),
    )
  } catch {
    return false
  }
}

function getPinnedRequestBindingMismatch(
  expectedRequest: Record<string, unknown>,
  actualRequest: Record<string, unknown>,
): PinnedRequestBindingField | undefined {
  const expected = getPinnedRequestBinding(expectedRequest)
  const actual = getPinnedRequestBinding(actualRequest)

  return (
    getCoreBindingMismatch(expected.coreBinding, actual.coreBinding) ??
    getMethodBindingMismatch(expected.methodBinding, actual.methodBinding)
  )
}

/**
 * Compares a credential with a composed handler's route request when dispatching. The route
 * request lacks method details that the handler's `request()` hook adds (for example a session's
 * `chainId` and `sessionProtocol`), so only the method fields it defines are compared. The
 * selected handler still checks every pinned field against its full challenge.
 */
function getConfiguredRequestBindingMismatch(
  configuredRequest: Record<string, unknown>,
  actualRequest: Record<string, unknown>,
): PinnedRequestBindingField | undefined {
  const expected = getPinnedRequestBinding(configuredRequest)
  const actual = getPinnedRequestBinding(actualRequest)

  return (
    getCoreBindingMismatch(expected.coreBinding, actual.coreBinding) ??
    methodBindingFields.find(
      (field) =>
        expected.methodBinding[field] !== undefined &&
        !isDeepStrictEqual(expected.methodBinding[field], actual.methodBinding[field]),
    )
  )
}

function getCoreBindingMismatch(
  expected: CoreBinding,
  actual: CoreBinding,
): CoreBindingField | undefined {
  return coreBindingFields.find((field) => !isDeepStrictEqual(expected[field], actual[field]))
}

function getMethodBindingMismatch(
  expected: MethodBinding,
  actual: MethodBinding,
): MethodBindingField | undefined {
  return methodBindingFields.find((field) => !isDeepStrictEqual(expected[field], actual[field]))
}

function getPinnedRequestBinding(request: Record<string, unknown>): PinnedRequestBinding {
  const methodDetails = (request.methodDetails ?? {}) as Record<string, unknown>
  const amount = normalizeScalar(request.amount ?? methodDetails.amount)
  const chainId = normalizeScalar(request.chainId ?? methodDetails.chainId)
  const currency = normalizeScalar(request.currency ?? methodDetails.currency)
  const memo = normalizeHex(methodDetails.memo)
  const recipient = normalizeScalar(request.recipient ?? methodDetails.recipient)
  const sessionProtocol = normalizeScalar(methodDetails.sessionProtocol)
  const splits = normalizeComparable(methodDetails.splits)
  const unitType = normalizeScalar(request.unitType ?? methodDetails.unitType)

  return {
    coreBinding: {
      ...(amount !== undefined ? { amount } : {}),
      ...(currency !== undefined ? { currency } : {}),
      ...(recipient !== undefined ? { recipient } : {}),
    },
    methodBinding: {
      ...(chainId !== undefined ? { chainId } : {}),
      ...(memo !== undefined ? { memo } : {}),
      ...(sessionProtocol !== undefined ? { sessionProtocol } : {}),
      ...(splits !== undefined ? { splits } : {}),
      ...(unitType !== undefined ? { unitType } : {}),
    },
  }
}

/**
 * Compares a credential with a composed handler's stable route binding when dispatching. The route
 * request lacks fields its `request()` hook adds, so only the fields it defines are compared; the
 * selected handler still checks the full binding against its challenge.
 */
function getConfiguredStableBindingMismatch(
  expected: StableBinding,
  actual: StableBinding,
): string | undefined {
  return Object.keys(expected).find(
    (field) =>
      expected[field] !== undefined &&
      !isDeepStrictEqual(normalizeComparable(expected[field]), normalizeComparable(actual[field])),
  )
}

/**
 * How a Credential's echoed request matches an offer when a composed route dispatches it: `exact`
 * when the whole binding agrees, fields the offer leaves unset included, and `configured` when only
 * the fields the offer sets agree (its `request()` hook may add the rest). An offer that is an
 * exact match is preferred, so a twin that leaves a field unset cannot take its Credentials.
 */
function getDispatchBindingMatch(
  internal: Pick<ConfiguredHandler['_internal'], '_canonicalRequest' | '_stableBinding'>,
  request: Record<string, unknown>,
): 'exact' | 'configured' | undefined {
  if (internal._stableBinding) {
    const expected = getStableBinding(internal._canonicalRequest, internal._stableBinding)
    const actual = getStableBinding(request, internal._stableBinding)
    if (getConfiguredStableBindingMismatch(expected, actual)) return undefined
    return getRequestBindingMismatch(expected, actual) ? 'configured' : 'exact'
  }
  if (getConfiguredRequestBindingMismatch(internal._canonicalRequest, request)) return undefined
  return getPinnedRequestBindingMismatch(internal._canonicalRequest, request)
    ? 'configured'
    : 'exact'
}

function getRequestBindingMismatch(
  expected: StableBinding,
  actual: StableBinding,
): string | undefined {
  const fields = [
    ...Object.keys(expected),
    ...Object.keys(actual).filter((key) => !(key in expected)),
  ]

  return fields.find(
    (field) =>
      !isDeepStrictEqual(normalizeComparable(expected[field]), normalizeComparable(actual[field])),
  )
}

function getStableBinding(
  request: Record<string, unknown>,
  stableBinding: Method.StableBindingFn<Method.Method>,
): StableBinding {
  return stableBinding(request as never)
}

/** Top-level economic fields that should never drift after challenge issuance. */
type CoreBinding = {
  [field in CoreBindingField]?: string
}

/** Method-specific fields that are pinned by the fallback binding check. */
type MethodBinding = {
  [field in MethodBindingField]?: unknown
}

/** Normalized request subset used when a method does not provide a custom stable binding. */
type PinnedRequestBinding = {
  coreBinding: CoreBinding
  methodBinding: MethodBinding
}

function normalizeScalar(value: unknown): string | undefined {
  return value === undefined ? undefined : String(value)
}

function normalizeHex(value: unknown): string | undefined {
  if (value === undefined) return undefined

  const normalized = String(value)
  return normalized.startsWith('0x') ? normalized.toLowerCase() : normalized
}

function normalizeComparable(value: unknown): unknown {
  if (value === undefined) return undefined
  if (Array.isArray(value)) return value.map(normalizeComparable)

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, normalizeComparable(nested)]),
    )
  }

  return typeof value === 'string' ? normalizeHex(value) : value
}

function opaqueValuesMatch(
  expected: Record<string, string> | undefined,
  actual: Record<string, string> | undefined,
): boolean {
  // The echoed nonce is authenticated by the challenge HMAC, but is not a
  // stable route requirement. Every other metadata field remains pinned.
  return isDeepStrictEqual(ChallengeMeta.routeMeta(expected), ChallengeMeta.routeMeta(actual))
}

function hydrateCredentialMeta<payload>(
  credential: Credential.Credential<payload>,
): Credential.Credential<payload> {
  const { challenge } = credential
  if (challenge.opaque === undefined) return credential
  const hydratedChallenge = Challenge.Schema.parse({
    ...challenge,
    meta: PaymentRequest.deserialize(challenge.opaque),
  })
  return {
    ...credential,
    challenge: hydratedChallenge,
  }
}

function withParsedCredentialPayload<payload>(
  credential: Credential.Credential,
  payload: payload,
): Credential.Credential<payload> {
  return {
    ...credential,
    payload,
  }
}
export type MethodFn<
  method extends Method.Method,
  transport extends Transport.AnyTransport,
  defaults extends Record<string, unknown>,
> = {
  (
    options: MethodFn.Options<method, defaults> &
      RouteIdentity<transport> &
      MethodFn.AfterHandler<z.input<method['schema']['request']>>,
  ): (input: Transport.InputOf<transport>) => Promise<MethodFn.DeferredResponse>
  (
    options: MethodFn.Options<method, defaults> & RouteIdentity<transport>,
  ): (input: Transport.InputOf<transport>) => Promise<MethodFn.Response<transport>>
}
/** @internal */
export type AnyMethodFn = (options: any) => (input: any) => Promise<any>
/** A MethodFn tagged with its source Method (set by `create()`). @internal */
type AnyMethodFnWithMethod = AnyMethodFn & { _method: Method.AnyServer }

/** @internal */
declare namespace MethodFn {
  export type Options<
    method extends Method.Method,
    defaults extends Record<string, unknown> = Record<string, unknown>,
  > = {
    /** Optional human-readable description of the payment. */
    description?: string | undefined
    /** Optional challenge expiration timestamp (ISO 8601) or Date. */
    expires?: z.DatetimeInput | undefined
    /** Optional server-defined correlation data serialized as `opaque`. `_mpp_nonce` is reserved for a fresh server-generated issuance nonce, and `_mppx_expiry_grace` marks a challenge whose method accepts some credentials after it expires; clients MUST echo opaque unchanged. */
    meta?: Record<string, string> | undefined
    /** Optional route/resource scope bound via reserved challenge metadata. */
    scope?: string | undefined
  } & RouteDigest<z.input<method['schema']['request']>> &
    RouteSettle<z.input<method['schema']['request']>> &
    Method.WithDefaults<z.input<method['schema']['request']>, defaults>

  /**
   * The route's `settle` option, unless the Method's request defines its own `settle` input.
   * @internal
   */
  export type RouteSettle<request> = 'settle' extends keyof request
    ? {}
    : {
        /**
         * When the payment settles. `'before-handler'` (the default) settles before the route's
         * handler runs. `'after-handler'` checks the Credential first without spending it, runs
         * the handler, and settles in `withReceipt()` only if the handler's response status is
         * under 400, as `@x402/hono` does: a failing handler charges nothing. `withReceipt()`
         * then returns a Promise, and resolves to a 402 if settlement fails. One Credential runs
         * the handler once.
         *
         * Supports `evm` charges settled by an x402 facilitator (including Stripe's Base rail)
         * only, since its `/verify` checks the payer can pay before the handler runs. The
         * authorization must stay valid at least 60 seconds after the request, so it can settle
         * after the handler (x402 `maxTimeoutSeconds` of at least 120): keep handlers on these
         * routes well under that. If settlement fails, the handler's response is replaced by a 402. Needs HTTP and an
         * adapter that passes the handler's response to `withReceipt()`: Hono, Next.js or your
         * own code. Other methods, custom `settle` functions, Express, Elysia,
         * `Mppx.toNodeListener`, `compose()` and an intent handler that offers several methods
         * (such as `mppx.charge()` with two charge methods) refuse it.
         * @default 'before-handler'
         */
        settle?: 'before-handler' | 'after-handler' | undefined
      }

  /** Selects the `settle: 'after-handler'` overload. @internal */
  export type AfterHandler<request> = 'settle' extends keyof request
    ? never
    : { settle: 'after-handler' }

  /** The result of a `settle: 'after-handler'` route, whose `withReceipt()` settles. */
  export type DeferredResponse =
    | Extract<Response<Transport.Http>, { status: 402 }>
    | (Omit<Extract<Response<Transport.Http>, { status: 200 }>, 'withReceipt'> & {
        /**
         * Settles the payment unless the handler's `response` failed (status 400 or more), then
         * attaches the Receipt. Resolves to a 402 Challenge response if settlement fails. Throws
         * when called without a response.
         */
        withReceipt(response: globalThis.Response): Promise<globalThis.Response>
      })

  /**
   * The route's `digest` option, unless the Method's request defines its own `digest` input.
   * @internal
   */
  export type RouteDigest<request> = 'digest' extends keyof request
    ? {}
    : {
        /**
         * Binds each Challenge to the HTTP request body with a `digest`, so a Credential is
         * accepted only with the same body. Requests without a body get no digest. The route reads
         * the whole body before payment, so bound its size in the server (`Mppx.toNodeListener`'s
         * `maxBodySize`, the proxy's `maxRequestBodySize` or the framework's body limit).
         * @default false
         */
        digest?: boolean | undefined
      }

  export type Response<transport extends Transport.AnyTransport = Transport.Http> =
    | {
        /** The 402 Challenge response, or the identity rejection response when `rejection` is set. */
        challenge: Transport.ChallengeOutputOf<transport>
        /**
         * Set when the route rejected the request's identity. `challenge` then holds the
         * rejection response (`Identity.Status.codes[rejection.status]`, no Payment Challenge) to
         * send as is. It stays on this non-200 branch so callers never run paid work.
         */
        rejection?: Identity.Rejection | undefined
        status: 402
      }
    | {
        status: 200
        /** Canonical challenge resolved from the selected route's terms, when available. */
        challenge?: Challenge.Challenge | undefined
        /** Verified identity values for the route's verifiers. */
        identity?: Identity.Results | undefined
        withReceipt: Transport.WithReceipt<transport>
      }
}

/** A configured handler — the return value of e.g. `mppx.charge({ ... })`. @internal */
type ConfiguredHandler<transport extends Transport.AnyTransport = Transport.Http> = ((
  input: Transport.InputOf<transport>,
) => Promise<MethodFn.Response<transport>>) & {
  _internal: {
    _method: Method.AnyServer
    description?: string | undefined
    name: string
    intent: string
    html: Html.Options | undefined
    credentialHeaders?: readonly string[] | undefined
    meta?: Record<string, string> | undefined
    scope?: string | undefined
    _canonicalRequest: Record<string, unknown>
    _stableBinding?: Method.StableBindingFn<Method.Method> | undefined
    /** Whether the route binds its Challenges to the request body. */
    _digest?: boolean | undefined
    /** Whether the route settles in `withReceipt()`, after its handler. */
    _settleAfterHandler?: boolean | undefined
    /** Whether the route requires identity (request-stage verifiers or a payment check). */
    _identity?: boolean | undefined
    /** Headers the route's identity protocols send, which a proxy strips. */
    _identityHeaders?: Identity.ProtocolHeaders | undefined
    /** The route's payment check, compared across composed offers. */
    _paymentCheck?: Identity.PaymentCheck | undefined
    /** Whether the route refuses requests that didn't arrive over HTTPS. */
    _requireHttps?: boolean | undefined
    _transport: Transport.AnyTransport
  }
}

type ComposedHandler<transport extends Transport.AnyTransport = Transport.Http> = ((
  input: Transport.InputOf<transport>,
) => Promise<MethodFn.Response<transport>>) & {
  _internal?: {
    offers: readonly ConfiguredHandler['_internal'][]
    handlers?: readonly ConfiguredHandler<transport>[]
    selectOffers?: SelectOffers<readonly Method.AnyServer[]> | undefined
  }
}

/**
 * A route handler as `compose` calls it: with the request's identity context as an internal
 * second argument, so verifiers run once across offers. @internal
 */
type InternalHandler = (
  input: Request,
  context: IdentityServer.Context,
) => Promise<MethodFn.Response<Transport.Http>>

type HandlerDiscoveryMetadata =
  | ConfiguredHandler['_internal']
  | NonNullable<ComposedHandler['_internal']>

const paymentAuthChallengeHeader = Constants.Headers.wwwAuthenticate

/** Builds the result of an identity rejection: the rejection response on the non-200 branch. */
function identityRejection(
  state: Extract<IdentityServer.State, { phase: 'rejected' }>,
  options: IdentityServer.toResponse.Options,
): MethodFn.Response {
  return {
    challenge: IdentityServer.toResponse(state, options),
    rejection: state.rejection,
    status: 402,
  } as MethodFn.Response
}

/** Returns a 402 with an `Identity-Required` header listing `requirements`. */
function withIdentityRequirements(
  response: Response,
  requirements: readonly Identity.Requirement[],
): Response {
  return withHeaders(response, (headers) =>
    headers.set(IdentityRequirements.header, IdentityRequirements.serialize(requirements)),
  )
}

/** Adds the headers a payment check returns for a 402's Payment Challenges. */
async function withPaymentCheckHeaders(
  response: Response,
  paymentCheck: Identity.PaymentCheck | undefined,
): Promise<Response> {
  if (!paymentCheck?.challenge || !response.headers.has(paymentAuthChallengeHeader)) return response
  const extra = await paymentCheck.challenge({
    challenges: Challenge.fromHeadersList(response.headers),
  })
  const result = extra
    ? withHeaders(response, (headers) => setPaymentCheckHeaders(headers, paymentCheck, extra))
    : response
  paymentChecked.add(result)
  return result
}

/** 402s whose Payment Challenges a payment check covers, so a composer covers them again. */
const paymentChecked = new WeakSet<Response>()

/** Sets a payment check's 402 headers, each of which it must list in `headers.response`. */
function setPaymentCheckHeaders(
  headers: Headers,
  paymentCheck: Identity.PaymentCheck,
  extra: HeadersInit | undefined,
): void {
  if (!extra) return
  const allowed = new Set(paymentCheck.headers?.response?.map((name) => name.toLowerCase()))
  new Headers(extra).forEach((value, name) => {
    if (!allowed.has(name))
      throw new TypeError(`Payment check header "${name}" must be listed in its headers.response.`)
    headers.set(name, value)
  })
}

/** Rebuilds a 402 with edited headers, keeping the x402 requirements it withholds. */
function withHeaders(response: Response, edit: (headers: Headers) => void): Response {
  const headers = new Headers(response.headers)
  edit(headers)
  const result = new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
  const withheld = withheldX402.get(response)
  if (withheld) withheldX402.set(result, withheld)
  if (paymentChecked.has(response)) paymentChecked.add(result)
  return result
}

/**
 * The x402 requirements a 402 withholds because its route has a payment check. A composer drops
 * the same requirements from every other offer's PAYMENT-REQUIRED: a Credential for them is
 * dispatched to the checked offer first, which rejects x402, so advertising them elsewhere would
 * offer a payment that always fails.
 */
const withheldX402 = new WeakMap<Response, readonly unknown[]>()

/** Removes a 402's x402 offer, recording the requirements it withholds. */
function withoutX402Offer(response: Response): Response {
  const value = response.headers.get(x402_Types.paymentRequiredHeader)
  const result = withHeaders(response, (headers) =>
    headers.delete(x402_Types.paymentRequiredHeader),
  )
  const accepts = (() => {
    try {
      return value ? x402_Header.decodePaymentRequiredEnvelope(value).accepts : []
    } catch {
      return []
    }
  })()
  withheldX402.set(result, [...(withheldX402.get(response) ?? []), ...accepts])
  return result
}

/** Records the requirements a composed 402 withholds, so an outer composer withholds them too. */
function withWithheldX402(response: Response, withheld: readonly unknown[]): Response {
  if (withheld.length > 0) withheldX402.set(response, withheld)
  return response
}

/** Removes withheld requirements from an x402 PAYMENT-REQUIRED value; undefined when none remain. */
function withoutWithheldX402(value: string, withheld: readonly unknown[]): string | undefined {
  if (withheld.length === 0) return value
  const paymentRequired = x402_Header.decodePaymentRequired(value)
  const accepts = paymentRequired.accepts.filter(
    (accept) => !withheld.some((requirement) => isDeepStrictEqual(accept, requirement)),
  )
  if (accepts.length === paymentRequired.accepts.length) return value
  if (accepts.length === 0) return undefined
  return x402_Header.encodePaymentRequired({ ...paymentRequired, accepts })
}

const challengeHeaderMerges = [
  {
    name: paymentAuthChallengeHeader,
    values: (context) =>
      context.challengeEntries
        .map((entry) =>
          (entry.result.challenge as Response).headers.get(paymentAuthChallengeHeader),
        )
        .filter((value): value is string => value !== null),
    merge: (values) => values,
  },
  {
    name: x402_Types.paymentRequiredHeader,
    values: (context) =>
      context.negotiatedChallengeResponses
        .map((response) => response.headers.get(x402_Types.paymentRequiredHeader))
        .filter((value): value is string => value !== null)
        .map((value) => withoutWithheldX402(value, context.withheldX402))
        .filter((value): value is string => value !== undefined),
    merge: mergeX402PaymentRequiredHeaders,
  },
] satisfies readonly ChallengeHeaderMerge[]

/** An entry for `compose()`: a method reference, handler function ref, or string key paired with its options. */
type ComposeEntry<methods extends readonly Method.AnyServer[]> =
  | {
      [i in keyof methods]: readonly [
        methods[i],
        MethodFn.Options<methods[i], NonNullable<methods[i]['defaults']>> &
          RouteIdentity<Transport.Http>,
      ]
    }[number]
  | {
      [i in keyof methods]: readonly [
        `${methods[i]['name']}/${methods[i]['intent']}`,
        MethodFn.Options<methods[i], NonNullable<methods[i]['defaults']>> &
          RouteIdentity<Transport.Http>,
      ]
    }[number]
  | {
      [i in keyof methods]: readonly [
        MethodFn<methods[i], any, any> & { _method: methods[i] },
        MethodFn.Options<methods[i], NonNullable<methods[i]['defaults']>> &
          RouteIdentity<Transport.Http>,
      ]
    }[number]

/**
 * Combines multiple configured payment handlers into a single route handler
 * that presents all methods to the client via multiple `WWW-Authenticate` headers.
 *
 * When no credential is present, all handlers are called and their challenges
 * are merged into a single 402 response. When a credential is present, it is
 * dispatched to the handler matching the credential's `method`+`intent`.
 *
 * @example
 * ```ts
 * import { Mppx, tempo, stripe } from 'mppx/server'
 *
 * const mppx = Mppx.create({
 *   methods: [tempo(), stripe()],
 *   secretKey: process.env.PAYMENT_SECRET_KEY,
 * })
 *
 * app.get('/api/resource', async (req) => {
 *   const result = await Mppx.compose(
 *     mppx['tempo/charge']({ amount: '100', currency: USDC, recipient: '0x...' }),
 *     mppx['stripe/charge']({ amount: '100', currency: 'usd' }),
 *   )(req)
 *   if (result.status === 402) return result.challenge
 *   return result.withReceipt(new Response('OK'))
 * })
 * ```
 */
type ComposeHtmlOptions = Html.Config

export function compose(...args: readonly unknown[]): ComposedHandler {
  // Extract optional html options from last argument
  const last = args[args.length - 1]
  const composeOptions: Html.Options | undefined =
    typeof last === 'object' &&
    last !== null &&
    typeof last !== 'function' &&
    !('_internal' in last)
      ? (() => {
          const opts = last as ComposeHtmlOptions
          return {
            config: {},
            content: '',
            formatAmount: () => '',
            text: opts.text,
            theme: opts.theme,
          }
        })()
      : undefined
  const handlers = (composeOptions ? args.slice(0, -1) : args) as readonly ((
    input: Request,
  ) => Promise<MethodFn.Response<Transport.Http>>)[]

  return composeHandlers(handlers, composeOptions)
}

function composeHandlers(
  handlers: readonly ((input: Request) => Promise<MethodFn.Response<Transport.Http>>)[],
  composeOptions?: Html.Options,
  selectOffers?: SelectOffers<readonly Method.AnyServer[]>,
): (input: Request) => Promise<MethodFn.Response<Transport.Http>> {
  // Flatten only shared policies; a static wrapper must retain a nested server's selector.
  handlers = handlers.flatMap<(typeof handlers)[number]>((handler) => {
    const internal = (handler as ComposedHandler)._internal
    return internal?.selectOffers === selectOffers ? (internal?.handlers ?? [handler]) : [handler]
  })
  if (handlers.length === 0) throw new Error('compose() requires at least one handler')
  if (
    handlers.some((handler) =>
      getConfiguredOffers(handler as ConfiguredHandler).some((offer) => offer._settleAfterHandler),
    )
  )
    throw new TypeError("compose() doesn't support routes with settle: 'after-handler' yet.")
  // A Credential names no offer, so dispatch may send it to any offer with the same terms: every
  // offer with a payment check must use the same one, or a stricter check could be skipped.
  const paymentChecks = new Set(
    handlers
      .flatMap((handler) => getConfiguredOffers(handler as ConfiguredHandler))
      .flatMap((offer) => offer._paymentCheck ?? []),
  )
  if (paymentChecks.size > 1)
    throw new TypeError('Offers in a composed route must use the same identity payment check.')
  // A Credential names no offer, so one for terms shared by a checked and an unchecked offer could
  // reach either: the checked offer would ask for identities a 402 may never have listed (an
  // offer-selection policy, a request-stage rejection), or the unchecked one would skip the check.
  // Such a pair is ambiguous, so it is refused.
  if (
    hasCheckedTwin(handlers.flatMap((handler) => getConfiguredOffers(handler as ConfiguredHandler)))
  )
    throw new TypeError(
      'A composed route cannot pair offers with the same payment terms where only one has an identity payment check.',
    )

  const offerSelector = selectOffers
  const requireHttps = handlers.some((handler) =>
    getConfiguredOffers(handler as ConfiguredHandler).some((offer) => offer._requireHttps),
  )
  const offerEntries = handlers.map((handler) => {
    const internal = (handler as ConfiguredHandler)._internal
    const offer =
      internal && !isComposedHandlerMetadata(internal) ? createServerOffer(internal) : undefined
    const method = internal && !isComposedHandlerMetadata(internal) ? internal._method : undefined
    return { handler, method, offer }
  })
  const hasOfferPolicy =
    offerSelector !== undefined || offerEntries.some(({ method }) => method?.canOffer !== undefined)

  const composed: ComposedHandler = async (input: Request, context?: unknown) => {
    // One identity context for every offer called with this request, so each verifier runs at
    // most once. Offers are called through `call`, which passes it on.
    const identityContext = IdentityServer.contextOf(context)
    const call = (handler: (typeof handlers)[number]) =>
      (handler as InternalHandler)(input, identityContext)
    // Refused before any offer runs, so no offer's Challenge is merged into the answer.
    if (requireHttps && !Https.allowsRequest(input))
      return { challenge: Https.refusal(), status: 402 } as MethodFn.Response<Transport.Http>
    // Serve service worker for html-enabled compose
    if (new URL(input.url).searchParams.has(Html.params.serviceWorker)) {
      const hasHtml = handlers.some((h) => (h as ConfiguredHandler)._internal?.html)
      if (hasHtml)
        return {
          status: 402,
          challenge: new Response(serviceWorker, {
            status: 200,
            headers: {
              'Content-Type': 'application/javascript',
              'Cache-Control': 'no-store',
            },
          }),
        } as MethodFn.Response<Transport.Http>
    }

    // Try to extract a Payment credential to decide whether to dispatch or challenge.
    // Only gate on the Payment scheme — other auth schemes (Bearer, Basic, etc.)
    // should fall through to the merged-402 path so all offers are presented.
    const credentialHeaders = new Set(
      handlers.flatMap((handler) =>
        getConfiguredOffers(handler).flatMap((internal) => internal.credentialHeaders ?? []),
      ),
    )
    const paymentHeader = Array.from(credentialHeaders)
      .map((header) => input.headers.get(header))
      .filter((value): value is string => value !== null)
      .map((value) => Credential.extractPaymentScheme(value))
      .find((value): value is string => value !== null)

    if (paymentHeader) {
      // Parse the credential to find method+intent for dispatch.
      let credential: Credential.Credential | undefined
      try {
        credential = hydrateCredentialMeta(Credential.deserializeReceived(paymentHeader))
      } catch {}

      if (credential) {
        const { method: credMethod, intent: credIntent } = credential.challenge
        const credReq = credential.challenge.request as Record<string, unknown>

        // Filter by name+intent, then narrow by comparing stable request fields
        // from the echoed challenge against each handler's configured offers.
        // Uses the schema-parsed canonical form (not raw options) so that
        // transformed fields (e.g. amount with decimals) match correctly.
        // Also checks inside methodDetails for fields moved there by transforms.
        const bindingMatch = (internal: ReturnType<typeof getConfiguredOffers>[number]) => {
          try {
            if (internal.name !== credMethod || internal.intent !== credIntent) return undefined
            // A Credential without a digest answers an offer that binds no body, so an offer that
            // binds this request's body is left to a twin without a digest.
            if (
              internal._digest &&
              credential.challenge.digest === undefined &&
              input.body !== null
            )
              return undefined
            // A handler without a static scope issues challenges scoped to the request's route.
            const effectiveMeta =
              internal.scope === undefined
                ? Scope.merge({ meta: internal.meta, scope: Scope.get(input) })
                : internal.meta
            if (!opaqueValuesMatch(effectiveMeta, credential.challenge.meta)) return undefined
            return getDispatchBindingMatch(internal, credReq)
          } catch {
            return undefined
          }
        }
        const matches = (internal: ReturnType<typeof getConfiguredOffers>[number]) =>
          bindingMatch(internal) !== undefined
        const exact = (internal: ReturnType<typeof getConfiguredOffers>[number]) =>
          bindingMatch(internal) === 'exact'
        const candidates = handlers.filter((handler) => getConfiguredOffers(handler).some(matches))
        const prefer = (
          predicate: (internal: ReturnType<typeof getConfiguredOffers>[number]) => boolean,
        ) => candidates.find((handler) => getConfiguredOffers(handler).some(predicate))

        // An offer whose whole binding matches the echoed Challenge is preferred over one that
        // only leaves the differing fields unset, so an offer without (for example) metadata
        // cannot take a Credential issued for a twin with metadata. Offers with the same terms
        // are indistinguishable, so a handler whose matching offer has a payment check (all share
        // the same one) is preferred and an unchecked twin cannot skip it, including one inside a
        // nested composer. compose() refuses a checked and an unchecked offer whose configured
        // terms match, so preferring an exact match never skips a payment check.
        const match =
          prefer((internal) => exact(internal) && internal._paymentCheck !== undefined) ??
          prefer(exact) ??
          prefer((internal) => matches(internal) && internal._paymentCheck !== undefined) ??
          candidates[0] ??
          handlers.find((handler) =>
            getConfiguredOffers(handler).some(
              (internal) => internal.name === credMethod && internal.intent === credIntent,
            ),
          )
        if (match) return call(match)
      }

      // Unrecognized or malformed credentials still use the currently eligible
      // offer set before the first handler issues its rejection challenge.
    }

    const selectedHandlers = hasOfferPolicy
      ? await selectOfferHandlers({
          entries: offerEntries,
          input,
          selectOffers: offerSelector,
        })
      : handlers

    const transportResults = new Map<(typeof handlers)[number], MethodFn.Response<Transport.Http>>()
    // A transport Credential (x402) names no offer, so a handler whose matching offer has a payment
    // check tries it first, judged per offer so a nested composer counts by the offer that
    // matched, and its identity rejection is final: an unchecked offer with the same terms
    // cannot settle it instead.
    const transportMatches: { handler: (typeof handlers)[number]; checked: boolean }[] = []
    for (const handler of selectedHandlers) {
      let matched = false
      let checked = false
      for (const internal of getConfiguredOffers(handler)) {
        const matchCredential = internal._transport.matchCredential
        if (!matchCredential) continue
        try {
          if (!(await matchCredential({ input, request: internal._canonicalRequest }))) continue
        } catch {
          continue
        }
        matched = true
        if (internal._paymentCheck !== undefined) checked = true
      }
      if (matched) transportMatches.push({ handler, checked })
    }
    for (const { handler } of [
      ...transportMatches.filter(({ checked }) => checked),
      ...transportMatches.filter(({ checked }) => !checked),
    ]) {
      const result = await call(handler)
      transportResults.set(handler, result)
      if (result.status === 200 || result.rejection) return result
    }

    const transportCredentialHandler = selectedHandlers.find((handler) =>
      getConfiguredOffers(handler).some((internal) =>
        internal.credentialHeaders?.some((header) => {
          const value = input.headers.get(header)
          return (
            header.toLowerCase() !== Constants.Headers.authorization.toLowerCase() &&
            value !== null &&
            Credential.extractPaymentScheme(value) === null
          )
        }),
      ),
    )
    if (transportCredentialHandler) return call(transportCredentialHandler)

    // No credential — evaluate handlers sequentially so authorize()/renewal hooks
    // can safely claim the request without racing each other.
    // An identity rejection from one offer does not hide the others: it is returned only
    // when no offer issued a payment challenge.
    // An offer that can't be made for this request (OfferUnavailableError) is dropped, and the
    // others still go out. The error is thrown only when no offer is left.
    const results: MethodFn.Response<Transport.Http>[] = []
    const offeredHandlers: (typeof handlers)[number][] = []
    let unavailable: Errors.OfferUnavailableError | undefined
    for (const handler of selectedHandlers) {
      let result = transportResults.get(handler)
      if (!result)
        try {
          result = await call(handler)
        } catch (error) {
          if (!(error instanceof Errors.OfferUnavailableError)) throw error
          unavailable = error
          continue
        }
      if (result.status === 200) return result
      if (result.challenge.status !== 402 && !result.rejection) return result
      results.push(result)
      offeredHandlers.push(handler)
    }
    if (unavailable && results.length === 0) throw unavailable
    const offers = results.filter((result) => result.status === 402 && !result.rejection)
    if (offers.length === 0 && results[0]) return results[0]

    const challengeEntries = (() => {
      const entries: {
        handler: ConfiguredHandler
        challenge: Challenge.Challenge
        result: Extract<MethodFn.Response<Transport.Http>, { status: 402 }>
      }[] = []

      for (let i = 0; i < offeredHandlers.length; i++) {
        const result = results[i]
        if (result?.status !== 402) continue
        // Identity rejections may carry non-Payment challenges (e.g. Bearer); they are not offers.
        if (result.rejection) continue

        const response = result.challenge as Response
        const wwwAuth = response.headers.get(paymentAuthChallengeHeader)
        if (!wwwAuth) continue

        entries.push({
          handler: offeredHandlers[i] as ConfiguredHandler,
          challenge: Challenge.deserialize(wwwAuth),
          result,
        })
      }

      const acceptPayment = input.headers.get(Constants.Headers.acceptPayment)
      if (!acceptPayment) return entries

      try {
        const ranked = AcceptPayment.rank(
          entries.map((entry) => entry.challenge),
          AcceptPayment.parse(acceptPayment),
        )
        if (ranked.length === 0) return entries

        const entriesById = new Map(entries.map((entry) => [entry.challenge.id, entry] as const))
        return ranked.map((challenge) => entriesById.get(challenge.id)!)
      } catch {
        return entries
      }
    })()

    const challengeResponses = offers.map((result) => result.challenge as Response)

    const unnegotiatedX402Responses =
      input.headers.has(Constants.Headers.acceptPayment) || challengeEntries.length === 0
        ? []
        : challengeResponses.filter(
            (response) =>
              response.headers.has(x402_Types.paymentRequiredHeader) &&
              !response.headers.has(paymentAuthChallengeHeader),
          )
    const negotiatedChallengeResponses =
      challengeEntries.length > 0
        ? [
            ...challengeEntries.map((entry) => entry.result.challenge as Response),
            ...unnegotiatedX402Responses,
          ]
        : challengeResponses
    // The identities required by the negotiated responses, merged into one Identity-Required
    // header. Read from each response, so a nested composer's own negotiation is respected.
    const identityRequirements = IdentityRequirements.merge(
      negotiatedChallengeResponses.map((response) =>
        IdentityRequirements.parse(response.headers.get(IdentityRequirements.header)),
      ),
    )

    // x402 requirements withheld by any offer with a payment check, including a nested
    // composer's, are not advertised by another offer either.
    const withheld = results.flatMap((result) =>
      result.status === 402 && result.challenge instanceof globalThis.Response
        ? (withheldX402.get(result.challenge) ?? [])
        : [],
    )

    // Merge challenge headers from the negotiated 402 responses.
    const mergedHeaders = new Headers()
    mergedHeaders.set('Cache-Control', 'no-store')

    for (const header of challengeHeaderMerges) {
      for (const value of header.merge(
        header.values({
          challengeEntries,
          challengeResponses,
          negotiatedChallengeResponses,
          withheldX402: withheld,
        }),
      )) {
        mergedHeaders.append(header.name, value)
      }
    }

    if (identityRequirements.length > 0) {
      mergedHeaders.set(
        IdentityRequirements.header,
        IdentityRequirements.serialize(identityRequirements),
      )
    }

    // The payment check's own 402 headers cover every merged Challenge, not one offer's, whenever
    // a negotiated offer has the check (even one that lists no identity requirements).
    const [paymentCheck] = paymentChecks
    const checked =
      paymentCheck?.challenge !== undefined &&
      mergedHeaders.has(paymentAuthChallengeHeader) &&
      negotiatedChallengeResponses.some((response) => paymentChecked.has(response))
    if (checked)
      setPaymentCheckHeaders(
        mergedHeaders,
        paymentCheck!,
        await paymentCheck!.challenge!({
          challenges: Challenge.fromHeadersList(mergedHeaders),
        }),
      )
    const withChecked = (response: Response) => {
      if (checked) paymentChecked.add(response)
      return response
    }

    // Collect html-enabled handlers and their challenges
    const htmlEntries = challengeEntries.filter((entry) => entry.handler._internal?.html)

    const wantsHtml = input.headers.get('Accept')?.includes('text/html')
    if (wantsHtml && htmlEntries.length > 0) {
      const { theme, text } = Html.resolveOptions(
        // Use compose-level options or first html-enabled method's config for the page shell
        composeOptions ?? htmlEntries[0]?.handler._internal.html ?? ({} as Html.Options),
      )

      // Build data map keyed by challenge.id
      const dataMap: Record<string, Html.Data> = {}
      for (let i = 0; i < htmlEntries.length; i++) {
        const entry = htmlEntries[i]!
        dataMap[entry.challenge.id] = {
          label: entry.handler._internal.name,
          rootId: `${Html.ids.root}-${i}`,
          formattedAmount: await entry.handler._internal.html!.formatAmount(
            entry.challenge.request,
          ),
          config: entry.handler._internal.html!.config,
          challenge: entry.challenge as never,
          text,
          theme,
        }
      }

      mergedHeaders.set('Content-Type', 'text/html; charset=utf-8')

      const firstData = Object.values(dataMap)[0]!
      const entries = await Promise.all(
        htmlEntries.map(async (entry) => ({
          challenge: entry.challenge,
          content: await Html.resolveContent(entry.handler._internal.html!.content),
        })),
      )
      const body = Html.render({
        entries,
        dataMap,
        formattedAmount: firstData.formattedAmount,
        panels: true,
        text,
        theme,
      })

      return {
        status: 402,
        challenge: withChecked(
          withWithheldX402(new Response(body, { status: 402, headers: mergedHeaders }), withheld),
        ),
      }
    }

    // Non-HTML fallback: prefer the first Payment-auth body, otherwise use
    // the first transport-specific 402 body.
    let body: string | null = null
    const bodyResponses =
      challengeEntries.length > 0
        ? challengeEntries.map((entry) => entry.result.challenge as Response)
        : challengeResponses
    for (const response of bodyResponses) {
      if (!body) {
        const contentType = response.headers.get('Content-Type')
        if (contentType) mergedHeaders.set('Content-Type', contentType)
        body = await response.text()
        if (challengeEntries.length > 1 && contentType === 'application/problem+json')
          body = Problem.withOffers(body, response.headers, mergedHeaders)
        break
      }
    }

    return {
      status: 402,
      challenge: withChecked(
        withWithheldX402(new Response(body, { status: 402, headers: mergedHeaders }), withheld),
      ),
    }
  }

  const offers = handlers.flatMap(getConfiguredOffers)
  if (offers.length > 0)
    composed._internal = { offers, handlers: handlers as ConfiguredHandler[], selectOffers }
  return composed
}

/**
 * Whether an offer with a payment check has a twin without one: the same method, intent and
 * payment terms. Scope and meta are not compared: an x402 Credential carries neither.
 */
function hasCheckedTwin(offers: readonly ConfiguredHandler['_internal'][]): boolean {
  const checked = offers.filter((offer) => offer._paymentCheck !== undefined)
  const unchecked = offers.filter((offer) => offer._paymentCheck === undefined)
  return checked.some((a) =>
    unchecked.some(
      (b) => a.name === b.name && a.intent === b.intent && (sameTerms(a, b) || sameTerms(b, a)),
    ),
  )
}

/** Whether a Credential for offer `b`'s terms passes offer `a`'s dispatch binding. */
function sameTerms(a: ConfiguredHandler['_internal'], b: ConfiguredHandler['_internal']): boolean {
  try {
    return !(a._stableBinding
      ? getConfiguredStableBindingMismatch(
          getStableBinding(a._canonicalRequest, a._stableBinding),
          getStableBinding(b._canonicalRequest, a._stableBinding),
        )
      : getConfiguredRequestBindingMismatch(a._canonicalRequest, b._canonicalRequest))
  } catch {
    return false
  }
}

/** Returns the flattened configured offers accepted by a handler. */
function getConfiguredOffers(
  handler: ConfiguredHandler | ComposedHandler,
): readonly ConfiguredHandler['_internal'][] {
  const internal = handler._internal
  if (!internal) return []
  if (isComposedHandlerMetadata(internal)) return internal.offers
  return [internal]
}

/** Dispatches one MCP credential or gathers unsigned offers in their configured order. */
function composeMcpHandlers(
  handlers: readonly ConfiguredHandler<Transport.Mcp | Transport.McpSdk>[],
  transport: Transport.Mcp | Transport.McpSdk,
): ComposedHandler<Transport.Mcp | Transport.McpSdk> {
  const composed: ComposedHandler<Transport.Mcp | Transport.McpSdk> = async (input) => {
    let credential: Credential.Credential | null
    try {
      const parsed = transport.getCredential(input as never)
      credential = parsed ? hydrateCredentialMeta(parsed) : null
    } catch {
      // Let the method emit the normal malformed-credential error and retry challenge.
      return handlers[0]!(input)
    }
    if (credential) {
      const candidates = handlers.filter((handler) =>
        getConfiguredOffers(handler as never).some(
          (internal) =>
            internal.name === credential.challenge.method &&
            internal.intent === credential.challenge.intent,
        ),
      )
      const bindingMatch = (internal: ConfiguredHandler['_internal']) => {
        try {
          // Only a leaf with the Credential's method and intent can rank its handler.
          if (
            internal.name !== credential.challenge.method ||
            internal.intent !== credential.challenge.intent
          )
            return undefined
          if (!opaqueValuesMatch(internal.meta, credential.challenge.meta)) return undefined
          return getDispatchBindingMatch(internal, credential.challenge.request)
        } catch {
          return undefined
        }
      }
      const prefer = (level?: 'exact') =>
        candidates.find((handler) =>
          getConfiguredOffers(handler as never).some((internal) => {
            const result = bindingMatch(internal)
            return level ? result === level : result !== undefined
          }),
        )
      // An offer whose whole binding matches the echoed Challenge wins over one that only leaves
      // the differing fields unset.
      const match = prefer('exact') ?? prefer()
      // Verification and settlement belong to exactly one handler, including failures.
      return (match ?? candidates[0] ?? handlers[0])!(input)
    }

    const challenges: Challenge.Challenge[] = []
    let first: Transport.ChallengeOutputOf<Transport.Mcp | Transport.McpSdk> | undefined
    for (const handler of handlers) {
      const result = await handler(input)
      if (result.status === 200) return result
      const response = result.challenge
      const error = 'code' in response ? response : response.error
      // Request-hook and configuration failures must retain their original error semantics.
      if (!error || error.code !== Mcp.paymentRequiredCode) return result
      const data = error.data as Mcp.ErrorObject['data']
      if (!data?.challenges?.length) return result
      first ??= response
      challenges.push(...data.challenges)
    }
    if (!first) throw new Error('compose() requires at least one handler')
    if ('code' in first) {
      const { McpError } = await import('@modelcontextprotocol/sdk/types.js')
      return {
        status: 402,
        challenge: new McpError(first.code, 'Payment Required', {
          ...(first.data as Mcp.ErrorObject['data']),
          challenges,
        }),
      }
    }
    return {
      status: 402,
      challenge: {
        jsonrpc: first.jsonrpc,
        id: first.id,
        error: { ...first.error!, data: { ...first.error!.data!, challenges } },
      },
    }
  }
  composed._internal = {
    offers: handlers.flatMap((handler) => getConfiguredOffers(handler as never)),
  }
  return composed
}

function isComposedHandlerMetadata(
  internal: HandlerDiscoveryMetadata,
): internal is NonNullable<ComposedHandler['_internal']> {
  return 'offers' in internal && !('_canonicalRequest' in internal)
}

function createServerOffer(internal: ConfiguredHandler['_internal']): ServerOffer {
  return Object.freeze({
    key: `${internal.name}/${internal.intent}`,
    method: Object.freeze({
      ...(internal._method.alias ? { alias: internal._method.alias } : {}),
      intent: internal.intent,
      name: internal.name,
    }),
    request: immutableSnapshot(internal._canonicalRequest),
  }) as ServerOffer
}

/** Applies and validates the server-level offer selection policy. */
async function selectOfferHandlers(parameters: {
  entries: readonly {
    handler: (input: Request) => Promise<MethodFn.Response<Transport.Http>>
    method: Method.AnyServer | undefined
    offer: ServerOffer | undefined
  }[]
  input: Request
  selectOffers: SelectOffers<readonly Method.AnyServer[]> | undefined
}) {
  const { entries, input, selectOffers } = parameters
  const eligibleEntries: (typeof entries)[number][] = []
  for (const entry of entries) {
    const canOffer = entry.method?.canOffer
    if (canOffer) {
      const approved = await canOffer({
        input: cloneOfferInput(input),
        request: entry.offer!.request,
      })
      if (typeof approved !== 'boolean') throw new Error('canOffer() must return a boolean')
      if (!approved) continue
    }
    eligibleEntries.push(entry)
  }

  if (eligibleEntries.length === 0)
    throw new Error('No payment offers are available for this request')
  if (!selectOffers) return eligibleEntries.map(({ handler }) => handler)

  const offers = eligibleEntries.map(({ offer }) => {
    if (!offer) throw new Error('selectOffers() can only select configured payment offers')
    return offer
  })
  const selected = await selectOffers(
    Object.freeze(offers),
    Object.freeze({ request: cloneOfferInput(input) }),
  )

  if (!Array.isArray(selected)) throw new Error('selectOffers() must return an array of offers')
  if (selected.length === 0) throw new Error('selectOffers() must select at least one offer')

  let previousIndex = -1
  const selectedHandlers = selected.map((offer) => {
    const index = offers.indexOf(offer)
    if (index === -1) throw new Error('selectOffers() must return only offers from its input array')
    if (index <= previousIndex)
      throw new Error('selectOffers() must preserve offer order and must not return duplicates')
    previousIndex = index
    return eligibleEntries[index]!.handler
  })

  return selectedHandlers
}

/** Clones a request for offer hooks, falling back to a bodyless metadata copy. */
function cloneOfferInput(input: Request): Request {
  try {
    return RequestLine.copy(input, input.clone())
  } catch {
    return RequestLine.copy(
      input,
      new globalThis.Request(input.url, {
        headers: new Headers(input.headers),
        method: input.method,
        signal: input.signal,
      }),
    )
  }
}

/** Clones and recursively freezes protocol data exposed to offer hooks. */
function immutableSnapshot<value>(value: value): DeepReadonly<value> {
  return deepFreeze(structuredClone(value))
}

function deepFreeze<value>(value: value): DeepReadonly<value> {
  if (!value || typeof value !== 'object' || Object.isFrozen(value))
    return value as DeepReadonly<value>

  for (const nested of Object.values(value)) deepFreeze(nested)
  return Object.freeze(value) as DeepReadonly<value>
}

type ChallengeHeaderMerge = {
  name: string
  values(context: {
    challengeEntries: readonly {
      handler: ConfiguredHandler
      challenge: Challenge.Challenge
      result: Extract<MethodFn.Response<Transport.Http>, { status: 402 }>
    }[]
    challengeResponses: readonly Response[]
    negotiatedChallengeResponses: readonly Response[]
    withheldX402: readonly unknown[]
  }): readonly string[]
  merge(values: readonly string[]): readonly string[]
}

function mergeX402PaymentRequiredHeaders(values: readonly string[]): readonly string[] {
  if (values.length === 0) return []
  const [first, ...others] = values.map((value) => x402_Header.decodePaymentRequired(value))
  if (!first) throw new Error('Expected at least one x402 payment-required header.')
  const compatible = (value: x402_Types.PaymentRequired) =>
    isDeepStrictEqual(value.resource, first.resource) &&
    mergeExtensions([first, value]) !== undefined
  const advertised = [first, ...others.filter(compatible)].flatMap((value) => value.accepts)
  // A header whose requirements are all advertised already loses nothing when left out, such as a
  // same-terms twin that differs only in its route binding.
  const rest = others.filter(
    (value) =>
      compatible(value) ||
      !value.accepts.every((accepted) =>
        advertised.some((other) => isDeepStrictEqual(other, accepted)),
      ),
  )
  const incompatible = rest.filter((value) => !compatible(value))
  // One header carries one `extensions.mppx`, so offers that bind the request body cannot share it
  // with offers that do not. Keep the first offer and say why instead of failing the 402.
  const mixedDigest = incompatible.some(
    (value) => (bodyDigestOf(value) === undefined) !== (bodyDigestOf(first) === undefined),
  )
  const extensions = incompatible.length === 0 ? mergeExtensions([first, ...rest]) : undefined
  if (!extensions)
    return [
      x402_Header.encodePaymentRequired({
        ...first,
        error: [
          first.error,
          mixedDigest
            ? 'Cannot merge x402 payment requirements with different digest settings.'
            : 'Cannot merge x402 payment requirements with different resources.',
        ]
          .filter((value): value is string => value !== undefined && value.length > 0)
          .join('; '),
      }),
    ]
  const error = [first.error, ...rest.map((value) => value.error)]
    .filter((value): value is string => value !== undefined && value.length > 0)
    .join('; ')
  const siwx = mergeSiwx([first, ...rest])
  const merged = siwx ? { ...extensions, [x402_Siwx.extensionKey]: siwx } : extensions
  return [
    x402_Header.encodePaymentRequired({
      ...first,
      accepts: [first.accepts, ...rest.map((value) => value.accepts)].flat(),
      ...(Object.keys(merged).length > 0 ? { extensions: merged } : {}),
      ...(error ? { error } : {}),
    }),
  ]
}

/**
 * Each SIWX offer carries its own nonce, so offers differ only in that and their chains.
 * Nonces aren't tied to the offer that issued them, so one challenge listing every
 * offer's chains serves all of them.
 */
function mergeSiwx(
  values: readonly { extensions?: Record<string, unknown> | undefined }[],
): x402_Siwx.Extension | undefined {
  const extensions = values
    .map((value) => x402_Siwx.fromPaymentRequired(value))
    .filter((value): value is x402_Siwx.Extension => value !== undefined)
  const [first] = extensions
  if (!first) return undefined
  const chains = new Map<string, x402_Siwx.Chain>()
  for (const extension of extensions)
    for (const chain of extension.supportedChains)
      chains.set(`${chain.chainId}:${chain.type}`, chain)
  return { ...first, supportedChains: [...chains.values()] }
}

const x402RouteBindingKey = 'mppx'

/**
 * x402 extensions sit beside every offer, so composed offers share one map. Offers may declare
 * different extensions (one `evm()` declares `bazaar`, another none); they merge unless
 * two declare the same key differently, or the `mppx` route binding differs. SIWX merges apart.
 */
function mergeExtensions(
  values: readonly { extensions?: Record<string, unknown> | undefined }[],
): x402_Types.Extensions | undefined {
  const maps = values.map((value) => withoutSiwx(value.extensions) ?? {})
  const binding = maps[0]?.[x402RouteBindingKey]
  if (maps.some((map) => !isDeepStrictEqual(map[x402RouteBindingKey], binding))) return undefined
  const merged: Record<string, unknown> = {}
  for (const map of maps)
    for (const [key, value] of Object.entries(map)) {
      if (key in merged && !isDeepStrictEqual(merged[key], value)) return undefined
      merged[key] = value
    }
  return merged as x402_Types.Extensions
}

/** The body digest an x402 header's route binding (`extensions.mppx`) carries, if any. */
function bodyDigestOf(value: x402_Types.PaymentRequired): unknown {
  const binding = value.extensions?.mppx as { info?: { digest?: unknown } } | undefined
  return binding?.info?.digest
}

function withoutSiwx(extensions: Record<string, unknown> | undefined) {
  if (!extensions) return extensions
  const { [x402_Siwx.extensionKey]: _, ...rest } = extensions
  return rest
}

/**
 * Wraps a payment handler to create a Node.js HTTP listener.
 *
 * On 402: writes the challenge response and ends the connection.
 * On 200: sets the Payment-Receipt header; caller should write response body.
 *
 * @param handler - Payment handler to adapt.
 * @param options - Node request conversion and body-size options.
 *
 * @example
 * ```ts
 * import * as http from 'node:http'
 * import { Mppx } from 'mppx/server'
 *
 * const payment = Mppx.create({ ... })
 *
 * http.createServer(async (req, res) => {
 *   const result = await Mppx.toNodeListener(
 *     payment.charge({
 *       amount: '1', currency: '...', recipient: '0x...',
 *     }),
 *   )(req, res)
 *   if (result.status === 402) return
 *   res.end('OK')
 * })
 * ```
 */
export function toNodeListener(
  handler: (input: globalThis.Request) => Promise<MethodFn.Response<Transport.Http>>,
  options?: Request.NodeConversionOptions | undefined,
): (req: IncomingMessage, res: ServerResponse) => Promise<MethodFn.Response<Transport.Http>>
export function toNodeListener(
  handler: (input: globalThis.Request) => Promise<MethodFn.Response<Transport.Sse>>,
  options?: Request.NodeConversionOptions | undefined,
): (req: IncomingMessage, res: ServerResponse) => Promise<MethodFn.Response<Transport.Sse>>
export function toNodeListener(
  handler: (input: globalThis.Request) => Promise<MethodFn.Response<any>>,
  options?: Request.NodeConversionOptions | undefined,
): (req: IncomingMessage, res: ServerResponse) => Promise<MethodFn.Response<any>> {
  return async (req, res) => {
    let result: MethodFn.Response<any>
    try {
      const incoming = Request.fromNodeListener(req, res, options)
      // Reads the body before the handler, to enforce its size limit, and hands the handler a
      // readable copy (a route with `digest` hashes it).
      const body = incoming.body
        ? await new globalThis.Response(incoming.body).arrayBuffer().catch(() => undefined)
        : undefined
      await Request.waitForBody(incoming)
      result = await handler(
        body ? RequestLine.copy(incoming, new globalThis.Request(incoming, { body })) : incoming,
      )
    } catch (error) {
      if (
        !(error instanceof Request.RequestBodyTooLargeError) &&
        !(error instanceof Request.UntrustedHostError)
      )
        throw error
      const untrusted = error instanceof Request.UntrustedHostError
      const response = new globalThis.Response(
        untrusted ? 'Misdirected Request' : 'Payload Too Large',
        {
          status: untrusted ? 421 : 413,
          headers: { 'Content-Type': 'text/plain' },
        },
      )
      await NodeListener.sendResponse(res, response)
      return { challenge: response, status: 402 }
    }

    if (result.status === 402) {
      await NodeListener.sendResponse(res, result.challenge as globalThis.Response)
    } else {
      // The handler runs after this returns, so its response can't decide settlement here.
      if (settlesAfterHandler(result))
        throw new TypeError(
          "Mppx.toNodeListener doesn't support settle: 'after-handler'. Use the Hono or Next.js middleware, or call withReceipt() with the handler's response.",
        )
      const managementResponse = await getManagementResponse(
        result as { withReceipt: () => globalThis.Response | Promise<globalThis.Response> },
      )
      if (managementResponse) {
        await NodeListener.sendResponse(res, managementResponse)
        return { challenge: managementResponse, status: 402 }
      }

      const wrapped = await (
        result.withReceipt as (
          response: globalThis.Response,
        ) => globalThis.Response | Promise<globalThis.Response>
      )(new globalThis.Response(null, { status: 204 }))
      if (wrapped.status === 402) {
        await NodeListener.sendResponse(res, wrapped)
        return { challenge: wrapped, status: 402 }
      }
      for (const [name, value] of wrapped.headers) res.setHeader(name, value)
    }

    return result
  }
}

async function getManagementResponse(result: {
  withReceipt: () => globalThis.Response | Promise<globalThis.Response>
}): Promise<globalThis.Response | null> {
  try {
    return await result.withReceipt()
  } catch (error) {
    if (isMissingReceiptResponseError(error)) {
      return null
    }
    throw error
  }
}

/**
 * Flattens a methods config tuple, preserving positional types.
 * @internal
 */
type FlattenMethods<methods extends Methods> = methods extends readonly [
  infer head,
  ...infer tail extends Methods,
]
  ? head extends readonly Method.AnyServer[]
    ? readonly [...head, ...FlattenMethods<tail>]
    : head extends Method.AnyServer
      ? readonly [head, ...FlattenMethods<tail>]
      : never
  : readonly []
