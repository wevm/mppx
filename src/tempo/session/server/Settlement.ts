import {
  BaseError as viem_BaseError,
  createClient,
  custom,
  ExecutionRevertedError,
  HttpRequestError,
  InternalRpcError,
  isAddress,
  isAddressEqual,
  LimitExceededRpcError,
  parseUnits,
  ResourceUnavailableRpcError,
  RpcRequestError,
  SocketClosedError,
  TimeoutError,
  WaitForTransactionReceiptTimeoutError,
  WebSocketRequestError,
  zeroAddress,
  type Account as viem_Account,
  type Address,
  type Hex,
} from 'viem'

import type * as Credential from '../../../Credential.js'
import {
  BadRequestError,
  ChannelClosedError,
  ChannelNotFoundError,
  VerificationFailedError,
} from '../../../Errors.js'
import type { MaybePromise } from '../../../internal/types.js'
import type * as Method from '../../../Method.js'
import * as Store from '../../../Store.js'
import type * as FeePayer from '../../internal/fee-payer.js'
import { paysWithAccessKey, settlementFeeTokens } from '../../internal/fee-token.js'
import { isSessionContentRequest } from '../../server/internal/request-body.js'
import * as Chain from '../precompile/Chain.js'
import { readSettledReceiptFields } from '../precompile/Chain.js'
import {
  uint96,
  type SessionCredentialPayload,
  type SessionReceipt,
  type SessionSignedVoucher,
} from '../precompile/Protocol.js'
import * as ChannelStore from './ChannelStore.js'

/** Fee-payer parameter accepted by the server session method. */
export type ParameterFeePayer = viem_Account | string | true | undefined

/** Resolved fee-payer mode for credential-time transaction submission. */
export type ResolvedFeePayer = viem_Account | true | undefined

/** Minimum method details needed to decide credential-time fee sponsorship. */
export type CredentialFeePayerMethodDetails = {
  /** Whether the challenge advertised fee-payer support. */
  feePayer?: boolean | undefined
}

/** Inputs used to resolve request-time fee sponsorship policy. */
export type ResolveRequestFeePayerParameters = {
  /** Incoming credential, present for verification/management requests. */
  credential: Credential.Credential | null | undefined
  /** Default fee-payer account resolved from server parameters. */
  defaultFeePayer?: viem_Account | undefined
  /** Server-level fee-payer parameter. */
  parameterFeePayer?: ParameterFeePayer
  /** Per-request fee-payer override. */
  requestFeePayer?: boolean | viem_Account | undefined
}

/** Inputs used to resolve credential-time fee sponsorship account. */
export type ResolveCredentialFeePayerParameters = {
  /** Request object being verified. */
  request: unknown
  /** Challenge method details echoed by the credential. */
  methodDetails: CredentialFeePayerMethodDetails
  /** Configured local fee payer, hosted relay URL, or sponsorship flag. */
  feePayer?: ParameterFeePayer
}

/** Fee-payer value read from an untrusted credential challenge request. */
export type RequestFeePayerValue = boolean | viem_Account | undefined

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isAccount(value: unknown): value is viem_Account {
  return isObject(value) && typeof value.address === 'string' && isAddress(value.address)
}

/** Reads the optional `feePayer` field from an untrusted request object. */
export function readRequestFeePayer(value: unknown): RequestFeePayerValue {
  if (!isObject(value)) return undefined
  const feePayer = value.feePayer
  if (feePayer === undefined || typeof feePayer === 'boolean') return feePayer
  if (isAccount(feePayer)) return feePayer
  return undefined
}

/** Resolves whether a challenge should advertise fee sponsorship or a credential can use it. */
export function resolveRequestFeePayer(
  parameters: ResolveRequestFeePayerParameters,
): boolean | viem_Account | undefined {
  const { credential, defaultFeePayer, parameterFeePayer, requestFeePayer } = parameters
  if (requestFeePayer === false) return credential ? false : undefined

  const account = typeof requestFeePayer === 'object' ? requestFeePayer : defaultFeePayer
  const hosted = parameterFeePayer === true || typeof parameterFeePayer === 'string'
  if (credential) return account ?? (hosted ? true : undefined)
  if (account || hosted) return true
  return undefined
}

/** Resolves the fee-payer account allowed for an incoming credential. */
export function resolveCredentialFeePayer(
  parameters: ResolveCredentialFeePayerParameters,
): ResolvedFeePayer {
  const { feePayer, methodDetails, request } = parameters
  const requestFeePayer = readRequestFeePayer(request)
  const requestAllowsFeePayer =
    requestFeePayer === undefined || requestFeePayer === true || typeof requestFeePayer === 'object'
  if (methodDetails.feePayer !== true || !requestAllowsFeePayer) return undefined
  if (typeof requestFeePayer === 'object') return requestFeePayer
  if (typeof feePayer === 'object') return feePayer
  return feePayer === true || typeof feePayer === 'string' ? true : undefined
}

/** Declarative server-side settlement cadence for automatic session settlement. */
export type SettlementSchedule = {
  /** Settle after this many additional paid units since the previous scheduled settlement. */
  units?: number | undefined
  /** Settle after this much additional settlement amount since the previous scheduled settlement. */
  amount?: string | bigint | undefined
  /** Settle after this many milliseconds since the previous scheduled settlement. */
  intervalMs?: number | undefined
}

/** Settlement schedule normalized into raw token units. */
export type ResolvedSettlementSchedule = {
  /** Raw token amount threshold. */
  amount?: bigint | undefined
  /** Elapsed-time threshold since previous settlement. */
  intervalMs?: number | undefined
  /** Paid unit threshold. */
  units?: number | undefined
}

/** Progress counters compared against a server-owned settlement schedule. */
export type SettlementProgress = {
  /** Additional raw spend since the previous scheduled settlement boundary. */
  amount: bigint
  /** Milliseconds elapsed since the previous scheduled settlement boundary. */
  elapsedMs?: number | undefined
  /** Additional paid units since the previous scheduled settlement boundary. */
  units: number
}

/** Context emitted when an on-chain settlement or close transaction is confirmed. */
export type SessionSettlementContext = Readonly<{
  /** On-chain transaction hash (or signature on Solana). */
  txHash: Hex
  /** Channel ID that was settled. */
  channelId: Hex
  /** The trigger that caused settlement. */
  trigger: 'settle' | 'close' | 'scheduled'
  /** Cumulative amount settled on-chain to the payee (raw token units). */
  amount: bigint
  /** Incremental amount settled in this transaction (raw token units). */
  delta: bigint
}>

/** Callback invoked after an on-chain settlement or close transaction is confirmed. */
export type OnSessionSettlement = (context: SessionSettlementContext) => MaybePromise<void>

/** Context emitted when a scheduled settlement or close transaction fails. */
export type SessionSettlementFailureContext = Readonly<{
  /** Chain ID of the channel. */
  chainId: number
  /** Channel ID whose settlement or close failed. */
  channelId: Hex
  /** Error thrown by the settlement or close. */
  error: unknown
  /** `close` for a failed close transaction; `scheduled` for a failed scheduled settlement. */
  trigger: 'close' | 'scheduled'
}>

/** Callback invoked when a scheduled settlement or close transaction fails. */
export type OnSessionSettlementFailure = (
  context: SessionSettlementFailureContext,
) => MaybePromise<void>

/** Inputs used to mark a channel after automatic scheduled settlement succeeds. */
export type MarkSettlementCompleteParameters = {
  channelId: ChannelStore.State['channelId']
  leaseOwner: string
  settledAt?: string | undefined
  store: ChannelStore.ChannelStore
}

const scheduledSettlementLeaseMs = 5 * 60_000

/** Converts a public settlement schedule into raw-unit thresholds. */
export function resolveSettlementSchedule(
  schedule: SettlementSchedule | undefined,
  decimals: number,
): ResolvedSettlementSchedule | undefined {
  if (!schedule) return undefined
  return {
    ...(schedule.amount !== undefined && {
      amount:
        typeof schedule.amount === 'bigint'
          ? schedule.amount
          : parseUnits(schedule.amount, decimals),
    }),
    ...(schedule.intervalMs !== undefined && { intervalMs: schedule.intervalMs }),
    ...(schedule.units !== undefined && { units: schedule.units }),
  }
}

/**
 * Computes the schedule progress for an unsettled precompile-backed channel.
 *
 * Returns `undefined` for channels that cannot be scheduled: non-precompile
 * records, or channels without an accepted voucher above the settled amount and
 * within `spent` (see {@link ChannelStore.resolveSettleableVoucher}).
 */
export function resolveSettlementProgress(
  channel: ChannelStore.State,
): SettlementProgress | undefined {
  if (!ChannelStore.isPrecompileState(channel)) return undefined
  // A settlement captures a voucher whole, so only a voucher within spend can be scheduled.
  if (!ChannelStore.resolveSettleableVoucher(channel)) return undefined

  const amountBoundary = channel.lastSettlementSpent ?? channel.settledOnChain
  const timestampBoundary = Date.parse(channel.lastSettlementAt ?? channel.createdAt)

  return {
    amount: channel.spent - amountBoundary,
    ...(Number.isFinite(timestampBoundary) && {
      elapsedMs: Date.now() - timestampBoundary,
    }),
    units: channel.units - (channel.lastSettlementUnits ?? 0),
  }
}

/** Returns whether the precompile channel has crossed any configured settlement threshold. */
export function isSettlementDue(
  channel: ChannelStore.State,
  schedule: ResolvedSettlementSchedule | undefined,
): boolean {
  if (!schedule) return false
  const progress = resolveSettlementProgress(channel)
  if (!progress) return false
  // A detected force-close makes outstanding vouchers immediately due.
  if (!channel.finalized && channel.closeRequestedAt > 0n) return true

  if (schedule.units !== undefined && progress.units >= schedule.units) return true

  if (schedule.amount !== undefined && progress.amount >= schedule.amount) return true

  if (schedule.intervalMs !== undefined && (progress.elapsedMs ?? 0) >= schedule.intervalMs)
    return true

  return false
}

/** Releases a completed scheduled settlement lease; {@link settle} records the settled counters. */
export async function markSettlementComplete(parameters: MarkSettlementCompleteParameters) {
  const { channelId, leaseOwner, store, settledAt = new Date().toISOString() } = parameters
  await store.updateChannel(channelId, (current) => {
    if (!current) return current
    if (current.scheduledSettlementLease?.owner !== leaseOwner) return current
    const { scheduledSettlementLease: _, ...channel } = current
    return { ...channel, lastSettlementAt: settledAt }
  })
}

/** Atomically claims one due scheduled settlement across server workers. */
export async function claimScheduledSettlement(parameters: {
  channelId: Hex
  leaseMs?: number | undefined
  schedule: ResolvedSettlementSchedule
  store: ChannelStore.ChannelStore
}): Promise<string | undefined> {
  const { channelId, leaseMs = scheduledSettlementLeaseMs, schedule, store } = parameters
  const now = Date.now()
  const owner = globalThis.crypto.randomUUID()
  let claimed = false
  await store.updateChannel(channelId, (current) => {
    claimed = false
    if (!current || !isSettlementDue(current, schedule)) return current
    if (ChannelStore.hasPendingClose(current, now)) return current
    const lease = current.scheduledSettlementLease
    if (lease && lease.expiresAt > now) return current
    claimed = true
    return {
      ...current,
      scheduledSettlementLease: { expiresAt: now + leaseMs, owner },
    }
  })
  return claimed ? owner : undefined
}

/** Extends an owned scheduled settlement lease while its transaction is in flight. */
export async function renewScheduledSettlement(parameters: {
  channelId: Hex
  leaseMs?: number | undefined
  leaseOwner: string
  store: ChannelStore.ChannelStore
}): Promise<void> {
  const { channelId, leaseMs = scheduledSettlementLeaseMs, leaseOwner, store } = parameters
  await store.updateChannel(channelId, (current) => {
    if (!current || current.scheduledSettlementLease?.owner !== leaseOwner) return current
    return {
      ...current,
      scheduledSettlementLease: { expiresAt: Date.now() + leaseMs, owner: leaseOwner },
    }
  })
}

/** Releases a scheduled settlement claim after a failed attempt. */
export async function releaseScheduledSettlement(parameters: {
  channelId: Hex
  leaseOwner: string
  store: ChannelStore.ChannelStore
}): Promise<void> {
  const { channelId, leaseOwner, store } = parameters
  await store.updateChannel(channelId, (current) => {
    if (!current || current.scheduledSettlementLease?.owner !== leaseOwner) return current
    const { scheduledSettlementLease: _, ...channel } = current
    return channel
  })
}

/** Callback used by post-verification accounting to deduct spend from a channel. */
export type ChargeSessionChannel = (channelId: Hex, amount: bigint) => Promise<ChannelStore.State>

/** Callback used by post-verification accounting to run server-owned settlement policy. */
export type SettleChargedSessionChannel = (channel: ChannelStore.State) => Promise<Hex | undefined>

/** Inputs for charging a precompile-backed session channel. */
export type ChargeParameters = ChannelStore.ChargeOptions & {
  /** Server-side channel store. */
  store: ChannelStore.ChannelStore
  /** Channel ID to deduct from. */
  channelId: Hex
  /** Raw token amount to charge. */
  amount: bigint
}

/** Inputs used to apply default HTTP request/response accounting after credential verification. */
export type ApplyVerifiedHttpAccountingParameters = {
  /** Captured request metadata from the verified envelope, when this is a request-backed flow. */
  capturedRequest?: Method.CapturedRequest | undefined
  /** Deducts the configured request amount from channel spend. */
  charge: ChargeSessionChannel
  /** Returns the raw request amount to deduct for one content response. Called only when charging. */
  getRequestAmount: () => bigint
  /** Credential action that produced the receipt. Only open/voucher can pay for content. */
  payloadAction: SessionCredentialPayload['action']
  /** Receipt returned by credential verification before content accounting. */
  receipt: SessionReceipt
  /** Marks an SSE receipt whose first content unit was charged during verification. */
  markPrepaidReceipt?: ((receipt: SessionReceipt) => SessionReceipt) | undefined
  /** Pricing unit; request-priced content is charged before handing control to the application. */
  unitType?: unknown
  /** Whether SSE transport is enabled. Non-request units are charged as the stream advances. */
  sseEnabled: boolean
  /** Runs optional server settlement policy after a successful content charge. */
  settleCharged: SettleChargedSessionChannel
}

/** Returns whether an accepted credential will authorize and charge an HTTP content response. */
export function shouldApplyVerifiedHttpAccounting(
  parameters: Pick<
    ApplyVerifiedHttpAccountingParameters,
    'capturedRequest' | 'payloadAction' | 'sseEnabled' | 'unitType'
  >,
): boolean {
  const { capturedRequest, payloadAction, sseEnabled, unitType } = parameters
  if (!capturedRequest) return false
  if (payloadAction !== 'open' && payloadAction !== 'voucher') return false
  if (sseEnabled && capturedRequest.method === 'POST' && unitType !== 'request') return false
  return isSessionContentRequest(capturedRequest)
}

/**
 * Returns whether a voucher pays for its request in the store update that accepts it. A
 * request-priced content request is charged exactly once, so this is the charge the HTTP
 * accounting or the streamed response would make, without a second store update; the receipt is
 * then marked prepaid so an SSE response does not charge again.
 */
export function shouldChargeVoucherOnAcceptance(
  parameters: Pick<ApplyVerifiedHttpAccountingParameters, 'capturedRequest' | 'payloadAction'> & {
    unitType: unknown
  },
): boolean {
  const { capturedRequest, payloadAction, unitType } = parameters
  if (!capturedRequest || payloadAction !== 'voucher' || unitType !== 'request') return false
  return isSessionContentRequest(capturedRequest)
}

/** Applies the default HTTP content charge after a session credential has been accepted. */
export async function applyVerifiedHttpAccounting(
  parameters: ApplyVerifiedHttpAccountingParameters,
): Promise<SessionReceipt> {
  const { receipt, sseEnabled } = parameters
  if (!shouldApplyVerifiedHttpAccounting(parameters)) return receipt

  const requestAmount = parameters.getRequestAmount()
  const charged = await parameters.charge(receipt.channelId, requestAmount)
  const settlementTxHash = await parameters.settleCharged(charged)
  const chargedReceipt = {
    ...receipt,
    spent: charged.spent.toString(),
    units: charged.units,
    ...(settlementTxHash ? { txHash: settlementTxHash } : {}),
  }
  return sseEnabled
    ? (parameters.markPrepaidReceipt?.(chargedReceipt) ?? chargedReceipt)
    : chargedReceipt
}

/** Atomically deducts spend from a channel and maps store failures to typed session errors. */
export async function chargeSessionChannel(
  parameters: ChargeParameters,
): Promise<ChannelStore.State> {
  const { store, channelId, amount, idempotencyKey, retention, prepaidRefundKey } = parameters
  // A store that only serializes writes within this process lets concurrent charges in other
  // processes overwrite each other's spend.
  if (store.atomic === false) throw new Error('session charges require an atomic store')
  ChannelStore.assertIdempotencyOptions({ idempotencyKey, retention })
  let result: Awaited<ReturnType<typeof ChannelStore.deductFromChannel>>
  try {
    result = await ChannelStore.deductFromChannel(store, channelId, amount, {
      prepaidRefundKey,
      idempotencyKey,
      retention,
    })
  } catch (error) {
    if (error instanceof ChannelStore.IdempotencyKeyConflictError) throw error
    throw new ChannelClosedError({ reason: 'channel not found' })
  }
  if (!result.ok) {
    if (result.channel.finalized) throw new ChannelClosedError({ reason: 'channel is finalized' })
    if (result.channel.closeRequestedAt !== 0n)
      throw new ChannelClosedError({ reason: 'channel has a pending close request' })
    const available = result.channel.highestVoucherAmount - result.channel.spent
    throw ChannelStore.insufficientBalance(
      result.channel,
      `requested ${amount}, available ${available}`,
    )
  }
  return result.channel
}

/** Store accepted by public settlement controls. */
export type SessionStoreInput = Store.Store | ChannelStore.ChannelStore

/** Inputs used to validate who may submit payee-side settlement transactions. */
export type SettlementSenderParameters = {
  channelId: Hex
  operation: 'close' | 'settle'
  operator: Address
  payee: Address
  sender: Address | undefined
}

/** Options for server-driven precompile settlement transactions. */
export type SettlementTransactionOptions = {
  /** Account used to send the settlement transaction. Defaults to the viem client account. */
  account?: viem_Account | undefined
  /**
   * Candidate fee tokens for a settlement transaction: the first one whose balance covers the fee
   * is used, after the paying account's and the chain's fee-token preference. The payer is a local
   * `feePayer`, else the sending account, for which only the default fee stablecoins (OUSD, the
   * chain's default currency, pathUSD) among them count. Defaults to the channel token, or for a machine-token
   * (MACH) channel, which cannot pay fees, to the default fee stablecoins (OUSD, the chain's
   * default currency, then pathUSD). A hosted fee payer (`feePayer: true`) picks the token itself.
   */
  candidateFeeTokens?: readonly Address[] | undefined
  /** TIP20EscrowChannel precompile address override. */
  escrowContract?: Address | undefined
  /** Fee-payer account, or `true` when the client transport uses a configured hosted fee-payer service. */
  feePayer?: viem_Account | true | undefined
  /** Optional policy for sponsored settlement. */
  feePayerPolicy?: Partial<FeePayer.Policy> | undefined
  /** Optional fee token override for settlement. */
  feeToken?: Address | undefined
  /** Callback invoked after the settlement transaction is confirmed. */
  onSessionSettlement?: OnSessionSettlement | undefined
}

/** Inputs for applying a server-owned automatic settlement schedule. */
export type MaybeSettleScheduledParameters = {
  /** Account used to send the settlement transaction. */
  account?: viem_Account | undefined
  /** Candidate fee tokens for settlement (see {@link SettlementTransactionOptions.candidateFeeTokens}). */
  candidateFeeTokens?: readonly Address[] | undefined
  /** Channel that was just charged. */
  channel: ChannelStore.State
  /** viem client used to settle on-chain. */
  client: Chain.TransactionClient
  /** Fee-payer account, or `true` when the client transport uses a configured hosted fee-payer service. */
  feePayer?: viem_Account | true | undefined
  /** Optional policy for sponsored settlement. */
  feePayerPolicy?: Partial<FeePayer.Policy> | undefined
  /** Optional fee token override for settlement. */
  feeToken?: Address | undefined
  /** Callback invoked after the scheduled settlement transaction is confirmed. */
  onSessionSettlement?: OnSessionSettlement | undefined
  /** Callback invoked when the scheduled settlement fails. */
  onSessionSettlementFailure?: OnSessionSettlementFailure | undefined
  /** Resolved server-owned settlement cadence. */
  schedule: ResolvedSettlementSchedule | undefined
  /** Server-side channel store. */
  store: ChannelStore.ChannelStore
}

/** Resolves either a generic mppx store or an already-wrapped channel store. */
export function resolveChannelStore(store: SessionStoreInput): ChannelStore.ChannelStore {
  return 'getChannel' in store ? store : ChannelStore.fromStore(store)
}

/** Returns the account attached to a viem client, when one exists. */
export function getClientAccount(client: { account?: viem_Account | undefined }) {
  return client.account
}

/** Validates that the transaction sender is the channel payee or nonzero operator. */
export function assertSettlementSender(parameters: SettlementSenderParameters) {
  const { operation, channelId, operator, payee, sender } = parameters
  if (!sender)
    throw new Error(
      `Cannot ${operation} precompile channel ${channelId}: no account available. Pass an account override, or provide a getClient() that returns an account-bearing client.`,
    )
  if (isAddressEqual(sender, payee)) return
  if (!isAddressEqual(operator, zeroAddress) && isAddressEqual(sender, operator)) return
  throw new BadRequestError({
    reason:
      `Cannot ${operation} precompile channel ${channelId}: tx sender ${sender} is not the channel payee ${payee}` +
      (isAddressEqual(operator, zeroAddress) ? '.' : ` or operator ${operator}.`) +
      ' If using an access key, pass a Tempo access-key account whose address is the payee/operator wallet, not the raw delegated key address.',
  })
}

/** Applies automatic settlement when the server-owned schedule is due. */
export async function maybeSettleScheduled(
  parameters: MaybeSettleScheduledParameters,
): Promise<Hex | undefined> {
  const { channel, schedule, store } = parameters
  if (!schedule || !isSettlementDue(channel, schedule)) return undefined
  const report = (error: unknown) =>
    reportSessionSettlementFailure(parameters.onSessionSettlementFailure, {
      chainId: channel.chainId,
      channelId: channel.channelId,
      error,
      trigger: 'scheduled',
    })
  const leaseOwner = await claimScheduledSettlement({
    channelId: channel.channelId,
    schedule,
    store,
  }).catch(async (error) => {
    await report(error)
    // Nothing was submitted, so the next settlement can still collect this charge.
    throw new SettlementLeaseError({ cause: error })
  })
  if (!leaseOwner) return undefined
  const renewal = setInterval(() => {
    void renewScheduledSettlement({
      channelId: channel.channelId,
      leaseOwner,
      store,
    }).catch(() => undefined)
  }, scheduledSettlementLeaseMs / 2)
  const release = () =>
    releaseScheduledSettlement({ channelId: channel.channelId, leaseOwner, store }).catch(
      () => undefined,
    )
  const txHash = await settle(store, parameters.client, channel.channelId, {
    account: parameters.account,
    ...(parameters.candidateFeeTokens ? { candidateFeeTokens: parameters.candidateFeeTokens } : {}),
    ...(parameters.feePayer ? { feePayer: parameters.feePayer } : {}),
    ...(parameters.feePayerPolicy ? { feePayerPolicy: parameters.feePayerPolicy } : {}),
    ...(parameters.feeToken ? { feeToken: parameters.feeToken } : {}),
    onSessionSettlement: parameters.onSessionSettlement
      ? (ctx) => parameters.onSessionSettlement!({ ...ctx, trigger: 'scheduled' })
      : undefined,
  })
    .catch(async (error) => {
      await release()
      await report(error)
      // The transaction confirmed and collected the charge; only the local record failed.
      if (error instanceof SettlementCheckpointError) return error.txHash
      throw error
    })
    .finally(() => clearInterval(renewal))
  // Bookkeeping after a confirmed settlement must not fail the charged request.
  await markSettlementComplete({ channelId: channel.channelId, leaseOwner, store }).catch(release)
  // A close request stops new charges, so none would trigger another settlement: settle the
  // charges this one could not include (a close found them due while its lease was held) now.
  const latest = await store.getChannel(channel.channelId).catch(() => null)
  if (
    latest &&
    !latest.finalized &&
    latest.closeRequestedAt !== 0n &&
    latest.settledOnChain > channel.settledOnChain &&
    isSettlementDue(latest, schedule)
  ) {
    const followUp = await maybeSettleScheduled({ ...parameters, channel: latest }).catch(
      () => undefined,
    )
    return followUp ?? txHash
  }
  return txHash
}

/**
 * Settles the largest accepted voucher within the channel's `spent` for a precompile-backed session
 * channel (see {@link ChannelStore.resolveSettleableVoucher}). The escrow captures the voucher's
 * whole cumulative amount, so a voucher above `spent`, such as the highest one after a credit, is
 * never settled. Until the transaction can no longer land, credits keep `spent` at or above it.
 */
export async function settle(
  store_: SessionStoreInput,
  client: Chain.TransactionClient,
  channelId_: Hex,
  options?: SettlementTransactionOptions,
): Promise<Hex> {
  const store = resolveChannelStore(store_)
  const channelId = ChannelStore.normalizeChannelId(channelId_)
  const channel = await store.getChannel(channelId)
  if (!channel) throw new ChannelNotFoundError({ reason: 'channel not found' })
  if (!ChannelStore.isPrecompileState(channel))
    throw new VerificationFailedError({ reason: 'channel is not precompile-backed' })
  if (!channel.highestVoucher) throw new VerificationFailedError({ reason: 'no voucher to settle' })
  const escrow = options?.escrowContract ?? channel.escrowContract
  const account = options?.account ?? getClientAccount(client)
  assertSettlementSender({
    operation: 'settle',
    channelId,
    operator: channel.operator,
    payee: channel.payee,
    sender: account?.address,
  })
  // Pin the transaction's expiry so the credit floor below can expire once it can no longer land.
  const validBefore = Math.floor(Date.now() / 1000) + ChannelStore.pendingCloseValiditySeconds
  const pending: ChannelStore.PendingSettlement = {
    amount: 0n,
    expiresAt: (validBefore + ChannelStore.pendingCloseClockSkewSeconds) * 1000,
  }
  const claim: {
    channel?: ChannelStore.State | undefined
    voucher?: SessionSignedVoucher | undefined
  } = {}
  // Choosing the voucher and raising the credit floor in one update keeps a concurrent credit from
  // lowering spent below what this transaction captures.
  await store.updateChannel(channelId, (current) => {
    if (current && ChannelStore.hasPendingClose(current)) {
      claim.channel = undefined
      claim.voucher = undefined
      return current
    }
    claim.channel = current ?? undefined
    claim.voucher = (current && ChannelStore.resolveSettleableVoucher(current)) ?? undefined
    if (!current || !claim.voucher) return current
    pending.amount = claim.voucher.cumulativeAmount
    const live =
      current.pendingSettlement && current.pendingSettlement.expiresAt > Date.now()
        ? current.pendingSettlement
        : undefined
    return {
      ...current,
      pendingSettlement: {
        amount: ChannelStore.keepGreater(live?.amount ?? 0n, pending.amount),
        expiresAt: Math.max(live?.expiresAt ?? 0, pending.expiresAt),
      },
    }
  })
  const { voucher } = claim
  if (!voucher || !claim.channel)
    throw new VerificationFailedError({
      reason: 'nothing to settle: no accepted voucher above the settled amount is within spent',
    })
  const claimed = claim.channel
  const amount = uint96(voucher.cumulativeAmount)
  const { signature } = voucher
  // A revert proves the transaction will not land, so its credit floor can go at once.
  const release = () =>
    store
      .updateChannel(channelId, (current) => {
        if (
          current?.pendingSettlement?.amount !== pending.amount ||
          current.pendingSettlement.expiresAt !== pending.expiresAt
        )
          return current
        const { pendingSettlement: _, ...rest } = current
        return rest
      })
      .catch(() => undefined)
  let txHash: Hex
  let receipt: Awaited<ReturnType<typeof Chain.waitForSuccessfulReceipt>>
  try {
    // A replica behind the open or top-up that admitted this voucher rejects the settle while
    // preparing it (e.g. `ChannelNotFound`); nothing was broadcast, so retry until it catches up.
    txHash = await Chain.readbackWithRetry(
      () =>
        Chain.settleOnChain(
          client,
          channel.descriptor,
          amount,
          signature,
          escrow,
          account
            ? {
                account,
                ...(options?.feePayer ? { feePayer: options.feePayer } : {}),
                ...(options?.feePayerPolicy ? { feePayerPolicy: options.feePayerPolicy } : {}),
                ...(options?.feeToken ? { feeToken: options.feeToken } : {}),
                candidateFeeTokens:
                  options?.candidateFeeTokens ??
                  settlementFeeTokens({
                    accessKey: paysWithAccessKey(account, options?.feePayer),
                    chainId: channel.chainId,
                    token: channel.token,
                  }),
                validBefore,
              }
            : { validBefore },
        ),
      { shouldRetry: isExecutionRevert },
    )
    receipt = await Chain.waitForSuccessfulReceipt(client, txHash)
  } catch (error) {
    if (isExecutionRevert(error) || error instanceof VerificationFailedError) await release()
    throw error
  }
  const settled = readSettledReceiptFields(Chain.getChannelEvent(receipt, 'Settled', channelId))
  const { deltaPaid, newSettled } = settled
  if (newSettled < amount)
    throw new VerificationFailedError({ reason: 'Settled event is below voucher amount' })
  // A replica behind the receipt's block would report the pre-settlement state.
  const state = await Chain.readbackWithRetry(() =>
    Chain.getChannelState(client, channelId, escrow, receipt.blockNumber),
  )
  if (state.settled !== newSettled)
    throw new VerificationFailedError({
      reason: 'on-chain channel state does not match settle receipt',
    })
  let checkpointError: { cause: unknown } | undefined
  await store
    .updateChannel(channelId, (current) => {
      if (!current) return current
      const settledOnChain = ChannelStore.keepGreater(current.settledOnChain, newSettled)
      const { pendingSettlement, ...rest } = current
      return {
        ...rest,
        // The recorded settlement now keeps spent at or above what this transaction captured.
        ...(pendingSettlement && pendingSettlement.amount > settledOnChain
          ? { pendingSettlement }
          : {}),
        ...(current.retainedVouchers
          ? {
              retainedVouchers: current.retainedVouchers.filter(
                (retained) => retained.cumulativeAmount > settledOnChain,
              ),
            }
          : {}),
        settledOnChain,
        lastSettlementAt: new Date().toISOString(),
        // Charges accepted after the voucher was chosen are not covered by this transaction.
        lastSettlementSpent: ChannelStore.keepGreater(current.lastSettlementSpent ?? 0n, amount),
        lastSettlementUnits: Math.max(current.lastSettlementUnits ?? 0, claimed.units),
      }
    })
    .catch((cause) => {
      checkpointError = { cause }
    })
  if (options?.onSessionSettlement) {
    await emitSessionSettlement(options.onSessionSettlement, {
      txHash,
      channelId,
      trigger: 'settle',
      amount: newSettled,
      // The stored checkpoint can be stale after a failed write; the receipt is authoritative.
      delta: deltaPaid,
    })
  }
  if (checkpointError) throw new SettlementCheckpointError({ cause: checkpointError.cause, txHash })
  return txHash
}

/** Raised when a settlement transaction confirmed but the channel store could not record it. */
export class SettlementCheckpointError extends Error {
  override readonly name = 'SettlementCheckpointError'
  /** Hash of the confirmed settlement transaction. */
  readonly txHash: Hex

  constructor(options: { cause: unknown; txHash: Hex }) {
    super(`Settlement ${options.txHash} confirmed but was not recorded.`, { cause: options.cause })
    this.txHash = options.txHash
  }
}

/** Raised when a scheduled settlement could not claim its lease; no transaction was submitted. */
export class SettlementLeaseError extends Error {
  override readonly name = 'SettlementLeaseError'

  constructor(options: { cause: unknown }) {
    super('Scheduled settlement lease could not be claimed.', { cause: options.cause })
  }
}

/** Settles multiple precompile-backed session channels with the same validation as {@link settle}. */
export async function settleBatch(
  store: SessionStoreInput,
  client: Chain.TransactionClient,
  channelIds: readonly Hex[],
  options?: SettlementTransactionOptions,
): Promise<Hex[]> {
  const hashes: Hex[] = []
  for (const channelId of channelIds) hashes.push(await settle(store, client, channelId, options))
  return hashes
}

/**
 * @internal Keeps a charged request served when its scheduled settlement hit a transport or RPC
 * failure; the next settlement retries it. Reverts and configuration errors fail the request.
 */
export function ignoreRetryableSettlementFailure(error: unknown): undefined {
  if (isRetryableSettlementFailure(error)) return undefined
  throw error
}

/** Whether a settlement failed because the node's execution reverted it. */
function isExecutionRevert(error: unknown): boolean {
  return (
    error instanceof viem_BaseError &&
    Boolean(error.walk((cause) => cause instanceof ExecutionRevertedError))
  )
}

function isRetryableSettlementFailure(error: unknown): boolean {
  if (error instanceof SettlementLeaseError) return true
  if (!(error instanceof viem_BaseError)) return false
  // Only unavailable or overloaded upstreams clear on retry; node-rejected transactions repeat.
  return Boolean(
    error.walk(
      (cause) =>
        (cause instanceof HttpRequestError &&
          (cause.status === undefined || cause.status === 429 || cause.status >= 500)) ||
        // Rate limits some providers return in a JSON-RPC body rather than as HTTP 429.
        (cause instanceof RpcRequestError && cause.code === 429) ||
        cause instanceof InternalRpcError ||
        cause instanceof LimitExceededRpcError ||
        cause instanceof ResourceUnavailableRpcError ||
        cause instanceof SocketClosedError ||
        cause instanceof TimeoutError ||
        // The settlement was broadcast; a later settlement collects the charge if it never lands.
        cause instanceof WaitForTransactionReceiptTimeoutError ||
        cause instanceof WebSocketRequestError,
    ),
  )
}

/** @internal Reports a settlement failure without letting observer errors replace it. */
export async function reportSessionSettlementFailure(
  onSessionSettlementFailure: OnSessionSettlementFailure | undefined,
  context: SessionSettlementFailureContext,
): Promise<void> {
  try {
    await onSessionSettlementFailure?.(Object.freeze(context))
  } catch {
    // Errors are isolated: observers cannot replace the settlement failure.
  }
}

async function emitSessionSettlement(
  onSessionSettlement: OnSessionSettlement,
  context: SessionSettlementContext,
): Promise<void> {
  try {
    await onSessionSettlement(Object.freeze(context))
  } catch {
    // Errors are isolated — observers cannot break the settlement flow.
  }
}

const sendMethods = new Set([
  'eth_sendRawTransaction',
  'eth_sendRawTransactionSync',
  'eth_sendTransaction',
])

/** Wraps a client so a failed close can tell whether its transaction was handed to the node. */
export function trackSendAttempts(client: Chain.TransactionClient): {
  client: Chain.TransactionClient
  tracked: { attempted: boolean }
} {
  const tracked = { attempted: false }
  const trackedClient = createClient({
    account: client.account,
    chain: client.chain,
    pollingInterval: client.pollingInterval,
    transport: custom(
      {
        request(parameters) {
          if (sendMethods.has(parameters.method)) tracked.attempted = true
          return client.request(parameters as never)
        },
      },
      // The wrapped client already owns retries.
      { retryCount: 0 },
    ),
  })
  return { client: trackedClient, tracked }
}
