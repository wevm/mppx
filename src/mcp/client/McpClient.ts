import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type { McpError } from '@modelcontextprotocol/sdk/types.js'

import * as Challenge from '../../Challenge.js'
import * as MethodResponse from '../../client/internal/MethodResponse.js'
import * as PaymentLifecycle from '../../client/internal/PaymentLifecycle.js'
import * as PendingSettlement from '../../client/internal/PendingSettlement.js'
import * as ProofRealm from '../../client/internal/ProofRealm.js'
import { adapterPaymentMetaKey } from '../../client/internal/protocols/Mcp.js'
import * as SpendGate from '../../client/internal/SpendGate.js'
import type * as SpendHooks from '../../client/internal/SpendHooks.js'
import * as Credential from '../../Credential.js'
import { PaymentOutcomeUnknownError } from '../../Errors.js'
import * as AcceptPayment from '../../internal/AcceptPayment.js'
import * as Https from '../../internal/https.js'
import * as core_Mcp from '../../Mcp.js'
import type * as Method from '../../Method.js'
import * as z from '../../zod.js'

type AnyClient = Method.Client<any, any>
type Methods = readonly (Method.AnyClient | readonly Method.AnyClient[])[]
type DefaultMethods = readonly [Method.AnyClient | readonly Method.AnyClient[]]
type CallToolParams = Parameters<Client['callTool']>[0]
type CallToolResultSchema = Parameters<Client['callTool']>[1]
type CallToolRequestOptions = Parameters<Client['callTool']>[2]
type PaymentRequiredData = NonNullable<core_Mcp.ErrorObject['data']>

const MPPX_MCP_CLIENT_WRAPPER = Symbol.for('mppx.mcp.client.wrapper')
const maxPaymentAttempts = 3

/**
 * @deprecated Use `onChallenge`: return `false` to decline, or `undefined` to pay. Will be removed
 * in a later release.
 */
export type OnPaymentRequired = (challenge: Challenge.Challenge) => boolean | Promise<boolean>

/**
 * Called before paying a Challenge. Return a Credential to send it, `undefined` to pay with the
 * method's default Credential, or `false` to decline: nothing is paid and the call throws.
 * Matches `onChallenge` on `Mppx.create`.
 */
export type OnChallenge<methods extends Methods = DefaultMethods> = (
  challenge: Challenge.Challenge,
  helpers: {
    /** Creates the method's Credential, optionally with a context for this payment. */
    createCredential: (context?: AnyContextForMethods<methods>) => Promise<string>
  },
) => Promise<string | undefined | false>

/**
 * Result of a tool call with payment handling.
 * Extends the SDK's callTool return type with an optional payment receipt.
 */
export type CallToolResult = Awaited<ReturnType<Client['callTool']>> & {
  /** Payment receipt if payment was made. */
  receipt: core_Mcp.Receipt | undefined
}

/**
 * Adds automatic payment handling to an MCP SDK client.
 *
 * The client's `callTool` method is replaced in place and the same reference
 * is returned, so surfaces that keep using the original client become
 * payment-aware — including when another SDK owns the client reference (e.g.
 * Cloudflare Agents). The MCP SDK `callTool(params, resultSchema?, options?)`
 * signature is preserved; pass a method's `context` or a per-call
 * `onChallenge` hook via the options argument, where they are
 * stripped before the remaining request options are forwarded to the SDK.
 * Payment challenges are handled whether they arrive as payment-required
 * errors or as tool results carrying payment-required metadata. Calling
 * `wrap()` again replaces the payment configuration.
 *
 * `maxPayment`, `authorize`, `funders` and `tokens` limit its payments as they do on
 * `Mppx.create`. Set them here: an mppx fetch with spending options refuses the tool calls this
 * client pays itself.
 *
 * @example
 * ```ts
 * import { Client } from '@modelcontextprotocol/sdk/client'
 * import { tempo } from 'mppx/client'
 * import { McpClient } from 'mppx/mcp/client'
 * import { privateKeyToAccount } from 'viem/accounts'
 *
 * const client = new Client({ name: 'my-client', version: '1.0.0' })
 * await client.connect(transport)
 *
 * McpClient.wrap(client, {
 *   methods: [
 *     tempo({
 *       account: privateKeyToAccount('0x...'),
 *     }),
 *   ],
 * })
 *
 * // Automatically handles payment challenges
 * const result = await client.callTool({ name: 'premium_tool', arguments: {} })
 * console.log(result.content, result.receipt)
 * ```
 */
export function wrap<const client extends Pick<Client, 'callTool'>, const methods extends Methods>(
  client: client,
  config: wrap.Config<methods>,
): wrap.McpClient<client, methods> {
  const target = client as client & { [MPPX_MCP_CLIENT_WRAPPER]?: Client['callTool'] }
  const originalCallTool = target[MPPX_MCP_CLIENT_WRAPPER] ?? target.callTool
  const callTool = createPaymentAwareCallTool(originalCallTool.bind(client), config, () =>
    assertSecureTransport(client),
  )

  Object.defineProperty(target, MPPX_MCP_CLIENT_WRAPPER, {
    configurable: true,
    value: originalCallTool,
  })

  Object.defineProperty(target, 'callTool', {
    configurable: true,
    enumerable: false,
    value: (
      params: CallToolParams,
      resultSchema?: CallToolResultSchema,
      options?: wrap.CallToolOptions<methods>,
    ) => {
      const { context, onChallenge, onPaymentRequired, ...requestOptions } =
        options ?? ({} as wrap.CallToolOptions<methods>)
      // The first hook set wins, per-call before configured; `null` turns the hook off.
      const hooks = [
        { hook: onChallenge, legacy: false },
        { hook: onPaymentRequired, legacy: true },
        { hook: config.onChallenge, legacy: false },
        { hook: config.onPaymentRequired, legacy: true },
      ] as const
      const selected = hooks.find(({ hook }) => hook !== undefined)
      return callTool(
        { ...params, _meta: { ...params._meta, [adapterPaymentMetaKey]: true } },
        {
          context,
          onChallenge: !selected?.hook
            ? undefined
            : selected.legacy
              ? fromApproval(selected.hook as OnPaymentRequired)
              : (selected.hook as OnChallenge<any>),
          requestOptions: Object.keys(requestOptions).length
            ? (requestOptions as CallToolRequestOptions)
            : undefined,
          resultSchema,
        },
      )
    },
    writable: true,
  })

  return target as unknown as wrap.McpClient<client, methods>
}

export declare namespace wrap {
  type Config<methods extends Methods = Methods> = {
    /**
     * Called before paying a Challenge. Return a Credential to send it, `undefined` to pay with
     * the method's default Credential, or `false` to decline: nothing is paid and the call throws.
     */
    onChallenge?: OnChallenge<methods> | undefined
    /**
     * Approval hook called before creating a payment credential.
     *
     * @deprecated Use `onChallenge`: return `false` to decline, or `undefined` to pay. Will be
     * removed in a later release.
     */
    onPaymentRequired?: OnPaymentRequired
    /** Filters and sorts supported Challenges before Credential creation. */
    orderChallenges?: AcceptPayment.OrderChallenges<FlattenMethods<methods>> | undefined
    /** Client-declared supported payment methods, keyed by typed `method/intent` strings. */
    paymentPreferences?: AcceptPayment.Config<FlattenMethods<methods>> | undefined
    /** Array of methods to use. Accepts individual clients or tuples (e.g. from `tempo()`). */
    methods: methods
    /**
     * Throws instead of paying when the client's transport sends to a plain `http:` or `ws:` URL, as the
     * MCP SDK's Streamable HTTP, SSE and WebSocket transports do for an `http:` or `ws:` endpoint. Loopback hosts
     * (`localhost`, `127.0.0.0/8`, `::1`) and the stdio and in-memory transports stay allowed.
     * Also refuses to pay when the client can't see where a Challenge came from: an HTTP transport with
     * `redirectPolicy: 'follow'` (or from an MCP SDK without redirect policies), any other transport,
     * and a client without a `transport` (a `callTool`-only object).
     * @default true when the `MPP_REQUIRE_HTTPS` environment variable is `1` or `true`, else false
     */
    requireHttps?: boolean | undefined
    /**
     * Realms allowed to request zero-amount Tempo proofs or session payments. An MCP server has no origin that could
     * own a realm, so these signatures are refused unless their realm is listed here.
     */
    trustedTempoProofRealms?: readonly string[] | undefined
  } & SpendGate.Config

  type McpClient<
    client extends Pick<Client, 'callTool'> = Pick<Client, 'callTool'>,
    methods extends Methods = DefaultMethods,
  > = Omit<client, 'callTool'> & {
    /** Call a tool with automatic payment handling. Preserves the MCP SDK signature. */
    callTool: (
      params: CallToolParams,
      resultSchema?: CallToolResultSchema,
      options?: CallToolOptions<methods>,
    ) => Promise<CallToolResult>
  }

  type CallToolOptions<methods extends Methods = DefaultMethods> = CallToolRequestOptions & {
    /** Context to pass to the method intent's createCredential. */
    context?: AnyContextForMethods<methods>
    /** Per-call `onChallenge`; overrides the configured hook. Pass `null` to bypass it. */
    onChallenge?: OnChallenge<methods> | null
    /**
     * Per-call approval hook; overrides the configured hook. Pass `null` to bypass it.
     *
     * @deprecated Use `onChallenge`. Will be removed in a later release.
     */
    onPaymentRequired?: OnPaymentRequired | null
  }
}

/**
 * Checks if an error is a payment required error.
 */
export function isPaymentRequiredError(
  error: unknown,
): error is McpError & { data: PaymentRequiredData } {
  if (typeof error !== 'object' || error === null) return false
  if (!('code' in error) || !('message' in error)) return false
  const code = (error as { code: unknown }).code
  if (code !== core_Mcp.paymentRequiredCode && code !== core_Mcp.paymentVerificationFailedCode)
    return false
  return isPaymentRequiredData((error as { data?: unknown }).data)
}

/** @internal */
async function createCredential(
  create: PaymentLifecycle.Create,
  lifecycle: PaymentLifecycle.Lifecycle,
  challenge: Challenge.Challenge,
  config: {
    /** What the client's spending options let the method do, when they checked this payment. */
    constraints?: SpendHooks.Constraints | undefined
    context?: unknown
    method: Method.AnyClient
    /** Commits spending reservations once a Zone withdrawal is pending settlement. */
    onPending?: (() => void) | undefined
    /** Stops resuming a pending Zone settlement once the call is aborted. */
    signal?: AbortSignal | undefined
  },
): Promise<string> {
  const { constraints, context, method, onPending, signal } = config

  // The Challenge may have expired while spending checks or `onChallenge` ran.
  PaymentLifecycle.validate(lifecycle)

  // A context the method rejects fails before any pending Zone settlement is resumed.
  if (method.context && context !== undefined) method.context.parse(context)
  // A Zone withdrawal still settling is resumed for this challenge, not paid again.
  return PendingSettlement.resume(() => create(method, { challenge, constraints, context }), {
    attempts: maxPaymentAttempts,
    onPending,
    signal,
  })
}

/** Runs a deprecated approval hook as `onChallenge`. @internal */
function fromApproval(approve: OnPaymentRequired): OnChallenge<any> {
  return async (challenge) => ((await approve(challenge)) ? undefined : false)
}

/**
 * One tool call's payment state. The lifecycle decides which Challenge may be paid and when a
 * Credential may be created or sent again.
 * @internal
 */
type Payment = {
  /** The Credential sent last. After payment-expired, only it may go again, as it is. */
  credential?: string | undefined
  lifecycle: PaymentLifecycle.Lifecycle
}

/** A payment-required answer that starts a payment round. @internal */
type Round = {
  /** The answer, as the cause of errors the round throws. */
  cause: unknown
  /** Returns or throws the answer, ending the call without paying. */
  final: () => CallToolResult
  paymentRequired: PaymentRequiredData
}

/** Normalized per-call inputs for the payment-aware adapter. @internal */
type CallToolCall = {
  context?: unknown
  onChallenge?: OnChallenge<any> | undefined
  requestOptions?: CallToolRequestOptions | undefined
  resultSchema?: CallToolResultSchema | undefined
}

function createPaymentAwareCallTool<methods extends Methods>(
  callTool: Client['callTool'],
  config: wrap.Config<methods>,
  assertTransport: () => void,
): (params: CallToolParams, call: CallToolCall) => Promise<CallToolResult> {
  const methods = config.methods.flat() as unknown as FlattenMethods<methods>
  const requireHttps = config.requireHttps ?? Https.required()
  const paymentPreferences = AcceptPayment.resolve(methods, config.paymentPreferences)
  // Validated here, so invalid spending options fail at `wrap()`.
  const spender = SpendGate.from(SpendGate.pick(config))

  const retryWithPayment = async (
    params: CallToolParams,
    call: CallToolCall,
    payment: Payment,
    round: Round,
  ): Promise<CallToolResult> => {
    const { lifecycle } = payment
    const { cause, paymentRequired } = round
    // Refused before a Challenge is selected, so nothing is signed or paid.
    if (requireHttps) assertTransport()
    const challenges = usableChallenges(paymentRequired.challenges)
    const candidates = AcceptPayment.selectChallengeCandidates(
      challenges,
      methods,
      paymentPreferences.entries,
      call.context,
    )
    const orderedCandidates = config.orderChallenges
      ? await config.orderChallenges(candidates)
      : candidates
    const selected = orderedCandidates[0]
    // After payment-expired, only the Credential sent may go again, for the same Challenge.
    if (!selected && lifecycle.state.resendOnly) return round.final()

    if (!selected) {
      const available = challenges.map((challenge) => `${challenge.method}.${challenge.intent}`)
      const installed = methods.map((method) => `${method.name}.${method.intent}`)
      throw new Error(
        Challenge.withSkippedChallenges(
          `No compatible payment method. Server offers: ${available.join(', ')}. Client has: ${installed.join(', ')}`,
          paymentRequired.challenges.length - challenges.length,
        ),
        { cause },
      )
    }
    if (
      lifecycle.dispatch({
        type: 'select',
        challenge: {
          expires: selected.challenge.expires,
          id: selected.challenge.id,
          key: selected.challenge.id,
        },
      }).state.status === 'refused'
    )
      return round.final()
    // A `createCredential` helper called after this round ended creates nothing.
    const selectedRound = lifecycle.state.rounds

    // A Credential sent again goes as it is: whether its Challenge has since expired is the
    // server's to answer, since it may already have settled. The lifecycle skips the check then.
    PaymentLifecycle.validate(lifecycle)
    ProofRealm.assertWithoutOrigin(selected.challenge, config.trustedTempoProofRealms)

    const signal = call.requestOptions?.signal
    // Spending limits, authorization and funding run before any signing work.
    const spend = SpendGate.payment(spender, selected.challenge, signal, selected.method, methods)
    // mppx's own Credential for this Challenge, created at most once: the first call's context
    // wins, and the fallback after `onChallenge` returns `undefined` reuses it, as on `Mppx.create`.
    let own: Promise<string> | undefined
    const createOwn = (context: unknown = call.context) => {
      own ??= PaymentLifecycle.createCredential(lifecycle, selectedRound, (create) =>
        spend.track(
          (constraints, markFundsMoved) =>
            createCredential(create, lifecycle, selected.challenge, {
              constraints,
              context,
              method: selected.method,
              onPending: markFundsMoved,
              signal,
            }),
          context,
        ),
      )
      return own
    }
    const resend = lifecycle.state.resendOnly ? payment.credential : undefined
    let credential: string
    let parsed: Credential.Credential
    let isOwn = false
    if (resend !== undefined) {
      // Sent again as it is: no hook runs and no spending is counted again.
      credential = resend
      parsed = Credential.deserializeReceived(credential)
      isOwn = true
    } else
      try {
        const chosen = call.onChallenge
          ? await call.onChallenge(selected.challenge, { createCredential: createOwn })
          : undefined
        if (chosen === false) {
          lifecycle.dispatch({ type: 'decline' })
          throw new Error('Payment declined.', { cause })
        }
        credential = chosen ?? (await createOwn())
        parsed = Credential.deserializeReceived(credential)
        // A Credential `onChallenge` made itself is checked against the offer it pays before it is sent.
        isOwn = own !== undefined && (await own.catch(() => undefined)) === credential
        // Only offers with the echoed id can match, so the rest are never serialized.
        if (!isOwn)
          await spend.commitReplacement(
            credential,
            challenges.filter((challenge) => challenge.id === parsed.challenge.id),
          )
      } catch (error) {
        // A no-op once the credential committed it.
        await spend.release()
        throw error
      }
    // A push payment moved funds before the server answered: paying a new Challenge would pay
    // twice, so hand back its transaction hash to reconcile instead. A Credential `onChallenge`
    // returned is read by the method and Challenge it actually pays.
    const broadcast = isOwn
      ? undefined
      : MethodResponse.getAttachedBroadcastPayment(methods, credential)
    const broadcastHash = broadcast
      ? broadcast.transactionHash
      : isOwn
        ? MethodResponse.getBroadcastHash(selected.method, credential)
        : undefined
    const pushedPayment = (cause: unknown) =>
      new PaymentOutcomeUnknownError({
        cause,
        challenge: broadcast?.challenge ?? selected.challenge,
        credential,
        transactionHash: broadcastHash,
      })

    // Handles a payment-required answer to the Credential just sent.
    const answer = (
      next: Round,
      pushedCause: unknown,
    ): Promise<CallToolResult> | CallToolResult => {
      // A payment-required answer after the last attempt is final. invalid-challenge answering the
      // credential just sent can mean it was already settled (a replay): paying the fresh
      // Challenge would pay twice, so the answer is final. Once payment-expired answers it, only
      // this Credential may go again for the rest of the call.
      if (
        lifecycle.dispatch({ type: 'payment-required' }).state.status === 'refused' ||
        lifecycle.dispatch({ type: 'problem', problem: problemType(next.paymentRequired) }).state
          .status === 'refused'
      )
        return next.final()
      if (broadcastHash) {
        lifecycle.dispatch({ type: 'broadcast' })
        throw pushedPayment(pushedCause)
      }
      return retryWithPayment(params, call, payment, next)
    }

    lifecycle.dispatch({
      type: 'send',
      source: resend !== undefined ? 'resent' : isOwn ? 'own' : 'supplied',
      key: parsed.challenge.id,
    })
    payment.credential = credential
    let retryResult: Awaited<ReturnType<Client['callTool']>>
    try {
      retryResult = await callTool(
        {
          ...params,
          _meta: {
            ...params._meta,
            [core_Mcp.credentialMetaKey]: parsed,
          },
        },
        call.resultSchema,
        call.requestOptions,
      )
    } catch (error) {
      if (!isPaymentRequiredError(error)) {
        lifecycle.dispatch({ type: 'send-failed' })
        throw error
      }
      return answer(
        {
          cause: error,
          final: () => {
            throw error
          },
          paymentRequired: error.data,
        },
        error,
      )
    }

    const nextPaymentRequired = getPaymentRequiredMeta(retryResult)
    if (!nextPaymentRequired) {
      lifecycle.dispatch({ type: 'response' })
      return withReceipt(retryResult)
    }
    return answer(
      {
        cause: retryResult,
        final: () => withReceipt(retryResult),
        paymentRequired: nextPaymentRequired,
      },
      undefined,
    )
  }

  return async (params, call) => {
    // A credential the caller attached to the first call gets the same no-repay rule.
    const attachedCredential = params._meta?.[core_Mcp.credentialMetaKey]
    const credentialSent = attachedCredential != null
    const payment: Payment = {
      lifecycle: PaymentLifecycle.create({ maxRounds: maxPaymentAttempts }),
    }
    const { lifecycle } = payment
    if (credentialSent) lifecycle.dispatch({ type: 'send', source: 'attached' })
    const attachedBroadcast = (cause: unknown) => {
      if (!credentialSent) return undefined
      const broadcast = MethodResponse.getDecodedAttachedBroadcastPayment(
        methods,
        attachedCredential,
      )
      return broadcast ? new PaymentOutcomeUnknownError({ ...broadcast, cause }) : undefined
    }
    // Handles a payment-required answer to the first call.
    const answer = (round: Round, pushedCause: unknown) => {
      lifecycle.dispatch({ type: 'payment-required' })
      // invalid-challenge answering a credential the caller attached can mean it already settled.
      if (
        credentialSent &&
        lifecycle.dispatch({ type: 'problem', problem: problemType(round.paymentRequired) }).state
          .status === 'refused'
      )
        return round.final()
      const pushed = attachedBroadcast(pushedCause)
      if (pushed) {
        lifecycle.dispatch({ type: 'broadcast' })
        throw pushed
      }
      return retryWithPayment(params, call, payment, round)
    }

    let result: Awaited<ReturnType<Client['callTool']>>
    try {
      result = await callTool(params, call.resultSchema, call.requestOptions)
    } catch (error) {
      if (!isPaymentRequiredError(error)) throw error
      return answer(
        {
          cause: error,
          final: () => {
            throw error
          },
          paymentRequired: error.data,
        },
        error,
      )
    }
    const paymentRequired = getPaymentRequiredMeta(result)
    if (!paymentRequired) return withReceipt(result)
    return answer({ cause: result, final: () => withReceipt(result), paymentRequired }, undefined)
  }
}

/**
 * Throws unless every message on the client's transport, Challenges included, arrives from an
 * HTTPS or loopback endpoint. The MCP SDK's transports are recognized by their fields:
 *
 * - WebSocket (`_url` is `ws:` or `wss:`): a WebSocket doesn't follow redirects, so `_url` is checked.
 * - Streamable HTTP and SSE (`_url` is `http:` or `https:`): only with the SDK's default
 *   `redirectPolicy: 'same-origin'` (`_followRedirects` is `false`), which never leaves `_url`'s
 *   origin or turns `https:` into `http:`, so `_url` is checked. With `redirectPolicy: 'follow'`,
 *   or an SDK without redirect policies, a response may come from wherever a redirect led, which
 *   the client can't see, so it is refused.
 * - stdio (`_serverParams`) and in-memory (`_otherTransport`) transports stay local.
 *
 * Any other transport, and a client without one, is refused: its endpoint can't be checked.
 */
function assertSecureTransport(client: unknown): void {
  const transport = (client as { transport?: unknown } | undefined)?.transport
  if (!transport || typeof transport !== 'object')
    throw new Error(
      'McpClient.wrap: requireHttps needs a client with a transport (such as the MCP SDK Client) to check its endpoint.',
    )
  const { _followRedirects, _url } = transport as { _followRedirects?: unknown; _url?: unknown }
  if (_url instanceof URL) {
    if (_url.protocol === 'ws:' || _url.protocol === 'wss:') return Https.assertSecureUrl(_url)
    if (_url.protocol === 'http:' || _url.protocol === 'https:') {
      if (_followRedirects !== false)
        throw new Error(
          "McpClient.wrap: requireHttps needs the MCP SDK's redirectPolicy 'same-origin' (the default) to check where the transport's responses come from.",
        )
      return Https.assertSecureUrl(_url)
    }
  } else if ('_serverParams' in transport || '_otherTransport' in transport) return
  throw new Error(
    "McpClient.wrap: requireHttps supports the MCP SDK Streamable HTTP, SSE, WebSocket, stdio and in-memory transports; this transport's endpoint can't be checked.",
  )
}

function getPaymentRequiredMeta(
  result: Awaited<ReturnType<Client['callTool']>>,
): PaymentRequiredData | undefined {
  const data = result._meta?.[core_Mcp.paymentRequiredMetaKey]
  return isPaymentRequiredData(data) ? data : undefined
}

/** The problem type payment-required data carries, such as invalid-challenge for a replayed credential. */
function problemType(data: PaymentRequiredData): string | undefined {
  const type = (data as { problem?: { type?: unknown } }).problem?.type
  return typeof type === 'string' ? type : undefined
}

/**
 * Validates payment-required data: challenges are validated, extra fields pass through. A
 * well-formed challenge that selects an unsupported credential header is allowed here and skipped
 * when paying.
 */
function isPaymentRequiredData(value: unknown): value is PaymentRequiredData {
  if (typeof value !== 'object' || value === null) return false
  const { challenges } = value as { challenges?: unknown }
  if (!Array.isArray(challenges) || challenges.length === 0) return false
  return challenges.every((challenge) => Challenge.LenientSchema.safeParse(challenge).success)
}

/**
 * Returns the challenges a client may pay: a challenge that selects an unsupported credential
 * header gets no credential, but does not stop the client from paying another challenge.
 */
function usableChallenges(challenges: readonly unknown[]): Challenge.Challenge[] {
  return challenges.flatMap((challenge) =>
    Challenge.hasUnsupportedCredentialHeader(challenge)
      ? []
      : [Challenge.Schema.parse(challenge) as Challenge.Challenge],
  )
}

function withReceipt(result: Awaited<ReturnType<Client['callTool']>>): CallToolResult {
  return {
    ...result,
    receipt: result._meta?.[core_Mcp.receiptMetaKey] as core_Mcp.Receipt | undefined,
  }
}

/** Union of all context types from all methods that have context schemas. */
type AnyContextFor<methods extends readonly AnyClient[]> = {
  [key in keyof methods]: methods[key] extends Method.Client<any, infer context>
    ? context extends z.ZodMiniType
      ? z.input<context>
      : undefined
    : undefined
}[number]

/** Union of all context types across a methods config, flattening tuples. @internal */
type AnyContextForMethods<methods extends Methods> =
  FlattenMethods<methods> extends infer flattened extends readonly AnyClient[]
    ? AnyContextFor<flattened>
    : never

type FlattenMethods<methods extends Methods> = methods extends readonly [
  infer head,
  ...infer tail extends Methods,
]
  ? head extends readonly Method.AnyClient[]
    ? readonly [...head, ...FlattenMethods<tail>]
    : head extends Method.AnyClient
      ? readonly [head, ...FlattenMethods<tail>]
      : never
  : readonly []
