import type { Hex } from 'ox'
import { parseUnits, type Address } from 'viem'
import { tempo as tempo_chain } from 'viem/chains'

import * as Challenge from '../../../Challenge.js'
import * as Fetch from '../../../client/internal/Fetch.js'
import * as MethodChallenge from '../../../client/internal/MethodChallenge.js'
import * as MethodResponse from '../../../client/internal/MethodResponse.js'
import * as ProofRealm from '../../../client/internal/ProofRealm.js'
import { setCredentialHeader } from '../../../client/internal/protocols/Shared.js'
import * as Constants from '../../../Constants.js'
import * as IdentityClient from '../../../identity/Client.js'
import * as Https from '../../../internal/https.js'
import * as Account from '../../../viem/Account.js'
import * as Client from '../../../viem/Client.js'
import { charge as chargePlugin } from '../../client/Charge.js'
import * as defaults from '../../internal/defaults.js'
import { resolveEscrow, type ChannelEntry } from '../client/ChannelOps.js'
import {
  createChannelStore,
  deleteChannel,
  entryKey,
  persistChannel as persistStoredChannel,
  registerFundingStore,
  withFundingLock,
  type ChannelStore,
} from '../client/ChannelStore.js'
import {
  hydrateSessionSnapshot,
  resolveConfirmedDeposit,
  sessionContextSchema,
  type SessionContext,
} from '../client/CredentialState.js'
import { session as sessionPlugin } from '../client/Session.js'
import * as Channel from '../precompile/Channel.js'
import { deserializeSessionReceipt } from '../precompile/Protocol.js'
import type { SessionReceipt } from '../precompile/Protocol.js'
import {
  deserializeSnapshot as deserializeSessionSnapshot,
  serializeSnapshot as serializeSessionSnapshot,
} from '../Snapshot.js'
import { registerSessionManagerInternals } from './internal/SessionManager.js'
import { createSessionReceiptCoordinator } from './ReceiptCoordinator.js'
import { resolveCloseTarget, type CloseTarget } from './Runtime.js'
import { assertVoucherWithinLocalLimit as assertVoucherWithinLocalAuthorization } from './Runtime.js'
import type { SessionState } from './Runtime.js'
import {
  applySessionReceiptToRuntime,
  captureRuntimeSnapshot as captureRuntimeStateSnapshot,
  computeFallbackCloseAmount,
  createSessionManagerRuntime,
  dispatchSessionEvent,
  restoreCumulativeAuthorization,
  restoreRuntimeSnapshot as restoreRuntimeStateSnapshot,
  resolveAutomaticTopUp,
  type RuntimeSnapshot,
} from './Runtime.js'
import { closeSocketSession } from './Runtime.js'
import {
  closeHttpSession,
  getSessionSnapshot,
  isTempoSessionChallenge,
  isRequest,
  postTopUp,
  retryHttpPaymentRequired,
  type TempoSessionChallenge,
  webSocketProbeUrl,
} from './Transports.js'
import {
  type SessionManagedWebSocket,
  type WebSocketConstructor,
  WebSocketReadyState,
} from './Transports.js'
import { consumeSseSessionResponse, openSseSession, type SseDriverOptions } from './Transports.js'
import {
  UncertainFundingError,
  applyTopUpResult,
  resolveManualTopUp,
  type TopUpRequirement,
} from './Transports.js'
import {
  inCurrency,
  openWebSocketSession,
  prepareWebSocketSession,
  probeWebSocketSession,
  type WebSocketDriverOptions,
} from './Transports.js'

export { computeFallbackCloseAmount, type FallbackCloseAmountParameters } from './Runtime.js'

/** Auto-driving client manager for HTTP, SSE, and WebSocket TIP-1034 sessions. */
export type SessionManager = {
  /** Active channel ID, when a channel has been opened or recovered. */
  readonly channelId: Hex.Hex | undefined
  /** Local cumulative voucher authorization in raw token units. */
  readonly cumulative: bigint
  /** Whether the manager currently has an open local channel. */
  readonly opened: boolean
  /** Current pure session state-machine state. */
  readonly state: SessionState

  /** Runs the HTTP 402 probe, signs/open/top-ups as needed, retries, and returns receipt metadata. */
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<PaymentResponse>
  /**
   * Opens a paid SSE stream and auto-posts vouchers/top-ups when the server requests more headroom.
   * Rejects `Fetch.withoutPayment` requests; use `fetch` to read an unpaid stream without session management.
   */
  sse(input: RequestInfo | URL, init?: SessionManagerSseOptions): Promise<AsyncIterable<string>>
  /** Opens a paid WebSocket session after an HTTP challenge probe and manages in-band voucher frames. */
  ws(input: string | URL, init?: SessionManagerWebSocketOptions): Promise<SessionManagedWebSocket>
  /** Tops up the active channel deposit. String amounts are parsed with the manager decimals; bigint amounts are raw units. */
  topUp(amount: string | bigint): Promise<SessionReceipt | undefined>
  /** Cooperatively closes the active channel using the latest locally authorized spend boundary. */
  close(): Promise<SessionReceipt | undefined>
}

/** Options for `SessionManager.sse()`. */
export type SessionManagerSseOptions = SseDriverOptions

/** Options for `SessionManager.ws()`. */
export type SessionManagerWebSocketOptions = WebSocketDriverOptions

/** HTTP response enriched with the latest session payment metadata. */
export type PaymentResponse = Response & {
  /** Parsed payment receipt, when the response included one. */
  receipt: SessionReceipt | null
  /** Last session challenge observed by the manager. */
  challenge: TempoSessionChallenge | null
  /** Active channel ID, when available. */
  channelId: Hex.Hex | null
  /** Local cumulative voucher authorization in raw token units. */
  cumulative: bigint
}

/** Normalized runtime dependencies derived from `sessionManager()` parameters. */
type SessionManagerConfig = {
  /** Decimal precision used when parsing human-readable manager amounts. */
  decimals: number
  /** Fetch implementation used for probes, retries, and management posts. */
  fetch: typeof globalThis.fetch
  /** Local maximum cumulative voucher authorization, or null when uncapped. */
  maxVoucherCumulative: bigint | null
  /** Preferred top-up, or null to use a bounded server suggestion and then the exact shortfall. */
  topUpAmount: bigint | null
  /** WebSocket constructor available in the current runtime, when configured. */
  WebSocket: WebSocketConstructor | undefined
}

function isTempoChargeChallenge(challenge: Challenge.Challenge) {
  return (
    challenge.method === Constants.Methods.tempo && challenge.intent === Constants.Intents.charge
  )
}

function isZeroAmountChargeChallenge(challenge: Challenge.Challenge) {
  if (!isTempoChargeChallenge(challenge)) return false
  if (typeof challenge.request.amount !== 'string') return false
  try {
    return BigInt(challenge.request.amount) === 0n
  } catch {
    return false
  }
}

function requestInitWithSessionHint(
  input: RequestInfo | URL,
  init: RequestInit | undefined,
  channelId: Hex.Hex | undefined,
): RequestInit | undefined {
  if (!channelId) return init
  const requestHeaders = isRequest(input) ? input.headers : undefined
  const headers = {
    ...Fetch.normalizeHeaders(requestHeaders),
    ...Fetch.normalizeHeaders(init?.headers),
  }
  if (
    Object.keys(headers).some(
      (key) => key.toLowerCase() === Constants.Headers.paymentSession.toLowerCase(),
    )
  )
    return init
  return {
    ...init,
    headers: {
      ...headers,
      [Constants.Headers.paymentSession]: channelId,
    },
  }
}

/** @internal Merges manager-wide context without allowing it to replace an operation's fields. */
export function mergeSessionCredentialContext(
  credentialContext: unknown,
  operationContext: SessionContext,
): SessionContext {
  if (credentialContext === undefined) return operationContext
  return { ...sessionContextSchema.parse(credentialContext), ...operationContext }
}

function resolveSessionManagerConfig(parameters: sessionManager.Parameters): SessionManagerConfig {
  const decimals = parameters.decimals ?? 6
  // The manager parses `maxDeposit` and `topUpAmount` with `decimals`, and the session method
  // with each token's own decimals, so they must agree for every token currency.
  for (const currency of parameters.currencies ?? [])
    if (typeof currency !== 'string' && currency.decimals !== decimals)
      throw new Error(
        `sessionManager currencies must use \`decimals\` (${decimals}); a token has ${currency.decimals}. Set \`decimals\` to match.`,
      )
  const WebSocket =
    parameters.webSocket ??
    (globalThis as typeof globalThis & { WebSocket?: WebSocketConstructor }).WebSocket

  return {
    decimals,
    fetch: parameters.fetch ?? globalThis.fetch.bind(globalThis),
    maxVoucherCumulative:
      parameters.maxDeposit !== undefined ? parseUnits(parameters.maxDeposit, decimals) : null,
    topUpAmount:
      parameters.topUpAmount !== undefined ? parseUnits(parameters.topUpAmount, decimals) : null,
    WebSocket,
  }
}

/**
 * Creates a session manager that handles the full client payment lifecycle:
 * channel open, incremental vouchers, SSE streaming, and channel close.
 *
 * Internally delegates to the `session()` method for all
 * channel state management and credential creation, and to `Fetch.from`
 * for the 402 challenge/retry flow.
 *
 * Each manager is pinned to its first request origin. Use a separate manager per origin.
 * `channelStore` can persist reusable channels between manager instances.
 */
export function sessionManager(parameters: sessionManager.Parameters): SessionManager {
  const clientChainId = parameters.client?.chain?.id
  if (clientChainId !== undefined || parameters.allowedChainIds?.length === 0)
    Client.assertAllowedChainId(parameters.allowedChainIds, clientChainId)
  const allowCustomEscrow = parameters.allowCustomEscrow ?? false
  const config = resolveSessionManagerConfig(parameters)
  // A fetch in HTTPS-only mode keeps that mode.
  const requireHttps =
    (parameters.requireHttps ?? Https.required()) ||
    Fetch.requiresHttps(parameters.fetch ?? globalThis.fetch)
  let sessionOrigin: string | undefined

  function bindOrigin(input: RequestInfo | URL): string {
    const url = new URL(
      isRequest(input) ? input.url : String(input),
      typeof location === 'undefined' ? undefined : location.href,
    )
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
      throw new Error('SessionManager: session payments require an HTTP origin')
    // Every request the manager sends, and every WebSocket it opens, binds its origin here.
    if (requireHttps) Https.assertSecureUrl(url)
    const origin = url.origin
    if (sessionOrigin !== undefined && sessionOrigin !== origin)
      throw new Error('SessionManager: session payment origin mismatch')
    sessionOrigin = origin
    return origin
  }

  // Spending options accept only charges, so a fetch that sets them cannot pay for sessions.
  if (Fetch.spendConfigOf(config.fetch))
    throw new TypeError(
      'SessionManager: the fetch sets spending options (maxPayment, authorize, funders or tokens), which accept only charges. Pass a fetch without them.',
    )
  const inheritedIdentity = Fetch.identityOf(config.fetch)
  const rawFetch = Fetch.unwrapFetch(config.fetch)
  config.fetch = async (input, init) => {
    const origin = bindOrigin(input)
    const response = await rawFetch(input, {
      ...init,
      redirect:
        (init?.redirect ?? (isRequest(input) ? input.redirect : undefined)) === 'manual'
          ? 'manual'
          : 'error',
    })
    if (response.url && new URL(response.url).origin !== origin)
      throw new Error('SessionManager: session response origin mismatch')
    return response
  }
  const guardedFetch = config.fetch
  if (inheritedIdentity) config.fetch = IdentityClient.wrapFetch(guardedFetch, inheritedIdentity)
  const getClient = Client.getResolver({
    chain: tempo_chain,
    getClient: parameters.client ? () => parameters.client! : parameters.getClient,
    rpcUrl: defaults.rpcUrl,
  })
  const getAccount = Account.getResolver({ account: parameters.account })
  const runtime = createSessionManagerRuntime()
  const credentialContext =
    parameters.credentialContext === undefined
      ? undefined
      : mergeSessionCredentialContext(parameters.credentialContext, {})
  const receipts = createSessionReceiptCoordinator({
    getSocketSession: () => runtime.socketSession,
  })

  const backing = parameters.channelStore ?? createChannelStore()
  const ignoredChannelIds = new Set<Hex.Hex>()

  // Tracks one fetch's channel reuse so stale stored entries can be evicted once.
  type ChannelUse = {
    challengesReceived: number
    committed: RuntimeSnapshot | undefined
    created: Map<string, ChannelEntry>
    seenExisting: Set<string>
    previous: RuntimeSnapshot
    resumed: ChannelEntry | undefined
    trackCreates: boolean
  }
  let channelUse: ChannelUse | undefined

  /** Returns the backing entry for `key` only when it is open and not ignored. */
  async function getReusable(key: string): Promise<ChannelEntry | undefined> {
    const entry = await backing.get(key)
    if (entry?.opened && !ignoredChannelIds.has(entry.channelId)) {
      if (entry.origin !== sessionOrigin)
        throw new Error('SessionManager: stored channel origin mismatch')
      return entry
    }
    return undefined
  }

  const persistChannel = (entry: ChannelEntry) => {
    if (entry.origin !== undefined && entry.origin !== sessionOrigin)
      throw new Error('SessionManager: stored channel origin mismatch')
    entry.origin = sessionOrigin
    return persistStoredChannel(backing, entry)
  }

  const store: ChannelStore = {
    async get(key) {
      const entry = await getReusable(key)
      if (entry && channelUse) {
        channelUse.seenExisting.add(key)
        if (!channelUse.committed && !channelUse.created.has(key)) channelUse.resumed ??= entry
      }
      return entry
    },
    async set(entry) {
      const key = entryKey(entry)
      if (entry.opened) ignoredChannelIds.delete(entry.channelId)
      if (channelUse?.trackCreates && !channelUse.seenExisting.has(key))
        channelUse.created.set(key, entry)
      await persistChannel(entry)
    },
    delete: (key) => deleteChannel(backing, key),
  }

  registerFundingStore(store, backing)

  /** Removes a failed channel from candidacy for the rest of this manager's life. */
  async function ignoreChannel(entry: ChannelEntry) {
    const key = entryKey(entry)
    const current = await backing.get(key)
    if (entry.uncertainTopUp || current?.uncertainTopUp)
      throw new Error(
        'Session funding outcome is unknown; reconcile the pending payment before replacing the channel.',
      )
    ignoredChannelIds.add(entry.channelId)
    channelUse?.seenExisting.delete(key)
    if (channelUse?.resumed === entry) channelUse.resumed = undefined
    await Promise.resolve(deleteChannel(backing, key)).catch(() => undefined)
  }

  async function rollbackCreatedChannels() {
    const use = channelUse
    if (!use?.created.size) return
    for (const [key, entry] of use.created) {
      const current = await backing.get(key)
      if (
        entry.uncertainTopUp ||
        (current?.channelId === entry.channelId && current.uncertainTopUp)
      )
        throw new Error(
          'Session funding outcome is unknown; reconcile the pending payment before discarding the channel.',
        )
      ignoredChannelIds.add(entry.channelId)
      await Promise.resolve(deleteChannel(backing, key)).catch(() => undefined)
    }
    use.created.clear()
    await restoreRuntime(use.committed ?? use.previous)
  }

  /** Commits a newly created channel once an authoritative server snapshot references it. */
  function commitReferencedChannel(challenge: Challenge.Challenge): boolean {
    const snapshot = Constants.getMethodDetail<{ channelId?: unknown }>(
      challenge.request.methodDetails,
      Constants.MethodDetailKeys.sessionSnapshot,
    )
    if (typeof snapshot?.channelId !== 'string') return false
    const use = channelUse
    if (!use?.created.size || !runtime.channel) return false
    for (const [key, entry] of use.created) {
      if (
        entry.channelId.toLowerCase() !== snapshot.channelId.toLowerCase() ||
        runtime.channel.channelId.toLowerCase() !== snapshot.channelId.toLowerCase()
      )
        continue
      use.created.delete(key)
      use.committed = captureRuntimeStateSnapshot({
        channel: runtime.channel,
        spent: runtime.spent,
        state: runtime.state,
      })
      return true
    }
    return false
  }

  function dispatch(event: Parameters<typeof dispatchSessionEvent>[1]) {
    return dispatchSessionEvent(runtime, event)
  }

  function activeUnits() {
    const state =
      runtime.state.status === 'active'
        ? runtime.state
        : (channelUse?.committed?.state ?? channelUse?.previous.state)
    return state?.status === 'active' ? state.units : 0
  }

  function commitDurableTopUp(entry: ChannelEntry) {
    const use = channelUse
    const baseline = use?.committed?.channel?.entry ?? use?.resumed
    if (
      !use ||
      baseline?.channelId.toLowerCase() !== entry.channelId.toLowerCase() ||
      (entry.deposit <= baseline.deposit && !entry.uncertainTopUp)
    )
      return
    use.resumed = undefined
    use.committed = captureRuntimeStateSnapshot({
      channel: runtime.channel,
      spent: runtime.spent,
      state: runtime.state,
    })
  }

  const method = sessionPlugin({
    account: parameters.account,
    allowCustomEscrow,
    autoSwap: parameters.autoSwap,
    currencies: parameters.currencies,
    getClient: parameters.client ? () => parameters.client! : parameters.getClient,
    resolveAccount: parameters.resolveAccount,
    escrow: parameters.escrow,
    allowedChainIds: parameters.allowedChainIds,
    decimals: config.decimals,
    maxDeposit: parameters.maxDeposit,
    topUpAmount: parameters.topUpAmount,
    channelStore: store,
    onChannelUpdate(entry) {
      if (entry.channelId !== runtime.channel?.channelId) runtime.spent = 0n
      runtime.channel = entry
      if (runtime.lastChallenge) {
        dispatch({
          type: 'activated',
          challengeId: runtime.lastChallenge.id,
          entry,
          spent: runtime.spent.toString(),
          units: activeUnits(),
        })
      }
      commitDurableTopUp(entry)
    },
  })
  const handleMethodChallenge = MethodChallenge.get(method)
  if (handleMethodChallenge)
    MethodChallenge.register(method, (parameters) =>
      withTopUpLock(() => Promise.resolve(handleMethodChallenge(parameters)), parameters.signal),
    )
  MethodResponse.unregister(method)
  const chargeMethod = chargePlugin({
    allowedChainIds: parameters.allowedChainIds,
    account: parameters.account,
    getClient: parameters.client ? () => parameters.client! : parameters.getClient,
    resolveAccount: parameters.resolveAccount,
  })

  const wrappedFetch = Fetch.from({
    requireHttps,
    trustedTempoProofRealms: parameters.trustedTempoProofRealms,
    fetch: guardedFetch,
    identity: inheritedIdentity,
    methods: [method],
    onChallenge: async (challenge, _helpers) => {
      if (!isTempoSessionChallenge(challenge)) return undefined
      const use = channelUse
      const isRepeatedRetryChallenge =
        use && use.challengesReceived > 0 && challenge.id === runtime.lastChallenge?.id
      const isSameRetryChallenge =
        isRepeatedRetryChallenge &&
        Fetch.retryKey(challenge) === Fetch.retryKey(runtime.lastChallenge!)
      if (use) use.challengesReceived++
      if (isSameRetryChallenge) return undefined
      if (!commitReferencedChannel(challenge)) {
        if (use?.created.size) await rollbackCreatedChannels()
        else if (isRepeatedRetryChallenge) await restoreRuntime(use.committed ?? use.previous)
      }
      runtime.lastChallenge = challenge
      dispatch({ type: 'challengeReceived', challengeId: challenge.id })
      return undefined
    },
  })

  function createSessionCredential(challenge: TempoSessionChallenge, context: SessionContext) {
    const parameters = {
      challenge,
      context: mergeSessionCredentialContext(credentialContext, context),
    }
    if (sessionOrigin) MethodResponse.attachOrigin(parameters, sessionOrigin)
    return method.createCredential(parameters)
  }

  function updateSpentFromReceipt(receipt: SessionReceipt | null | undefined) {
    applySessionReceiptToRuntime({
      maxVoucherCumulative: config.maxVoucherCumulative,
      receipt,
      runtime,
    })
  }

  function activateCurrentChannel(
    units = runtime.state.status === 'active' ? runtime.state.units : 0,
  ) {
    if (!runtime.channel || !runtime.lastChallenge) return
    if (
      runtime.state.status === 'active' ||
      runtime.state.status === 'withdrawable' ||
      runtime.state.status === 'closeRequested'
    )
      return
    dispatch({
      type: 'activated',
      challengeId: runtime.lastChallenge.id,
      entry: runtime.channel,
      spent: runtime.spent.toString(),
      units,
    })
  }

  /** Persists a server snapshot into the channel store and returns the entry. */
  async function storeSnapshotHeader(response: Response): Promise<ChannelEntry | undefined> {
    const header = response.headers.get(Constants.Headers.paymentSessionSnapshot)
    if (!header) return undefined
    const snapshot = deserializeSessionSnapshot(header)
    Client.assertAllowedChainId(parameters.allowedChainIds, snapshot.chainId)
    // The snapshot's escrow verifies its voucher and reports its deposit, so it must pass the
    // same escrow policy as a challenge before any contract read.
    resolveEscrow(
      { request: { methodDetails: { escrow: snapshot.escrow } } },
      parameters.escrow,
      allowCustomEscrow,
    )
    const client = await getClient({ chainId: snapshot.chainId })
    Client.assertChainId(client, snapshot.chainId)
    const defaultAccount = getAccount(client)
    const account =
      (await parameters.resolveAccount?.({
        account: defaultAccount,
        chainId: snapshot.chainId,
        operation: {
          authority: Channel.resolveAuthorizedSigner(snapshot.descriptor),
          kind: 'authorizePaymentChannel',
        },
      })) ?? defaultAccount
    const { entry, spent } = await hydrateSessionSnapshot({ account, client, snapshot })
    assertVoucherWithinLocalLimit(entry.cumulativeAmount)
    await Promise.resolve(store.set(entry)).catch(() => undefined)
    runtime.channel = entry
    runtime.spent = spent
    return entry
  }

  async function bootstrapSession(
    input: RequestInfo | URL,
    init?: RequestInit | undefined,
  ): Promise<ChannelEntry | undefined> {
    if (!parameters.bootstrap) return undefined
    if (runtime.channel?.opened) return undefined

    const requestHeaders = isRequest(input) ? input.headers : undefined
    const { body: _body, method: _method, ...bootstrapInit } = init ?? {}
    const bootstrapInput = isRequest(input) ? input.url : input
    const headInit: RequestInit = {
      ...bootstrapInit,
      method: 'HEAD',
      headers: {
        ...Fetch.normalizeHeaders(requestHeaders),
        ...Fetch.normalizeHeaders(init?.headers),
        [Constants.Headers.acceptPayment]: `${Constants.Methods.tempo}/${Constants.Intents.charge}`,
      },
    }

    try {
      const challengeResponse = await config.fetch(bootstrapInput, headInit)
      if (challengeResponse.status !== 402) return await storeSnapshotHeader(challengeResponse)
      const challenge = Challenge.fromResponseList(challengeResponse).find(isTempoChargeChallenge)
      if (!challenge) return undefined
      if (!isZeroAmountChargeChallenge(challenge)) return undefined
      // The proof authenticates the payer at the challenge realm: sign only for the server it is
      // sent to, and never after a redirect to another origin.
      const target = new URL(
        String(bootstrapInput),
        typeof location !== 'undefined' ? location.href : undefined,
      )
      if (challengeResponse.url && new URL(challengeResponse.url).origin !== target.origin)
        return undefined
      ProofRealm.assert(challenge, target, parameters.trustedTempoProofRealms)
      const credential = await chargeMethod.createCredential({
        challenge: challenge as never,
        context: {},
      })
      const response = await config.fetch(
        bootstrapInput,
        // Runtimes do not strip custom payment headers on cross-origin redirects.
        setCredentialHeader(
          { ...headInit, redirect: 'manual' },
          Challenge.credentialHeader(challenge),
          credential,
        ),
      )
      if (response.ok) return await storeSnapshotHeader(response)
      return undefined
    } catch {
      return undefined
    }
  }

  function getFallbackCloseAmount(challenge: TempoSessionChallenge, channelId: Hex.Hex): bigint {
    const currentSocket = runtime.socketSession
    return computeFallbackCloseAmount({
      challengeId: challenge.id,
      channelId,
      closeReadyReceipt: currentSocket?.closeReadyReceipt,
      cumulativeAmount:
        runtime.channel?.channelId === channelId ? runtime.channel.cumulativeAmount : 0n,
      deliveredChunks: currentSocket?.deliveredChunks,
      socketChallengeId: currentSocket?.challenge.id,
      socketChannelId: currentSocket?.channelId,
      spent: runtime.spent,
      tickCost: currentSocket?.tickCost,
    })
  }

  function validateCloseSnapshot(channel: ChannelEntry, challenge: TempoSessionChallenge) {
    const snapshot = getSessionSnapshot(challenge)
    if (!snapshot) return undefined

    const computedSnapshotId = Channel.computeId({
      ...snapshot.descriptor,
      chainId: snapshot.chainId,
      escrow: snapshot.escrow,
    })
    if (computedSnapshotId.toLowerCase() !== snapshot.channelId.toLowerCase()) {
      throw new Error('close snapshot descriptor does not match its channel ID')
    }
    if (snapshot.channelId.toLowerCase() !== channel.channelId.toLowerCase()) {
      throw new Error('close snapshot channel ID does not match local session')
    }
    if (
      snapshot.chainId !== channel.chainId ||
      snapshot.escrow.toLowerCase() !== channel.escrow.toLowerCase()
    ) {
      throw new Error('close snapshot payment scope does not match local session')
    }

    const acceptedCumulative = BigInt(snapshot.acceptedCumulative)
    const snapshotSpent = BigInt(snapshot.spent)
    if (acceptedCumulative < 0n || snapshotSpent < 0n) {
      throw new Error('close snapshot amounts must not be negative')
    }
    if (snapshotSpent > acceptedCumulative) {
      throw new Error('close snapshot spent exceeds accepted cumulative amount')
    }
    if (acceptedCumulative > channel.cumulativeAmount) {
      throw new Error('close snapshot accepted cumulative exceeds local voucher state')
    }
    return { acceptedCumulative, spent: snapshotSpent }
  }

  function applyCloseSnapshot(target: CloseTarget, challenge: TempoSessionChallenge) {
    const snapshot = validateCloseSnapshot(target.channel, challenge)
    if (!snapshot) return

    const { acceptedCumulative, spent } = snapshot
    if (runtime.spent > acceptedCumulative) {
      throw new Error('close snapshot accepted cumulative is below locally confirmed spend')
    }
    if (spent > runtime.spent) runtime.spent = spent
    return snapshot
  }

  function getValidatedFallbackCloseAmount(
    target: CloseTarget,
    challenge: TempoSessionChallenge = target.challenge,
    applySnapshot = false,
  ) {
    const snapshot = applySnapshot
      ? applyCloseSnapshot(target, challenge)
      : validateCloseSnapshot(target.channel, challenge)
    const closeAmount =
      snapshot?.acceptedCumulative ?? getFallbackCloseAmount(challenge, target.channelId)
    if (closeAmount > target.channel.cumulativeAmount) {
      throw new Error('fallback close amount exceeds local voucher state')
    }
    assertVoucherWithinLocalLimit(closeAmount)
    return closeAmount.toString()
  }

  function assertVoucherWithinLocalLimit(cumulativeAmount: bigint) {
    assertVoucherWithinLocalAuthorization({
      cumulativeAmount,
      maxVoucherCumulative: config.maxVoucherCumulative,
    })
  }

  let pendingTopUp: Promise<unknown> | undefined
  let uncertainFunding: Error | undefined

  // Keep funding decisions and their deposit updates atomic within this manager.
  // Waiters share failures instead of immediately retrying an uncertain payment.
  async function withTopUpLock<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (uncertainFunding) throw uncertainFunding
    for (;;) {
      const pending = pendingTopUp
      if (!pending) break
      if (!signal) await pending
      else {
        signal.throwIfAborted()
        let abort!: () => void
        try {
          await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
              abort = () => reject(signal.reason)
              signal.addEventListener('abort', abort, { once: true })
            }),
          ])
        } finally {
          signal.removeEventListener('abort', abort)
        }
      }
    }
    signal?.throwIfAborted()
    if (uncertainFunding) throw uncertainFunding
    const pending = operation()
    pendingTopUp = pending
    try {
      return await pending
    } catch (error) {
      if (error instanceof UncertainFundingError)
        uncertainFunding = new Error(
          'Session funding outcome is unknown; reconcile the pending payment before creating a new session manager.',
        )
      throw error
    } finally {
      if (pendingTopUp === pending) pendingTopUp = undefined
    }
  }

  async function postTopUpAndApply(parameters: {
    additionalDeposit: bigint
    challenge: TempoSessionChallenge
    channelId: Hex.Hex
    input: RequestInfo | URL
    headers?: HeadersInit | undefined
    knownDeposit?: bigint | undefined
    signal?: AbortSignal | undefined
  }) {
    if (!runtime.channel) throw new Error('Cannot top up session: no active channel')
    return withFundingLock(backing, entryKey(runtime.channel), async () => {
      const { knownDeposit, ...topUp } = parameters
      const stored = runtime.channel ? await store.get(entryKey(runtime.channel)) : undefined
      if (stored?.channelId === parameters.channelId && stored.uncertainTopUp)
        throw new Error(
          'Session funding outcome is unknown; reconcile the pending payment before another top-up.',
        )
      const receipt = await postTopUp({
        ...topUp,
        channel: runtime.channel,
        createSessionCredential,
        fetch: config.fetch,
        onUncertainFunding: async (channel) => {
          const current = await store.get(entryKey(channel))
          const unresolved = {
            ...(current?.channelId === channel.channelId ? current : channel),
            uncertainTopUp: true,
          }
          if (runtime.channel?.channelId === channel.channelId) runtime.channel = unresolved
          await store.set(unresolved)
          commitDurableTopUp(unresolved)
        },
      })
      updateSpentFromReceipt(receipt)
      let baseline = runtime.channel
      const applied = applyTopUpResult({
        additionalDeposit: parameters.additionalDeposit,
        channel: runtime.channel,
        channelId: parameters.channelId,
        challengeId: runtime.lastChallenge?.id,
        currentState: runtime.state,
        knownDeposit,
        receipt,
        spent: runtime.spent,
      })
      if (applied?.channel && runtime.lastChallenge) {
        let entry = applied.channel
        for (;;) {
          await store.set(entry)
          const current = runtime.channel
          if (current === baseline) break
          // A completed deposit must not restore a replaced session. For the same
          // channel retain newer vouchers while recording the confirmed funding.
          if (!current) return receipt
          const funded = applied.channel
          entry =
            current.channelId !== funded.channelId
              ? current
              : {
                  ...current,
                  deposit: current.deposit > funded.deposit ? current.deposit : funded.deposit,
                  cumulativeAmount:
                    current.cumulativeAmount > funded.cumulativeAmount
                      ? current.cumulativeAmount
                      : funded.cumulativeAmount,
                }
          baseline = current
        }
        if (entry.channelId !== applied.channel.channelId) return receipt
        runtime.channel = entry
        dispatch({
          type: 'activated',
          challengeId: runtime.lastChallenge.id,
          entry,
          spent: runtime.spent.toString(),
          units: activeUnits(),
        })
        commitDurableTopUp(entry)
      }
      return receipt
    })
  }

  async function topUpIfNeeded(parameters: TopUpRequirement) {
    return withTopUpLock(async () => {
      parameters.signal?.throwIfAborted()
      const channel =
        runtime.channel?.channelId === parameters.channelId ? runtime.channel : undefined
      if (!channel) return
      // The reported deposit is the server's view; a higher one is confirmed on chain first, and
      // only when the local deposit cannot fund the required voucher.
      const deposit = await resolveConfirmedDeposit({
        channel,
        client: await getClient({ chainId: channel.chainId }),
        reported: parameters.deposit,
        required: parameters.requiredCumulative,
      })
      const additionalDeposit = resolveAutomaticTopUp({
        deposit,
        maxDeposit: config.maxVoucherCumulative,
        requiredCumulative: parameters.requiredCumulative,
        suggestedDeposit:
          parameters.challenge.request.suggestedDeposit === undefined
            ? undefined
            : BigInt(parameters.challenge.request.suggestedDeposit),
        topUpAmount: config.topUpAmount,
      })
      if (additionalDeposit === 0n) return
      await postTopUpAndApply({
        challenge: parameters.challenge,
        input: parameters.input,
        channelId: parameters.channelId,
        additionalDeposit,
        knownDeposit: deposit,
        signal: parameters.signal,
      })
    }, parameters.signal)
  }

  async function restoreCumulative(channelId: Hex.Hex, cumulativeAmount: bigint) {
    const restored = restoreCumulativeAuthorization({
      channel: runtime.channel,
      channelId,
      challengeId: runtime.lastChallenge?.id,
      cumulativeAmount,
      spent: runtime.spent,
      state: runtime.state,
    })
    if (restored && runtime.channel) {
      dispatch({
        type: 'activated',
        challengeId: restored.challengeId,
        entry: runtime.channel,
        spent: restored.spent,
        units: restored.units,
      })
      await persistChannel(runtime.channel)
    }
  }

  async function restoreRuntime(snapshot: RuntimeSnapshot) {
    const restored = restoreRuntimeStateSnapshot(snapshot, runtime.channel)
    runtime.channel = restored.channel
    runtime.spent = restored.spent
    runtime.state = restored.state
    if (runtime.channel?.opened) await persistChannel(runtime.channel)
  }

  function toPaymentResponse(response: Response, acceptReceipt = true): PaymentResponse {
    const receiptHeader = response.headers.get(Constants.Headers.paymentReceipt)
    const receipt = receiptHeader ? deserializeSessionReceipt(receiptHeader) : null
    if (acceptReceipt) updateSpentFromReceipt(receipt)
    return Object.assign(response, {
      receipt,
      challenge: runtime.lastChallenge,
      channelId: runtime.channel?.channelId ?? null,
      cumulative: runtime.channel?.cumulativeAmount ?? 0n,
    })
  }

  async function doFetch(input: RequestInfo | URL, init?: RequestInit): Promise<PaymentResponse> {
    // Opted-out requests must not bootstrap, restore, top up, or retry a session.
    if (
      (init as (RequestInit & { [Fetch.skipPayment]?: boolean }) | undefined)?.[Fetch.skipPayment]
    )
      return toPaymentResponse(await config.fetch(input, Fetch.withoutPayment(init)), false)
    // The manager drives one shared `runtime` state machine, so requests are
    // single-flight. Reject overlap loudly instead of letting concurrent calls
    // corrupt each other's runtime and channel tracking.
    if (channelUse)
      throw new Error(
        'SessionManager: a request is already in flight; concurrent requests on one manager are not supported',
      )
    bindOrigin(input)
    runtime.lastUrl = input
    runtime.lastHeaders = init?.headers

    const previous = captureRuntimeStateSnapshot({
      channel: runtime.channel,
      spent: runtime.spent,
      state: runtime.state,
    })
    const use: ChannelUse = {
      challengesReceived: 0,
      committed: undefined,
      created: new Map(),
      previous,
      seenExisting: new Set(),
      resumed: undefined,
      trackCreates: false,
    }
    channelUse = use

    try {
      await bootstrapSession(input, init)
      use.trackCreates = true

      const liveHint = runtime.channel?.opened ? runtime.channel.channelId : undefined
      let effectiveInit = requestInitWithSessionHint(input, init, liveHint)
      if (credentialContext)
        effectiveInit = { ...effectiveInit, context: credentialContext } as RequestInit
      // Stored channels may be stale, so retry once after evicting the resumed entry.
      let canRetryResumed = !previous.channel?.opened

      async function retryWithoutResumed(): Promise<boolean> {
        const resumed = use.resumed
        if (!canRetryResumed || !resumed) return false
        canRetryResumed = false
        await ignoreChannel(resumed)
        effectiveInit = requestInitWithSessionHint(input, init, undefined)
        return true
      }

      for (;;) {
        let response: Response
        try {
          response = await wrappedFetch(input, effectiveInit)
        } catch (error) {
          if (use.created.size) await rollbackCreatedChannels()
          else await restoreRuntime(use.committed ?? previous)
          if (await retryWithoutResumed()) continue
          throw error
        }

        let paymentResponse = toPaymentResponse(response)
        let attemptedHttpManagement = false
        if (paymentResponse.status === 402) {
          const retry = await retryHttpPaymentRequired({
            assertVoucherWithinLocalLimit,
            input,
            init: effectiveInit,
            response: paymentResponse,
            createSessionCredential,
            fetch: config.fetch,
            getChannel: () => runtime.channel,
            restoreCumulative,
            setChallenge(challenge) {
              runtime.lastChallenge = challenge
            },
            topUpIfNeeded,
          })
          if (retry) {
            attemptedHttpManagement = true
            paymentResponse = toPaymentResponse(retry)
          }
        }
        if (!attemptedHttpManagement && !paymentResponse.ok && !paymentResponse.receipt) {
          if (use.created.size) await rollbackCreatedChannels()
          else await restoreRuntime(use.committed ?? previous)
          if (await retryWithoutResumed()) continue
          return paymentResponse
        }
        return paymentResponse
      }
    } finally {
      channelUse = undefined
    }
  }

  async function closeHttpSessionAndApply(
    target: CloseTarget,
  ): Promise<SessionReceipt | undefined> {
    const receipt = await closeHttpSession({
      createSessionCredential,
      fetch: config.fetch,
      getMinimumSpent: () => runtime.spent,
      headers: runtime.lastHeaders,
      lastUrl: runtime.lastUrl,
      resolveSignedCloseAmount: (challenge) =>
        getValidatedFallbackCloseAmount(target, challenge, true),
      signedCloseAmount: getValidatedFallbackCloseAmount(target),
      setChallenge(challenge) {
        runtime.lastChallenge = challenge
      },
      target,
    })
    if (receipt) {
      activateCurrentChannel()
      dispatch({ type: 'closeStarted' })
      dispatch({ type: 'closed', receipt })
    }

    return receipt
  }

  const sseDriver = {
    createSessionCredential,
    doFetch,
    fetch: config.fetch,
    getChannel: () => runtime.channel,
    getChallenge: () => runtime.lastChallenge,
    assertVoucherWithinLocalLimit,
    acceptReceipt(receipt: SessionReceipt) {
      updateSpentFromReceipt(receipt)
    },
    topUpIfNeeded,
  }

  const self: SessionManager = {
    get channelId() {
      return runtime.channel?.channelId
    },
    get cumulative() {
      return runtime.channel?.cumulativeAmount ?? 0n
    },
    get opened() {
      return runtime.channel?.opened ?? false
    },
    get state() {
      return runtime.state
    },

    fetch: doFetch,

    async topUp(amount) {
      const intended = resolveManualTopUp({
        amount,
        assertVoucherWithinLocalLimit,
        channel: runtime.channel,
        decimals: config.decimals,
        lastChallenge: runtime.lastChallenge,
        lastUrl: runtime.lastUrl,
      })
      return withTopUpLock(async () => {
        if (
          runtime.channel?.channelId !== intended.channelId ||
          runtime.lastChallenge !== intended.challenge ||
          runtime.lastUrl !== intended.input
        )
          throw new Error('Session changed while waiting to top up')
        const target = resolveManualTopUp({
          amount,
          assertVoucherWithinLocalLimit,
          channel: runtime.channel,
          decimals: config.decimals,
          lastChallenge: intended.challenge,
          lastUrl: intended.input,
        })
        return postTopUpAndApply({
          additionalDeposit: target.additionalDeposit,
          challenge: target.challenge,
          channelId: target.channelId,
          headers: runtime.lastHeaders,
          input: target.input,
        })
      })
    },

    async sse(input, init) {
      if (
        (init as (RequestInit & { [Fetch.skipPayment]?: boolean }) | undefined)?.[Fetch.skipPayment]
      )
        throw new Error('SessionManager.sse requires payment; use fetch for unpaid streams.')
      return openSseSession(input, init, sseDriver)
    },

    async ws(input, init) {
      if (!config.WebSocket) {
        throw new Error(
          'No WebSocket implementation available. Pass `webSocket` to sessionManager() in this runtime.',
        )
      }
      const probeUrl = webSocketProbeUrl(input)
      bindOrigin(probeUrl)
      const signalInit = init?.signal ? { signal: init.signal } : undefined
      await bootstrapSession(probeUrl, signalInit)
      // Cold starts resume from `channelStore` after the probe's 402.
      const liveHint = runtime.channel?.opened ? runtime.channel.channelId : undefined

      const prepared = await prepareWebSocketSession({
        // The first session challenge this client can pay, such as one in an allowed currency.
        acceptChallenge: (challenge) => method.canHandleChallenge?.({ challenge }) ?? true,
        async createSessionCredential(challenge, context) {
          runtime.lastChallenge = challenge
          await MethodChallenge.handle(method, {
            challenge,
            context,
            fetch: config.fetch,
            input: probeUrl,
            signal: init?.signal,
          })
          return createSessionCredential(challenge, context)
        },
        fetch: config.fetch,
        input,
        onProbeUrl(httpUrl) {
          runtime.lastUrl = httpUrl.toString()
        },
        probeInit: requestInitWithSessionHint(probeUrl, signalInit, liveHint),
        signal: init?.signal,
      })
      const { challenge, credential, httpUrl, wsUrl } = prepared
      runtime.lastChallenge = challenge

      return openWebSocketSession({
        challenge,
        credential,
        httpUrl,
        WebSocket: config.WebSocket,
        wsUrl,
        options: init,
        createSessionCredential,
        getChannel: () => runtime.channel,
        setSocketSession(session) {
          runtime.socketSession = session
        },
        async refreshChallenge() {
          const refreshed = await probeWebSocketSession({
            // The open socket's channel keeps its currency.
            acceptChallenge: runtime.channel?.descriptor
              ? inCurrency(runtime.channel.descriptor.token)
              : (challenge) => method.canHandleChallenge?.({ challenge }) ?? true,
            fetch: config.fetch,
            input: httpUrl,
            probeInit: requestInitWithSessionHint(
              httpUrl,
              signalInit,
              runtime.channel?.opened ? runtime.channel.channelId : undefined,
            ),
            signal: init?.signal,
          })
          runtime.lastChallenge = refreshed.challenge
          return refreshed.challenge
        },
        assertVoucherWithinLocalLimit,
        acceptReceipt: updateSpentFromReceipt,
        rejectCloseReady: receipts.rejectCloseReady,
        rejectReceipt: receipts.rejectReceipt,
        settleCloseReady: receipts.settleCloseReady,
        settleReceipt: receipts.settleReceipt,
        topUpIfNeeded,
        waitForReceipt: receipts.waitForReceipt,
      })
    },

    async close() {
      const currentSocket = runtime.socketSession
      const target = resolveCloseTarget({
        channel: runtime.channel,
        currentSocket,
        lastChallenge: runtime.lastChallenge,
      })
      if (!target) return undefined

      const activeSocket = currentSocket?.socket
      if (currentSocket && activeSocket?.readyState === WebSocketReadyState.OPEN) {
        const receipt = await closeSocketSession({
          activeSocket,
          createSessionCredential,
          currentSocket,
          spent: runtime.spent,
          target,
          waitForCloseReady: receipts.waitForCloseReady,
          waitForReceipt: receipts.waitForReceipt,
        })
        activateCurrentChannel()
        dispatch({ type: 'closeStarted' })
        dispatch({ type: 'closed', receipt })
        return receipt
      }

      return closeHttpSessionAndApply(target)
    },
  }

  registerSessionManagerInternals(self, {
    consumeSseResponse(input, response, options) {
      const origin = bindOrigin(input)
      if (response.url && new URL(response.url).origin !== origin)
        throw new Error('SessionManager: session response origin mismatch')
      return consumeSseSessionResponse(input, response, options, sseDriver)
    },
    rehydrate({ channel, challenge, input, spent }) {
      const origin = bindOrigin(input)
      if (channel.origin !== origin)
        throw new Error('SessionManager: stored channel origin mismatch')
      if (!channel.opened) throw new Error('Cannot restore a closed session channel.')
      if (!isTempoSessionChallenge(challenge)) {
        throw new Error('Cannot restore session: challenge is not tempo/session.')
      }
      if (spent < 0n) throw new Error('Cannot restore session: spent must not be negative.')
      if (spent > channel.cumulativeAmount) {
        throw new Error('Cannot restore session: spent exceeds local voucher state.')
      }
      assertVoucherWithinLocalLimit(channel.cumulativeAmount)
      const snapshot = validateCloseSnapshot(channel, challenge)
      const restoredSpent = snapshot && snapshot.spent > spent ? snapshot.spent : spent

      runtime.lastUrl = input
      runtime.lastChallenge = challenge
      runtime.channel = channel
      runtime.spent = restoredSpent
      dispatch({ type: 'challengeReceived', challengeId: challenge.id })
      dispatch({
        type: 'activated',
        challengeId: challenge.id,
        entry: channel,
        spent: restoredSpent.toString(),
        units: 0,
      })
    },
  })

  return self
}

/** Type helpers for `sessionManager()`. */
export namespace sessionManager {
  export const serializeSnapshot = serializeSessionSnapshot
  export const deserializeSnapshot = deserializeSessionSnapshot

  export type Parameters = Account.getResolver.Parameters &
    Client.getResolver.Parameters & {
      /** Accept a noncanonical escrow contract advertised by the server. @default false */
      allowCustomEscrow?: boolean | undefined
      /** Automatically acquire the session currency from fallback stablecoins before open/top-up. */
      autoSwap?: sessionPlugin.Parameters['autoSwap']
      /**
       * Allowlist of currencies this client opens sessions in: TIP-20 addresses, compared
       * case-insensitively, or `viem/tokens` tokens. Offers in other currencies are skipped, over
       * HTTP and when opening a WebSocket, so the client opens its channel in the server's first
       * offer in an allowed currency rather than its first offer. Tokens must have `decimals`
       * decimals, which `maxDeposit` and `topUpAmount` are parsed with. @default every currency
       */
      currencies?: sessionPlugin.Parameters['currencies']
      /** Enables same-route HEAD bootstrap from a server session snapshot before opening a new channel. */
      bootstrap?: boolean | undefined
      /**
       * Throws instead of sending a Credential, or opening a WebSocket, to a plain `http:` or `ws:` URL.
       * Loopback hosts (`localhost`, `127.0.0.0/8`, `::1`) stay allowed.
       * @default true when the `MPP_REQUIRE_HTTPS` environment variable is `1` or `true`, else false
       */
      requireHttps?: boolean | undefined
      /**
       * Server origins allowed to request bootstrap proofs or session payments for a realm other than their hostname,
       * mapped to that realm, such as `{ 'https://api.example.com': 'MPP Payment' }`.
       */
      trustedTempoProofRealms?: ProofRealm.TrustedRealms | undefined
      /** Viem client instance. Shorthand for `getClient: () => client`. */
      client?: import('viem').Client | undefined
      /** Token decimals used to convert `maxDeposit` to raw units. Defaults to `6`. */
      decimals?: number | undefined
      /** Exact TIP20EscrowChannel address pin. Takes precedence over `allowCustomEscrow`. */
      escrow?: Address | undefined
      /**
       * Chains permitted for sessions, bootstrap proofs, and snapshots. Omitted allows any
       * chain; empty rejects all. A single entry supplies an omitted challenge chain;
       * otherwise the challenge or resolved client must select an allowed chain.
       */
      allowedChainIds?: readonly number[] | undefined
      /** Fetch implementation used for HTTP probes, management posts, and paid retries. */
      fetch?: typeof globalThis.fetch | undefined
      /** Base context supplied to every session credential created by the manager. */
      credentialContext?: unknown
      /** Maximum deposit in human-readable units (e.g. `'10'` for 10 tokens). Converted to raw units via `decimals`. */
      maxDeposit?: string | undefined
      /**
       * Preferred automatic top-up size in human-readable units. When omitted,
       * a bounded server `suggestedDeposit` is preferred, then the exact shortfall.
       */
      topUpAmount?: string | undefined
      /** Selects the account that signs session credentials. */
      resolveAccount?: sessionPlugin.ResolveAccount | undefined
      /** Store for reusable session channels. Defaults to in-memory. */
      channelStore?: ChannelStore | undefined
      /** Optional websocket constructor for runtimes without a global WebSocket. */
      webSocket?: WebSocketConstructor | undefined
    }
}
