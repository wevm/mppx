import type * as Challenge from '../../../Challenge.js'
import type * as Credential from '../../../Credential.js'
import type * as Errors from '../../../Errors.js'
import type * as IdentityServer from '../../../identity/Server.js'
import type * as Identity from '../../../identity/Types.js'
import type * as Html from '../../../internal/html/config.js'
import type { DeepReadonly, MaybePromise } from '../../../internal/types.js'
import type * as Method from '../../../Method.js'
import type * as Receipt from '../../../Receipt.js'
import type * as z from '../../../zod.js'
import type { ReservedKey } from '../../Mppx.js'
import type * as Request from '../../Request.js'
import type * as Transport from '../../Transport.js'

export type Methods = readonly (Method.AnyServer | readonly Method.AnyServer[])[]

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
  /** The offer's alias, when it was registered under one. Offers that share a name and intent differ by alias. */
  alias?: string | undefined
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

/** Context passed to `challenge.created` handlers. */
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

/** Context passed to `payment.failed` handlers. */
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

/** Context passed to `payment.success` handlers. */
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
       * import { Store } from 'mppx'
       * import { Mppx, tempo, stripe } from 'mppx/server'
       *
       * // One shared atomic store for every instance; `Store.memory()` covers a single instance.
       * const store = Store.postgres(pool)
       * const mppx = Mppx.create({
       *   methods: [
       *     tempo.charge({ currencies: [USDC], recipient: '0x...', store }),
       *     stripe.spt({
       *       client: stripeClient,
       *       store,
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
      compose(
        ...entries: ComposeEntry<FlattenMethods<methods>>[]
      ): ComposedHandler<transport> & WithHandle<transport>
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
     * Broadcasting can settle payments and persist state. For example,
     * subscription credentials may activate or renew a subscription. A failure
     * emits `payment.failed` once a credential challenge can be parsed.
     *
     * @example
     * ```ts
     * const receipt = await mppx.broadcastCredential(credential, { request: { amount: '1000' } })
     * ```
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
  ): Handler<transport, MethodFn.DeferredResponse>
  (options: MultiMethodOptions<methods> & RouteIdentity<transport>): Handler<transport>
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
export type MethodFn<
  method extends Method.Method,
  transport extends Transport.AnyTransport,
  defaults extends Record<string, unknown>,
> = {
  (
    options: MethodFn.Options<method, defaults> &
      RouteIdentity<transport> &
      MethodFn.AfterHandler<z.input<method['schema']['request']>>,
  ): Handler<transport, MethodFn.DeferredResponse>
  (options: MethodFn.Options<method, defaults> & RouteIdentity<transport>): Handler<transport>
}

/**
 * A configured route handler. Call it with the request for the two-step form: it resolves to a
 * 402 Challenge or a paid result whose `withReceipt()` attaches the Receipt.
 */
export type Handler<
  transport extends Transport.AnyTransport = Transport.Http,
  response = MethodFn.Response<transport>,
> = ((input: Transport.InputOf<transport>) => Promise<response>) & WithHandle<transport>

/** The `handle()` method of a configured route handler. */
export type WithHandle<transport extends Transport.AnyTransport = Transport.Http> = {
  /**
   * Runs the whole flow: resolves to the 402 Challenge response when payment is missing or
   * invalid (or rejects with it on the MCP SDK transport, whose `McpError` a tool callback
   * throws), and otherwise to the response `run` returns, with the Receipt attached. `run` is
   * not called for the Challenge, or for a payment management request (such as a session's
   * open or close) that the handler answers itself. With `settle: 'after-handler'`, settlement
   * happens after `run` returns.
   *
   * @example
   * ```ts
   * export const handler = (request: Request) =>
   *   mppx.charge({ amount: '0.1' }).handle(request, () => Response.json({ data: '...' }))
   * ```
   */
  handle(
    input: Transport.InputOf<transport>,
    run: (
      result: Omit<Extract<MethodFn.Response<transport>, { status: 200 }>, 'withReceipt'>,
    ) => MaybePromise<Transport.ReceiptResponseOf<transport>>,
  ): Promise<WithHandle.Output<transport>>
}

export declare namespace WithHandle {
  /**
   * What `handle()` resolves to: the response `run` returns with the Receipt attached, or the
   * Challenge. The MCP SDK transport rejects with its Challenge, so it resolves only to the tool
   * result.
   */
  export type Output<transport extends Transport.AnyTransport> = transport extends {
    name: 'mcp-sdk'
  }
    ? Awaited<Transport.ReceiptOutputOf<transport>>
    : Transport.ChallengeOutputOf<transport> | Awaited<Transport.ReceiptOutputOf<transport>>
}
/** @internal */
export type AnyMethodFn = (options: any) => (input: any) => Promise<any>
/** A MethodFn tagged with its source Method (set by `create()`). @internal */
export type AnyMethodFnWithMethod = AnyMethodFn & { _method: Method.AnyServer }

/** @internal */
export declare namespace MethodFn {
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
export type ConfiguredHandler<transport extends Transport.AnyTransport = Transport.Http> = ((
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

export type ComposedHandler<transport extends Transport.AnyTransport = Transport.Http> = ((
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
export type InternalHandler = (
  input: Request,
  context: IdentityServer.Context,
) => Promise<MethodFn.Response<Transport.Http>>

export type HandlerDiscoveryMetadata =
  | ConfiguredHandler['_internal']
  | NonNullable<ComposedHandler['_internal']>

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
 * Flattens a methods config tuple, preserving positional types.
 * @internal
 */
export type FlattenMethods<methods extends Methods> = methods extends readonly [
  infer head,
  ...infer tail extends Methods,
]
  ? head extends readonly Method.AnyServer[]
    ? readonly [...head, ...FlattenMethods<tail>]
    : head extends Method.AnyServer
      ? readonly [head, ...FlattenMethods<tail>]
      : never
  : readonly []
