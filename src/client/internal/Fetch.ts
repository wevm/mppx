import { Json } from 'ox'

import * as BodyDigest from '../../BodyDigest.js'
import * as Challenge from '../../Challenge.js'
import * as Constants from '../../Constants.js'
import * as Credential from '../../Credential.js'
import { PaymentOutcomeUnknownError } from '../../Errors.js'
import * as IdentityClient from '../../identity/Client.js'
import * as AcceptPayment from '../../internal/AcceptPayment.js'
import { normalize as normalizeBodyDigest } from '../../internal/bodyDigest.js'
import { exactText } from '../../internal/exactText.js'
import * as Https from '../../internal/https.js'
import type { MaybePromise } from '../../internal/types.js'
import type * as Method from '../../Method.js'
import type * as z from '../../zod.js'
import * as Spend from '../Spend.js'
import * as Transport from '../Transport.js'
import * as MethodChallenge from './MethodChallenge.js'
import * as MethodResponse from './MethodResponse.js'
import * as PaymentLifecycle from './PaymentLifecycle.js'
import * as PendingSettlement from './PendingSettlement.js'
import * as ProofRealm from './ProofRealm.js'
import * as Mcp_protocol from './protocols/Mcp.js'
import { adapterOwnsPayment } from './protocols/Mcp.js'
import * as SpendGate from './SpendGate.js'

// We tag wrappers with a global symbol so we can recognize wrappers created by mppx,
// even across multiple module instances/bundles. This lets restore() avoid clobbering
// an unrelated fetch installed by user code or another library.
const MPPX_FETCH_WRAPPER = Symbol.for('mppx.fetch.wrapper')
/** Identity runner of an mppx fetch wrapper, inherited when that wrapper is wrapped again. */
const MPPX_FETCH_IDENTITY = Symbol.for('mppx.fetch.identity')
/** Spending options of an mppx fetch wrapper, kept when that wrapper is wrapped again. */
const MPPX_FETCH_SPEND = Symbol.for('mppx.fetch.spend')
/** Set on an mppx fetch wrapper in HTTPS-only mode, kept when that wrapper is wrapped again. */
const MPPX_FETCH_HTTPS = Symbol.for('mppx.fetch.requireHttps')
/** Per-request payment opt-out preserved by forwarding fetch layers. @internal */
export const skipPayment = Symbol.for('mppx.fetch.skipPayment')
/**
 * Disables automatic payments for a request, including through identity wrappers.
 * Custom forwarding layers must preserve the returned init's symbol properties.
 */
export function withoutPayment(init: RequestInit = {}): RequestInit {
  return { ...init, [skipPayment]: true } as RequestInit
}

const defaultMaxPaymentRetries = 3
const maxInspectionBytes = 1024 * 1024
const maxErrorBodyBytes = 64 * 1024
const errorBodyTimeoutMs = 2_000
/** Response header set when a paid-retry error body was cut off by {@link bufferErrorBody}. */
const bodyTruncatedHeader = 'Mppx-Body-Truncated'
/** Request headers that carry an x402 credential, which the client never mistakes for a fresh request. */
const x402CredentialHeaders = ['PAYMENT-SIGNATURE', 'X-PAYMENT']

type WrappedFetch = typeof globalThis.fetch & {
  [MPPX_FETCH_WRAPPER]?: typeof globalThis.fetch
  [MPPX_FETCH_IDENTITY]?: IdentityClient.Client | undefined
  [MPPX_FETCH_SPEND]?: SpendGate.Config | undefined
  [MPPX_FETCH_HTTPS]?: boolean | undefined
}

/** Credential state retained between payment retries until its method settles it. */
type PreparedCredential = {
  /** Effective policy used to create this credential, including approval-hook overrides. */
  context: unknown
  /** Method-owned preparation and settlement hooks. */
  attempt: MethodResponse.Attempt
  /** Serialized challenge used to recognize the same retry. */
  key?: string | undefined
  /** Method that prepared the credential. */
  method: Method.AnyClient
  /** Memoized credential reused for the same retry. */
  promise: Promise<string>
}

let originalFetch: typeof globalThis.fetch | undefined

/**
 * Returns the payment the client broadcast itself for `credential`, read through the selected
 * method or any installed method for the offer the credential pays. A credential a method can't
 * read may carry one, so it counts as broadcast, with an unknown hash. @internal
 */
export function getBroadcastPayment(
  methods: readonly Method.AnyClient[],
  selected: Method.AnyClient,
  credential: string,
  paid: Challenge.Challenge,
): { transactionHash: string | undefined } | undefined {
  try {
    const own = MethodResponse.getBroadcastHash(selected, credential)
    if (own) return { transactionHash: own }
    for (const method of methods) {
      if (method === selected || method.name !== paid.method || method.intent !== paid.intent)
        continue
      const hash = MethodResponse.getBroadcastHash(method, credential)
      if (hash) return { transactionHash: hash }
    }
  } catch {
    // A credential in another scheme, such as an x402 payload a handler sent for the offer,
    // carries no broadcast these methods read. One in the Payment scheme they can't read may.
    if (!/^\s*payment\s/i.test(credential)) return undefined
    return { transactionHash: undefined }
  }
  return undefined
}

/**
 * Releases the connection of a response the caller never receives: buffers its body within
 * the paid-retry error bound when observers get it, and cancels it otherwise.
 */
async function releaseBody(response: Response, observed: boolean): Promise<Response> {
  if (!observed) {
    void response.body?.cancel().catch(() => {})
    return response
  }
  try {
    return await bufferErrorBody(response)
  } catch {
    void response.body?.cancel().catch(() => {})
    return new Response(null, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    })
  }
}
const eventObserverChecks = new WeakMap<object, (name: keyof ClientEventMap) => boolean>()

/**
 * Buffers a paid-retry error body within a size and time bound so its connection is
 * released. A complete body stays in the original response. The body is diagnostic
 * only: one larger than 64 KiB, or still arriving after 2 seconds, is cancelled and
 * replaced with what arrived, marked with an `Mppx-Body-Truncated: true` header.
 */
export async function bufferErrorBody(response: Response): Promise<Response> {
  if (!response.body) return response
  // Reading a clone pulls the shared source, buffering it in the original response.
  const reader = response.clone().body!.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let received = 0
  let truncated = false
  const timeout = setTimeout(() => {
    truncated = true
    void reader.cancel().catch(() => {})
  }, errorBodyTimeoutMs)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      received += value.byteLength
      if (received > maxErrorBodyBytes) {
        truncated = true
        break
      }
    }
  } finally {
    clearTimeout(timeout)
    // A tee's cancellation can wait for the other branch; do not await it.
    void reader.cancel().catch(() => {})
  }
  if (!truncated) return response
  // Cancelling both branches cancels the source and releases the connection.
  void response.body.cancel().catch(() => {})
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.set(bodyTruncatedHeader, 'true')
  const truncatedResponse = new Response(new Blob(chunks).slice(0, maxErrorBodyBytes), {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
  for (const key of ['redirected', 'type', 'url'] as const)
    Object.defineProperty(truncatedResponse, key, { value: response[key] })
  return truncatedResponse
}

async function settleAttempt(
  prepared: PreparedCredential | undefined,
  outcome: MethodResponse.AttemptOutcome,
): Promise<boolean> {
  const settle = prepared?.attempt.settle
  if (!settle) return outcome.status !== 'pending'
  prepared.attempt.settle = undefined
  const settled = await settle(outcome)
  if (!settled) prepared.attempt.settle = settle
  return settled
}

export type ClientEventMap<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  response = Response,
> = {
  'challenge.received': ChallengeReceivedPayload<methods, response>
  'credential.created': CredentialCreatedPayload<methods, response>
  'payment.failed': PaymentFailedPayload<methods, response>
  'payment.response': PaymentResponsePayload<methods, response>
}

export type ClientEventName<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  response = Response,
> = keyof ClientEventMap<methods, response> | '*'

export type ClientEventEnvelope<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  response = Response,
> = {
  [name in keyof ClientEventMap<methods, response>]: Readonly<{
    name: name
    payload: ClientEventMap<methods, response>[name]
  }>
}[keyof ClientEventMap<methods, response>]

export type ClientEventPayload<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  name extends ClientEventName<methods> = ClientEventName<methods>,
  response = Response,
> = name extends '*'
  ? ClientEventEnvelope<methods, response>
  : name extends keyof ClientEventMap<methods, response>
    ? ClientEventMap<methods, response>[name]
    : never

export type ClientEventHandler<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  name extends ClientEventName<methods> = ClientEventName<methods>,
  response = Response,
> = (payload: ClientEventPayload<methods, name, response>) => MaybePromise<void>

export type Unsubscribe = () => void

export type ChallengeReceivedPayload<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  response = Response,
> = Readonly<{
  challenge: Challenge.Challenge
  challenges: readonly Challenge.Challenge[]
  createCredential: (context?: AnyContextFor<methods>) => Promise<string>
  init?: from.RequestInit<methods> | undefined
  input?: RequestInfo | URL | undefined
  method: methods[number]
  response: response
}>

export type CredentialCreatedPayload<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  response = Response,
> = Readonly<{
  challenge: Challenge.Challenge
  credential: string
  init?: from.RequestInit<methods> | undefined
  input?: RequestInfo | URL | undefined
  method: methods[number]
  response?: response | undefined
}>

export type PaymentResponsePayload<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  response = Response,
> = Readonly<{
  /**
   * Atomic amount of the paid `charge` challenge as a decimal string, such as `'25'`, when it
   * names one. A string, so the payload stays JSON-serializable.
   */
  amount?: string | undefined
  challenge: Challenge.Challenge
  credential: string
  init?: from.RequestInit<methods> | undefined
  input?: RequestInfo | URL | undefined
  method: methods[number]
  /** The response's MPP or x402 receipt, when it carries one. */
  receipt?: Spend.PaymentReceipt | undefined
  /**
   * The paid `charge` challenge, normalized; see `Spend.Requirement`. Its bigint amounts
   * serialize to decimal strings with `JSON.stringify`.
   */
  requirement?: Spend.Requirement | undefined
  response: response
}>

export type PaymentFailedPayload<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  response = Response,
> = Readonly<{
  challenge?: Challenge.Challenge | undefined
  challenges?: readonly Challenge.Challenge[] | undefined
  error: unknown
  init?: from.RequestInit<methods> | undefined
  input?: RequestInfo | URL | undefined
  method?: methods[number] | undefined
  response?: response | undefined
}>

export type ClientEventDispatcher<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  response = Response,
> = {
  emit<name extends Exclude<ClientEventName<methods, response>, '*'>>(
    name: name,
    payload: ClientEventMap<methods, response>[name],
  ): Promise<void>
  on<name extends ClientEventName<methods, response>>(
    name: name,
    handler: ClientEventHandler<methods, name, response>,
  ): Unsubscribe
}

/**
 * Creates a fetch wrapper that automatically handles 402 Payment Required responses.
 *
 * @example
 * ```ts
 * import { Fetch, tempo } from 'mppx/client'
 * import { privateKeyToAccount } from 'viem/accounts'
 *
 * const fetch = Fetch.from({
 *   methods: [
 *     tempo({
 *       account: privateKeyToAccount('0x...'),
 *     }),
 *   ],
 * })
 *
 * // Use the wrapped fetch — handles 402 automatically
 * const res = await fetch('https://api.example.com/resource')
 * ```
 *
 */
export function from<const methods extends readonly Method.AnyClient[]>(
  config: from.Config<methods>,
): from.Fetch<methods> {
  const {
    acceptPayment,
    acceptPaymentPolicy = 'always',
    fetch = globalThis.fetch,
    maxPaymentRetries = defaultMaxPaymentRetries,
    methods,
    onChallenge,
    orderChallenges,
    transport = Transport.http(),
    trustedTempoProofRealms,
  } = config
  // Rewrapping an mppx fetch in HTTPS-only mode keeps that mode.
  const requireHttps = (config.requireHttps ?? Https.required()) || requiresHttps(fetch)
  // Rewrapping an mppx fetch keeps its identity provers unless new ones are configured.
  // Only an explicitly passed mppx fetch hands down its provers; the global fetch never does.
  const identity = config.identity ?? (config.fetch && identityOf(config.fetch))
  const events = config.eventDispatcher ?? createEventDispatcher()
  const resolvedAcceptPayment = acceptPayment ?? AcceptPayment.resolve(methods)
  // Rewrapping an mppx fetch keeps its spending options, so its limits still apply.
  const spendConfig = SpendGate.inherit(config, config.fetch && spendConfigOf(config.fetch))
  const spender = SpendGate.from(spendConfig)
  // Always operate on the true underlying fetch to avoid wrapper-on-wrapper stacking,
  // which can duplicate retries and make restore semantics fragile.
  const baseFetch = unwrapFetch(fetch)
  const send = async (
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    context?: IdentityClient.SendContext,
  ): Promise<{ response: Response; headers: IdentityClient.ResendHeaders }> =>
    identity
      ? identity.send(
          (request, nextInit) =>
            baseFetch(
              request,
              (init as (RequestInit & { [skipPayment]?: boolean }) | undefined)?.[skipPayment]
                ? withoutPayment(nextInit)
                : nextInit,
            ),
          new Request(input, init),
          // A streamed body isn't held for a resend that answers a 402 with proof.
          isStreamBody(init) ? { ...context, streamed: true } : context,
        )
      : { response: await baseFetch(input, init), headers: [] }

  const request = async (
    input: RequestInfo | URL,
    init: from.RequestInit<methods> | undefined,
    canRefetch: boolean,
    tracker?: Tracker | undefined,
  ): Promise<Response> => {
    // Sending FormData picks a new multipart boundary each time, so encode it once and send the
    // same bytes on the paid retry.
    let encodedMultipart = false
    if (typeof FormData !== 'undefined' && init?.body instanceof FormData) {
      init = await encodeFormData(input, init)
      // A generated boundary cannot start a JSON-RPC object. Check the actual
      // bytes, not a caller-supplied Content-Type or FormData prototype.
      if (isArrayBuffer(init.body) && init.body.byteLength >= 2) {
        const prefix = new Uint8Array(init.body, 0, 2)
        encodedMultipart = prefix[0] === 45 && prefix[1] === 45
      }
    }
    // Keep the bytes the caller supplied, even if it reuses a buffer while fetch is in flight.
    const body = init?.body
    if (
      init &&
      (ArrayBuffer.isView(body) || isArrayBuffer(body)) &&
      body.byteLength <= maxInspectionBytes
    ) {
      // Fetch reads inherited and non-enumerable dictionary members too. Keep them on the
      // initial send and materialize them for the paid retry, which spreads the options.
      const snapshot = { ...init }
      for (const key of [
        'cache',
        'credentials',
        'duplex',
        'headers',
        'integrity',
        'keepalive',
        'method',
        'mode',
        'priority',
        'redirect',
        'referrer',
        'referrerPolicy',
        'signal',
        'window',
      ])
        if (key in init && !Object.prototype.hasOwnProperty.call(snapshot, key))
          Object.defineProperty(snapshot, key, {
            enumerable: true,
            value: Reflect.get(init, key),
            writable: true,
          })
      snapshot.body = isArrayBuffer(body)
        ? new Uint8Array(body).slice().buffer
        : new Uint8Array(body.buffer, body.byteOffset, body.byteLength).slice()
      init = snapshot
    }
    const singleUse = isSingleUseBody(body)
    const callerHeaders = getCallerHeaders(input, init?.headers)
    const hasExplicitAcceptPayment = callerHeaders.has(Constants.Headers.acceptPayment)
    const paymentPreferences = resolvePaymentPreferences(callerHeaders, resolvedAcceptPayment)
    const signal = resolveRequestSignal(input, init)
    const initialRequest = prepareInitialRequest(
      input,
      init,
      callerHeaders,
      paymentPreferences.header,
      hasExplicitAcceptPayment,
      acceptPaymentPolicy,
    )
    const initialHeaders = new Headers(initialRequest.headers)
    // Under spending options the body is read before sending (below), so an abort must stop it.
    const capturedBytes = captureRequestBody(
      input,
      init,
      initialHeaders,
      spender.prepare ? signal : undefined,
    )
    const capturedBody = capturedBytes?.then((bytes) =>
      bytes === undefined ? undefined : exactText(bytes),
    )
    // `McpClient.wrap` pays the tool calls it tags itself, outside this fetch, so this fetch's
    // spending options would not bound them: refuse to send one instead.
    if (spender.prepare) {
      const body = await capturedBody
      // A canceled request is never sent, even when its body was cut short to stop reading it.
      signal?.throwIfAborted()
      if (
        // `Mcp-Method` marks the request as MCP whatever its Content-Type says.
        (initialHeaders.has('mcp-method') ||
          (isMcpRequest(initialHeaders) && mayBeJsonBody(initialHeaders))) &&
        input instanceof Request &&
        init?.body == null &&
        input.body &&
        body === undefined
      )
        throw new TypeError(
          'Cannot check this MCP request against fetch spending options. Use a readable UTF-8 body of at most 1 MiB.',
        )
      if (adapterOwnsPayment(withCapturedBody(initialRequest.init, body)))
        throw new TypeError(
          'This fetch has spending options (maxPayment, authorize or funders), but McpClient.wrap pays MCP tool calls itself. Set them on McpClient.wrap and give its transport a fetch without them.',
        )
    }
    // Whether the request a 402 answers is a HEAD, read before each send: the caller may change
    // its init while a request is pending, and a transport may send the paid retry with another
    // method than the first request.
    let sentHead =
      requestMethod(initialRequest.input, initialRequest.init as RequestInit) === 'HEAD'
    // A Credential the caller attached is a payment too. A refetch reports the one that paid.
    const attached = tracker && !tracker.sent ? attachedCredential(initialHeaders) : undefined
    if (tracker && attached) {
      const { challenge, credential } = attached
      const method = methods.find(
        ({ intent, name }) => name === challenge.method && intent === challenge.intent,
      )
      tracker.broadcast =
        getInitialBroadcastPayment(methods, initialHeaders, undefined) !== undefined
      tracker.paymentRequired = false
      tracker.unknownOutcome = (cause) =>
        new PaymentOutcomeUnknownError({
          cause,
          challenge,
          credential,
          transactionHash: method && MethodResponse.getTransactionHash(method, credential),
        })
      tracker.sent = {
        challenge: snapshotValue(challenge),
        credential,
        requirement: spender.resolve(challenge),
      }
      tracker.unsent = signal?.aborted === true && !tracker.broadcast
    }
    const first = await send(cloneRequestInput(initialRequest.input), initialRequest.init)
    if (tracker) tracker.unsent = false
    let response = first.response
    // Retry headers from the unpaid attempt (such as an attestation) go on the paid attempt too,
    // replaced by those a paid attempt was resent with, so a later paid attempt carries them.
    let identityHeaders = first.headers
    const transportRequest = withCapturedBody(initialRequest.init, await capturedBody)

    if ((init as (RequestInit & { [skipPayment]?: boolean }) | undefined)?.[skipPayment])
      return response
    if (adapterOwnsPayment(transportRequest)) return response
    if (
      !(await transport.isPaymentRequired(response, transportRequest as never)) &&
      // An MCP-over-HTTP payment-outcome-unknown error offers no Challenge, so the transport doesn't
      // count it as payment-required, but it answers the Credential the caller attached.
      !(
        Mcp_protocol.hasCredential(transportRequest as RequestInit | undefined) &&
        (await Mcp_protocol.problemType(response, transportRequest as RequestInit | undefined)) ===
          paymentOutcomeUnknownType
      )
    )
      return response

    if (tracker && attached) Object.assign(tracker, { head: sentHead, paymentRequired: true })
    // An MCP answer carries its errors and Receipt in its body, which `McpClient` reads.
    if (tracker && response.status !== 402)
      throw new TypeError(
        'fetchWithReceipt pays only HTTP 402 responses. Use McpClient.wrap for MCP tool calls.',
      )

    // Only extract context for payment handling after confirming 402.
    const context = (init as Record<string, unknown> | undefined)?.context
    const {
      context: _,
      orderChallenges: requestOrderChallenges,
      ...fetchInit
    } = (transportRequest ?? {}) as Record<string, unknown>

    // The first request as sent, with a body this fetch doesn't send as text (such as a Blob)
    // read as text, to find a credential the caller attached to it.
    // A body that isn't exact UTF-8 is read as a server decoding it leniently would.
    // A JSON-RPC request can carry a credential without advertising MCP in its headers.
    // Inspect the retained Request only on a 402; don't change the transport's body or headers.
    const capturedRaw = await (capturedBytes ?? captureRequestBody(input, init, undefined, signal))
    const initText = await readInitBody(init)
    const inspectedBody =
      initText ?? (capturedRaw === undefined ? undefined : lenientText(capturedRaw))
    const initialBody = (inspectedBody === undefined
      ? transportRequest
      : withCapturedBody(transportRequest, inspectedBody)) as unknown as RequestInit | undefined
    // Whether the first request already carried a Payment credential the caller attached.
    const initialCredentialSent =
      hasPaymentCredential(initialHeaders) || Mcp_protocol.hasCredential(initialBody)
    // A HEAD response has no body for a replay's invalid-challenge problem, so an x402 credential
    // the caller attached counts as sent too, whether or not the transport speaks x402, as does one
    // in a header another protocol it speaks declares: a 402 answering it may be a replay.
    const headCredentialSent =
      sentHead &&
      (initialCredentialSent ||
        [...x402CredentialHeaders, ...(transport.credentialHeaders ?? [])].some((name) =>
          initialHeaders.has(name),
        ))
    // A credential the caller attached that can't be read, or an MCP request body that can't be
    // read as text, may carry a payment already broadcast: a 402 to it is not paid again.
    const initialCredentialUnread =
      (!encodedMultipart && body != null && typeof body !== 'string' && initText === undefined) ||
      (input instanceof Request &&
        input.body !== null &&
        init?.body == null &&
        capturedRaw === undefined) ||
      hasUnreadableCredential(initialHeaders, initialBody) ||
      (isMcpRequest(initialHeaders) &&
        typeof initialBody?.body !== 'string' &&
        hasRequestBody(initialRequest.input, init))
    let challenge: Challenge.Challenge | undefined
    let challenges: readonly Challenge.Challenge[] | undefined
    let mi: methods[number] | undefined
    let preparedCredential: PreparedCredential | undefined
    // Set when the paid request throws after the credential was sent.
    let outcomeUnknown: PaymentOutcomeUnknownError | undefined
    // The Credential this client sent last. The lifecycle tracks the Challenge it pays.
    let sentCredential:
      | {
          // The offer selected for it, which payment-outcome-unknown doesn't offer again.
          candidate: AcceptPayment.ChallengeCandidate<methods[number]>
          credential: string
          // The attempt that produced the Credential, settled when it is sent again.
          prepared?: PreparedCredential | undefined
        }
      | undefined
    // The digest of the body a paid retry sends, read once for every offer that binds one.
    let requestDigest: Promise<string | undefined> | undefined
    // Decides which Challenge may be paid and when a Credential may be created or sent again.
    const lifecycle = PaymentLifecycle.create({
      attached: initialCredentialSent,
      maxRounds: maxPaymentRetries,
    })
    if (tracker) Object.assign(tracker, { lifecycle, request: transportRequest })
    // Keys a Challenge with the method that pays it: only the same method may send its Credential
    // again for it.
    const methodIds = new Map<methods[number], number>()
    const lifecycleKey = (method: methods[number], challenge: Challenge.Challenge) => {
      let id = methodIds.get(method)
      if (id === undefined) methodIds.set(method, (id = methodIds.size))
      return `${id}:${retryKey(challenge)}`
    }
    // Set when a 402 answers a push payment the client or caller already broadcast.
    let pushedPayment: PaymentOutcomeUnknownError | undefined = getInitialBroadcastPayment(
      methods,
      initialHeaders,
      initialBody,
    )

    /** The outcome of a payment this client can't confirm, read by the method that pays `paid`. */
    function unknownPayment(
      paid: Challenge.Challenge,
      credential: string,
      selected?: methods[number],
    ) {
      const method =
        selected?.name === paid.method && selected.intent === paid.intent
          ? selected
          : methods.find((m) => m.name === paid.method && m.intent === paid.intent)
      const error = new PaymentOutcomeUnknownError({
        challenge: paid,
        credential,
        transactionHash: method && MethodResponse.getTransactionHash(method, credential),
      })
      return { error, method }
    }

    /**
     * A Receipt can acknowledge a session update, but for a charge it contradicts
     * the 402. Keep the original payment for reconciliation even when the Receipt
     * cannot be decoded.
     */
    async function finishCharge(
      paid: Challenge.Challenge,
      credential: string,
      selected?: methods[number],
    ) {
      if (!hasEventObservers(events, 'payment.failed')) return response
      const { error, method } = unknownPayment(paid, credential, selected)
      await events.emit(
        'payment.failed',
        createPaymentFailedPayload({
          challenge: paid,
          method,
          error,
          // Observers need the receipt headers, not a second copy of the body.
          response: new Response(null, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
          }),
        }),
      )
      return response
    }

    /**
     * Ends the request with a 402 to a Credential whose payment may still settle: one a paid HEAD
     * got, which has no body to say why, or any once payment-outcome-unknown answered a Credential.
     * Reports the Credential this client sent last, or the caller's, for reconciliation.
     */
    function finishSent() {
      const charge = sentCredential
        ? {
            challenge: MethodResponse.credentialChallenge(
              sentCredential.credential,
              sentCredential.candidate.challenge,
            ),
            credential: sentCredential.credential,
          }
        : initialCharge(initialHeaders, initialBody)
      return charge
        ? finishCharge(charge.challenge, charge.credential, sentCredential?.candidate.method)
        : response
    }

    /** The unknown outcome of the Credential this client sent last, for `payment.failed`. */
    function sentPaymentUnknown() {
      if (!sentCredential) return undefined
      const { candidate, credential } = sentCredential
      return unknownPayment(
        MethodResponse.credentialChallenge(credential, candidate.challenge),
        credential,
        candidate.method,
      ).error
    }

    /** Whether the answer to the last round, read within a bound, is payment-outcome-unknown. */
    async function lastAnswerUnknown() {
      const request = transportRequest as RequestInit | undefined
      // An MCP-over-HTTP answer was already read, within a size bound, to find its Challenges.
      if (response.status !== 402)
        return (await Mcp_protocol.problemType(response, request)) === paymentOutcomeUnknownType
      if (!response.headers.get('Content-Type')?.toLowerCase().includes('application/problem+json'))
        return false
      try {
        response = await bufferErrorBody(response)
      } catch (cause) {
        // The body broke off before saying whether the Credential just answered settled.
        if (tracker) tracker.unresolved = tracker.unknownOutcome
        throw cause
      }
      return (
        !response.headers.has(bodyTruncatedHeader) &&
        (await responseProblemType(response, request)) === paymentOutcomeUnknownType
      )
    }

    /** Returns the 402 that ends the request, reporting the Credential sent when it may still settle. */
    function stop() {
      return lifecycle.state.unknown || (sentHead && lifecycle.state.sent) ? finishSent() : response
    }

    if (initialCredentialSent && !pushedPayment && receiptOn402(response)) {
      const charge = initialCharge(initialHeaders, initialBody)
      if (charge) {
        lifecycle.dispatch({ type: 'answer', receipt: true })
        return finishCharge(charge.challenge, charge.credential)
      }
    }

    try {
      for (let retry = 0; ; retry++) {
        // invalid-challenge answering a sent credential can mean it was already settled
        // (a replay): paying the fresh Challenge would pay twice, so the 402 is final. That
        // holds for a credential the caller attached to the first request too.
        // payment-expired answering a Credential this client sent doesn't say whether it settled:
        // a paid request sent again after its Challenge expired gets the same answer. Only that
        // Credential may be sent again, for the same Challenge; paying another could pay twice.
        // That holds for the rest of the request: a later answer without the problem doesn't say
        // the Credential failed either. So does payment-outcome-unknown, which offers no Challenge:
        // the payment may still settle.
        // Read once, and not for the answer to the last round, which is final whatever it says:
        // the body has no size limit.
        const problem =
          lifecycle.state.sent && lifecycle.state.rounds < lifecycle.state.maxRounds
            ? await responseProblemType(response, transportRequest as RequestInit | undefined)
            : undefined
        // The Credential just answered may have settled, however the request ends from here.
        if (tracker && problem && uncertainProblems.has(problem))
          tracker.unresolved = tracker.unknownOutcome
        const { reason } = lifecycle.dispatch({
          type: 'challenge',
          broadcast: pushedPayment !== undefined,
          problem,
        })
        // A 402 after the last paid retry is the server's final answer.
        if (reason === 'exhausted') break
        challenges = await transport.getChallenges(response, transportRequest as never)
        if (reason === 'invalid-challenge') {
          await settleAttempt(preparedCredential, { challenges, response, status: 'rejected' })
          return stop()
        }
        // payment-outcome-unknown answering the caller's Credential: this client doesn't send it
        // again, and its payment may still settle.
        if (reason === 'outcome-unknown') {
          await settleAttempt(preparedCredential, { challenges, response, status: 'rejected' })
          return finishSent()
        }
        // payment-outcome-unknown answering a push payment offers no Challenge, but the payment
        // moved funds: hand back its transaction hash to reconcile, as for a 402 that offers one.
        if (reason === 'broadcast' && pushedPayment && problem === paymentOutcomeUnknownType) {
          response = await releaseBody(response, hasEventObservers(events, 'payment.failed'))
          outcomeUnknown = pushedPayment
          throw pushedPayment
        }
        const expired = lifecycle.state.resendOnly
        // payment-outcome-unknown offers no Challenge: the Credential sent last goes again, as it
        // is, for the offer it pays, without asking any hook.
        const resendUnknown = expired && problem === paymentOutcomeUnknownType

        const candidates = resendUnknown
          ? []
          : AcceptPayment.selectChallengeCandidates(
              challenges,
              methods,
              paymentPreferences.entries,
              context,
            )
        const orderedCandidates = resendUnknown
          ? sentCredential
            ? [sentCredential.candidate]
            : []
          : await resolveChallengeOrder(
              candidates,
              (requestOrderChallenges as AcceptPayment.OrderChallenges<methods> | undefined) ??
                orderChallenges,
            )
        // A Challenge that binds another body's digest was issued for another request: skip it
        // before any hook or Credential, so a later offer that matches is paid. The Challenge of
        // the Credential sent last is not checked again, so that Credential can be sent again.
        let selected: (typeof orderedCandidates)[number] | undefined
        for (const candidate of orderedCandidates) {
          const { digest } = candidate.challenge
          const sentKey = lifecycle.state.sent?.key
          if (
            digest === undefined ||
            (sentKey !== undefined &&
              sentKey === lifecycleKey(candidate.method, candidate.challenge))
          ) {
            selected = candidate
            break
          }
          requestDigest ??= readRequestDigest(
            initialRequest.input,
            fetchInit as RequestInit,
            resolveRequestSignal(input, init),
            encodedMultipart,
          )
          const expected = await requestDigest
          // A body that isn't read isn't checked: the client returns the 402 for it unpaid.
          if (expected === undefined || normalizeBodyDigest(digest) === expected) {
            selected = candidate
            break
          }
        }
        if (!selected && orderedCandidates.length === 0) {
          await settleAttempt(preparedCredential, {
            challenges,
            response,
            status: 'rejected',
          })
          // A post-payment 402 with no actionable challenge (e.g. rejected credential)
          // is the server's final answer, not a new challenge round.
          if (retry > 0) return stop()
          throw new Error(
            Challenge.withSkippedChallenges(
              AcceptPayment.noMethodFoundMessage(challenges, methods, context),
              skippedChallengeCount(response),
            ),
          )
        }
        // The server's answer to a request whose attached payment can't be read is final.
        if (retry === 0 && initialCredentialUnread && !pushedPayment) return response
        // A push payment moved funds before the server answered: paying the new Challenge
        // would pay twice, so hand back its transaction hash to reconcile instead.
        if (pushedPayment) {
          response = await releaseBody(response, hasEventObservers(events, 'payment.failed'))
          outcomeUnknown = pushedPayment
          throw pushedPayment
        }
        // Every offer binds another body's digest.
        if (!selected) {
          await settleAttempt(preparedCredential, {
            challenges,
            response,
            status: 'rejected',
          })
          // After a paid request, the 402 is the server's final answer, as above.
          if (retry > 0) return stop()
          throw new Error(
            'Refusing to pay a Challenge whose digest does not match the request body.',
          )
        }
        const selectionKey = lifecycleKey(selected.method, selected.challenge)
        const resend = expired ? sentCredential?.credential : undefined
        // A HEAD response has no body to carry the invalid-challenge or payment-outcome-unknown
        // problem checked above, so a 402 answering a paid HEAD retry may be a replay or a payment
        // that may still settle: the 402 is final unless it re-offers the Challenge of a Credential
        // this client can send again.
        const paidHeadRetry = sentHead && (retry > 0 || headCredentialSent)
        if (
          paidHeadRetry &&
          !(
            preparedCredential?.method === selected.method &&
            preparedCredential?.key === retryKey(selected.challenge)
          )
        ) {
          await settleAttempt(preparedCredential, { challenges, response, status: 'rejected' })
          return finishSent()
        }
        // A single-use body (a stream) went with the first request and can't be sent again: a
        // payment for this Challenge would reach no request, so its 402 is final.
        if (singleUse || isSingleUseBody(fetchInit.body)) return response

        const selectedChallenge = selected.challenge
        challenge = selectedChallenge
        mi = selected.method
        // After payment-expired, only the Challenge the sent Credential pays may be selected, and
        // its Credential goes again as it is. Otherwise an expired Challenge is not paid.
        const selection = lifecycle.dispatch({
          type: 'select',
          expires: selectedChallenge.expires,
          id: selectedChallenge.id,
          key: selectionKey,
          now: Date.now(),
        })
        if (selection.status === 'done') {
          await settleAttempt(preparedCredential, { challenges, response, status: 'rejected' })
          return stop()
        }
        // payment-outcome-unknown offers no Challenge to prepare proofs for: the Credential goes
        // again as it is, proved for the Challenge it pays as on the paid request.
        if (!resendUnknown)
          await identity?.challenge(
            response,
            { challenge: selectedChallenge },
            resolveRequestUrl(initialRequest.input).href,
          )

        const retryInput = await resolvePaymentRetryInput(
          response,
          initialRequest.input,
          initialRequest.input,
          fetchInit as RequestInit,
        )
        // The paid request's URL, read once: the checks below, the Credential, a resumed Zone
        // withdrawal and the paid retry all use it, so a change the caller makes to its URL object
        // meanwhile reaches none of them. Without HTTPS required, the caller's object still goes
        // with the paid retry while it is unchanged.
        const paymentInput = retryInput instanceof URL ? new URL(retryInput.href) : retryInput
        const retryTarget = () =>
          !requireHttps && retryInput instanceof URL && retryInput.href === String(paymentInput)
            ? retryInput
            : paymentInput
        // Refused before any credential is created, so nothing is signed or paid.
        if (requireHttps)
          Https.assertSecureUrl(paymentInput instanceof Request ? paymentInput.url : paymentInput)
        ProofRealm.assert(
          selectedChallenge,
          () => resolveRequestUrl(paymentInput),
          trustedTempoProofRealms,
        )
        const previousCredential = preparedCredential
        const key = retryKey(selectedChallenge)
        // A Credential sent again keeps the attempt that produced it, even one created with an
        // override context, so its outcome still settles that attempt.
        const sameAttempt =
          (previousCredential?.method === selected.method && previousCredential?.key === key) ||
          (resend !== undefined &&
            previousCredential !== undefined &&
            previousCredential === sentCredential?.prepared)
        let canReusePrevious = false
        if (previousCredential) {
          const settled = await settleAttempt(previousCredential, {
            challenges,
            ...(!sameAttempt && { replaced: true }),
            response,
            status: sameAttempt ? 'pending' : 'rejected',
          })
          canReusePrevious = sameAttempt && !settled
        }
        // A paid HEAD retry resends its Credential or stops: once the previous attempt settled
        // (a session open its receipt acknowledged), a new Credential would pay again.
        if (paidHeadRetry && !canReusePrevious) return finishSent()
        preparedCredential = canReusePrevious ? previousCredential : undefined
        // This round's payment, and the credential its spending checks already cover.
        const spend = SpendGate.payment(
          spender,
          selectedChallenge,
          resolveRequestSignal(input, init),
          selected.method,
          methods,
        )
        // A Credential sent again is not checked against spending options a second time.
        let checkedCredential: Promise<string> | undefined =
          resend === undefined ? undefined : Promise.resolve(resend)
        // A failure settling the sent attempt, rethrown after the hooks even if one caught it.
        let replacedAttemptError: { error: unknown } | undefined
        // Set when the round reuses the Credential the previous round sent, instead of creating one.
        let reused = false
        const createCredential = memoizeCreateCredential(
          async (overrideContext?: AnyContextFor<methods>) => {
            // A helper kept from an earlier round creates nothing and leaves this round's attempt
            // alone.
            if (lifecycle.state !== selection)
              throw new PaymentLifecycle.TransitionError(lifecycle.state, { type: 'create' })
            if (overrideContext === undefined && canReusePrevious && previousCredential) {
              reused = true
              checkedCredential = previousCredential.promise
              return previousCredential.promise
            }
            if (canReusePrevious && previousCredential) {
              try {
                await settleAttempt(previousCredential, { replaced: true, status: 'rejected' })
              } catch (error) {
                replacedAttemptError = { error }
                throw error
              }
              preparedCredential = undefined
            }

            // A new payment must not start for a request the caller already aborted.
            resolveRequestSignal(input, init)?.throwIfAborted()
            const credentialContext = overrideContext ?? context
            if (!MethodChallenge.has(selected.method)) {
              const target = requestOrigin(paymentInput)
              checkedCredential = PaymentLifecycle.createCredential(
                lifecycle,
                selection,
                (create) =>
                  // Spending limits, authorization and funding run before any signing work.
                  spend.track(
                    (constraints, markFundsMoved) =>
                      // A Zone withdrawal still settling is resumed for this challenge, not paid again.
                      PendingSettlement.resume(
                        () =>
                          create(selected.method, {
                            challenge: selectedChallenge,
                            constraints,
                            context: credentialContext,
                            origin: target?.origin,
                            resource: target?.resource,
                          }),
                        {
                          attempts: maxPaymentRetries,
                          onPending: markFundsMoved,
                          signal: resolveRequestSignal(input, init),
                        },
                      ),
                    credentialContext,
                  ),
              )
              return checkedCredential
            }
            const attempt: MethodResponse.Attempt = {
              origin: resolveRequestUrl(paymentInput).origin,
              prepare: () =>
                MethodChallenge.handle(selected.method, {
                  challenge: selectedChallenge,
                  context: credentialContext,
                  // Management requests (e.g. session top-ups) carry the same identity proofs.
                  fetch: identity
                    ? IdentityClient.wrapFetch(baseFetch, identity, {
                        challenge: selectedChallenge,
                      })
                    : baseFetch,
                  input: paymentInput,
                  signal: resolveRequestSignal(input, init),
                }),
            }
            const promise = PaymentLifecycle.createCredential(lifecycle, selection, (create) =>
              // Spending limits, authorization and funding run before any signing work.
              spend.track(
                (constraints) =>
                  attempt.prepare().then(() =>
                    create(selected.method, {
                      attempt,
                      challenge: selectedChallenge,
                      constraints,
                      context: credentialContext,
                      origin: attempt.origin,
                      resource: requestOrigin(paymentInput)?.resource,
                    }),
                  ),
                credentialContext,
              ),
            )
            checkedCredential = promise
            preparedCredential = {
              context: credentialContext,
              attempt,
              key: overrideContext === undefined ? key : undefined,
              method: selected.method,
              promise,
            }
            return promise
          },
        )
        let credential: string
        let prepared: typeof preparedCredential
        // The offer a credential mppx did not create pays, once spending checks bound it.
        let paidOffer: Challenge.Challenge | undefined
        // Whether the credential is the one mppx created for the selected offer.
        let ownCredential = false
        try {
          // Whether a `challenge.received` handler started a payment through its helper.
          let handlerCreatedCredential = false
          // A Credential sent again goes as it is, without notifying handlers or asking `onChallenge`.
          if (resend === undefined)
            await events.emit(
              'challenge.received',
              createChallengeReceivedPayload({
                challenge: selectedChallenge,
                challenges,
                createCredential: ((...args: Parameters<typeof createCredential>) => {
                  handlerCreatedCredential = true
                  return createCredential(...args)
                }) as typeof createCredential,
                init,
                input,
                method: selected.method,
                response,
              }),
            )
          // A handler that created a Credential through its helper has committed to paying with it
          // (a push charge has already moved funds), so mppx sends it without asking `onChallenge`.
          const handlerCredential = handlerCreatedCredential
            ? await checkedCredential?.catch(() => undefined)
            : undefined
          const onChallengeCredential =
            resend ??
            handlerCredential ??
            (onChallenge
              ? await onChallenge(challenge, {
                  createCredential,
                })
              : undefined)
          if (replacedAttemptError) throw replacedAttemptError.error
          // `onChallenge` declined the payment: pay nothing and hand back the 402.
          if (onChallengeCredential === false) {
            lifecycle.dispatch({ type: 'decline' })
            await spend.release()
            await settleAttempt(preparedCredential, { challenges, response, status: 'rejected' })
            preparedCredential = undefined
            return response
          }
          credential = onChallengeCredential ?? (await createCredential())
          prepared = preparedCredential
          if (prepared && (await prepared.promise.catch(() => undefined)) !== credential) {
            await settleAttempt(prepared, {
              // A Credential already sent is replaced by the one sent next.
              ...(prepared === sentCredential?.prepared && { replaced: true }),
              status: 'rejected',
            })
            preparedCredential = undefined
          }
          validateCredentialHeaderValue(credential)
          // A credential `onChallenge` made itself is checked against the
          // offer it pays before it is sent. For the selected offer it takes the reservation
          // already prepared, so funders run once.
          ownCredential =
            checkedCredential !== undefined &&
            (await checkedCredential.catch(() => undefined)) === credential
          if (!ownCredential) paidOffer = await spend.commitReplacement(credential, challenges)
        } catch (error) {
          // The round ends here, so a helper `onChallenge` kept from it creates nothing later.
          const { status } = lifecycle.state
          if (status === 'selected' || status === 'paying') lifecycle.dispatch({ type: 'failed' })
          // A no-op once a credential committed it.
          await spend.release()
          throw error
        }
        const effectiveContext = preparedCredential ? preparedCredential.context : context
        // Identity proofs bind to the Challenge the credential pays, which can be an earlier one
        // (a resumed Zone withdrawal) rather than the one just selected.
        const paidChallenge = MethodResponse.credentialChallenge(credential, selectedChallenge)
        await events.emit(
          'credential.created',
          createCredentialCreatedPayload({
            challenge: selectedChallenge,
            credential,
            init,
            input,
            method: selected.method,
            response,
          }),
        )

        const unknownOutcome = (cause?: unknown) =>
          new PaymentOutcomeUnknownError({
            cause,
            challenge: selectedChallenge,
            credential,
            transactionHash: MethodResponse.getTransactionHash(selected.method, credential),
          })
        const paidInit: RequestInit = {
          ...transport.setCredential(
            {
              ...fetchInit,
              headers: initialRequest.headers,
            },
            credential,
            // Attached in the protocol of the offer it pays, such as an x402 payload.
            { challenge: paidOffer ?? selectedChallenge },
          ),
          // Runtimes do not strip custom payment headers on cross-origin redirects.
          redirect: 'manual',
        }
        const paidInput = retryTarget()
        sentHead = requestMethod(paidInput, paidInit) === 'HEAD'
        // The offer the Credential pays, which a hook's Credential can make another than the
        // selected one: payment-outcome-unknown sends the Credential again for that offer.
        const paidCandidate =
          paidChallenge.id === selectedChallenge.id
            ? selected
            : candidates.find((candidate) => candidate.challenge.id === paidChallenge.id)
        lifecycle.dispatch(
          resend !== undefined || (ownCredential && reused)
            ? { type: 'send', resent: true }
            : {
                type: 'send',
                // Unset when the Credential pays no offer this client can send it again for.
                key: paidCandidate && lifecycleKey(paidCandidate.method, paidCandidate.challenge),
              },
        )
        if (tracker) {
          // A hook's Credential can pay another offer than the selected one: report that offer.
          const offer = ownCredential
            ? selectedChallenge
            : (paidOffer ?? SpendGate.replacedChallenge(credential, challenges))
          tracker.broadcast =
            getBroadcastPayment(methods, selected.method, credential, paidChallenge) !== undefined
          tracker.paymentRequired = false
          tracker.unknownOutcome = unknownOutcome
          tracker.sent = {
            challenge: snapshotValue(offer ?? selectedChallenge),
            credential,
            requirement: offer && spender.resolve(offer),
          }
        }
        const abortedBeforeSend = resolveRequestSignal(paidInput, paidInit)?.aborted
        try {
          ;({ response, headers: identityHeaders } = await send(paidInput, paidInit, {
            challenge: paidChallenge,
            headers: identityHeaders,
          }))
        } catch (cause) {
          lifecycle.dispatch({ type: 'failed' })
          outcomeUnknown = unknownOutcome(cause)
          // fetch rejects an already aborted request before sending it: unless its payment was
          // broadcast already, it paid nothing.
          if (tracker) tracker.unsent = abortedBeforeSend === true && !tracker.broadcast
          throw cause
        }
        sentCredential = {
          candidate: paidCandidate ?? selected,
          credential,
          prepared: preparedCredential,
        }
        const paymentRequired =
          (await transport.isPaymentRequired(response, transportRequest as never)) ||
          // An MCP-over-HTTP payment-outcome-unknown error offers no Challenge, so the transport
          // doesn't count it as payment-required, but it answers the Credential just sent.
          (await Mcp_protocol.problemType(
            response,
            transportRequest as RequestInit | undefined,
          )) === paymentOutcomeUnknownType
        if (tracker) {
          Object.assign(tracker, { head: sentHead, paymentRequired })
          // Accepted, so an earlier answer that left its outcome unknown no longer counts.
          if (!paymentRequired && response.ok) tracker.unresolved = undefined
        }
        // Read through the method of the offer the credential pays, which a handler's own
        // credential can make another than the selected one.
        const broadcast =
          paymentRequired &&
          getBroadcastPayment(methods, selected.method, credential, paidChallenge)
        if (broadcast)
          pushedPayment = new PaymentOutcomeUnknownError({
            challenge: paidChallenge,
            credential,
            transactionHash: broadcast.transactionHash,
          })
        if (
          !broadcast &&
          paidChallenge.intent === Constants.Intents.charge &&
          receiptOn402(response)
        ) {
          lifecycle.dispatch({ type: 'answer', receipt: true })
          await settleAttempt(prepared, { response, status: 'pending' })
          return finishCharge(paidChallenge, credential, selected.method)
        }
        if (!paymentRequired) {
          lifecycle.dispatch({ type: 'answer' })
          await settleAttempt(prepared, {
            response,
            // A redirect does not tell us whether the paid request was accepted.
            status:
              response.status >= 300 && response.status < 400
                ? 'pending'
                : response.ok
                  ? 'accepted'
                  : 'rejected',
          })
          preparedCredential = undefined
        }
        // Cloning an unobserved stream would tee and buffer it indefinitely.
        if (response.ok && hasEventObservers(events, 'payment.response')) {
          // A handler's credential can pay another offer than the selected one: report the terms
          // of the offer it pays, and none when it cannot be bound to exactly one.
          const reportedOffer = ownCredential
            ? selectedChallenge
            : (paidOffer ?? SpendGate.replacedChallenge(credential, challenges))
          await events.emit(
            'payment.response',
            createPaymentResponsePayload({
              challenge: selectedChallenge,
              credential,
              init,
              input,
              method: selected.method,
              requirement: reportedOffer && spender.resolve(reportedOffer),
              response,
              transport,
            }),
          )
        }
        if (!paymentRequired) {
          // The server may have settled before failing: report the credential for
          // reconciliation and return the response. Retrying could pay twice. So may a payment
          // whose outcome went unknown, whatever error ends the request.
          if (
            (response.status >= 500 || (lifecycle.state.unknown && response.status >= 400)) &&
            hasEventObservers(events, 'payment.failed')
          ) {
            try {
              // Release the connection before observers can make requests through it.
              response = await bufferErrorBody(response)
            } catch (cause) {
              outcomeUnknown = unknownOutcome(cause)
              // The failed body cannot be cloned for observers; keep its status and headers.
              response = new Response(null, {
                headers: response.headers,
                status: response.status,
                statusText: response.statusText,
              })
              throw cause
            }
            await events.emit(
              'payment.failed',
              createPaymentFailedPayload({
                challenge: selectedChallenge,
                challenges,
                error: unknownOutcome(),
                init,
                input,
                method: selected.method,
                response,
              }),
            )
          }
          if (!response.ok) return response
          return MethodResponse.handle(selected.method, {
            context: effectiveContext,
            challenge: selectedChallenge,
            credential,
            fetch: baseFetch,
            headers: initialRequest.headers,
            input: paidInput,
            ...(canRefetch
              ? {
                  refetch: () =>
                    request(cloneRequestInput(initialRequest.input), init, false, tracker),
                }
              : {}),
            response,
            signal: resolveRequestSignal(input, init),
          })
        }
      }
      challenges = undefined
      try {
        challenges = await transport.getChallenges(response, transportRequest as never)
      } catch {}
      await settleAttempt(preparedCredential, {
        challenges,
        response,
        status: 'rejected',
      })
      // The answer to the last round isn't read above. It may be payment-outcome-unknown, whose
      // payment may still settle: read its problem within a size and time bound, for observers to
      // reconcile the Credential sent last or the caller's.
      // A push payment moved funds: hand back its transaction hash, as for an earlier round.
      if (pushedPayment && lifecycle.state.sent && (await lastAnswerUnknown())) {
        outcomeUnknown = pushedPayment
        throw pushedPayment
      }
      if (
        !lifecycle.state.unknown &&
        lifecycle.state.sent &&
        hasEventObservers(events, 'payment.failed') &&
        (await lastAnswerUnknown())
      )
        return finishSent()
      return stop()
    } catch (error) {
      if (tracker)
        tracker.error =
          outcomeUnknown ?? (lifecycle.state.unknown ? sentPaymentUnknown() : undefined)
      await settleAttempt(preparedCredential, {
        challenges,
        response,
        status: 'rejected',
      })
      await events.emit(
        'payment.failed',
        createPaymentFailedPayload({
          challenge,
          challenges,
          // Observers get the credential to reconcile; callers keep the original error.
          error:
            outcomeUnknown ?? (lifecycle.state.unknown ? sentPaymentUnknown() : undefined) ?? error,
          init,
          input,
          method: mi,
          response,
        }),
      )
      throw error
    }
  }
  const wrappedFetch = (input: RequestInfo | URL, init?: from.RequestInit<methods>) =>
    request(input, init, true)

  // Record the wrapped target so future polyfill() / restore() calls can detect origin
  // and safely unwrap only mppx-installed wrappers.
  ;(wrappedFetch as WrappedFetch)[MPPX_FETCH_WRAPPER] = baseFetch
  receiptFetches.set(wrappedFetch, (input, init) =>
    fetchWithReceipt(
      (tracker) => request(input, init as from.RequestInit<methods>, true, tracker),
      transport,
    ),
  )
  if (identity) (wrappedFetch as WrappedFetch)[MPPX_FETCH_IDENTITY] = identity
  if (SpendGate.configured(spendConfig))
    (wrappedFetch as WrappedFetch)[MPPX_FETCH_SPEND] = spendConfig
  if (requireHttps) (wrappedFetch as WrappedFetch)[MPPX_FETCH_HTTPS] = true
  return wrappedFetch as from.Fetch<methods>
}

/** What `request` did with a payment, filled in for `fetchWithReceipt`. */
type Tracker = {
  /** Whether the payment was broadcast before its Credential was sent, so it may have settled. */
  broadcast?: boolean | undefined
  /** The Credential a failed request sent, for the caller to reconcile. */
  error?: PaymentOutcomeUnknownError | undefined
  /** Whether the paid request was a HEAD, whose 402 has no body to say why. */
  head?: boolean | undefined
  lifecycle?: PaymentLifecycle.Lifecycle | undefined
  /** Whether the server answered the Credential sent last by asking for payment again. */
  paymentRequired?: boolean | undefined
  /** The unpaid request's options, to read a problem in an MCP answer. */
  request?: RequestInit | undefined
  /** The Credential sent last. */
  sent?: Omit<Payment, 'status'> | undefined
  /** Creates the error for a Credential whose answer didn't say whether its payment settled. */
  unresolved?: ((cause?: unknown) => PaymentOutcomeUnknownError) | undefined
  /** Whether the paid request was canceled before it was sent, so that send paid nothing. */
  unsent?: boolean | undefined
  /** Creates the error that hands back the Credential sent last. */
  unknownOutcome?: ((cause: unknown) => PaymentOutcomeUnknownError) | undefined
}

/** The payment a `fetchWithReceipt` request sent. */
export type Payment = Readonly<{
  /** The Challenge the Credential pays. */
  challenge: Challenge.Challenge
  /** The serialized Credential sent last, to reconcile the payment. Treat it as a secret. */
  credential: string
  /** The paid `charge`, normalized; `undefined` for a session or subscription. */
  requirement: Spend.Requirement | undefined
  /**
   * - `paid`: the server accepted the payment: it answered with a 2xx or a Receipt.
   * - `refused`: the server refused the payment and asked for another.
   * - `unknown`: the payment may have settled. Reconcile it before paying again.
   */
  status: 'paid' | 'refused' | 'unknown'
}>

/** What `fetchWithReceipt` returns. */
export type ResponseWithReceipt = Readonly<{
  /**
   * The payment the request sent last, by mppx or as a readable Credential the caller attached.
   * `undefined` when it sent none: the response was free or the payment was declined.
   */
  payment: Payment | undefined
  /** The response's Receipt, when it carries a readable one. */
  receipt: Spend.PaymentReceipt | undefined
  response: Response
}>

/** Each payment-aware fetch's variant that also reports the payment. */
const receiptFetches = new WeakMap<
  object,
  (input: RequestInfo | URL, init?: RequestInit) => Promise<ResponseWithReceipt>
>()

/** Returns the variant of a payment-aware `fetch` that also reports the payment. @internal */
export function withReceipt(fetch: object) {
  const receiptFetch = receiptFetches.get(fetch)
  if (!receiptFetch) throw new TypeError('withReceipt needs a fetch created by mppx.')
  return receiptFetch
}

async function fetchWithReceipt(
  send: (tracker: Tracker) => Promise<Response>,
  transport: Transport.AnyTransport,
): Promise<ResponseWithReceipt> {
  const tracker: Tracker = {}
  let response: Response
  try {
    response = await send(tracker)
  } catch (cause) {
    if (tracker.unsent) throw tracker.unresolved ? tracker.unresolved(cause) : cause
    if (tracker.error) throw tracker.error
    // Failed after a Credential the server didn't refuse was sent: hand it back to reconcile.
    if (tracker.unknownOutcome && !tracker.paymentRequired) throw tracker.unknownOutcome(cause)
    if (tracker.unresolved) throw tracker.unresolved(cause)
    throw cause
  }
  const receipt = Spend.readReceipt(response, transport)
  if (!tracker.sent) return Object.freeze({ payment: undefined, receipt, response })
  const status = await (async () => {
    if (!tracker.paymentRequired) return response.ok || receipt ? 'paid' : 'unknown'
    const state = tracker.lifecycle?.state
    // A Receipt contradicts the 402, and a HEAD has no body to say why it was refused.
    // A payment already broadcast moved funds whatever the server answers.
    if (tracker.broadcast) return 'unknown'
    if (receipt || receiptOn402(response) || tracker.head || state?.unknown || state?.resendOnly)
      return 'unknown'
    if (response.headers.get('Content-Type')?.toLowerCase().includes('application/problem+json')) {
      try {
        response = await bufferErrorBody(response)
      } catch {
        // The body broke off before saying why: keep the status and headers, and the Credential.
        const { headers, status, statusText } = response
        response = new Response(null, { headers, status, statusText })
        return 'unknown'
      }
      if (response.headers.has(bodyTruncatedHeader)) return 'unknown'
    }
    const problem = await responseProblemType(response, tracker.request)
    return problem && uncertainProblems.has(problem) ? 'unknown' : 'refused'
  })()
  return Object.freeze({
    payment: Object.freeze({ ...tracker.sent, status }),
    receipt,
    response,
  })
}

/** Union of all context types from all methods that have context schemas. */
type AnyContextFor<methods extends readonly Method.AnyClient[]> = {
  [K in keyof methods]: NonNullable<methods[K]['context']> extends infer ctx
    ? ctx extends z.ZodMiniType
      ? z.input<ctx>
      : undefined
    : undefined
}[number]

export declare namespace from {
  type Config<methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[]> = {
    /** Resolved `Accept-Payment` header and selection preferences. */
    acceptPayment?: AcceptPayment.Resolved<methods> | undefined
    /** Controls when `Accept-Payment` is injected. @default 'always' */
    acceptPaymentPolicy?:
      | 'always'
      | 'same-origin'
      | 'never'
      | { origins: readonly string[] }
      | undefined
    /**
     * Custom fetch function to wrap. Defaults to `globalThis.fetch`. A Challenge's `digest` is
     * checked against the request body passed to this function, so a function that re-encodes
     * request bodies (such as compressing them) belongs in front of this wrapper, not inside it.
     */
    fetch?: typeof globalThis.fetch
    /** Identity provers applied to every in-scope HTTP attempt. */
    identity?: IdentityClient.Client | undefined
    /**
     * Advanced shared event dispatcher. `challenge.received` handlers run before `onChallenge`.
     */
    eventDispatcher?: ClientEventDispatcher<methods, any> | undefined
    /** Maximum number of payment challenge retries after the initial response. @default 3 */
    maxPaymentRetries?: number | undefined
    /** Array of methods to use. */
    methods: methods
    /**
     * Called when a 402 challenge is received and no event handler supplies a credential, before
     * paying. Return a credential to send it, `undefined` to pay with the method's default
     * credential, or `false` to decline: nothing is paid and the 402 response is returned.
     *
     * This is the one place to decide whether and how to pay. Use events (`mppx.on(...)`) only to
     * observe payments.
     */
    onChallenge?:
      | ((
          challenge: Challenge.Challenge,
          helpers: {
            createCredential: (context?: AnyContextFor<methods>) => Promise<string>
          },
        ) => Promise<string | undefined | false>)
      | undefined
    /** Filters and sorts supported challenges before credential creation. */
    orderChallenges?: AcceptPayment.OrderChallenges<methods> | undefined
    /**
     * Throws instead of paying when the Credential would go to a plain `http:` URL. Loopback hosts
     * (`localhost`, `127.0.0.0/8`, `::1`) stay allowed.
     * @default true when the `MPP_REQUIRE_HTTPS` environment variable is `1` or `true`, else false
     */
    requireHttps?: boolean | undefined
    /** Transport to use for challenge extraction and credential attachment. */
    transport?: Transport.AnyTransport | undefined
    /**
     * Server origins allowed to request zero-amount Tempo proofs or session payments for a realm other than their
     * hostname, mapped to that realm, such as `{ 'https://api.example.com': 'MPP Payment' }`.
     */
    trustedTempoProofRealms?: ProofRealm.TrustedRealms | undefined
  } & SpendGate.Config

  type Fetch<methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[]> = (
    input: RequestInfo | URL,
    init?: RequestInit<methods>,
  ) => Promise<Response>

  type RequestInit<methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[]> =
    globalThis.RequestInit & {
      /** Context to pass to the method intent's createCredential. */
      context?: AnyContextFor<methods>
      /** Request-local challenge filtering and sorting. */
      orderChallenges?: AcceptPayment.OrderChallenges<methods> | undefined
    }
}

/**
 * Replaces the global `fetch` with a payment-aware wrapper.
 *
 * @example
 * ```ts
 * import { Fetch, tempo } from 'mppx/client'
 * import { privateKeyToAccount } from 'viem/accounts'
 *
 * Fetch.polyfill({
 *   methods: [
 *     tempo({
 *       account: privateKeyToAccount('0x...'),
 *     }),
 *   ],
 * })
 *
 * // Global fetch now handles 402 automatically
 * const res = await fetch('https://api.example.com/resource')
 * ```
 */
export function polyfill<const methods extends readonly Method.AnyClient[]>(
  config: polyfill.Config<methods>,
): void {
  // Defensive guard for runtimes/tests where fetch might be non-configurable.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch')
  if (!descriptor || (!descriptor.writable && !descriptor.set)) {
    throw new Error('globalThis.fetch is not writable')
  }

  if (!originalFetch) originalFetch = globalThis.fetch
  globalThis.fetch = from({
    ...config,
    acceptPaymentPolicy: config.acceptPaymentPolicy ?? (isBrowser() ? 'same-origin' : 'always'),
    // Unwrapped so a previous polyfill's identity provers are not inherited.
    fetch: unwrapFetch(globalThis.fetch),
  }) as typeof globalThis.fetch
}

export declare namespace polyfill {
  type Config<methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[]> =
    from.Config<methods>
}

/**
 * Restores the original `fetch` after calling `polyfill`.
 *
 * @example
 * ```ts
 * import { Fetch } from 'mppx/client'
 *
 * Fetch.polyfill({ methods: [...] })
 *
 * // ... use payment-aware fetch ...
 *
 * Fetch.restore()
 * ```
 */
export function restore(): void {
  // Only restore if the current fetch is still an mppx wrapper.
  // If app code replaced fetch after polyfill(), we must not overwrite it.
  if (originalFetch && isWrappedFetch(globalThis.fetch)) {
    globalThis.fetch = originalFetch
    originalFetch = undefined
  }
}

/** @internal Normalizes headers to a plain object for spreading. */
export function normalizeHeaders(headers: unknown): Record<string, string> {
  if (!headers) return {}
  if (headers instanceof Headers) {
    const result: Record<string, string> = {}
    headers.forEach((value, key) => {
      result[key] = value
    })
    return result
  }
  if (Array.isArray(headers)) return Object.fromEntries(headers)
  return headers as Record<string, string>
}

/**
 * Creates a typed client payment event dispatcher.
 *
 * `challenge.received` handlers run before `onChallenge`. Handlers only observe: they are
 * isolated, so thrown listener errors do not stop sibling listeners or payment flow.
 */
export function createEventDispatcher<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  response = Response,
>(): ClientEventDispatcher<methods, response> {
  const handlers = {
    '*': new Set<ClientEventHandler<methods, '*', response>>(),
    'challenge.received': new Set<ClientEventHandler<methods, 'challenge.received', response>>(),
    'credential.created': new Set<ClientEventHandler<methods, 'credential.created', response>>(),
    'payment.failed': new Set<ClientEventHandler<methods, 'payment.failed', response>>(),
    'payment.response': new Set<ClientEventHandler<methods, 'payment.response', response>>(),
  }

  const on: ClientEventDispatcher<methods, response>['on'] = (name, handler) => {
    switch (name) {
      case '*':
      case 'challenge.received':
      case 'credential.created':
      case 'payment.failed':
      case 'payment.response':
        handlers[name].add(handler as never)
        return () => handlers[name].delete(handler as never)
      default:
        throw new Error(`Unknown client event "${String(name)}".`)
    }
  }

  const dispatcher: ClientEventDispatcher<methods, response> = {
    async emit(name, payload) {
      switch (name) {
        case 'challenge.received':
          await emitObserveHandlers(handlers['challenge.received'], payload)
          await emitCatchall(handlers['*'], name, payload)
          return
        case 'credential.created':
          await emitObserveHandlers(handlers['credential.created'], payload)
          await emitCatchall(handlers['*'], name, payload)
          return
        case 'payment.failed':
          await emitObserveHandlers(handlers['payment.failed'], payload)
          await emitCatchall(handlers['*'], name, payload)
          return
        case 'payment.response':
          await emitObserveHandlers(handlers['payment.response'], payload)
          await emitCatchall(handlers['*'], name, payload)
          return
      }
    },
    on,
  }
  eventObserverChecks.set(
    dispatcher,
    (name) => handlers[name as keyof typeof handlers].size > 0 || handlers['*'].size > 0,
  )
  return dispatcher
}

/** Whether a dispatcher has handlers for an event. @internal */
export function hasEventObservers(
  dispatcher: ClientEventDispatcher,
  name: keyof ClientEventMap,
): boolean {
  return eventObserverChecks.get(dispatcher)?.(name) ?? true
}

async function emitObserveHandlers(
  handlers: ReadonlySet<(payload: never) => MaybePromise<unknown>>,
  payload: unknown,
): Promise<void> {
  for (const handler of handlers) {
    try {
      await handler(payload as never)
    } catch {
      // Client observation events must not alter payment flow.
    }
  }
}

async function emitCatchall<
  methods extends readonly Method.AnyClient[],
  response,
  name extends keyof ClientEventMap<methods, response>,
>(
  handlers: ReadonlySet<ClientEventHandler<methods, '*', response>>,
  name: name,
  payload: ClientEventMap<methods, response>[name],
) {
  await emitObserveHandlers(
    handlers as ReadonlySet<(payload: never) => MaybePromise<unknown>>,
    Object.freeze({ name, payload }) as ClientEventPayload<methods, '*', response>,
  )
}

function memoizeCreateCredential<methods extends readonly Method.AnyClient[]>(
  createCredential: (context?: AnyContextFor<methods>) => Promise<string>,
) {
  let promise: Promise<string> | undefined
  return (context?: AnyContextFor<methods>) => {
    promise ??= createCredential(context)
    return promise
  }
}

function createChallengeReceivedPayload<
  methods extends readonly Method.AnyClient[],
  response,
>(parameters: {
  challenge: Challenge.Challenge
  challenges: readonly Challenge.Challenge[]
  createCredential: (context?: AnyContextFor<methods>) => Promise<string>
  init?: from.RequestInit<methods> | undefined
  input?: RequestInfo | URL | undefined
  method: methods[number]
  response: response
}): ChallengeReceivedPayload<methods, response> {
  return Object.freeze({
    challenge: snapshotValue(parameters.challenge),
    challenges: parameters.challenges.map((challenge) => snapshotValue(challenge)),
    createCredential: parameters.createCredential,
    init: snapshotInit(parameters.init),
    input: snapshotInput(parameters.input),
    method: snapshotMethod(parameters.method),
    response: snapshotResponse(parameters.response),
  }) as never
}

function createCredentialCreatedPayload<
  methods extends readonly Method.AnyClient[],
  response,
>(parameters: {
  challenge: Challenge.Challenge
  credential: string
  init?: from.RequestInit<methods> | undefined
  input?: RequestInfo | URL | undefined
  method: methods[number]
  response?: response | undefined
}): CredentialCreatedPayload<methods, response> {
  return Object.freeze({
    challenge: snapshotValue(parameters.challenge),
    credential: parameters.credential,
    init: snapshotInit(parameters.init),
    input: snapshotInput(parameters.input),
    method: snapshotMethod(parameters.method),
    ...(parameters.response !== undefined
      ? { response: snapshotResponse(parameters.response) }
      : {}),
  }) as never
}

function createPaymentResponsePayload<
  methods extends readonly Method.AnyClient[],
  response,
>(parameters: {
  challenge: Challenge.Challenge
  credential: string
  init?: from.RequestInit<methods> | undefined
  input?: RequestInfo | URL | undefined
  method: methods[number]
  requirement?: Spend.Requirement | undefined
  response: response
  transport: Transport.AnyTransport
}): PaymentResponsePayload<methods, response> {
  const { requirement, response, transport } = parameters
  const receipt = response instanceof Response ? Spend.readReceipt(response, transport) : undefined
  return Object.freeze({
    ...(requirement ? { amount: requirement.amount.toString(), requirement } : {}),
    ...(receipt ? { receipt } : {}),
    challenge: snapshotValue(parameters.challenge),
    credential: parameters.credential,
    init: snapshotInit(parameters.init),
    input: snapshotInput(parameters.input),
    method: snapshotMethod(parameters.method),
    response: snapshotResponse(parameters.response),
  }) as never
}

function createPaymentFailedPayload<
  methods extends readonly Method.AnyClient[],
  response,
>(parameters: {
  challenge?: Challenge.Challenge | undefined
  challenges?: readonly Challenge.Challenge[] | undefined
  error: unknown
  init?: from.RequestInit<methods> | undefined
  input?: RequestInfo | URL | undefined
  method?: methods[number] | undefined
  response?: response | undefined
}): PaymentFailedPayload<methods, response> {
  return Object.freeze({
    ...(parameters.challenge ? { challenge: snapshotValue(parameters.challenge) } : {}),
    ...(parameters.challenges
      ? { challenges: parameters.challenges.map((challenge) => snapshotValue(challenge)) }
      : {}),
    error: parameters.error,
    init: snapshotInit(parameters.init),
    input: snapshotInput(parameters.input),
    ...(parameters.method ? { method: snapshotMethod(parameters.method) } : {}),
    ...(parameters.response !== undefined
      ? { response: snapshotResponse(parameters.response) }
      : {}),
  }) as never
}

function snapshotInit<methods extends readonly Method.AnyClient[]>(
  init: from.RequestInit<methods> | undefined,
): from.RequestInit<methods> | undefined {
  if (!init) return undefined
  return freezeSnapshot({
    ...init,
    ...(init.headers ? { headers: new Headers(init.headers) } : {}),
  }) as from.RequestInit<methods>
}

function snapshotInput(input: RequestInfo | URL | undefined): RequestInfo | URL | undefined {
  if (input instanceof Request) {
    try {
      return input.clone()
    } catch {
      return input
    }
  }
  if (input instanceof URL) return new URL(input)
  return input
}

function snapshotMethod<method extends Method.AnyClient>(method: method): method {
  return freezeSnapshot(Object.assign({}, method)) as method
}

function snapshotResponse<response>(response: response): response {
  if (response instanceof Response) {
    try {
      return response.clone() as response
    } catch {
      // Consumed or locked bodies cannot be cloned; retain isolated status, headers and URL.
      const snapshot = new Response(null, {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
      })
      for (const key of ['redirected', 'type', 'url'] as const)
        Object.defineProperty(snapshot, key, { value: response[key] })
      return snapshot as response
    }
  }
  return snapshotValue(response)
}

function snapshotValue<value>(value: value): value {
  try {
    return deepFreeze(structuredClone(value))
  } catch {
    return freezeSnapshot(value)
  }
}

function deepFreeze<value>(value: value): value {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  return value
}

function freezeSnapshot<value>(value: value): value {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  return value
}

/** @internal */
function prepareInitialRequest<methods extends readonly Method.AnyClient[]>(
  input: RequestInfo | URL,
  init: from.RequestInit<methods> | undefined,
  callerHeaders: Headers,
  header: string,
  hasExplicitAcceptPayment: boolean,
  policy: NonNullable<from.Config['acceptPaymentPolicy']>,
): { headers: Headers; init: from.RequestInit<methods> | undefined; input: RequestInfo | URL } {
  const shouldInjectAcceptPayment =
    Boolean(header) && !hasExplicitAcceptPayment && shouldInjectForPolicy(input, policy)
  if (!shouldInjectAcceptPayment) return { headers: callerHeaders, init, input }

  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  callerHeaders.forEach((value, key) => {
    headers.set(key, value)
  })
  headers.set(Constants.Headers.acceptPayment, header)

  if (init) {
    // Preserve init identity for callers like websocket upgrade helpers that
    // depend on the original RequestInit object reaching the underlying fetch.
    ;(init as from.RequestInit<methods> & { headers?: HeadersInit }).headers = headers
    return {
      headers,
      init,
      input,
    }
  }

  return {
    headers,
    init: shouldInjectAcceptPayment ? ({ headers } as from.RequestInit<methods>) : undefined,
    input,
  }
}

function captureRequestBody<methods extends readonly Method.AnyClient[]>(
  input: RequestInfo | URL,
  init: from.RequestInit<methods> | undefined,
  headers: Headers | undefined,
  signal?: AbortSignal | undefined,
): Promise<ArrayBuffer | undefined> | undefined {
  // `body: null` in `init` keeps the Request's body, as `fetch` does.
  if (!(input instanceof Request) || init?.body != null || !input.body || input.bodyUsed)
    return undefined
  if (headers && !isMcpRequest(headers)) return undefined
  try {
    return readBoundedBody(input.clone(), signal, !headers).catch(() => undefined)
  } catch {
    return undefined
  }
}

/** Stop inspecting an upload once it exceeds the automatic payment budget. */
async function readBoundedBody(
  input: Request,
  signal: AbortSignal | undefined,
  deferred: boolean,
): Promise<ArrayBuffer | undefined> {
  const reader = input.body?.getReader()
  if (!reader) return undefined
  // Coalesce tiny stream chunks as they arrive instead of retaining a Blob
  // part (and its backing allocation) for every byte.
  let bytes = new Uint8Array(0)
  let size = 0
  let cancelled = false
  const cancel = () => {
    cancelled = true
    void reader.cancel().catch(() => {})
  }
  // A server can answer before reading the upload. Bound inspection without
  // requiring AbortSignal.any, and never treat a cancelled read as a complete body.
  // Immediately resolved reads (including empty chunks) can starve the timer.
  const deadline = deferred ? performance.now() + errorBodyTimeoutMs : undefined
  const timeout = deferred ? setTimeout(cancel, errorBodyTimeoutMs) : undefined
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    if (signal?.aborted) return undefined
    for (;;) {
      const { done, value } = await reader.read()
      if (cancelled || (deadline !== undefined && performance.now() >= deadline)) return undefined
      if (done) return bytes.slice(0, size).buffer
      const next = size + value.byteLength
      if (next > maxInspectionBytes) return undefined
      if (next > bytes.length) {
        const grown = new Uint8Array(
          Math.min(maxInspectionBytes, Math.max(next, bytes.length * 2, 4096)),
        )
        grown.set(bytes)
        bytes = grown
      }
      bytes.set(value, size)
      size = next
    }
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', cancel)
    void reader.cancel().catch(() => {})
  }
}

/** Whether request headers mark an MCP request (`Mcp-Method`, or JSON and SSE `Accept`). */
function isMcpRequest(headers: Headers): boolean {
  if (headers.has('mcp-method')) return true
  const accept = headers.get('accept')?.toLowerCase() ?? ''
  return accept.includes('application/json') && accept.includes('text/event-stream')
}

/**
 * Whether the request body may be JSON, so it could carry an MCP tool call: no Content-Type, a
 * JSON one or a text one (a string body defaults to `text/plain`). A request that only accepts
 * MCP responses but declares another body type (such as `application/octet-stream`) is an
 * ordinary upload.
 */
function mayBeJsonBody(headers: Headers): boolean {
  const type = headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? ''
  return (
    type === '' || type === 'application/json' || type.endsWith('+json') || type.startsWith('text/')
  )
}

/** Whether the request sends a body, from `init` or else the input Request. */
function hasRequestBody(input: RequestInfo | URL, init: RequestInit | undefined): boolean {
  if (init?.body != null) return true
  return input instanceof Request && input.body !== null
}

// The intrinsic getter checks the internal slot across realms without trusting toStringTag.
function isArrayBuffer(value: unknown): value is ArrayBuffer {
  if (value === null || typeof value !== 'object') return false
  try {
    return (
      typeof Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get?.call(
        value,
      ) === 'number'
    )
  } catch {
    return false
  }
}

/**
 * Reads an MCP request's `init` body that isn't a string (a Blob, buffer or URLSearchParams) as
 * text, without changing what is sent. Returns `undefined` for any other body.
 */
async function readInitBody(init: RequestInit | undefined): Promise<string | undefined> {
  const body = init?.body
  if (body == null || typeof body === 'string') return undefined
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams)
    return body.toString()
  try {
    // The native size getter checks the Blob brand even across realms or
    // when an application installs a subclass after creating the upload.
    const size =
      isArrayBuffer(body) || ArrayBuffer.isView(body)
        ? body.byteLength
        : Reflect.get(Blob.prototype, 'size', body)
    if (typeof size !== 'number' || size > maxInspectionBytes) return undefined
    return lenientText(await new Response(body as BodyInit).arrayBuffer())
  } catch {
    return undefined
  }
}

/** Decodes bytes as UTF-8, replacing invalid sequences, to look for a credential in them. */
function lenientText(bytes: ArrayBuffer): string {
  return new TextDecoder().decode(bytes)
}

/** Encodes a FormData body once, with the multipart `content-type` its bytes need. */
async function encodeFormData<init extends RequestInit>(
  input: RequestInfo | URL,
  init: init,
): Promise<init> {
  const encoded = new Request('http://localhost', { body: init.body ?? null, method: 'POST' })
  const headers = new Headers(
    init.headers ?? (input instanceof Request ? input.headers : undefined),
  )
  const contentType = encoded.headers.get('content-type')
  if (contentType && !headers.has('content-type')) headers.set('content-type', contentType)
  return { ...init, body: await encoded.arrayBuffer(), headers }
}

function withCapturedBody<methods extends readonly Method.AnyClient[]>(
  init: from.RequestInit<methods> | undefined,
  body: string | undefined,
): from.RequestInit<methods> | undefined {
  return body === undefined ? init : ({ ...init, body } as from.RequestInit<methods>)
}

/** @internal */
function getCallerHeaders(input: RequestInfo | URL, headers: HeadersInit | undefined): Headers {
  if (headers) return new Headers(headers)
  return new Headers(input instanceof Request ? input.headers : undefined)
}

/** @internal */
/** Returns the identity runner of an mppx fetch wrapper, if it has one. @internal */
export function identityOf(fetch: typeof globalThis.fetch): IdentityClient.Client | undefined {
  return (fetch as WrappedFetch)[MPPX_FETCH_IDENTITY]
}

/** Whether `fetch` is an mppx fetch wrapper in HTTPS-only mode. @internal */
export function requiresHttps(fetch: typeof globalThis.fetch): boolean {
  return Boolean((fetch as WrappedFetch)[MPPX_FETCH_HTTPS])
}

/** Returns the spending options of an mppx fetch wrapper, if it sets any. @internal */
export function spendConfigOf(fetch: typeof globalThis.fetch): SpendGate.Config | undefined {
  return (fetch as WrappedFetch)[MPPX_FETCH_SPEND]
}

/** @internal */
export function unwrapFetch(fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  let current = fetch as WrappedFetch
  while (current[MPPX_FETCH_WRAPPER]) {
    current = current[MPPX_FETCH_WRAPPER] as WrappedFetch
  }
  return current as typeof globalThis.fetch
}

/**
 * The digest of the body a paid retry sends: `init`'s body, else the input Request's. Strings,
 * buffers and an encoded FormData of any size are hashed in place. Returns `undefined` for a body
 * this client leaves unpaid, without reading it: a stream, a buffer or Blob larger than 1 MiB, or a
 * Request body larger than 1 MiB, still uploading after the inspection timeout, aborted or already
 * read.
 */
async function readRequestDigest(
  input: RequestInfo | URL,
  init: RequestInit,
  signal: AbortSignal | undefined,
  /** Whether `init.body` is an encoded FormData, which the client pays for at any size. */
  multipart: boolean,
): Promise<string | undefined> {
  try {
    const body = init.body
    // `body: null` in `init` keeps the Request's body, as `fetch` does.
    if (body != null) {
      if (typeof body === 'string') return BodyDigest.compute(body)
      if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams)
        return BodyDigest.compute(body.toString())
      if (isArrayBuffer(body) || ArrayBuffer.isView(body)) {
        if (!multipart && body.byteLength > maxInspectionBytes) return undefined
        return BodyDigest.compute(
          isArrayBuffer(body)
            ? new Uint8Array(body)
            : new Uint8Array(body.buffer, body.byteOffset, body.byteLength),
        )
      }
      // A Blob: the native size getter checks the brand and throws for any other body.
      const size = Reflect.get(Blob.prototype, 'size', body)
      if (typeof size !== 'number' || size > maxInspectionBytes) return undefined
      return BodyDigest.compute(new Uint8Array(await new Response(body as Blob).arrayBuffer()))
    }
    if (!(input instanceof Request) || input.body === null) return BodyDigest.compute('')
    if (input.bodyUsed) return undefined
    // A Request body may be a stream that never ends: read it bounded, as for inspection.
    const bytes = await readBoundedBody(input.clone(), signal, true)
    return bytes === undefined ? undefined : BodyDigest.compute(new Uint8Array(bytes))
  } catch {
    return undefined
  }
}

/** Whether `init` sends a stream body, which can't be sent again without buffering it. */
function isStreamBody(init: RequestInit | undefined): boolean {
  return typeof ReadableStream !== 'undefined' && init?.body instanceof ReadableStream
}

/**
 * Whether a request `body` can be read only once, as a stream or an async iterable can, so the
 * request that sent it can't send it again.
 */
function isSingleUseBody(body: unknown): boolean {
  if (isStreamBody({ body } as RequestInit)) return true
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function'
  )
}

function cloneRequestInput(input: RequestInfo | URL): RequestInfo | URL {
  if (!(input instanceof Request) || !input.body || input.bodyUsed) return input
  try {
    return input.clone()
  } catch {
    return input
  }
}

/** @internal */
export function resolveRequestSignal(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): AbortSignal | undefined {
  if (init?.signal === null) return undefined
  if (init?.signal !== undefined) return init.signal
  return input instanceof Request ? input.signal : undefined
}

/** @internal */
function isWrappedFetch(fetch: typeof globalThis.fetch): fetch is WrappedFetch {
  return Boolean((fetch as WrappedFetch)[MPPX_FETCH_WRAPPER])
}

/** Checks a Credential before it is attached to a request header. */
export function validateCredentialHeaderValue(credential: string): void {
  if (!credential.trim()) throw new Error('Credential header value must be non-empty')
  if (credential.includes('\r') || credential.includes('\n')) {
    throw new Error('Credential header value contains illegal newline characters')
  }
}

function resolvePaymentPreferences<methods extends readonly Method.AnyClient[]>(
  headers: Headers,
  acceptPayment: AcceptPayment.Resolved<methods>,
): AcceptPayment.Resolved<methods> {
  const header = headers.get(Constants.Headers.acceptPayment)
  if (!header) return acceptPayment

  try {
    return {
      ...acceptPayment,
      entries: AcceptPayment.parse(header),
      header,
    }
  } catch {
    // Fail open for explicit malformed headers: preserve the caller's header on
    // the wire, but continue automatic challenge selection with configured
    // defaults instead of throwing from the wrapper.
    return acceptPayment
  }
}

async function resolveChallengeOrder<methods extends readonly Method.AnyClient[]>(
  candidates: readonly AcceptPayment.ChallengeCandidate<methods[number]>[],
  orderChallenges: AcceptPayment.OrderChallenges<methods> | undefined,
): Promise<readonly AcceptPayment.ChallengeCandidate<methods[number]>[]> {
  return orderChallenges ? orderChallenges(candidates) : candidates
}

/** @internal */
/** @internal */
export function shouldInjectForPolicy(
  input: RequestInfo | URL,
  policy: NonNullable<from.Config['acceptPaymentPolicy']>,
): boolean {
  if (policy === 'always') return true
  if (policy === 'never') return false

  const url = resolveRequestUrl(input)

  if (policy === 'same-origin') {
    if (!isBrowser()) return true
    return url.origin === globalThis.location.origin
  }

  return policy.origins.some((origin) => matchesOrigin(url, origin))
}

/** @internal Matches an origin pattern, supporting `*.` prefix for subdomain wildcards. */
function matchesOrigin(url: URL, pattern: string): boolean {
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1) // e.g. ".example.com"
    return url.hostname.endsWith(suffix) || url.hostname === pattern.slice(2)
  }
  return url.origin === new URL(pattern).origin
}

/** @internal */
function isBrowser(): boolean {
  return typeof globalThis.location !== 'undefined'
}

/** @internal */
function resolveRequestUrl(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input
  if (input instanceof Request) return new URL(input.url)
  return new URL(input, isBrowser() ? globalThis.location.href : undefined)
}

/**
 * The request's origin and resource (origin, path and query), or `undefined` for a relative URL
 * outside a browser.
 */
function requestOrigin(input: RequestInfo | URL): { origin: string; resource: string } | undefined {
  try {
    const url = resolveRequestUrl(input)
    return { origin: url.origin, resource: MethodResponse.resourceOf(url) }
  } catch {
    return undefined
  }
}

/** Rejects Request modes whose paid retry cannot carry a credential to the server. */
function assertPayableRequest(input: RequestInfo | URL, init: RequestInit) {
  const request = input instanceof Request ? input : undefined
  const mode = init.mode ?? request?.mode
  // Fetch strips the Authorization header from no-cors requests.
  if (mode === 'no-cors')
    throw new Error('Cannot automatically pay a no-cors request: it cannot carry a credential.')
  const cache = init.cache ?? request?.cache
  // A cache-only retry never reaches the server.
  if (cache === 'only-if-cached')
    throw new Error(
      'Cannot automatically pay an only-if-cached request: its retry cannot reach the server.',
    )
}

/** Retains Request state while targeting the same-origin challenge response URL. */
async function resolvePaymentRetryInput(
  response: Response,
  fallback: RequestInfo | URL,
  initialInput: RequestInfo | URL,
  init: RequestInit,
): Promise<RequestInfo | URL> {
  assertPayableRequest(fallback, init)
  if (!response.url) return fallback

  const responseUrl = new URL(response.url)
  const initialUrl = resolveRequestUrl(initialInput)
  if (responseUrl.origin !== initialUrl.origin) {
    throw new Error(
      `Refusing to send payment credential across redirect from ${initialUrl.origin} to ${responseUrl.origin}`,
    )
  }

  const method = requestMethod(fallback, init)
  // Fetch does not expose the redirect chain, so a non-GET/HEAD request may
  // have become a GET before reaching the challenge (301/302/303).
  if (response.redirected && method !== 'GET' && method !== 'HEAD')
    throw new Error(
      `Cannot automatically pay a redirected ${method} request. Use prepareRequest() to preserve redirect semantics.`,
    )

  if (fallback instanceof Request) {
    // A replacement body makes a consumed or locked original body irrelevant.
    // Otherwise retain the original body for any later payment challenges.
    const source = init.body != null ? fallback : fallback.clone()
    // User-created requests cannot use navigate mode; retry a navigation as same-origin.
    const request = new Request(
      source,
      fallback.mode === 'navigate' && init.mode === undefined
        ? { ...init, mode: 'same-origin' }
        : init,
    )
    // Fetch never sends a URL fragment, and the response URL has none.
    if (request.url.split('#')[0] === response.url) return request
    if (request.body) {
      // Retargeting would turn the body into a stream without a length (and keepalive rejects
      // streams). Retarget a buffered copy so the paid retry keeps its Content-Length.
      return new Request(response.url, {
        body: await request.arrayBuffer(),
        cache: request.cache,
        credentials: request.credentials,
        headers: request.headers,
        integrity: request.integrity,
        keepalive: request.keepalive,
        method: request.method,
        mode: request.mode,
        redirect: request.redirect,
        referrer: request.referrer,
        referrerPolicy: request.referrerPolicy,
        signal: request.signal,
      })
    }
    return new Request(response.url, request)
  }

  return response.url
}

/** Counts the challenges in a 402's `WWW-Authenticate` header that list parsing skipped. */
export function skippedChallengeCount(response: unknown): number {
  if (!(response instanceof Response) || response.status !== 402) return 0
  return Challenge.countUnsupportedCredentialHeaders(
    response.headers.get(Constants.Headers.wwwAuthenticate),
  )
}

/**
 * Keys a payment retry by its Challenge. Not `Challenge.serialize`: an MCP Challenge carried as JSON
 * may hold values a header can't, and its display-only `description` reads differently from a
 * header (`\u2014` is the text `u2014`) than from JSON.
 *
 * @internal
 */
export function retryKey(challenge: Challenge.Challenge): string {
  const { description: _description, ...rest } = challenge
  return Json.canonicalize(rest)
}

/** The uppercase HTTP method of a request given as fetch input and init. */
function requestMethod(input: RequestInfo | URL, init: RequestInit | undefined): string {
  return (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
}

/**
 * Whether a payment-required response carries an `invalid-challenge` problem, as an HTTP
 * problem document or in an MCP payment-required error, read without consuming it.
 */
export async function isInvalidChallengeResponse(
  response: unknown,
  request: RequestInit | undefined,
): Promise<boolean> {
  return (await responseProblemType(response, request)) === invalidChallengeType
}

/** Problem type of a Credential whose Challenge the server doesn't accept. */
const invalidChallengeType = 'https://paymentauth.org/problems/invalid-challenge'

/**
 * Problem type of a Credential whose Challenge expired before it was paid.
 *
 * @internal
 */
export const paymentExpiredType = 'https://paymentauth.org/problems/payment-expired'

/** Problem type of a Credential whose payment the server could not confirm. */
export const paymentOutcomeUnknownType = 'https://paymentauth.org/problems/payment-outcome-unknown'

/**
 * The problem type a payment-required response carries, as an HTTP problem document or in an MCP
 * payment-required error, read without consuming it.
 *
 * @internal
 */
export async function responseProblemType(
  response: unknown,
  request: RequestInit | undefined,
): Promise<string | undefined> {
  if (!(response instanceof globalThis.Response)) return undefined
  const mcpType = await Mcp_protocol.problemType(response, request)
  if (mcpType !== undefined) return mcpType
  if (!response.headers.get('Content-Type')?.toLowerCase().includes('application/problem+json'))
    return undefined
  try {
    const problem = (await response.clone().json()) as { type?: unknown }
    return typeof problem.type === 'string' ? problem.type : undefined
  } catch {
    return undefined
  }
}

function receiptOn402(response: Response) {
  return response.status === 402 && response.headers.has(Constants.Headers.paymentReceipt)
}

/** Finds a charge sent by the caller, not a new offer in the response. */
function initialCharge(headers: Headers, request: RequestInit | undefined) {
  for (const field of [Constants.Headers.paymentAuthorization, Constants.Headers.authorization]) {
    const value = headers.get(field)
    if (!value) continue
    for (const candidate of Credential.paymentSchemes(value)) {
      const charge = MethodResponse.attachedCharge(candidate)
      if (charge) return charge
    }
  }
  return MethodResponse.attachedCharge(Mcp_protocol.getCredential(request))
}

/** Returns the first readable Payment Credential in request headers, with the Challenge it pays. */
function attachedCredential(headers: Headers) {
  for (const field of [Constants.Headers.paymentAuthorization, Constants.Headers.authorization])
    for (const credential of Credential.paymentSchemes(headers.get(field) ?? ''))
      try {
        return { challenge: Credential.deserializeReceived(credential).challenge, credential }
      } catch {}
  return undefined
}

/** Whether request headers carry a Payment credential (`Authorization: Payment` or `Payment-Authorization`). */
export function hasPaymentCredential(headers: Headers): boolean {
  if (headers.get(Constants.Headers.paymentAuthorization)) return true
  // Parse quoted strings so another scheme's quoted parameter that mentions `Payment` doesn't count.
  return Credential.paymentSchemes(headers.get(Constants.Headers.authorization) ?? '').length > 0
}

/**
 * Whether the initial request carries a Payment credential (in `Payment-Authorization`,
 * `Authorization`, or MCP `_meta`) that can't be read, such as one over the size limit.
 */
function hasUnreadableCredential(headers: Headers, request: RequestInit | undefined): boolean {
  for (const field of [Constants.Headers.paymentAuthorization, Constants.Headers.authorization]) {
    const value = headers.get(field)
    if (!value) continue
    for (const candidate of Credential.paymentSchemes(value))
      if (!MethodResponse.isReadableCredential(candidate)) return true
  }
  const mcpCredential = Mcp_protocol.getCredential(request)
  return mcpCredential !== undefined && !MethodResponse.isReadableCredential(mcpCredential)
}

/**
 * Returns a `PaymentOutcomeUnknownError` when the initial request already carried a broadcast
 * credential (in `Payment-Authorization`, `Authorization`, or MCP `_meta`) whose funds moved
 * before the server answered, so the client reconciles instead of paying again.
 */
function getInitialBroadcastPayment(
  methods: readonly Method.AnyClient[],
  headers: Headers,
  request: RequestInit | undefined,
): PaymentOutcomeUnknownError | undefined {
  for (const field of [Constants.Headers.paymentAuthorization, Constants.Headers.authorization]) {
    const value = headers.get(field)
    if (!value) continue
    for (const candidate of Credential.paymentSchemes(value)) {
      const broadcast = MethodResponse.getAttachedBroadcastPayment(methods, candidate)
      if (broadcast) return new PaymentOutcomeUnknownError(broadcast)
    }
  }
  const mcpCredential = Mcp_protocol.getCredential(request)
  if (mcpCredential !== undefined) {
    const broadcast = MethodResponse.getDecodedAttachedBroadcastPayment(methods, mcpCredential)
    if (broadcast) return new PaymentOutcomeUnknownError(broadcast)
  }
  return undefined
}

/** Problems that answer a Credential without saying that its payment didn't settle. */
const uncertainProblems: ReadonlySet<string> = new Set([
  invalidChallengeType,
  paymentExpiredType,
  paymentOutcomeUnknownType,
])
