import { type Address, type Hex, parseUnits } from 'viem'
import { tempo as tempo_chain } from 'viem/chains'

import * as MethodChallenge from '../../../client/internal/MethodChallenge.js'
import * as MethodResponse from '../../../client/internal/MethodResponse.js'
import * as Constants from '../../../Constants.js'
import * as Credential from '../../../Credential.js'
import * as Currency from '../../../Currency.js'
import * as Errors from '../../../Errors.js'
import * as AcceptPayment from '../../../internal/AcceptPayment.js'
import type { MaybePromise } from '../../../internal/types.js'
import * as Method from '../../../Method.js'
import * as Account from '../../../viem/Account.js'
import * as Client from '../../../viem/Client.js'
import type {
  ResolveAccount as ResolveAccount_,
  ResolveAccountInfo as ResolveAccountInfo_,
} from '../../client/ResolveAccount.js'
import * as AutoSwap from '../../internal/auto-swap.js'
import * as defaults from '../../internal/defaults.js'
import * as Methods from '../../Methods.js'
import * as Channel from '../precompile/Channel.js'
import {
  deserializeSessionReceipt,
  isEventStream,
  readSessionChallengeAmount,
  requireSessionCredentialContext,
} from '../precompile/Protocol.js'
import { serializeCredential, type ChannelEntry } from './ChannelOps.js'
import {
  createChannelStore,
  deleteChannel,
  entryKey,
  persistChannel,
  withFundingLock,
  type ChannelStore,
} from './ChannelStore.js'
import {
  canSignDescriptor,
  executeCredentialPlan,
  hasSessionAction,
  planCredential,
  resolveChallengeContext,
  resolveConfirmedDeposit,
  resolveRecoverContext,
  sessionContextSchema,
  type ChallengeContext,
  type SessionContext as CredentialContext,
} from './CredentialState.js'
import { assertWithinMaxDeposit, resolveAutomaticTopUp } from './Runtime.js'
import {
  getSessionSnapshot,
  handleSseNeedVoucher,
  isTip1034SessionChallenge,
  postTopUp,
  wrapSseResponse,
  type SsePaymentDriver,
  type TempoSessionChallenge,
} from './Transports.js'

export { sessionContextSchema, type SessionContext } from './CredentialState.js'

/** Tail promise for each payment scope, used to serialize automatic opens per store. */
const channelTails = new WeakMap<ChannelStore, Map<string, Promise<void>>>()

/** Serializes automatic opens for one payment scope across methods sharing a store. */
async function lockChannel(store: ChannelStore, key: string) {
  const tails = channelTails.get(store) ?? new Map<string, Promise<void>>()
  channelTails.set(store, tails)
  const previous = tails.get(key)
  let unlock!: () => void
  const current = new Promise<void>((resolve) => {
    unlock = resolve
  })
  tails.set(key, current)
  await previous
  return () => {
    unlock()
    if (tails.get(key) === current) tails.delete(key)
  }
}

function matchesOpen(
  opened: ChannelEntry,
  acknowledgement: { acceptedCumulative: string; channelId: string } | null | undefined,
): boolean {
  try {
    return (
      acknowledgement?.channelId.toLowerCase() === opened.channelId.toLowerCase() &&
      BigInt(acknowledgement.acceptedCumulative) === opened.cumulativeAmount
    )
  } catch {
    return false
  }
}

/**
 * Returns whether the server acknowledged an open.
 *
 * Receipts must match the originating challenge, channel, and cumulative amount.
 * Replacement challenges may acknowledge the same channel and amount through a
 * session snapshot. Malformed acknowledgements are ignored.
 */
function acknowledgesOpen(
  outcome: MethodResponse.AttemptOutcome,
  challenge: TempoSessionChallenge,
  opened: ChannelEntry,
): boolean {
  try {
    const receiptHeader = outcome.response?.headers.get(Constants.Headers.paymentReceipt)
    if (receiptHeader) {
      const receipt = deserializeSessionReceipt(receiptHeader)
      if (receipt.challengeId === challenge.id && matchesOpen(opened, receipt)) return true
    }
  } catch {}
  return (
    outcome.challenges?.some((candidate) => {
      if (!isTip1034SessionChallenge(candidate)) return false
      return matchesOpen(opened, getSessionSnapshot(candidate))
    }) ?? false
  )
}

type SpendingPolicy = {
  /** The single allowed chain, which a challenge without a chain ID is signed on. */
  chainId: number | undefined
  currencies: readonly Currency.Currency[] | undefined
  decimals: number | undefined
  expectedRecipients: ReadonlySet<string> | undefined
  maxAmount: string | undefined
  maxAtomicAmount: bigint | undefined
}

type SpendingRequest = {
  amount: string
  currency: string
  methodDetails?: { chainId?: number | undefined } | undefined
  recipient?: string | undefined
}

/** Validates and parses the client's session spending options once, at construction. */
function resolveSpendingPolicy(parameters: session.Parameters): SpendingPolicy {
  const { allowedChainIds, currencies, decimals, expectedRecipients, maxAmount, maxAtomicAmount } =
    parameters
  // Caps are denominated in the challenge currency, so they require a currency pin.
  if ((maxAmount !== undefined || maxAtomicAmount !== undefined) && currencies === undefined)
    throw new Error('Tempo session maxAmount and maxAtomicAmount require currencies.')
  // Fail at construction for any accepted currency whose decimals cannot parse `maxAmount`.
  for (const currency of currencies ?? [])
    parseMaxAmount(maxAmount, typeof currency === 'string' ? decimals : currency.decimals)
  return {
    chainId: allowedChainIds?.length === 1 ? allowedChainIds[0] : undefined,
    currencies,
    decimals,
    expectedRecipients: expectedRecipients
      ? new Set(expectedRecipients.map((recipient) => recipient.toLowerCase()))
      : undefined,
    maxAmount,
    maxAtomicAmount: maxAtomicAmount === undefined ? undefined : BigInt(maxAtomicAmount),
  }
}

/** Parses a display-unit cap, rejecting values that `parseUnits` would round. */
function parseMaxAmount(maxAmount: string | undefined, decimals: number | undefined) {
  if (maxAmount === undefined) return undefined
  if (decimals === undefined) throw new Error('Tempo session maxAmount requires currency decimals.')
  const fraction = maxAmount.split('.')[1]?.replace(/0+$/, '') ?? ''
  if (fraction.length > decimals)
    throw new Error(
      `Tempo session maxAmount ${maxAmount} has more fractional digits than ${decimals} decimals allow.`,
    )
  return parseUnits(maxAmount, decimals)
}

/**
 * Rejects a session challenge whose currency, recipient or per-unit amount violates the client
 * policy. Runs during challenge selection, in the automatic top-up hook, and before any signing work.
 */
function assertSpendingPolicy(
  policy: SpendingPolicy,
  request: SpendingRequest,
  /** Chain the client signs on, once resolved, for a challenge that names none. */
  signingChainId?: number | undefined,
) {
  // Tokens match on the chain the client signs on: the challenge's, else the pinned or resolved
  // one. Only selection, before a client is resolved, may match a token on any chain it lists,
  // and `createCredential` checks the currency again on the resolved chain before signing.
  const currency = policy.currencies
    ? Currency.find(policy.currencies, request.currency, {
        chainId: readChainId(request) ?? signingChainId ?? policy.chainId,
        decimals: policy.decimals,
      })
    : undefined
  if (policy.currencies && !currency)
    throw new Error(`Tempo session currency is not allowed: ${request.currency}.`)
  // The recipient is the channel payee, so it must be one the client expects, as for charge.
  if (
    policy.expectedRecipients &&
    (!request.recipient || !policy.expectedRecipients.has(request.recipient.toLowerCase()))
  )
    throw new Error(`Unexpected session recipient: ${request.recipient}`)
  const amount = BigInt(request.amount)
  if (policy.maxAtomicAmount !== undefined && amount > policy.maxAtomicAmount)
    throw new Error('Tempo session amount exceeds maxAtomicAmount.')
  if (
    policy.maxAmount !== undefined &&
    amount > parseMaxAmount(policy.maxAmount, currency?.decimals)!
  )
    throw new Error('Tempo session amount exceeds maxAmount.')
}

/** The challenge's chain ID, or `undefined` when it names none or a non-numeric one, as signing reads it. */
function readChainId(request: SpendingRequest): number | undefined {
  const chainId = request.methodDetails?.chainId
  return typeof chainId === 'number' ? chainId : undefined
}

/** Returns whether a session challenge satisfies the client policy. */
function satisfiesSpendingPolicy(policy: SpendingPolicy, request: SpendingRequest) {
  try {
    assertSpendingPolicy(policy, request)
    return true
  } catch {
    return false
  }
}

/** Returns whether a caller-supplied credential context asks to close a channel. */
function isExplicitClose(context: unknown) {
  return (
    typeof context === 'object' &&
    context !== null &&
    (context as { action?: unknown }).action === 'close'
  )
}

/**
 * Creates the low-level TIP-1034 session payment method for use with `Mppx.create()`.
 *
 * Supports auto mode (server hints drive open/top-up sizing, with optional
 * `maxDeposit` as a local cap) and manual mode (`context.action` with a
 * channel descriptor).
 */
export function session(parameters: session.Parameters = {}) {
  const {
    account,
    allowCustomEscrow = false,
    autoSwap: autoSwapParameter,
    channelStore,
    decimals: decimalsParameter,
    escrow: escrowOverride,
    allowedChainIds,
    getClient: getClientParameter,
    maxDeposit: maxDepositParameter,
    topUpAmount: topUpAmountParameter,
    onChannelOpening,
    onChannelUpdate,
    resolveAccount,
  } = parameters
  const policy = resolveSpendingPolicy(parameters)
  const getClient = Client.getResolver({
    chain: tempo_chain,
    getClient: getClientParameter,
    rpcUrl: defaults.rpcUrl,
  })
  const getAccount = Account.getResolver({ account })
  /**
   * Parses human-readable amounts in the decimals of the currency a challenge matched: a token's
   * own, else the configured `decimals`, else 6. A token on another chain never sets the scale.
   */
  const resolveAmounts = (request: SpendingRequest, chainId?: number | undefined) => {
    const matched = policy.currencies
      ? Currency.find(policy.currencies, request.currency, {
          chainId: request.methodDetails?.chainId ?? chainId ?? policy.chainId,
          decimals: decimalsParameter,
        })
      : undefined
    const decimals = matched?.decimals ?? decimalsParameter ?? defaults.decimals
    return {
      decimals,
      maxDeposit:
        maxDepositParameter !== undefined ? parseUnits(maxDepositParameter, decimals) : undefined,
      topUpAmount:
        topUpAmountParameter !== undefined ? parseUnits(topUpAmountParameter, decimals) : undefined,
    }
  }
  // Reject malformed amounts at construction rather than at the first challenge.
  if (maxDepositParameter !== undefined) parseUnits(maxDepositParameter, defaults.decimals)
  if (topUpAmountParameter !== undefined) parseUnits(topUpAmountParameter, defaults.decimals)
  const configuredOrigin = parameters.origin === undefined ? undefined : new URL(parameters.origin)
  if (configuredOrigin && !['http:', 'https:'].includes(configuredOrigin.protocol))
    throw new Error('Session origins require HTTP or HTTPS')
  const store = channelStore ?? createChannelStore()
  const sink = { store, notifyUpdate: (entry: ChannelEntry) => onChannelUpdate?.(entry) }

  const resolveCredentialAccount = async (
    resolved: ChallengeContext,
    context: CredentialContext | undefined,
    entry: ChannelEntry | undefined,
  ) => {
    const defaultAccount = getAccount(resolved.client, context)
    const descriptor = context?.action
      ? context.descriptor
      : (entry?.descriptor ??
        resolveRecoverContext({ context, snapshot: resolved.snapshot })?.descriptor)
    return (
      (await resolveAccount?.({
        account: defaultAccount,
        chainId: resolved.chainId,
        operation: {
          kind: 'authorizePaymentChannel',
          ...(descriptor ? { authority: Channel.resolveAuthorizedSigner(descriptor) } : {}),
        },
      })) ?? defaultAccount
    )
  }

  const resolveCredentialPlan = async (
    resolved: ChallengeContext,
    context: CredentialContext | undefined,
    entry: ChannelEntry | undefined,
  ) => {
    const { decimals, maxDeposit } = resolveAmounts(
      resolved.challenge.request as SpendingRequest,
      resolved.chainId,
    )
    return planCredential({
      account: await resolveCredentialAccount(resolved, context, entry),
      entry,
      context,
      decimals,
      maxDeposit,
      resolved,
    })
  }

  const method = Method.toClient(Methods.session, {
    // Skip offers that violate client policy so an acceptable offer can be chosen. An explicit
    // close, when the caller supplies it before selection, stays available for any offer. Flows
    // that learn the context only after selection defer the policy to createCredential.
    canHandleChallenge: ({ challenge, context }) =>
      isTip1034SessionChallenge(challenge) &&
      (isExplicitClose(context) ||
        context === AcceptPayment.deferredContext ||
        satisfiesSpendingPolicy(policy, challenge.request)),
    context: sessionContextSchema,
    async createCredential(parameters) {
      const { challenge, context } = parameters
      // Closing settles what the channel already spent, so it stays available for any offer.
      if (context?.action !== 'close') assertSpendingPolicy(policy, challenge.request)
      const resolved = await resolveChallengeContext({
        allowCustomEscrow,
        challenge,
        escrowOverride,
        allowedChainIds,
        getClient,
      })
      // A challenge without a numeric chain ID was checked without one: check its currency on the
      // chain the client signs on.
      if (context?.action !== 'close' && readChainId(challenge.request) === undefined)
        assertSpendingPolicy(policy, challenge.request, resolved.chainId)
      const attempt = MethodResponse.getAttempt(parameters)
      const origin = MethodResponse.getOrigin(parameters) ?? configuredOrigin?.origin
      if (
        origin !== undefined &&
        (origin === 'null' || !['http:', 'https:'].includes(new URL(origin).protocol))
      )
        throw new Error('Session payments require an HTTP or HTTPS origin')
      if (configuredOrigin && origin !== configuredOrigin.origin)
        throw new Error('Session channel origin mismatch')
      const scopedSink = { ...sink, origin }
      let release = () => {}
      try {
        const automatic = !hasSessionAction(context) && context?.descriptor === undefined
        if (automatic) {
          release = await lockChannel(store, resolved.key)
          if (attempt && (await store.get(resolved.key))?.opened) await attempt.prepare()
        }
        let entry = await store.get(resolved.key)
        if (entry && entry.origin !== origin) throw new Error('Session channel origin mismatch')
        if (origin && !entry && resolved.snapshot && !context?.descriptor && !configuredOrigin)
          throw new Error(
            'Session snapshot recovery requires an explicitly configured origin or descriptor',
          )
        let plan = await resolveCredentialPlan(resolved, context, entry)
        if (!automatic && attempt && plan.type === 'open') {
          release = await lockChannel(store, resolved.key)
          const nextEntry = await store.get(resolved.key)
          if (nextEntry && nextEntry.origin !== origin)
            throw new Error('Session channel origin mismatch')
          if (nextEntry?.channelId !== entry?.channelId) {
            entry = nextEntry
            if (entry?.opened) {
              await attempt.prepare()
              entry = await store.get(resolved.key)
            }
            plan = await resolveCredentialPlan(resolved, context, entry)
          }
        }
        let pendingOpen: ChannelEntry | undefined
        // Defer opens when low-level Fetch owns the response lifecycle, or until
        // `onChannelOpening` accepts them, so an aborted open is never stored or reported.
        // SessionManager unregisters the Fetch hook and keeps its existing transaction boundary.
        const credentialSink =
          (attempt || onChannelOpening) && plan.type === 'open'
            ? {
                store: {
                  get: (key: string) => store.get(key),
                  async set(next: ChannelEntry) {
                    pendingOpen = origin ? { ...next, origin } : next
                  },
                  delete: (key: string) => store.delete(key),
                },
                notifyUpdate() {},
              }
            : scopedSink
        const payload = await executeCredentialPlan(
          plan,
          credentialSink,
          AutoSwap.resolve(context?.autoSwap ?? autoSwapParameter, AutoSwap.defaultCurrencies),
        )
        const credential = await serializeCredential(
          challenge,
          payload,
          resolved.chainId,
          plan.account,
        )
        if (
          onChannelOpening &&
          payload.action === 'open' &&
          pendingOpen?.channelId.toLowerCase() === payload.channelId.toLowerCase()
        ) {
          const opening = pendingOpen
          const prior = await store.get(resolved.key)
          try {
            // Throwing aborts the credential before the open is stored or reported.
            await onChannelOpening({ entry: opening, transaction: payload.transaction })
          } catch (error) {
            // The open is never sent: undo an entry the hook stored for it in the channel store.
            const current = await store.get(resolved.key)
            if (current?.channelId.toLowerCase() === opening.channelId.toLowerCase()) {
              if (prior && prior.channelId.toLowerCase() !== opening.channelId.toLowerCase())
                await persistChannel(store, prior)
              else await deleteChannel(store, resolved.key)
            }
            throw error
          }
        }
        if (!attempt && pendingOpen) {
          // Without a Fetch attempt, the accepted open is stored as soon as it is returned.
          await persistChannel(store, pendingOpen)
          sink.notifyUpdate(pendingOpen)
        }
        if (attempt && pendingOpen) {
          const opened = pendingOpen
          attempt.settle = async (outcome) => {
            const accepted =
              outcome.status === 'accepted' || acknowledgesOpen(outcome, challenge, opened)
            if (!accepted && outcome.status === 'pending') return false
            try {
              // The signed open already reached the server, which can still submit it. Paying the
              // replacement Challenge would sign a second open, so stop for the caller to reconcile.
              if (!accepted && outcome.replaced)
                throw new Errors.PaymentOutcomeUnknownError({ challenge, credential })
              if (accepted) {
                const current = await store.get(resolved.key)
                if (
                  !current?.opened ||
                  current.channelId.toLowerCase() !== opened.channelId.toLowerCase()
                ) {
                  await persistChannel(store, opened)
                  sink.notifyUpdate(opened)
                }
              }
              return true
            } finally {
              release()
            }
          }
        } else release()
        return credential
      } catch (error) {
        release()
        throw error
      }
    },
  })

  function createSessionCredential(
    challenge: TempoSessionChallenge,
    context: CredentialContext,
    input: RequestInfo | URL,
  ) {
    const parameters = { challenge, context }
    MethodResponse.attachOrigin(parameters, resolveInputOrigin(input))
    return method.createCredential(parameters)
  }

  const topUpChannelIfNeeded = async ({
    autoSwap,
    challenge,
    channel,
    deposit,
    fetch,
    input,
    requiredCumulative,
    signal,
  }: {
    autoSwap?: CredentialContext['autoSwap'] | undefined
    challenge: TempoSessionChallenge
    channel: ChannelEntry
    deposit: bigint
    fetch: typeof globalThis.fetch
    input: RequestInfo | URL
    requiredCumulative: bigint
    signal?: AbortSignal | undefined
  }) => {
    return withFundingLock(store, entryKey(channel), async () => {
      signal?.throwIfAborted()
      const fundingChannel = await store.get(entryKey(channel))
      if (fundingChannel?.channelId === channel.channelId) channel = fundingChannel
      if (channel.uncertainTopUp)
        throw new Error(
          'Session funding outcome is unknown; reconcile the pending payment before another top-up.',
        )
      const knownDeposit = await resolveConfirmedDeposit({
        channel,
        client: await getClient({ chainId: channel.chainId }),
        reported: deposit,
        required: requiredCumulative,
      })
      const { maxDeposit, topUpAmount } = resolveAmounts(challenge.request, channel.chainId)
      const additionalDeposit = resolveAutomaticTopUp({
        deposit: knownDeposit,
        maxDeposit,
        requiredCumulative,
        suggestedDeposit:
          challenge.request.suggestedDeposit === undefined
            ? undefined
            : BigInt(challenge.request.suggestedDeposit),
        topUpAmount,
      })
      if (additionalDeposit > 0n)
        await postTopUp({
          autoSwap,
          additionalDeposit,
          challenge,
          channel,
          channelId: channel.channelId,
          createSessionCredential: (challenge, context) =>
            createSessionCredential(challenge, context, input),
          onUncertainFunding: async (entry) => {
            const current = await store.get(entryKey(entry))
            const unresolved = {
              ...(current?.channelId === entry.channelId ? current : entry),
              uncertainTopUp: true,
            }
            await persistChannel(store, unresolved)
            sink.notifyUpdate(unresolved)
          },
          fetch,
          input,
          signal,
        })
      const nextDeposit = knownDeposit + additionalDeposit
      if (nextDeposit === channel.deposit) return
      const current = await store.get(entryKey(channel))
      const latest =
        current?.channelId.toLowerCase() === channel.channelId.toLowerCase() ? current : channel
      const updated = {
        ...latest,
        deposit: latest.deposit > nextDeposit ? latest.deposit : nextDeposit,
      }
      await persistChannel(store, updated)
      sink.notifyUpdate(updated)
    })
  }

  MethodChallenge.register(method, async ({ challenge, context, fetch, input, signal }) => {
    if (!isTip1034SessionChallenge(challenge)) return
    const sessionContext = context === undefined ? undefined : sessionContextSchema.parse(context)
    if (hasSessionAction(sessionContext)) return
    assertSpendingPolicy(policy, challenge.request)
    const resolved = await resolveChallengeContext({
      allowCustomEscrow,
      challenge,
      escrowOverride,
      allowedChainIds,
      getClient,
    })
    const channel = await store.get(resolved.key)
    if (!channel?.opened) return
    const origin = resolveInputOrigin(input)
    if (channel.origin !== origin) throw new Error('Session channel origin mismatch')
    const snapshot =
      resolved.snapshot?.channelId.toLowerCase() === channel.channelId.toLowerCase()
        ? resolved.snapshot
        : undefined
    // Fund only the voucher this request signs: the snapshot's `requiredCumulative` is not signed.
    // A higher snapshot deposit is confirmed on chain only when the local deposit cannot fund it.
    const requiredCumulative = channel.cumulativeAmount + readSessionChallengeAmount(challenge)
    if (requiredCumulative <= channel.deposit) return
    const deposit = snapshot ? BigInt(snapshot.deposit) : channel.deposit
    const account = await resolveCredentialAccount(resolved, sessionContext, channel)
    if (!canSignDescriptor(account, channel.descriptor)) return
    await topUpChannelIfNeeded({
      autoSwap: sessionContext?.autoSwap,
      challenge,
      channel,
      deposit,
      fetch,
      input,
      requiredCumulative,
      signal,
    })
  })

  return MethodResponse.register(
    method,
    async ({
      challenge,
      context,
      credential,
      fetch,
      headers,
      input,
      refetch,
      response,
      signal,
    }) => {
      if (!isTip1034SessionChallenge(challenge)) return response
      if (!isEventStream(response)) {
        const credentialContext = requireSessionCredentialContext(
          Credential.deserializeReceived(credential).payload,
        )
        if (
          credentialContext.action === 'open' &&
          headers.get('accept')?.toLowerCase().includes('text/event-stream')
        )
          return (await refetch?.()) ?? response
        return response
      }

      const channelKey = (
        await resolveChallengeContext({
          allowCustomEscrow,
          challenge,
          escrowOverride,
          allowedChainIds,
          getClient,
        })
      ).key
      let channel = await store.get(channelKey)
      const driver = {
        assertVoucherWithinLocalLimit: (cumulativeAmount) =>
          assertWithinMaxDeposit(
            cumulativeAmount,
            resolveAmounts(challenge.request, channel?.chainId).maxDeposit,
          ),
        createSessionCredential: (challenge, context) =>
          createSessionCredential(challenge, context, input),
        fetch,
        getChannel: () => channel ?? null,
        async topUpIfNeeded({ deposit, requiredCumulative, signal: topUpSignal }) {
          if (!channel) return
          await topUpChannelIfNeeded({
            autoSwap:
              context === undefined ? undefined : sessionContextSchema.parse(context).autoSwap,
            challenge,
            channel,
            deposit,
            fetch,
            input,
            requiredCumulative,
            signal: topUpSignal,
          })
        },
      } satisfies SsePaymentDriver

      return wrapSseResponse({
        onNeedVoucher: (event, streamSignal) =>
          handleSseNeedVoucher({ challenge, driver, headers, input, signal: streamSignal }, event),
        onReceipt() {},
        response,
        signal,
      })
    },
  )
}

/** Type helpers for the low-level TIP-1034 session client method. */
export declare namespace session {
  /** A channel open whose credential is signed but not yet sent. */
  type ChannelOpening = {
    /** The channel entry the open commits: channel ID, descriptor, deposit, escrow and chain. */
    entry: ChannelEntry
    /** The signed open transaction carried by the credential. */
    transaction: Hex
  }
  type ResolveAccount = ResolveAccount_
  type ResolveAccountInfo = ResolveAccountInfo_

  type Parameters = Account.getResolver.Parameters &
    Client.getResolver.Parameters & {
      /** Accept a noncanonical escrow contract advertised by the server. @default false */
      allowCustomEscrow?: boolean | undefined
      /** Automatically acquire the session currency from fallback stablecoins before open/top-up. */
      autoSwap?: AutoSwap.resolve.Value | undefined
      /**
       * HTTP origin authorized for credential creation and server-snapshot recovery.
       * Fetch supplies the request origin, but recovering an unknown channel from its snapshot
       * requires this explicit origin pin or a caller-supplied descriptor.
       */
      origin?: string | undefined
      /**
       * Pluggable persistence for reusable channels. Defaults to an in-memory store.
       * Use a separate store per HTTP origin: each payment scope holds one channel, and a
       * channel already bound to another origin is rejected rather than overwritten or reused.
       */
      channelStore?: ChannelStore | undefined
      /**
       * Allowlist of currencies this client will pay sessions in: TIP-20 addresses, compared
       * case-insensitively, or `viem/tokens` tokens, matched on the challenge's chain. Offers
       * in other currencies are skipped during selection and rejected before signing; an empty
       * list rejects all. Required with `maxAmount` or `maxAtomicAmount`, which are
       * denominated in the challenge currency.
       */
      currencies?: readonly Currency.Currency[] | undefined
      /**
       * Allowlist of session recipients (the channel payee), compared case-insensitively. Offers
       * to other recipients, or without one, are skipped during selection and rejected before
       * signing, as for charge. Explicit closes are exempt.
       */
      expectedRecipients?: readonly Address[] | undefined
      /**
       * Decimals of address `currencies` (default: 6), used to parse human-readable amounts.
       * Tokens carry their own: `maxDeposit` and `topUpAmount` use the decimals of the currency
       * each challenge matched. `maxAmount` requires decimals for every address currency.
       */
      decimals?: number | undefined
      /** Exact TIP20EscrowChannel address pin. Takes precedence over `allowCustomEscrow`. */
      escrow?: Address | undefined
      /**
       * Chains permitted for session credentials. Omitted allows any chain; empty rejects all.
       * A single entry supplies the chain when omitted by the challenge. Otherwise the
       * challenge or resolved client must select an allowed chain.
       */
      allowedChainIds?: readonly number[] | undefined
      /**
       * Maximum display-unit amount (e.g. `'1.5'`) the client is willing to pay per session
       * unit (the challenge `amount`), parsed with an explicit `decimals`. Values with more
       * fractional digits than `decimals` are rejected rather than rounded. Larger offers are
       * skipped during selection and rejected before signing. Requires `currencies`.
       */
      maxAmount?: string | undefined
      /**
       * Maximum amount the client is willing to pay per session unit, in raw base units of the
       * challenge currency. Checked like `maxAmount`. Requires `currencies`.
       */
      maxAtomicAmount?: string | undefined
      /** Maximum channel deposit in human-readable units. Caps server-suggested opens and automatic top-ups. */
      maxDeposit?: string | undefined
      /**
       * Preferred automatic top-up size in human-readable units. When omitted,
       * a bounded server `suggestedDeposit` is preferred, then the exact shortfall.
       */
      topUpAmount?: string | undefined
      /**
       * Called with a new channel's entry and signed open transaction after the open credential
       * is signed and before it is returned to be sent. Persist the entry here, in a recovery
       * record of your own rather than `channelStore` (whose entries the session treats as
       * opened), to recover the channel if the response is lost: the open may still land on chain
       * until its `validBefore`. Throwing aborts the credential, so it is never sent, and undoes
       * an entry the hook stored for it in `channelStore`.
       */
      onChannelOpening?: ((opening: ChannelOpening) => MaybePromise<void>) | undefined
      /** Called whenever channel state changes. */
      onChannelUpdate?: ((entry: ChannelEntry) => void) | undefined
      /** Selects the account that signs this session credential after the challenge is known. */
      resolveAccount?: ResolveAccount | undefined
    }
}

function resolveInputOrigin(input: RequestInfo | URL): string {
  const url = new URL(
    input instanceof Request ? input.url : input,
    typeof globalThis.location === 'undefined' ? undefined : globalThis.location.href,
  )
  if (!['http:', 'https:'].includes(url.protocol))
    throw new Error('Session payments require an HTTP or HTTPS origin')
  return url.origin
}
