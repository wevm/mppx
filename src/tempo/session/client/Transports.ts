import { Hex } from 'ox'

import * as Challenge from '../../../Challenge.js'
import * as Fetch from '../../../client/internal/Fetch.js'
import { setCredentialHeader } from '../../../client/internal/protocols/Shared.js'
import * as Constants from '../../../Constants.js'
import * as PaymentCredential from '../../../Credential.js'
import * as z from '../../../zod.js'
import * as Methods from '../../Methods.js'
import {
  deserializeSessionReceipt,
  isEventStream,
  parseEvent,
  readSessionChallengeAmount,
  uint96,
  type NeedVoucherEvent,
  type SessionCredentialPayload,
  type SessionReceipt,
} from '../precompile/Protocol.js'
import * as Ws from '../precompile/Protocol.js'
import type { SessionSnapshot } from '../Snapshot.js'
import type { ChannelEntry } from './ChannelOps.js'
import type { SessionContext } from './CredentialState.js'
import {
  activeStateFromChannel,
  activeStateFromReceipt,
  isExpectedCloseReceipt,
  parseManagerAmount,
  type CloseTarget,
  type SessionState,
} from './Runtime.js'

/** Runtime WebSocket constructor accepted by `sessionManager()` in non-browser environments. */
export type WebSocketConstructor = {
  new (url: string | URL, protocols?: string | string[]): WebSocket
}

/** Numeric ready-state constants used by browser-compatible WebSocket clients. */
export const WebSocketReadyState = {
  CONNECTING: 0,
  OPEN: 1,
  CLOSING: 2,
  CLOSED: 3,
} as const

// Browser-style WebSocket clients may only initiate close with 1000 or 3000-4999.
// Keep protocol/policy close codes on the server side and use an app-defined code here.
/** Client-side close code used for payment protocol errors. */
export const ClientWebSocketProtocolErrorCloseCode = 3008

const webSocketChallengeRefreshWindowMs = 5_000

type EventType = 'close' | 'error' | 'message' | 'open'
type ManagedEventMap = {
  close: { code: number; reason: string; type: 'close'; wasClean: boolean }
  error: { type: 'error' }
  message: { data: string; type: 'message' }
  open: { type: 'open' }
}
type ListenerValue<type extends EventType = EventType> =
  | ((event: ManagedEventMap[type]) => void)
  | { handleEvent(event: ManagedEventMap[type]): void }
type Listener = {
  once: boolean
  value: ListenerValue<EventType>
}
type ManagedSocketShape = {
  onclose: ((event: ManagedEventMap['close']) => void) | null
  onerror: ((event: ManagedEventMap['error']) => void) | null
  onmessage: ((event: ManagedEventMap['message']) => void) | null
  onopen: ((event: ManagedEventMap['open']) => void) | null
}

/** Managed socket facade returned to callers after payment protocol frames are intercepted. */
export type SessionManagedWebSocket = ManagedSocketShape & {
  addEventListener<type extends EventType>(
    type: type,
    listener: ListenerValue<type>,
    options?: boolean | AddEventListenerOptions,
  ): void
  readonly bufferedAmount: WebSocket['bufferedAmount']
  close(code?: number, reason?: string): void
  readonly extensions: WebSocket['extensions']
  on<type extends EventType>(type: type, listener: (event: ManagedEventMap[type]) => void): void
  off<type extends EventType>(type: type, listener: (event: ManagedEventMap[type]) => void): void
  readonly protocol: WebSocket['protocol']
  readonly readyState: WebSocket['readyState']
  removeEventListener<type extends EventType>(type: type, listener: ListenerValue<type>): void
  send(data: string): void
  readonly url: WebSocket['url']
}

/** Wraps a raw WebSocket so protocol frames can be handled before user listeners see messages. */
export function createManagedSocket(socket: WebSocket) {
  const listeners = new Map<EventType, Set<Listener>>()
  let emittedClose = false
  let messageBuffer: ManagedEventMap['message'][] | null = []
  let readyState = socket.readyState

  const add = <type extends EventType>(
    type: type,
    listener: ListenerValue<type>,
    options?: boolean | AddEventListenerOptions,
  ) => {
    let set = listeners.get(type)
    if (!set) {
      set = new Set()
      listeners.set(type, set)
    }
    set.add({
      once: typeof options === 'object' ? options.once === true : false,
      value: listener as ListenerValue<EventType>,
    })
    if (type === 'message' && messageBuffer) {
      const buffered = messageBuffer
      messageBuffer = null
      for (const event of buffered) emit('message', event)
    }
  }

  const remove = <type extends EventType>(type: type, listener: ListenerValue<type>) => {
    const set = listeners.get(type)
    if (!set) return
    for (const entry of set) {
      if (entry.value === listener) set.delete(entry)
    }
  }

  function emit<type extends EventType>(type: type, event: ManagedEventMap[type]) {
    if (event.type === 'close') {
      if (emittedClose) return
      emittedClose = true
      readyState = WebSocketReadyState.CLOSED
      messageBuffer = null
    }
    if (event.type === 'open') readyState = WebSocketReadyState.OPEN

    if (event.type === 'message' && messageBuffer) {
      messageBuffer.push(event)
      return
    }

    switch (event.type) {
      case 'close':
        managed.onclose?.(event)
        break
      case 'error':
        managed.onerror?.(event)
        break
      case 'message':
        managed.onmessage?.(event)
        break
      case 'open':
        managed.onopen?.(event)
        break
    }

    const set = listeners.get(type)
    if (!set) return
    for (const entry of Array.from(set)) {
      if (typeof entry.value === 'function') entry.value(event)
      else entry.value.handleEvent(event)
      if (entry.once) set.delete(entry)
    }
  }

  let onmessage: ManagedSocketShape['onmessage'] = null
  const managed: SessionManagedWebSocket = {
    addEventListener: add,
    close(code?: number, reason?: string) {
      socket.close(code, reason)
    },
    get bufferedAmount() {
      return socket.bufferedAmount
    },
    get extensions() {
      return socket.extensions
    },
    on<type extends EventType>(type: type, listener: (event: ManagedEventMap[type]) => void) {
      add(type, listener)
    },
    onclose: null as ManagedSocketShape['onclose'],
    onerror: null as ManagedSocketShape['onerror'],
    get onmessage() {
      return onmessage
    },
    set onmessage(fn: ManagedSocketShape['onmessage']) {
      onmessage = fn
      if (fn && messageBuffer) {
        const buffered = messageBuffer
        messageBuffer = null
        for (const event of buffered) emit('message', event)
      }
    },
    onopen: null as ManagedSocketShape['onopen'],
    off<type extends EventType>(type: type, listener: (event: ManagedEventMap[type]) => void) {
      remove(type, listener)
    },
    get protocol() {
      return socket.protocol
    },
    get readyState() {
      return readyState
    },
    removeEventListener: remove,
    send(data: string) {
      socket.send(data)
    },
    get url() {
      return socket.url
    },
  }

  return {
    emit,
    socket: managed,
  }
}

/** Top-up requirement emitted by HTTP, SSE, or WebSocket session flows. */
export type TopUpRequirement = {
  /** Challenge used to authorize the management request. */
  challenge: TempoSessionChallenge
  /** Channel that requires more deposit. */
  channelId: Hex.Hex
  /** Current channel deposit in raw units. */
  deposit: bigint
  /** Original paid resource URL; converted to a management URL by the caller. */
  input: RequestInfo | URL
  /** Headers of the paid request; management posts keep its application `Authorization`. */
  headers?: HeadersInit | undefined
  /** Minimum cumulative voucher amount the server needs. */
  requiredCumulative: bigint
  /** Cancels nested management requests for this top-up. */
  signal?: AbortSignal | undefined
}

/** Inputs needed to validate a caller-requested manager top-up. */
export type ResolveManualTopUpParameters = {
  /** Human-readable or raw top-up amount passed to `SessionManager.topUp()`. */
  amount: string | bigint
  /** Local policy guard for cumulative voucher authorization. */
  assertVoucherWithinLocalLimit(cumulativeAmount: bigint): void
  /** Active channel cache entry, when one exists. */
  channel: ChannelEntry | null
  /** Token decimals used to parse string amounts. */
  decimals: number
  /** Last challenge observed by the manager. */
  lastChallenge: TempoSessionChallenge | null
  /** Last paid resource or management URL available to the manager. */
  lastUrl: RequestInfo | URL | null
}

/** Validated target for a caller-requested manager top-up. */
export type ManualTopUpTarget = {
  /** Additional deposit in raw token units. */
  additionalDeposit: bigint
  /** Challenge used to authorize the top-up credential. */
  challenge: TempoSessionChallenge
  /** Channel ID receiving the top-up. */
  channelId: Hex.Hex
  /** URL used for the top-up management POST. */
  input: RequestInfo | URL
}

/** Inputs for applying a successful top-up POST to local manager state. */
export type ApplyTopUpResultParameters = {
  /** Additional deposit accepted by the top-up credential. */
  additionalDeposit: bigint
  /** Active local channel cache entry, when one exists. */
  channel: ChannelEntry | null
  /** Channel ID targeted by the top-up. */
  channelId: Hex.Hex
  /** Current active challenge ID, used when the server did not return a receipt. */
  challengeId?: string | undefined
  /** Current active machine state, used to preserve paid unit count when possible. */
  currentState: SessionState
  /** Highest deposit known before the top-up. */
  knownDeposit?: bigint | undefined
  /** Receipt returned by the top-up POST, when present. */
  receipt?: SessionReceipt | undefined
  /** Latest locally observed spend in raw units. */
  spent: bigint
}

/** Local runtime updates produced by a top-up POST. */
export type AppliedTopUpResult = {
  /** Channel with updated deposit. */
  channel: ChannelEntry
  /** Next public machine state, when enough context is available to project one. */
  state?: SessionState | undefined
}

/** Parsed raw-unit amounts from a server need-voucher event. */
export type NeedVoucherEventAmounts = {
  /** Highest voucher amount currently accepted by the server. */
  acceptedCumulative: bigint
  /** Current on-chain deposit reported by the server. */
  deposit: bigint
  /** Minimum cumulative voucher amount required by the server. */
  requiredCumulative: bigint
}

/** Inputs used to satisfy a server need-voucher event. */
export type ResolveNeedVoucherContextParameters = {
  /** Local policy guard for cumulative voucher authorization. */
  assertVoucherWithinLocalLimit(cumulativeAmount: bigint): void
  /** Challenge used for follow-up management credentials. */
  challenge: TempoSessionChallenge
  /** Server need-voucher event. */
  event: NeedVoucherEvent
  /** Expected channel ID for this transport flow. */
  expectedChannelId: Hex.Hex
  /** Reads the latest active channel after any top-up. */
  getChannel(): ChannelEntry | null
  /** Original paid resource URL; converted to management URL by the caller. */
  input: RequestInfo | URL
  /** Headers of the paid request; management posts keep its application `Authorization`. */
  headers?: HeadersInit | undefined
  /** Cancels top-up work triggered by this event. */
  signal?: AbortSignal | undefined
  /** Performs the deposit top-up when server-required cumulative exceeds deposit. */
  topUpIfNeeded(parameters: TopUpRequirement): Promise<void>
}

/** Result of handling a server need-voucher event. */
export type NeedVoucherResolution =
  | {
      /** A voucher credential can be signed with this context. */
      status: 'ready'
      /** Context passed to the low-level session credential method. */
      context: SessionContext
    }
  | {
      /** No voucher should be sent for this event. */
      status: 'ignored'
      /** Why the event was ignored. */
      reason: 'channel-mismatch' | 'missing-channel'
    }

/** Parses raw-unit numeric fields from a need-voucher event. */
export function readNeedVoucherEventAmounts(event: NeedVoucherEvent): NeedVoucherEventAmounts {
  return {
    acceptedCumulative: BigInt(event.acceptedCumulative),
    deposit: BigInt(event.deposit),
    requiredCumulative: BigInt(event.requiredCumulative),
  }
}

/** Validates local manager state and returns the concrete top-up operation to execute. */
export function resolveManualTopUp(parameters: ResolveManualTopUpParameters): ManualTopUpTarget {
  const { amount, assertVoucherWithinLocalLimit, channel, decimals, lastChallenge, lastUrl } =
    parameters

  if (!channel?.opened) throw new Error('Cannot top up session: no open channel.')
  if (!lastChallenge) {
    throw new Error('Cannot top up session: no challenge available. Make a request first.')
  }
  if (!lastUrl) {
    throw new Error('Cannot top up session: no URL available. Call fetch(), sse(), or ws() first.')
  }

  const additionalDeposit = parseManagerAmount(amount, decimals)
  if (additionalDeposit <= 0n) throw new Error('Top-up amount must be greater than zero.')
  assertVoucherWithinLocalLimit(channel.cumulativeAmount + additionalDeposit)

  return {
    additionalDeposit,
    challenge: lastChallenge,
    channelId: channel.channelId,
    input: lastUrl,
  }
}

/**
 * Applies local deposit and state bookkeeping for a top-up response.
 *
 * Deposit advances from the highest known baseline. Receipt cumulative values
 * only update accepted spend authorization; they do not replace deposit.
 */
export function applyTopUpResult(
  parameters: ApplyTopUpResultParameters,
): AppliedTopUpResult | undefined {
  const {
    additionalDeposit,
    channel,
    channelId,
    challengeId,
    currentState,
    knownDeposit,
    receipt,
    spent,
  } = parameters
  if (channel?.channelId !== channelId) return undefined

  const baseline =
    knownDeposit !== undefined && knownDeposit > channel.deposit ? knownDeposit : channel.deposit
  const updated = { ...channel, deposit: baseline + additionalDeposit }

  if (receipt) return { channel: updated, state: activeStateFromReceipt(receipt, updated) }
  if (!challengeId) return { channel: updated }

  return {
    channel: updated,
    state: activeStateFromChannel({
      challengeId,
      entry: updated,
      spent: spent.toString(),
      units: currentState.status === 'active' ? currentState.units : 0,
    }),
  }
}

/**
 * Applies local top-up/cumulative bookkeeping for a need-voucher event and
 * returns an explicit transport decision.
 */
export async function resolveNeedVoucherContext(
  parameters: ResolveNeedVoucherContextParameters,
): Promise<NeedVoucherResolution> {
  if (parameters.event.channelId !== parameters.expectedChannelId) {
    return { status: 'ignored', reason: 'channel-mismatch' }
  }

  const eventAmounts = readNeedVoucherEventAmounts(parameters.event)
  parameters.assertVoucherWithinLocalLimit(eventAmounts.requiredCumulative)

  await parameters.topUpIfNeeded({
    challenge: parameters.challenge,
    input: parameters.input,
    headers: parameters.headers,
    channelId: parameters.expectedChannelId,
    deposit: eventAmounts.deposit,
    requiredCumulative: eventAmounts.requiredCumulative,
    ...(parameters.signal ? { signal: parameters.signal } : {}),
  })

  const channel = parameters.getChannel()
  if (!channel || channel.channelId !== parameters.expectedChannelId) {
    return { status: 'ignored', reason: 'missing-channel' }
  }

  const cumulativeAmount =
    channel.cumulativeAmount > eventAmounts.requiredCumulative
      ? channel.cumulativeAmount
      : uint96(eventAmounts.requiredCumulative)

  return {
    status: 'ready',
    context: {
      action: 'voucher',
      channelId: parameters.expectedChannelId,
      descriptor: channel.descriptor,
      cumulativeAmountRaw: cumulativeAmount.toString(),
    },
  }
}

/** Canonical challenge shape for built-in `tempo/session` requests. */
export type TempoSessionChallenge = Challenge.Challenge<
  z.output<typeof Methods.session.schema.request>,
  typeof Constants.Intents.session,
  typeof Constants.Methods.tempo
>

/** Creates a credential bound to the current session challenge. */
export type CreateSessionCredential = (
  challenge: TempoSessionChallenge,
  context: SessionContext,
) => Promise<string>

/** Inputs for posting a precompile session top-up credential. */
export type PostTopUpParameters = {
  /** Request-local swap policy; undefined inherits the method default. */
  autoSwap?: SessionContext['autoSwap'] | undefined
  /** Additional deposit in raw token units. */
  additionalDeposit: bigint
  /** Challenge used to authorize the management request. */
  challenge: TempoSessionChallenge
  /** Local channel expected to receive the top-up. */
  channel: ChannelEntry | null
  /** Channel ID being topped up. */
  channelId: Hex.Hex
  /** Creates the signed top-up credential. */
  createSessionCredential: CreateSessionCredential
  /** Fetch implementation used for the management POST. */
  fetch: typeof globalThis.fetch
  /** Original paid resource URL; normalized to a management URL before posting. */
  input: RequestInfo | URL
  /** Headers of the paid request; management posts keep its application `Authorization`. */
  headers?: HeadersInit | undefined
  /** Cancels the top-up management request. */
  signal?: AbortSignal | undefined
  /** Persists an unresolved funding outcome before another caller can reuse the channel. */
  onUncertainFunding?: ((channel: ChannelEntry) => Promise<void>) | undefined
}

/** Inputs for retrying an HTTP 402 with a top-up/voucher management round trip. */
export type RetryHttpPaymentRequiredParameters = {
  /** Local policy guard for cumulative voucher authorization. */
  assertVoucherWithinLocalLimit?: ((cumulativeAmount: bigint) => void) | undefined
  /** Creates the signed voucher credential. */
  createSessionCredential: CreateSessionCredential
  /** Fetch implementation used for the paid retry. */
  fetch: typeof globalThis.fetch
  /** Returns the current active channel after any top-up side effects. */
  getChannel(): ChannelEntry | null
  /** Original request init used by the paid resource request. */
  init?: RequestInit | undefined
  /** Original paid resource URL. */
  input: RequestInfo | URL
  /** Failed HTTP response that may contain a session challenge. */
  response: Response
  /** Restores local cumulative authorization if the voucher retry fails. */
  restoreCumulative(channelId: Hex.Hex, cumulativeAmount: bigint): void | Promise<void>
  /** Stores the selected follow-up challenge on the manager. */
  setChallenge(challenge: TempoSessionChallenge): void
  /** Performs automatic top-up before the voucher retry when deposit is insufficient. */
  topUpIfNeeded(parameters: TopUpRequirement): Promise<void>
}

/** Resolved data needed to perform an automatic HTTP voucher retry. */
export type RetryHttpPaymentContext = {
  /** Channel active before the retry attempt. */
  channel: ChannelEntry
  /** Follow-up challenge selected from the 402 response. */
  challenge: TempoSessionChallenge
  /** Server snapshot describing the required voucher boundary. */
  snapshot: NonNullable<ReturnType<typeof getSessionSnapshot>>
}

/** Inputs for posting a cooperative HTTP close credential. */
export type CloseHttpSessionParameters = {
  /** Creates the signed close credential. */
  createSessionCredential: CreateSessionCredential
  /** Fetch implementation used for the close POST. */
  fetch: typeof globalThis.fetch
  /** Last paid resource URL; used as the management endpoint base. */
  lastUrl: RequestInfo | URL | null
  /** Headers of the last paid request; the close post keeps its application `Authorization`. */
  headers?: HeadersInit | undefined
  /** Returns the latest cumulative spend already confirmed by the client. */
  getMinimumSpent?: (() => bigint) | undefined
  /** Resolves the close amount again when the server refreshes the challenge. */
  resolveSignedCloseAmount?: ((challenge: TempoSessionChallenge) => string) | undefined
  /** Final cumulative amount the client is willing to sign. */
  signedCloseAmount: string
  /** Stores a fresh close challenge when the first close credential expired. */
  setChallenge?: ((challenge: TempoSessionChallenge) => void) | undefined
  /** Channel/challenge pair being closed. */
  target: CloseTarget
}

/** Returns true when a payment challenge is the built-in `tempo/session` method. */
export function isTempoSessionChallenge(
  challenge: Challenge.Challenge,
): challenge is TempoSessionChallenge {
  return (
    challenge.method === Constants.Methods.tempo && challenge.intent === Constants.Intents.session
  )
}

/** Returns true when a challenge selects the TIP-1034 session protocol. */
export function isTip1034SessionChallenge(
  challenge: Challenge.Challenge,
): challenge is TempoSessionChallenge {
  return (
    isTempoSessionChallenge(challenge) &&
    Constants.getMethodDetail(
      challenge.request.methodDetails,
      Constants.MethodDetailKeys.sessionProtocol,
    ) === Constants.SessionProtocols.v2
  )
}

/**
 * Returns the first TIP-1034 session challenge in `challenges` that `accepts` returns true for,
 * or the first one when `accepts` is omitted. A server can offer one session challenge per
 * currency, so callers pass `accepts` to pick the one in a currency they can pay or that their
 * channel is in, instead of the server's first offer.
 */
export function selectSessionChallenge(
  challenges: readonly Challenge.Challenge[],
  accepts?: ((challenge: TempoSessionChallenge) => boolean) | undefined,
): TempoSessionChallenge | undefined {
  for (const challenge of challenges)
    if (isTip1034SessionChallenge(challenge) && (!accepts || accepts(challenge))) return challenge
  return undefined
}

/** Accepts a session challenge in `token`, the currency of an existing channel. */
export function inCurrency(token: string) {
  return (challenge: TempoSessionChallenge) =>
    typeof challenge.request.currency === 'string' &&
    challenge.request.currency.toLowerCase() === token.toLowerCase()
}

/** Reads a server-provided session snapshot from challenge method details. */
export function getSessionSnapshot(challenge: TempoSessionChallenge): SessionSnapshot | undefined {
  return Constants.getMethodDetail<SessionSnapshot>(
    challenge.request.methodDetails,
    Constants.MethodDetailKeys.sessionSnapshot,
  )
}

/** Merges request headers and sets the challenge's credential header for a retry. */
export function requestInitWithAuthorization(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  credential: string,
  challenge: TempoSessionChallenge,
): RequestInit {
  const requestHeaders = input instanceof Request ? input.headers : undefined
  return setCredentialHeader(
    {
      ...init,
      // Runtimes do not strip custom payment headers on cross-origin redirects.
      redirect: 'manual',
      headers: {
        ...Fetch.normalizeHeaders(requestHeaders),
        ...Fetch.normalizeHeaders(init?.headers),
      },
    },
    Challenge.credentialHeader(challenge),
    credential,
  )
}

/** Returns the exact resource URL used for out-of-band management POSTs, without its fragment. */
/** Returns whether a value is a `Request`, including one from another realm such as an iframe. */
export function isRequest(value: unknown): value is Request {
  return (
    value instanceof Request ||
    (typeof value === 'object' &&
      value !== null &&
      !(value instanceof URL) &&
      typeof (value as Request).url === 'string' &&
      typeof (value as Request).method === 'string' &&
      typeof (value as Request).clone === 'function')
  )
}

export function managementInput(input: RequestInfo | URL): RequestInfo | URL {
  try {
    const base =
      typeof location === 'undefined' ? undefined : (location.href as `${string}:${string}`)
    const url = isRequest(input)
      ? new URL(input.url)
      : input instanceof URL
        ? new URL(input)
        : new URL(String(input), base)
    url.hash = ''
    return url
  } catch {
    return input
  }
}

/** Converts a WebSocket URL into the HTTP URL used for its payment challenge probe. */
export function webSocketProbeUrl(input: string | URL): URL {
  const url = new URL(input.toString())
  if (url.protocol === 'ws:') url.protocol = 'http:'
  if (url.protocol === 'wss:') url.protocol = 'https:'
  return url
}

/** Reads an HTTP problem detail body, falling back to raw text for non-problem responses. */
export async function readProblemDetail(response: Response) {
  const body = await response.text().catch(() => '')
  if (!body) return ''
  if (!response.headers.get('Content-Type')?.includes('application/problem+json')) return body
  try {
    const problem = JSON.parse(body) as { detail?: string }
    return problem.detail ?? body
  } catch {
    return body
  }
}

/** A dispatched deposit may have executed despite a failed or cancelled response. */
export class UncertainFundingError extends Error {
  constructor(reason: unknown) {
    const detail =
      reason instanceof Error || reason instanceof DOMException ? reason.message : String(reason)
    super(`${detail}; payment outcome unknown`)
    this.name = 'UncertainFundingError'
  }
}

/** Posts a top-up management credential and returns its receipt, when present. */
export async function postTopUp(
  parameters: PostTopUpParameters,
): Promise<SessionReceipt | undefined> {
  const { channel, channelId } = parameters
  if (!channel?.descriptor || channel.channelId !== channelId) {
    throw new Error('Cannot top up session: no local channel descriptor available.')
  }

  if (channel.uncertainTopUp)
    throw new Error(
      'Session funding outcome is unknown; reconcile the pending payment before another top-up.',
    )
  const response = await postManagementCredential({
    challenge: parameters.challenge,
    context: {
      action: 'topUp',
      ...(parameters.autoSwap === undefined ? {} : { autoSwap: parameters.autoSwap }),
      channelId,
      descriptor: channel.descriptor,
      additionalDepositRaw: parameters.additionalDeposit.toString(),
    },
    createSessionCredential: parameters.createSessionCredential,
    fetch: parameters.fetch,
    headers: parameters.headers,
    input: parameters.input,
    signal: parameters.signal,
  }).catch(async (error) => {
    if (error instanceof UncertainFundingError) {
      channel.uncertainTopUp = true
      await parameters.onUncertainFunding?.(channel)
    }
    throw error
  })
  if (!response.ok) throw new Error(`Top-up POST failed with status ${response.status}`)

  const receiptHeader = response.headers.get(Constants.Headers.paymentReceipt)
  return receiptHeader ? deserializeSessionReceipt(receiptHeader) : undefined
}

/** How long one management wire send, or the identity work between sends, may take. */
const managementTimeoutMs = 30_000

/**
 * Per-call `RequestInit` key an identity-wrapped fetch reads to run its call through, so each wire
 * send is timed as possibly dispatched, not retry hooks and re-proving between them.
 */
const wireFetch = Symbol.for('mppx.identity.wireFetch')

/**
 * Posts a management credential and retries once with a refreshed TIP-1034 challenge.
 *
 * Only a wire send that fails, is cancelled or times out leaves a top-up's outcome unknown.
 * Through an identity-wrapped fetch each send is timed on its own, and identity work between
 * sends (retry hooks, re-proving) that times out returns the last response, such as a 401.
 */
async function postManagementCredential(parameters: {
  challenge: TempoSessionChallenge
  context: SessionContext
  createSessionCredential: CreateSessionCredential
  fetch: typeof globalThis.fetch
  headers?: HeadersInit | undefined
  input: RequestInfo | URL
  signal?: AbortSignal | undefined
}): Promise<Response> {
  const post = async (challenge: TempoSessionChallenge) => {
    parameters.signal?.throwIfAborted()
    const authorization = await parameters.createSessionCredential(challenge, parameters.context)
    parameters.signal?.throwIfAborted()
    const controller = new AbortController()
    let inFlight = 0
    let failed = false
    let stoppedInFlight = false
    let timedOut = false
    let last: ResponseInit | undefined
    // Identity calls that claimed the hook and are running, and the errors they rejected with
    // while no wire send failed: only those prove no send was in flight.
    let calls = 0
    let hooked = false
    let settled = false
    const proven = new Set<unknown>()
    // Registered first, so it records whether a send was in flight before any race rejects.
    // Outside a hooked identity call, a forwarding layer may be sending without the hook.
    const onStop = () => {
      stoppedInFlight = inFlight > 0 || (hooked && calls === 0 && !settled)
    }
    controller.signal.addEventListener('abort', onStop, { once: true })
    const abort = () => controller.abort(parameters.signal?.reason)
    parameters.signal?.addEventListener('abort', abort, { once: true })
    let timeout: ReturnType<typeof setTimeout> | undefined
    const arm = () => {
      clearTimeout(timeout)
      timeout = setTimeout(() => {
        timedOut = true
        controller.abort(
          new DOMException(
            inFlight > 0
              ? 'Session management request timed out; payment outcome unknown'
              : 'Session management request timed out',
            'TimeoutError',
          ),
        )
      }, managementTimeoutMs)
    }
    let onAbort!: () => void
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(controller.signal.reason)
      controller.signal.addEventListener('abort', onAbort, { once: true })
    })
    aborted.catch(() => {})
    // Custom fetch implementations may ignore abort. Do not let their late response update
    // funding state or trigger a refreshed-challenge retry, and send nothing after a stop.
    const wire = async (send: () => Promise<Response>) => {
      controller.signal.throwIfAborted()
      inFlight++
      arm()
      try {
        const response = await Promise.race([send(), aborted])
        last = {
          headers: new Headers(response.headers),
          status: response.status,
          statusText: response.statusText,
        }
        return response
      } catch (error) {
        failed = true
        throw error
      } finally {
        inFlight--
        arm()
      }
    }
    arm()
    try {
      const pending = parameters.fetch(managementInput(parameters.input), {
        method: 'POST',
        signal: controller.signal,
        redirect: 'manual',
        headers: managementHeaders(challenge, authorization, parameters.input, parameters.headers),
        // Every identity call that receives the hook, including resends by forwarding layers.
        [wireFetch]: (
          fetch: typeof globalThis.fetch,
          call: (fetch: typeof globalThis.fetch) => Promise<Response>,
        ) => {
          hooked = true
          calls++
          const result = call((input, init) => wire(() => fetch(input, init)))
          result.then(
            () => {
              calls--
            },
            (error: unknown) => {
              calls--
              if (!failed) proven.add(error)
            },
          )
          return result
        },
      } as RequestInit)
      pending.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      // An identity-wrapped fetch claims the hook when called; any other fetch, or one that
      // claims it later, is timed as one wire send for the whole call.
      const direct = hooked
      try {
        return await Promise.race([direct ? pending : wire(() => pending), aborted])
      } catch (error) {
        // A rejection no hooked identity call raised may come from a send without the hook.
        const stopped = controller.signal.aborted && error === controller.signal.reason
        if (direct && !stopped && !proven.has(error)) failed = true
        throw error
      }
    } catch (error) {
      const uncertain = failed || stoppedInFlight
      // Timed out between sends: nothing is outstanding, so the last response stands.
      if (!uncertain && timedOut && last) return new Response(null, last)
      if (uncertain && parameters.context.action === 'topUp') throw new UncertainFundingError(error)
      throw error
    } finally {
      clearTimeout(timeout)
      parameters.signal?.removeEventListener('abort', abort)
      controller.signal.removeEventListener('abort', onAbort)
      controller.signal.removeEventListener('abort', onStop)
    }
  }
  const response = await post(parameters.challenge)
  if (response.status !== 402) return response
  // A fresh challenge in the channel's own currency: the credential manages that channel.
  const token = parameters.context.descriptor?.token
  const challenge = selectSessionChallenge(
    Challenge.fromResponseList(response),
    token ? inCurrency(token) : undefined,
  )
  return challenge ? post(challenge) : response
}

/** Retries an HTTP 402 when the server snapshot asks for more voucher headroom. */
export async function retryHttpPaymentRequired(
  parameters: RetryHttpPaymentRequiredParameters,
): Promise<Response | undefined> {
  const context = resolveRetryHttpPaymentContext({
    channel: parameters.getChannel(),
    response: parameters.response,
  })
  if (!context) return undefined
  const { channel, challenge, snapshot } = context

  parameters.setChallenge(challenge)
  const requiredCumulative = BigInt(snapshot.requiredCumulative)
  const cumulativeBeforeVoucher = channel.cumulativeAmount
  parameters.assertVoucherWithinLocalLimit?.(requiredCumulative)

  await parameters.topUpIfNeeded({
    challenge,
    input: parameters.input,
    headers: parameters.init?.headers,
    channelId: snapshot.channelId,
    deposit: BigInt(snapshot.deposit),
    requiredCumulative,
    signal:
      parameters.init?.signal ??
      (parameters.input instanceof Request ? parameters.input.signal : undefined),
  })

  const currentChannel = parameters.getChannel()
  if (!currentChannel?.descriptor || currentChannel.channelId !== snapshot.channelId) {
    return undefined
  }
  const cumulativeAmount =
    currentChannel.cumulativeAmount > requiredCumulative
      ? currentChannel.cumulativeAmount
      : requiredCumulative
  parameters.assertVoucherWithinLocalLimit?.(cumulativeAmount)
  const restore = () => parameters.restoreCumulative(snapshot.channelId, cumulativeBeforeVoucher)
  let retry: Response
  try {
    const credential = await parameters.createSessionCredential(challenge, {
      action: 'voucher',
      channelId: snapshot.channelId,
      descriptor: currentChannel.descriptor,
      cumulativeAmountRaw: cumulativeAmount.toString(),
    })
    retry = await parameters.fetch(
      parameters.input,
      requestInitWithAuthorization(parameters.input, parameters.init, credential, challenge),
    )
  } catch (error) {
    await restore()
    throw error
  }
  if (!retry.ok && !retry.headers.get(Constants.Headers.paymentReceipt)) {
    await restore()
  }
  return retry
}

/** Resolves whether a 402 response can be handled by an automatic session voucher retry. */
export function resolveRetryHttpPaymentContext(parameters: {
  channel: ChannelEntry | null
  response: Response
}): RetryHttpPaymentContext | undefined {
  const { channel } = parameters
  if (!channel?.descriptor) return undefined
  // The challenge whose snapshot is this channel's, not just the first offer: a server that
  // offers several currencies snapshots the channel only in its own currency's challenge.
  const challenge = selectSessionChallenge(
    Challenge.fromResponseList(parameters.response),
    (candidate) => getSessionSnapshot(candidate)?.channelId === channel.channelId,
  )
  if (!challenge) return undefined

  const snapshot = getSessionSnapshot(challenge)
  if (!snapshot) return undefined

  return { channel, challenge, snapshot }
}

/** Posts a cooperative close credential over HTTP and returns its receipt, when present. */
export async function closeHttpSession(
  parameters: CloseHttpSessionParameters,
): Promise<SessionReceipt | undefined> {
  if (!parameters.lastUrl) {
    throw new Error(
      'Cannot close session: no URL available. This usually means close() was called on a SessionManager instance that was recreated after the session was opened. Use the same SessionManager instance that opened the session, or call fetch()/sse() before close().',
    )
  }

  let closeChallenge = parameters.target.challenge
  let signedCloseAmount = parameters.signedCloseAmount
  const request = isRequest(parameters.lastUrl) ? parameters.lastUrl : undefined
  // Retain transport policy without inheriting the resource body or cancellation. Redirects stay
  // manual so the credential never follows one.
  const requestOptions: RequestInit | undefined = request
    ? {
        cache: request.cache,
        credentials: request.credentials,
        integrity: request.integrity,
        keepalive: request.keepalive,
        // Fetch rejects `navigate` in a request init; a navigation becomes `same-origin`, as Fetch does.
        mode: request.mode === 'navigate' ? 'same-origin' : request.mode,
        referrer: request.referrer,
        referrerPolicy: request.referrerPolicy,
      }
    : undefined
  const postClose = async (challenge: TempoSessionChallenge, refreshed = false) => {
    closeChallenge = challenge
    signedCloseAmount =
      (refreshed ? parameters.resolveSignedCloseAmount?.(challenge) : undefined) ??
      parameters.signedCloseAmount
    const credential = await parameters.createSessionCredential(challenge, {
      action: 'close',
      channelId: parameters.target.channelId,
      descriptor: parameters.target.channel.descriptor,
      cumulativeAmountRaw: signedCloseAmount,
    })
    // Close is a separate management POST, independent of the resource Request.
    // A Request's URL is absolute. Pass other inputs unchanged so the configured fetch resolves
    // relative URLs exactly as it did for the paid resource.
    return parameters.fetch(request ? managementInput(request) : parameters.lastUrl!, {
      ...requestOptions,
      method: 'POST',
      redirect: 'manual',
      headers: managementHeaders(challenge, credential, parameters.lastUrl!, parameters.headers),
    })
  }

  let response = await postClose(parameters.target.challenge)
  if (response.status === 402) {
    // A fresh challenge in the closing channel's currency.
    const challenge = selectSessionChallenge(
      Challenge.fromResponseList(response),
      inCurrency(parameters.target.channel.descriptor.token),
    )
    if (challenge) {
      parameters.setChallenge?.(challenge)
      response = await postClose(challenge, true)
    }
  }
  if (!response.ok) {
    const detail = await readProblemDetail(response)
    const wwwAuth = response.headers.get(Constants.Headers.wwwAuthenticate) ?? ''
    throw new Error(
      `Close request failed with status ${response.status}${detail ? `: ${detail}` : ''}${wwwAuth ? ` [${Constants.Headers.wwwAuthenticate}: ${wwwAuth}]` : ''}`,
    )
  }

  const receiptHeader = response.headers.get(Constants.Headers.paymentReceipt)
  if (!receiptHeader) return undefined
  const receipt = deserializeSessionReceipt(receiptHeader)
  if (
    !receipt.txHash ||
    !Hex.validate(receipt.txHash, { strict: true }) ||
    Hex.size(receipt.txHash) !== 32 ||
    !isExpectedCloseReceipt({
      challengeId: closeChallenge.id,
      channelId: parameters.target.channelId,
      expectedCloseAmount: signedCloseAmount,
      // HTTP credits can reduce previously acknowledged spend. Authorization and receipt scope
      // remain bound to the exact close credential; a lower final charge benefits the payer.
      minimumSpent: 0n,
      receipt,
    })
  )
    throw new Error('Session close response included a mismatched payment receipt.')
  return receipt
}

/** Options accepted by the auto-driving SSE session flow. */
export type SseDriverOptions = RequestInit & {
  /** Called for each payment receipt emitted by the SSE stream. */
  onReceipt?: ((receipt: SessionReceipt) => void) | undefined
  /** Abort signal used to cancel the stream. */
  signal?: AbortSignal | undefined
}

/** @internal Options used when consuming an already-paid SSE response. */
export type SseResponseOptions = {
  onReceipt?: ((receipt: SessionReceipt) => void) | undefined
  signal?: AbortSignal | undefined
}

/** Dependencies the SSE driver needs from `SessionManager`. */
export type OpenSseSessionParameters = {
  /** Creates a session credential for the selected challenge/context. */
  createSessionCredential(
    challenge: TempoSessionChallenge,
    context: SessionContext,
  ): Promise<string>
  /** Paid fetch flow used for the initial SSE request and any retry. */
  doFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
  /** Fetch implementation used for management voucher posts. */
  fetch: typeof globalThis.fetch
  /** Returns the active channel, if any. */
  getChannel(): ChannelEntry | null
  /** Returns the latest challenge observed by the manager. */
  getChallenge(): TempoSessionChallenge | null
  /** Validates a cumulative amount against local client policy. */
  assertVoucherWithinLocalLimit(cumulativeAmount: bigint): void
  /** Applies an incoming receipt to manager state. */
  acceptReceipt(receipt: SessionReceipt): void
  /** Performs an automatic channel top-up when deposit is insufficient. */
  topUpIfNeeded(parameters: TopUpRequirement): Promise<void>
}

/** Session payment operations shared with fetch-backed streams. */
export type SsePaymentDriver = Pick<
  OpenSseSessionParameters,
  | 'assertVoucherWithinLocalLimit'
  | 'createSessionCredential'
  | 'fetch'
  | 'getChannel'
  | 'topUpIfNeeded'
>

/**
 * Opens an auto-driving paid SSE stream.
 *
 * The driver owns only transport parsing and management posts. Session state,
 * credential creation, and top-up policy stay in `SessionManager`.
 */
export async function openSseSession(
  input: RequestInfo | URL,
  init: SseDriverOptions | undefined,
  driver: OpenSseSessionParameters,
): Promise<AsyncIterable<string>> {
  const { onReceipt, signal: explicitSignal, ...fetchInit } = init ?? {}
  const signal = explicitSignal ?? (input instanceof Request ? input.signal : undefined)
  const sseInit = {
    ...fetchInit,
    headers: {
      ...Fetch.normalizeHeaders(fetchInit.headers),
      Accept: 'text/event-stream',
    },
    ...(signal ? { signal } : {}),
  }

  let response = await driver.doFetch(input, sseInit)
  if (!isEventStream(response) && driver.getChannel()?.opened)
    response = await driver.doFetch(input, sseInit)

  return consumeSseSessionResponse(input, response, { onReceipt, signal }, driver, sseInit.headers)
}

/** @internal Consumes an already-paid SSE response with the session transport driver. */
export function consumeSseSessionResponse(
  input: RequestInfo | URL,
  response: Response,
  options: SseResponseOptions | undefined,
  driver: OpenSseSessionParameters,
  headers?: HeadersInit | undefined,
): AsyncIterable<string> {
  if (!isEventStream(response)) throw new Error('SSE response is not an event stream.')
  if (!response.body) throw new Error('Response has no body.')
  const challenge = driver.getChallenge()

  return iterateSseMessages({
    onNeedVoucher: (event) =>
      handleSseNeedVoucher({ challenge, driver, headers, input, signal: options?.signal }, event),
    onReceipt(receipt) {
      driver.acceptReceipt(receipt)
      options?.onReceipt?.(receipt)
    },
    response,
    signal: options?.signal,
  })
}

/** Application SSE frame emitted after session payment events are handled. */
export type SseResponseFrame = {
  /** Parsed application data, when present. */
  data?: string | undefined
  /** Original frame text, including its separator. */
  raw: string
}

/** Inputs for driving an open paid SSE response. */
export type DriveSseResponseParameters = {
  /** Handles a request for the stream's next cumulative voucher. */
  onNeedVoucher(event: NeedVoucherEvent, signal?: AbortSignal | undefined): Promise<void>
  /** Handles a payment receipt emitted by the stream. */
  onReceipt(receipt: SessionReceipt): void
  /** Open SSE response to drive. */
  response: Response
  /** Abort signal used to stop reading the response. */
  signal?: AbortSignal | undefined
}

async function* iterateSseMessages(parameters: DriveSseResponseParameters): AsyncGenerator<string> {
  for await (const frame of driveSseResponse(parameters)) {
    if (frame.data !== undefined) yield frame.data
  }
}

/** Handles session payment events and yields application SSE frames unchanged. */
export async function* driveSseResponse(
  parameters: DriveSseResponseParameters,
): AsyncGenerator<SseResponseFrame> {
  if (!parameters.response.body) throw new Error('Response has no body.')
  const reader = parameters.response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let complete = false
  const cancel = () => {
    void reader.cancel(parameters.signal?.reason).catch(() => undefined)
  }
  parameters.signal?.addEventListener('abort', cancel, { once: true })
  if (parameters.signal?.aborted) cancel()

  try {
    while (true) {
      if (parameters.signal?.aborted) break

      const { done, value } = await reader.read()
      if (done) {
        complete = true
        buffer += decoder.decode()
      } else buffer += decoder.decode(value, { stream: true })

      while (true) {
        const separator = findSseSeparator(buffer, done)
        if (!separator) break
        const end = separator.index + separator.length
        const part = buffer.slice(0, separator.index)
        const raw = buffer.slice(0, end)
        buffer = buffer.slice(end)
        if (!part.trim()) continue
        const event = parseEvent(part.replace(/\r\n|\r/g, '\n'))
        if (!event) {
          yield { raw }
          continue
        }

        switch (event.type) {
          case 'message':
            yield { data: event.data, raw }
            break
          case 'payment-need-voucher':
            await parameters.onNeedVoucher(event.data, parameters.signal)
            break
          case 'payment-receipt':
            parameters.onReceipt(event.data)
            break
        }
      }
      if (done) break
    }
  } finally {
    parameters.signal?.removeEventListener('abort', cancel)
    if (!complete) await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

function findSseSeparator(
  value: string,
  complete: boolean,
): { index: number; length: number } | undefined {
  for (let index = 0; index < value.length; index++) {
    const first = lineEndingLength(value, index, complete)
    if (!first) continue
    const second = lineEndingLength(value, index + first, complete)
    if (second) return { index, length: first + second }
    index += first - 1
  }
  return undefined
}

function lineEndingLength(value: string, index: number, complete: boolean): number {
  if (value[index] === '\n') return 1
  if (value[index] !== '\r') return 0
  if (value[index + 1] === '\n') return 2
  if (index + 1 === value.length && !complete) return 0
  return 1
}

/** Wraps an SSE response while handling session payment frames in-band. */
export function wrapSseResponse(parameters: DriveSseResponseParameters): Response {
  const abortController = new AbortController()
  const abort = () => abortController.abort(parameters.signal?.reason)
  parameters.signal?.addEventListener('abort', abort, { once: true })
  if (parameters.signal?.aborted) abort()

  const iterator = driveSseResponse({ ...parameters, signal: abortController.signal })
  const encoder = new TextEncoder()
  const headers = new Headers(parameters.response.headers)
  headers.delete('content-length')
  const cleanup = () => parameters.signal?.removeEventListener('abort', abort)

  const response = new Response(
    new ReadableStream({
      async pull(controller) {
        try {
          const frame = await iterator.next()
          if (frame.done) {
            cleanup()
            return controller.close()
          }
          controller.enqueue(encoder.encode(frame.value.raw))
        } catch (error) {
          cleanup()
          throw error
        }
      },
      async cancel() {
        cleanup()
        abortController.abort()
        await iterator.return(undefined)
      },
    }),
    {
      headers,
      status: parameters.response.status,
      statusText: parameters.response.statusText,
    },
  )

  for (const property of ['redirected', 'type', 'url'] as const)
    Object.defineProperty(response, property, {
      configurable: true,
      get: () => parameters.response[property],
    })

  return response
}

/** Handles an in-band voucher request using the shared SSE payment driver. */
export async function handleSseNeedVoucher(
  parameters: {
    challenge: TempoSessionChallenge | null
    driver: SsePaymentDriver
    headers?: HeadersInit | undefined
    input: RequestInfo | URL
    signal?: AbortSignal | undefined
  },
  event: NeedVoucherEvent,
) {
  const channel = parameters.driver.getChannel()
  if (!channel || !parameters.challenge) return

  const resolution = await resolveNeedVoucherContext({
    assertVoucherWithinLocalLimit: parameters.driver.assertVoucherWithinLocalLimit,
    challenge: parameters.challenge,
    event,
    expectedChannelId: channel.channelId,
    getChannel: parameters.driver.getChannel,
    headers: parameters.headers,
    input: parameters.input,
    signal: parameters.signal,
    topUpIfNeeded: parameters.driver.topUpIfNeeded,
  })
  if (resolution.status !== 'ready') return

  const voucherResponse = await postManagementCredential({
    challenge: parameters.challenge,
    context: resolution.context,
    createSessionCredential: parameters.driver.createSessionCredential,
    fetch: parameters.driver.fetch,
    headers: parameters.headers,
    input: parameters.input,
    signal: parameters.signal,
  })
  if (!voucherResponse.ok) {
    throw new Error(`Voucher POST failed with status ${voucherResponse.status}`)
  }
}

/** Options accepted by the auto-driving WebSocket session flow. */
export type WebSocketDriverOptions = {
  /** Called for each payment receipt emitted by the WebSocket flow. */
  onReceipt?: ((receipt: SessionReceipt) => void) | undefined
  /** WebSocket subprotocols passed to the runtime constructor. */
  protocols?: string | string[] | undefined
  /** Abort signal used to cancel the socket payment flow. */
  signal?: AbortSignal | undefined
}

/** Creates a session credential for a WebSocket payment challenge. */
export type CreateWebSocketCredential = (
  challenge: TempoSessionChallenge,
  context: SessionContext,
) => Promise<string>

/** Inputs for probing and authorizing a paid WebSocket session. */
export type PrepareWebSocketSessionParameters = {
  /**
   * Whether the client can pay a session challenge, such as one in an allowed currency. The probe
   * selects the first session challenge it accepts. @default the first session challenge
   */
  acceptChallenge?: ((challenge: TempoSessionChallenge) => boolean) | undefined
  /** Creates the opening session credential. */
  createSessionCredential: CreateWebSocketCredential
  /** Fetch implementation used for the HTTP 402 probe. */
  fetch: typeof globalThis.fetch
  /** WebSocket URL requested by the caller. */
  input: string | URL
  /** Called after resolving the HTTP probe URL, before the network request. */
  onProbeUrl?: ((httpUrl: URL) => void) | undefined
  /** Optional request init for the HTTP probe. */
  probeInit?: RequestInit | undefined
  /** Optional abort signal applied to the HTTP probe. */
  signal?: AbortSignal | undefined
}

/** Inputs for probing a paid WebSocket endpoint without creating a credential. */
export type ProbeWebSocketSessionParameters = Omit<
  PrepareWebSocketSessionParameters,
  'createSessionCredential'
>

/** Result of resolving the current payment challenge for a WebSocket endpoint. */
export type ProbedWebSocketSession = Omit<PreparedWebSocketSession, 'credential'>

/** Result of the HTTP probe and opening credential creation for a WebSocket session. */
export type PreparedWebSocketSession = {
  /** Selected tempo/session challenge from the HTTP probe. */
  challenge: TempoSessionChallenge
  /** Opening authorization credential to send in-band after the socket opens. */
  credential: string
  /** HTTP URL used for probe and out-of-band management requests. */
  httpUrl: URL
  /** WebSocket URL to open. */
  wsUrl: URL
}

/** Active WebSocket session bookkeeping shared by the manager and socket driver. */
export type ActiveSocketSession = {
  /** Challenge used to create credentials for this socket. */
  challenge: TempoSessionChallenge
  /** Channel authorized by the opening credential. */
  channelId: Hex.Hex
  /** Server close-ready receipt, when the stream is ready to close. */
  closeReadyReceipt: SessionReceipt | null
  /** Number of application chunks delivered through the managed socket. */
  deliveredChunks: bigint
  /** Expected final close amount while a close credential is in flight. */
  expectedCloseAmount: string | null
  /** Raw socket while open; set to null after close. */
  socket: WebSocket | null
  /** Raw token cost per delivered chunk. */
  tickCost: bigint
}

/** Inputs for creating initial WebSocket payment runtime state. */
export type CreateActiveSocketSessionParameters = {
  /** Challenge selected by the HTTP probe. */
  challenge: TempoSessionChallenge
  /** Opening credential sent when the socket opens. */
  credential: string
  /** Raw runtime socket. */
  socket: WebSocket
}

/** Dependencies the WebSocket driver needs from `SessionManager`. */
export type OpenWebSocketSessionParameters = {
  /** Challenge selected by the HTTP probe. */
  challenge: TempoSessionChallenge
  /** Opening credential to send in-band after the socket opens. */
  credential: string
  /** URL used for automatic top-up management calls. */
  httpUrl: URL
  /** WebSocket constructor for the current runtime. */
  WebSocket: WebSocketConstructor
  /** WebSocket URL to open. */
  wsUrl: URL
  /** Optional WebSocket call options. */
  options?: WebSocketDriverOptions | undefined
  /** Creates a session credential for the selected challenge/context. */
  createSessionCredential(
    challenge: TempoSessionChallenge,
    context: SessionContext,
  ): Promise<string>
  /** Returns the active channel, if any. */
  getChannel(): ChannelEntry | null
  /** Stores the active socket state in the manager. */
  setSocketSession(session: ActiveSocketSession): void
  /** Fetches the route's current challenge after the active one expires. */
  refreshChallenge(): Promise<TempoSessionChallenge>
  /** Validates a cumulative amount against local client policy. */
  assertVoucherWithinLocalLimit(cumulativeAmount: bigint): void
  /** Applies an incoming receipt to manager state. */
  acceptReceipt(receipt: SessionReceipt): void
  /** Rejects any pending close-ready wait. */
  rejectCloseReady(error: Error): void
  /** Rejects any pending receipt wait. */
  rejectReceipt(error: Error): void
  /** Records a close-ready receipt. */
  settleCloseReady(receipt: SessionReceipt): void
  /** Records a payment receipt. */
  settleReceipt(receipt: SessionReceipt): void
  /** Performs an automatic channel top-up when deposit is insufficient. */
  topUpIfNeeded(parameters: TopUpRequirement): Promise<void>
  /** Waits for the opening receipt before returning the managed socket. */
  waitForReceipt(): Promise<SessionReceipt>
}

/** Inputs for validating a receipt belongs to the active WebSocket payment flow. */
export type ExpectedSocketReceiptParameters = {
  /** Active WebSocket challenge ID. */
  challengeId: string
  /** Active WebSocket channel ID. */
  channelId: Hex.Hex
  /** Receipt received from a WebSocket payment frame. */
  receipt: SessionReceipt
}

/** Inputs for validating a payment-close-ready frame. */
export type ValidateSocketCloseReadyReceiptParameters = ExpectedSocketReceiptParameters & {
  /** Local cumulative voucher authorization for the active channel. */
  cumulativeAmount: bigint
}

/** Inputs for validating a payment-receipt frame. */
export type ValidateSocketPaymentReceiptParameters = ExpectedSocketReceiptParameters & {
  /** Expected final close amount while a close credential is in flight. */
  expectedCloseAmount: string | null
}

/** Probes a WebSocket endpoint over HTTP and returns its current session challenge. */
export async function probeWebSocketSession(
  parameters: ProbeWebSocketSessionParameters,
): Promise<ProbedWebSocketSession> {
  const wsUrl = new URL(parameters.input.toString())
  const httpUrl = webSocketProbeUrl(wsUrl)
  parameters.onProbeUrl?.(httpUrl)
  const probe = await parameters.fetch(httpUrl, {
    ...parameters.probeInit,
    ...(parameters.signal ? { signal: parameters.signal } : {}),
  })
  if (probe.status !== 402) {
    throw new Error(
      `Expected a 402 payment challenge from ${httpUrl}, received ${probe.status} instead.`,
    )
  }

  const challenges = Challenge.fromResponseList(probe)
  const challenge = selectSessionChallenge(challenges, parameters.acceptChallenge)
  if (!challenge) {
    throw new Error(
      challenges.some(isTip1034SessionChallenge)
        ? 'No session challenge from this WebSocket URL is acceptable to this client, for example none is in an allowed currency.'
        : 'No payment challenge received from HTTP endpoint for this WebSocket URL. The server may not require payment or did not advertise a challenge.',
    )
  }

  return {
    challenge,
    httpUrl,
    wsUrl,
  }
}

/** Probes a WebSocket endpoint over HTTP and creates the opening credential. */
export async function prepareWebSocketSession(
  parameters: PrepareWebSocketSessionParameters,
): Promise<PreparedWebSocketSession> {
  parameters.signal?.throwIfAborted()
  const probed = await probeWebSocketSession(parameters)
  parameters.signal?.throwIfAborted()
  const credential = await parameters.createSessionCredential(probed.challenge, {})
  parameters.signal?.throwIfAborted()
  return { ...probed, credential }
}

/** Creates the initial runtime state for a paid WebSocket from its opening credential. */
export function createActiveSocketSession(
  parameters: CreateActiveSocketSessionParameters,
): ActiveSocketSession {
  const { challenge, credential, socket } = parameters
  return {
    challenge,
    channelId:
      PaymentCredential.deserializeReceived<SessionCredentialPayload>(credential).payload.channelId,
    closeReadyReceipt: null,
    deliveredChunks: 0n,
    expectedCloseAmount: null,
    socket,
    tickCost: readSessionChallengeAmount(challenge),
  }
}

/** Returns whether a receipt belongs to the active WebSocket session. */
export function isExpectedSocketReceipt(parameters: ExpectedSocketReceiptParameters): boolean {
  const { challengeId, channelId, receipt } = parameters
  return receipt.challengeId === challengeId && receipt.channelId === channelId
}

/** Returns a protocol failure message when a close-ready receipt is invalid. */
export function validateSocketCloseReadyReceipt(
  parameters: ValidateSocketCloseReadyReceiptParameters,
): string | undefined {
  if (!isExpectedSocketReceipt(parameters)) return 'received mismatched payment-close-ready frame'
  const spent = Ws.parseUint96Amount(parameters.receipt.spent)
  if (spent === undefined) return 'received invalid payment-close-ready spend'
  if (spent > parameters.cumulativeAmount) {
    return 'received payment-close-ready beyond local voucher state'
  }
  return undefined
}

/** Returns a protocol failure message when a payment receipt is invalid. */
export function validateSocketPaymentReceipt(
  parameters: ValidateSocketPaymentReceiptParameters,
): string | undefined {
  const { challengeId, channelId, expectedCloseAmount, receipt } = parameters
  if (!isExpectedSocketReceipt(parameters)) return 'received mismatched payment-receipt frame'
  if (
    expectedCloseAmount !== null &&
    Boolean(receipt.txHash) &&
    !isExpectedCloseReceipt({
      challengeId,
      channelId,
      expectedCloseAmount,
      minimumSpent: BigInt(expectedCloseAmount),
      receipt,
    })
  ) {
    return 'received mismatched payment-close receipt frame'
  }
  return undefined
}

/**
 * Opens an auto-driving paid WebSocket session.
 *
 * The driver owns socket protocol frames. Session state, credential creation,
 * and top-up policy remain supplied by `SessionManager`.
 */
export async function openWebSocketSession(
  parameters: OpenWebSocketSessionParameters,
): Promise<SessionManagedWebSocket> {
  const { challenge, credential, options, WebSocket: WebSocketImpl, wsUrl } = parameters
  const signal = options?.signal
  signal?.throwIfAborted()
  const rawSocket = new WebSocketImpl(wsUrl, options?.protocols)
  const socketState = createActiveSocketSession({
    challenge,
    credential,
    socket: rawSocket,
  })
  parameters.setSocketSession(socketState)

  const managedSocket = createManagedSocket(rawSocket)
  const failSocketFlow = (message: string) => {
    parameters.rejectReceipt(new Error(message))
    parameters.rejectCloseReady(new Error(message))
    if (
      rawSocket.readyState === WebSocketReadyState.CONNECTING ||
      rawSocket.readyState === WebSocketReadyState.OPEN
    ) {
      rawSocket.close(ClientWebSocketProtocolErrorCloseCode, message)
    }
  }
  const onAbort = () => {
    parameters.rejectReceipt(new Error('WebSocket payment flow aborted.'))
    parameters.rejectCloseReady(new Error('WebSocket payment flow aborted.'))
    rawSocket.close()
  }
  rawSocket.addEventListener('close', (event) => {
    signal?.removeEventListener('abort', onAbort)
    socketState.socket = null
    socketState.expectedCloseAmount = null
    parameters.rejectReceipt(new Error('WebSocket closed before the payment flow completed.'))
    parameters.rejectCloseReady(new Error('WebSocket closed before the payment flow completed.'))
    managedSocket.emit('close', {
      code: (event as CloseEvent).code ?? 1000,
      reason: (event as CloseEvent).reason ?? '',
      type: 'close',
      wasClean: true,
    })
  })
  rawSocket.addEventListener('error', () => {
    managedSocket.emit('error', { type: 'error' })
  })
  rawSocket.addEventListener('message', async (event) => {
    const raw = typeof event.data === 'string' ? event.data : undefined
    if (!raw) return
    await handleSocketMessage({
      driver: parameters,
      failSocketFlow,
      managedEmit: managedSocket.emit,
      message: raw,
      rawSocket,
      socketState,
    })
  })
  signal?.addEventListener('abort', onAbort, { once: true })

  try {
    await waitForSocketOpen(rawSocket, managedSocket.emit, wsUrl, signal)
    signal?.throwIfAborted()
  } catch (error) {
    signal?.removeEventListener('abort', onAbort)
    rawSocket.close()
    throw error
  }
  rawSocket.send(Ws.formatAuthorizationMessage(credential))
  await parameters.waitForReceipt()
  return managedSocket.socket
}

type ManagedEmit = ReturnType<typeof createManagedSocket>['emit']

function waitForSocketOpen(
  rawSocket: WebSocket,
  managedEmit: ManagedEmit,
  wsUrl: URL,
  signal?: AbortSignal,
) {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      rawSocket.removeEventListener('open', onOpen)
      rawSocket.removeEventListener('error', onError)
      rawSocket.removeEventListener('close', onError)
      signal?.removeEventListener('abort', onAbort)
    }
    const onOpen = () => {
      cleanup()
      managedEmit('open', { type: 'open' })
      resolve()
    }
    const onError = () => {
      cleanup()
      reject(new Error(`WebSocket connection to ${wsUrl} failed to open.`))
    }
    const onAbort = () => {
      cleanup()
      reject(signal?.reason)
    }
    rawSocket.addEventListener('open', onOpen, { once: true })
    rawSocket.addEventListener('error', onError, { once: true })
    rawSocket.addEventListener('close', onError, { once: true })
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

type HandleSocketMessageParameters = {
  driver: OpenWebSocketSessionParameters
  failSocketFlow(message: string): void
  managedEmit: ManagedEmit
  message: string
  rawSocket: WebSocket
  socketState: ActiveSocketSession
}

async function handleSocketMessage(parameters: HandleSocketMessageParameters) {
  const parsed = Ws.parseMessage(parameters.message)
  if (!parsed) {
    parameters.managedEmit('message', { data: parameters.message, type: 'message' })
    return
  }

  switch (parsed.mpp) {
    case 'authorization':
      return
    case 'message':
      parameters.socketState.deliveredChunks += 1n
      parameters.managedEmit('message', { data: parsed.data, type: 'message' })
      return
    case 'payment-close-ready':
      handleCloseReady(parameters, parsed.data)
      return
    case 'payment-error':
      parameters.driver.rejectReceipt(new Error(parsed.message))
      parameters.driver.rejectCloseReady(new Error(parsed.message))
      return
    case 'payment-need-voucher':
      await handleNeedVoucher(parameters, parsed.data)
      return
    case 'payment-receipt':
      handleReceipt(parameters, parsed.data)
      return
  }
}

function handleCloseReady(parameters: HandleSocketMessageParameters, receipt: SessionReceipt) {
  const cumulativeAmount = parameters.driver.getChannel()?.cumulativeAmount ?? 0n
  const error = validateSocketCloseReadyReceipt({
    challengeId: parameters.driver.challenge.id,
    channelId: parameters.socketState.channelId,
    cumulativeAmount,
    receipt,
  })
  if (error) {
    parameters.failSocketFlow(error)
    return
  }
  parameters.driver.acceptReceipt(receipt)
  parameters.driver.options?.onReceipt?.(receipt)
  parameters.driver.settleCloseReady(receipt)
  parameters.managedEmit('close', {
    code: 1000,
    reason: 'stream complete',
    type: 'close',
    wasClean: true,
  })
}

async function handleNeedVoucher(
  parameters: HandleSocketMessageParameters,
  event: NeedVoucherEvent,
) {
  try {
    let challenge = parameters.driver.challenge
    if (
      challenge.expires &&
      new Date(challenge.expires).getTime() <= Date.now() + webSocketChallengeRefreshWindowMs
    ) {
      challenge = await parameters.driver.refreshChallenge()
      parameters.driver.challenge = challenge
      parameters.socketState.challenge = challenge
    }
    const resolution = await resolveNeedVoucherContext({
      assertVoucherWithinLocalLimit: parameters.driver.assertVoucherWithinLocalLimit,
      challenge,
      event,
      expectedChannelId: parameters.socketState.channelId,
      getChannel: parameters.driver.getChannel,
      input: parameters.driver.httpUrl,
      signal: parameters.driver.options?.signal,
      topUpIfNeeded: parameters.driver.topUpIfNeeded,
    })
    if (resolution.status === 'ignored') {
      parameters.failSocketFlow(
        resolution.reason === 'channel-mismatch'
          ? 'received mismatched payment-need-voucher frame'
          : 'cannot create voucher: no active channel',
      )
      return
    }
    const voucher = await parameters.driver.createSessionCredential(challenge, resolution.context)
    parameters.rawSocket.send(Ws.formatAuthorizationMessage(voucher))
  } catch (error) {
    parameters.failSocketFlow(
      error instanceof Error ? error.message : 'failed to create websocket voucher',
    )
  }
}

function handleReceipt(parameters: HandleSocketMessageParameters, receipt: SessionReceipt) {
  const error = validateSocketPaymentReceipt({
    challengeId: parameters.driver.challenge.id,
    channelId: parameters.socketState.channelId,
    expectedCloseAmount: parameters.socketState.expectedCloseAmount,
    receipt,
  })
  if (error) {
    parameters.failSocketFlow(error)
    return
  }
  parameters.driver.acceptReceipt(receipt)
  parameters.driver.options?.onReceipt?.(receipt)
  parameters.driver.settleReceipt(receipt)
}

/**
 * Builds the headers of a management or close post: the session credential in the header the
 * challenge selects, plus the paid request's application `Authorization` when the credential
 * goes elsewhere (`requiresAuth`), so the post passes the same application authentication.
 */
function managementHeaders(
  challenge: TempoSessionChallenge,
  credential: string,
  input: RequestInfo | URL,
  headers: HeadersInit | undefined,
): Headers {
  const header = Challenge.credentialHeader(challenge)
  const result = new Headers()
  if (header.toLowerCase() !== Constants.Headers.authorization.toLowerCase()) {
    const authorization =
      new Headers(headers).get(Constants.Headers.authorization) ??
      (input instanceof Request ? input.headers.get(Constants.Headers.authorization) : null)
    if (authorization && !authorization.startsWith(`${Constants.Schemes.payment} `))
      result.set(Constants.Headers.authorization, authorization)
  }
  result.set(header, credential)
  return result
}
