import {
  isAddress,
  parseUnits,
  type Account as ViemAccount,
  type Address,
  type Client,
  type Hex,
} from 'viem'

import type * as Challenge from '../../../Challenge.js'
import * as Constants from '../../../Constants.js'
import * as Errors from '../../../Errors.js'
import * as Account from '../../../viem/Account.js'
import { assertAllowedChainId, assertChainId } from '../../../viem/Client.js'
import * as z from '../../../zod.js'
import * as AutoSwap from '../../internal/auto-swap.js'
import { machineTokenFeeTokens, resolveMachineTokenFeeToken } from '../../internal/fee-token.js'
import * as MachineTokenCharge from '../../internal/machine-token-charge.js'
import * as Chain from '../precompile/Chain.js'
import * as Channel from '../precompile/Channel.js'
import type { SessionCredentialPayload } from '../precompile/Protocol.js'
import * as Voucher from '../precompile/Voucher.js'
import type { SessionSnapshot } from '../Snapshot.js'
import {
  createClosePayload,
  createOpenPayload,
  createTopUpPayload,
  createVoucherPayload,
  isConfigurableSigner,
  isSameAddress,
  resolveAuthorizedSigner,
  resolveEscrow,
  type ChannelEntry,
  type TempoChannelCall,
} from './ChannelOps.js'
import {
  channelKey,
  entryKey,
  persistChannel,
  deleteChannel,
  type ChannelSink,
} from './ChannelStore.js'
import { assertWithinMaxDeposit, resolveOpeningDeposit } from './Runtime.js'

/** Credential payload variants that carry cumulative voucher authorization. */
export type CumulativeCredentialPayload = Extract<
  SessionCredentialPayload,
  { cumulativeAmount: string }
>

/** Returns whether a credential payload carries cumulative voucher authorization. */
export function hasCredentialCumulativeAmount(
  payload: SessionCredentialPayload,
): payload is CumulativeCredentialPayload {
  return 'cumulativeAmount' in payload
}

/** Reads cumulative authorization from a credential payload when the action carries one. */
export function readCredentialCumulativeAmount(
  payload: SessionCredentialPayload,
): bigint | undefined {
  if (!hasCredentialCumulativeAmount(payload)) return undefined
  return BigInt(payload.cumulativeAmount)
}

/**
 * Persists a channel entry through the sink and notifies observers. Closed
 * channels are removed from the store but still reported to observers so callers
 * can react to the close.
 */
async function storeChannelEntry(sink: ChannelSink, entry: ChannelEntry): Promise<void> {
  if (sink.origin !== undefined) entry = { ...entry, origin: sink.origin }
  if (entry.opened) await persistChannel(sink.store, entry)
  else await deleteChannel(sink.store, entryKey(entry))
  sink.notifyUpdate(entry)
}

/** Applies a credential payload's cumulative amount to the stored channel at `key`. */
async function applyCumulative(
  sink: ChannelSink,
  key: string,
  payload: SessionCredentialPayload,
): Promise<void> {
  const cumulativeAmount = readCredentialCumulativeAmount(payload)
  if (cumulativeAmount === undefined) return
  const entry = await sink.store.get(key)
  if (!entry) return
  if (entry.channelId.toLowerCase() !== payload.channelId.toLowerCase()) return
  entry.cumulativeAmount =
    entry.cumulativeAmount > cumulativeAmount ? entry.cumulativeAmount : cumulativeAmount
  if (payload.action === 'close') entry.opened = false
  await storeChannelEntry(sink, entry)
}

const hexSchema = z.custom<Hex>(
  (value) => typeof value === 'string' && /^0x[0-9a-fA-F]*$/.test(value),
)
const hashSchema = z.custom<Hex>(
  (value) => typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value),
)

/** Runtime schema for low-level TIP-1034 session credential context. */
export const sessionContextSchema = z.object({
  account: z.optional(z.custom<Account.getResolver.Parameters['account']>()),
  autoSwap: z.optional(z.custom<AutoSwap.resolve.Value>()),
  action: z.optional(z.enum(['open', 'topUp', 'voucher', 'close'])),
  channelId: z.optional(hashSchema),
  cumulativeAmount: z.optional(z.amount()),
  cumulativeAmountRaw: z.optional(z.string()),
  transaction: z.optional(hexSchema),
  descriptor: z.optional(z.custom<Channel.ChannelDescriptor>()),
  additionalDeposit: z.optional(z.amount()),
  additionalDepositRaw: z.optional(z.string()),
  depositRaw: z.optional(z.string()),
})

/** Low-level context accepted by `tempo.session()` for manual credentials. */
export type SessionContext = {
  /** Optional account override used for this credential only. */
  account?: Account.getResolver.Parameters['account'] | undefined
  /** Automatically acquire the session currency from fallback stablecoins before open/top-up. */
  autoSwap?: AutoSwap.resolve.Value | undefined
  /** Manual credential action. Omit for automatic open/recover/voucher management. */
  action?: 'open' | 'topUp' | 'voucher' | 'close' | undefined
  /** Channel ID being reused or manually operated on. */
  channelId?: Hex | undefined
  /** Human-readable cumulative voucher authorization, parsed with configured decimals. */
  cumulativeAmount?: string | undefined
  /** Raw cumulative voucher authorization. Takes precedence over `cumulativeAmount`. */
  cumulativeAmountRaw?: string | undefined
  /** Signed Tempo transaction for manual open/top-up credentials. */
  transaction?: Hex | undefined
  /** TIP-1034 descriptor required for recovery and manual credentials. */
  descriptor?: Channel.ChannelDescriptor | undefined
  /** Human-readable additional top-up deposit, parsed with configured decimals. */
  additionalDeposit?: string | undefined
  /** Raw additional top-up deposit. Takes precedence over `additionalDeposit`. */
  additionalDepositRaw?: string | undefined
  /** Raw opening deposit override for automatic open credentials. */
  depositRaw?: string | undefined
}

/** Manual low-level TIP-1034 session action name. */
export type SessionAction = NonNullable<SessionContext['action']>

/** Context amount fields that may be supplied as human-readable or raw token units. */
export type SessionAmountField = 'additionalDeposit' | 'cumulativeAmount'

/** Session context narrowed to an explicit manual action. */
export type ManualSessionContext = SessionContext & { action: SessionAction }

/** Manual session action context after the required channel descriptor is present. */
export type ManualSessionDescriptorContext = ManualSessionContext & {
  /** TIP-1034 channel descriptor used by manual open/top-up/voucher/close actions. */
  descriptor: Channel.ChannelDescriptor
}

/** Session context narrowed to a recoverable TIP-1034 channel descriptor. */
export type DescriptorSessionContext = SessionContext & { descriptor: Channel.ChannelDescriptor }

/** Returns whether a session context contains an explicit manual action. */
export function hasSessionAction(
  context: SessionContext | undefined,
): context is ManualSessionContext {
  return context?.action !== undefined
}

/** Returns whether a context is a manual action with the descriptor required to execute it. */
export function hasManualSessionDescriptor(
  context: SessionContext | undefined,
): context is ManualSessionDescriptorContext {
  return hasSessionAction(context) && context.descriptor !== undefined
}

/** Returns whether a session context contains a recoverable channel descriptor. */
export function hasSessionDescriptor(
  context: SessionContext | undefined,
): context is DescriptorSessionContext {
  return context?.descriptor !== undefined
}

/** Parses an optional session context amount, preferring the raw-unit field when present. */
export function parseOptionalContextAmount(
  context: SessionContext,
  decimals: number,
  field: SessionAmountField,
): bigint | undefined {
  const raw =
    field === 'additionalDeposit' ? context.additionalDepositRaw : context.cumulativeAmountRaw
  const amount =
    field === 'additionalDeposit' ? context.additionalDeposit : context.cumulativeAmount
  if (raw) return BigInt(raw)
  if (amount) return parseUnits(amount, decimals)
  return undefined
}

/** Parses a required session context amount and throws with action-specific context when absent. */
export function requireContextAmount(
  context: SessionContext,
  decimals: number,
  field: SessionAmountField,
  action: string,
): bigint {
  const amount = parseOptionalContextAmount(context, decimals, field)
  if (amount === undefined) throw new Error(`${field} required for ${action} action`)
  return amount
}

/** Tempo-specific details embedded in a `tempo/session` challenge request. */
export type ClientSessionMethodDetails = {
  /** Chain ID used for voucher domain and channel ID derivation. */
  chainId?: number | undefined
  /** Escrow contract address advertised by the server. */
  escrowContract?: Address | undefined
  /** Legacy escrow hint accepted during migration. */
  escrow?: Address | undefined
  /** Whether the challenge allows fee-sponsored open/top-up transactions. */
  feePayer?: boolean | undefined
  /** Fee token selected by the server for open/top-up transactions. */
  feeToken?: Address | undefined
  /** Channel operator address advertised by the server. */
  operator?: Address | undefined
  /** Whether the server accepts TIP-1166 configurable account (`0x05`) vouchers. */
  configurableVouchers?: boolean | undefined
  /** Server bootstrap snapshot for a reusable session channel. */
  sessionSnapshot?: SessionSnapshot | undefined
}

/** Dependencies used to resolve a challenge into typed credential-planning data. */
export type ResolveChallengeContextParameters = {
  /** Whether to accept a noncanonical escrow advertised by the server. @default false */
  allowCustomEscrow?: boolean | undefined
  /** Challenge received from the 402 response. */
  challenge: Challenge.Challenge
  /** Optional local escrow override. */
  escrowOverride?: Address | undefined
  /** Permitted payment chains, checked before resolution when known and again before signing. */
  allowedChainIds?: readonly number[] | undefined
  /** Resolves the viem client for the challenge chain. */
  getClient(parameters: { chainId?: number | undefined }): Client | Promise<Client>
}

/** Reads TIP-1034 channel state for a recovery candidate. */
export type ReadReusableChannelState = (
  client: Client,
  channelId: Hex,
  escrow: Address,
) => Promise<Chain.ChannelState>

/** Expected request fields used to prove a descriptor belongs to the current challenge. */
export type ReusableChannelExpectation = {
  /** Chain ID used in the TIP-1034 channel ID derivation. */
  chainId: number
  /** Escrow precompile address used in the TIP-1034 channel ID derivation. */
  escrow: Address
  /** Payee expected by the current challenge. */
  payee: Address
  /** Payer address controlled by the local account. */
  payer: Address
  /** Voucher authority resolved from the local account. */
  authorizedSigner: Address
  /** Token expected by the current challenge. */
  token: Address
}

/** Inputs for validating and loading an existing precompile session channel. */
export type ResolveReusableChannelParameters = {
  /** Optional caller/server supplied channel ID. Must match the descriptor-derived ID. */
  channelId?: string | undefined
  /** Viem client used to read on-chain channel state. */
  client: Client
  /** Descriptor required by TIP-1034 vouchers and management transactions. */
  descriptor: Channel.ChannelDescriptor
  /** Expected challenge fields the descriptor must match. */
  expected: ReusableChannelExpectation
  /** Optional state reader for tests or custom clients. Defaults to `Chain.getChannelState`. */
  readChannelState?: ReadReusableChannelState | undefined
}

/** Validated reusable channel data. */
export type ReusableChannel = {
  /** Descriptor-derived TIP-1034 channel ID. */
  channelId: Hex
  /** On-chain channel state proving the channel is open and reusable. */
  state: Chain.ChannelState
}

/** Resolved payment challenge fields used to plan a client-side session credential. */
export type ChallengeContext = {
  amount: bigint
  challenge: Challenge.Challenge
  chainId: number
  client: Client
  /** Whether the server accepts TIP-1166 configurable account (`0x05`) vouchers. */
  configurableVouchers?: boolean | undefined
  escrow: Address
  feePayer?: boolean | undefined
  feeToken?: Address | undefined
  key: string
  operator?: Address | undefined
  payee: Address
  snapshot?: SessionSnapshot | undefined
  /** Server-provided raw deposit hint for opening a channel, before local maxDeposit capping. */
  suggestedDepositRaw?: string | undefined
  token: Address
}

/** Inputs used to choose the next client-side session credential operation. */
export type PlanCredentialParameters = {
  account: ViemAccount
  /** Channel previously stored for this challenge scope, fetched by the caller. */
  entry: ChannelEntry | undefined
  context?: SessionContext | undefined
  decimals: number
  maxDeposit?: bigint | undefined
  resolved: ChallengeContext
}

/** Inputs used to derive reusable-channel recovery context from caller context and server hints. */
export type ResolveRecoverContextParameters = {
  /** Caller-provided low-level session context, when present. */
  context?: SessionContext | undefined
  /** Server-provided session snapshot, when present. */
  snapshot?: SessionSnapshot | undefined
}

/** Inputs used to choose the next cumulative authorization for a recovered channel. */
export type ResolveRecoveredCumulativeParameters = {
  /** Caller or stored-channel recovery context. */
  context: DescriptorSessionContext
  /** Token decimals used to parse human-readable context amounts. */
  decimals: number
  /** Current request amount from the active challenge. */
  requestAmount: bigint
  /** Minimum voucher advance the server requires (`minVoucherDelta`), in raw units. */
  minVoucherDelta?: bigint | undefined
  /** Server snapshot for the recovered channel whose signed voucher was verified, when present. */
  snapshot?: SessionSnapshot | undefined
  /** On-chain settled amount used when no local/server accounting is available. */
  settled: bigint
}

/** Inputs used to validate and hydrate a server-provided session snapshot. */
export type HydrateSessionSnapshotParameters = {
  /** Account expected to own the channel and its voucher authority. */
  account: ViemAccount
  /** Viem client used to read authoritative TIP-1034 channel state. */
  client: Client
  /** Snapshot returned by an MPP server bootstrap. */
  snapshot: SessionSnapshot
  /** Optional state reader for deterministic tests. */
  readChannelState?: ReadReusableChannelState | undefined
  /** Optional escrow voucher check (`verifyVoucher` view) for deterministic tests. */
  verifyVoucherOnChain?: typeof Chain.verifyVoucher | undefined
}

/** Validated client channel state reconstructed without local persistence. */
export type HydratedSessionSnapshot = {
  /** Reusable channel entry safe to cache locally. */
  entry: ChannelEntry
  /** Server-accounted delivered spend at bootstrap time. */
  spent: bigint
}

/** Data-first description of the next credential operation the client should execute. */
export type CredentialPlan =
  /** No reusable channel is available, so create an open transaction and initial voucher. */
  | {
      type: 'open'
      account: ViemAccount
      context?: SessionContext | undefined
      maxDeposit?: bigint | undefined
      resolved: ChallengeContext
    }
  /** Rehydrate a known channel from server snapshot or caller descriptor before signing. */
  | {
      type: 'recover'
      account: ViemAccount
      context: DescriptorSessionContext
      decimals: number
      maxDeposit?: bigint | undefined
      resolved: ChallengeContext
    }
  /** Reuse an active cached channel by increasing the cumulative voucher amount. */
  | {
      type: 'voucher'
      account: ViemAccount
      entry: ChannelEntry
      maxDeposit?: bigint | undefined
      resolved: ChallengeContext
    }
  /** Caller supplied an explicit low-level action such as top-up, voucher, or close. */
  | {
      type: 'manual'
      account: ViemAccount
      context: ManualSessionDescriptorContext
      decimals: number
      resolved: ChallengeContext
    }

type ManualCredentialParameters = Pick<
  Extract<CredentialPlan, { type: 'manual' }>,
  'account' | 'context' | 'decimals' | 'resolved'
> & {
  channelId: Hex
  descriptor: Channel.ChannelDescriptor
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readOptionalAddress(value: unknown): Address | undefined {
  return typeof value === 'string' && isAddress(value, { strict: false }) ? value : undefined
}

function readMethodDetails(challenge: Challenge.Challenge): ClientSessionMethodDetails {
  const methodDetails = challenge.request.methodDetails
  if (!isObject(methodDetails)) return {}
  return {
    chainId: typeof methodDetails.chainId === 'number' ? methodDetails.chainId : undefined,
    escrowContract: readOptionalAddress(methodDetails.escrowContract),
    escrow: readOptionalAddress(methodDetails.escrow),
    feePayer: typeof methodDetails.feePayer === 'boolean' ? methodDetails.feePayer : undefined,
    feeToken: readOptionalAddress(methodDetails.feeToken),
    operator: readOptionalAddress(methodDetails.operator),
    configurableVouchers:
      typeof methodDetails.configurableVouchers === 'boolean'
        ? methodDetails.configurableVouchers
        : undefined,
    sessionSnapshot: Constants.getMethodDetail<SessionSnapshot>(
      methodDetails,
      Constants.MethodDetailKeys.sessionSnapshot,
    ),
  }
}

function readAddress(value: unknown, label: string): Address {
  if (typeof value === 'string' && isAddress(value, { strict: false })) return value
  throw new Error(`tempo session challenge missing ${label}`)
}

function readAmount(value: unknown): bigint {
  if (typeof value === 'string') return BigInt(value)
  throw new Error('tempo session challenge missing amount')
}

function readSuggestedDeposit(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function readMinVoucherDelta(challenge: Challenge.Challenge): bigint {
  const methodDetails = challenge.request.methodDetails
  const value = isObject(methodDetails) ? methodDetails.minVoucherDelta : undefined
  return typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : 0n
}

/** Resolves raw challenge fields into the typed data required by client credential planning. */
export async function resolveChallengeContext(
  parameters: ResolveChallengeContextParameters,
): Promise<ChallengeContext> {
  const { allowCustomEscrow, challenge, escrowOverride, allowedChainIds, getClient } = parameters
  const methodDetails = readMethodDetails(challenge)
  if (methodDetails.chainId !== undefined || allowedChainIds?.length === 0)
    assertAllowedChainId(allowedChainIds, methodDetails.chainId)
  const requestedChainId =
    methodDetails.chainId ?? (allowedChainIds?.length === 1 ? allowedChainIds[0] : undefined)
  const client = await getClient({ chainId: requestedChainId })
  assertChainId(client, requestedChainId)
  const chainId = requestedChainId ?? client.chain?.id
  assertAllowedChainId(allowedChainIds, chainId)
  if (!chainId) throw new Error('No chainId configured for TIP-1034 session challenge.')

  const escrow = resolveEscrow(challenge, escrowOverride, allowCustomEscrow)
  const payee = readAddress(challenge.request.recipient, 'recipient')
  const token = readAddress(challenge.request.currency, 'currency')

  return {
    amount: readAmount(challenge.request.amount),
    challenge,
    chainId,
    client,
    ...(methodDetails.configurableVouchers !== undefined
      ? { configurableVouchers: methodDetails.configurableVouchers }
      : {}),
    escrow,
    feePayer: methodDetails.feePayer,
    feeToken: methodDetails.feeToken,
    key: channelKey({ payee, token, escrow, chainId }),
    operator: methodDetails.operator,
    payee,
    snapshot: methodDetails.sessionSnapshot,
    suggestedDepositRaw: readSuggestedDeposit(challenge.request.suggestedDeposit),
    token,
  }
}

/** Validates descriptor identity and reads open channel state for client-side recovery. */
export async function resolveReusableChannel(
  parameters: ResolveReusableChannelParameters,
): Promise<ReusableChannel> {
  const {
    channelId,
    client,
    descriptor,
    expected,
    readChannelState = Chain.getChannelState,
  } = parameters
  const expectedChannelId = Channel.computeId({
    ...descriptor,
    chainId: expected.chainId,
    escrow: expected.escrow,
  })

  assertReusableChannelDescriptor({
    channelId,
    descriptor,
    expectedChannelId,
    payee: expected.payee,
    payer: expected.payer,
    authorizedSigner: expected.authorizedSigner,
    token: expected.token,
  })

  const state = await readChannelState(client, expectedChannelId, expected.escrow)
  if (state.deposit === 0n)
    throw new Error(`Channel ${expectedChannelId} cannot be reused (closed or not found on-chain).`)
  if (state.closeRequestedAt !== 0)
    throw new Error(`Channel ${expectedChannelId} cannot be reused (pending close request).`)

  return { channelId: expectedChannelId, state }
}

/**
 * Returns the deposit to plan a voucher or top-up against: the local deposit, raised to a higher
 * deposit the server reports only as far as the channel's on-chain state confirms it. The chain is
 * read only when the local deposit cannot fund `required`.
 */
export async function resolveConfirmedDeposit(parameters: {
  /** Local channel entry. */
  channel: Pick<ChannelEntry, 'channelId' | 'deposit' | 'escrow'>
  /** Viem client for the channel's chain. */
  client: Client
  /** Optional state reader for deterministic tests. */
  readChannelState?: ReadReusableChannelState | undefined
  /** Deposit the server reports. */
  reported: bigint
  /** Cumulative amount the next voucher needs funded. */
  required: bigint
}): Promise<bigint> {
  const {
    channel,
    client,
    readChannelState = Chain.getChannelState,
    reported,
    required,
  } = parameters
  if (reported <= channel.deposit || required <= channel.deposit) return channel.deposit
  const { deposit } = await readChannelState(client, channel.channelId, channel.escrow)
  return deposit > channel.deposit ? deposit : channel.deposit
}

function assertReusableChannelDescriptor(parameters: {
  channelId?: string | undefined
  descriptor: Channel.ChannelDescriptor
  expectedChannelId: string
  payee: Address
  payer: Address
  authorizedSigner: Address
  token: Address
}) {
  const { authorizedSigner, channelId, descriptor, expectedChannelId, payee, payer, token } =
    parameters
  if (channelId && channelId.toLowerCase() !== expectedChannelId.toLowerCase())
    throw new Error('context channelId does not match descriptor')
  if (!isSameAddress(descriptor.payee, payee))
    throw new Error('context descriptor payee does not match challenge')
  if (!isSameAddress(descriptor.token, token))
    throw new Error('context descriptor token does not match challenge')
  if (!isSameAddress(descriptor.payer, payer))
    throw new Error('context descriptor payer does not match account')
  if (!isSameAddress(Channel.resolveAuthorizedSigner(descriptor), authorizedSigner))
    throw new Error('context descriptor authorizedSigner does not match account')
}

/** Resolves descriptor-based recovery data, preferring caller context over server hints. */
export function resolveRecoverContext(
  parameters: ResolveRecoverContextParameters,
): DescriptorSessionContext | undefined {
  const { context, snapshot } = parameters
  const descriptor = context?.descriptor ?? snapshot?.descriptor
  if (!descriptor) return undefined
  return {
    ...context,
    channelId: context?.channelId ?? snapshot?.channelId,
    descriptor,
  }
}

/**
 * Resolves a voucher boundary that can satisfy the resumed request.
 *
 * The snapshot must already carry a verified signed voucher for `acceptedCumulative`. The result
 * never exceeds the higher of that voucher and the settled amount, plus the larger of the request
 * amount and the server's minimum voucher advance, since `requiredCumulative` and `spent` are
 * not signed.
 */
export function resolveRecoveredCumulative(
  parameters: ResolveRecoveredCumulativeParameters,
): bigint {
  const { context, decimals, minVoucherDelta = 0n, requestAmount, snapshot, settled } = parameters

  if (snapshot) {
    const accepted = BigInt(snapshot.acceptedCumulative)
    const advance = minVoucherDelta > requestAmount ? minVoucherDelta : requestAmount
    const ceiling = (accepted > settled ? accepted : settled) + advance
    const proposed = [
      accepted,
      BigInt(snapshot.requiredCumulative),
      BigInt(snapshot.spent) + requestAmount,
      settled,
    ].reduce((highest, value) => (value > highest ? value : highest), 0n)
    return proposed > ceiling ? ceiling : proposed
  }

  const contextCumulative = parseOptionalContextAmount(context, decimals, 'cumulativeAmount')
  if (contextCumulative !== undefined) return contextCumulative + requestAmount
  return settled + requestAmount
}

/**
 * Checks a server snapshot's amounts against its highest signed voucher. Throws when the voucher is
 * missing or does not prove `acceptedCumulative`.
 */
export async function verifySessionSnapshotVoucher(
  parameters: Omit<HydrateSessionSnapshotParameters, 'readChannelState'>,
): Promise<void> {
  const { account, client, snapshot, verifyVoucherOnChain = Chain.verifyVoucher } = parameters
  const signed = snapshot.highestVoucher
  if (!signed) throw new Error('session snapshot is missing its highest signed voucher')
  if (signed.channelId.toLowerCase() !== snapshot.channelId.toLowerCase())
    throw new Error('session snapshot voucher channelId does not match snapshot channelId')

  const acceptedCumulative = BigInt(snapshot.acceptedCumulative)
  const voucherCumulative = BigInt(signed.cumulativeAmount)
  const snapshotDeposit = BigInt(snapshot.deposit)
  const snapshotSettled = BigInt(snapshot.settled)
  const spent = BigInt(snapshot.spent)
  if (voucherCumulative !== acceptedCumulative)
    throw new Error('session snapshot voucher amount does not match acceptedCumulative')
  if (spent > acceptedCumulative)
    throw new Error('session snapshot spent exceeds acceptedCumulative')
  if (snapshotSettled > snapshotDeposit)
    throw new Error('session snapshot settled amount exceeds deposit')

  const highestVoucher = {
    channelId: signed.channelId,
    cumulativeAmount: voucherCumulative,
    signature: signed.signature,
  }
  const voucherSigner = Channel.resolveAuthorizedSigner(snapshot.descriptor)
  // A configurable account signer's vouchers carry its config: the one recorded at open (the
  // channel salt) when it had a commitment then, else its version-zero config. The salt alone
  // cannot show that the channel opened with no commitment, so only the escrow's `verifyVoucher`
  // view, which knows the opening commitment, may accept a voucher that does not match the salt.
  const configurable = isConfigurableSigner(account)
  const valid =
    Voucher.verifyVoucher(
      snapshot.escrow,
      snapshot.chainId,
      highestVoucher,
      voucherSigner,
      configurable ? { configurable: true, openingCommitment: snapshot.descriptor.salt } : {},
    ) ||
    (configurable &&
      (await verifyVoucherOnChain(
        client,
        {
          descriptor: snapshot.descriptor,
          cumulativeAmount: voucherCumulative,
          signature: highestVoucher.signature,
        },
        snapshot.escrow,
      ).catch(() => false)))
  if (!valid) throw new Error('session snapshot highest voucher signature is invalid')
}

/** Checks a server snapshot against its signed voucher and current TIP-1034 state. */
export async function hydrateSessionSnapshot(
  parameters: HydrateSessionSnapshotParameters,
): Promise<HydratedSessionSnapshot> {
  const { account, client, readChannelState, snapshot } = parameters
  await verifySessionSnapshotVoucher(parameters)
  const acceptedCumulative = BigInt(snapshot.acceptedCumulative)
  const spent = BigInt(snapshot.spent)

  const reusable = await resolveReusableChannel({
    channelId: snapshot.channelId,
    client,
    descriptor: snapshot.descriptor,
    expected: {
      chainId: snapshot.chainId,
      escrow: snapshot.escrow,
      payee: snapshot.descriptor.payee,
      payer: account.address,
      authorizedSigner: resolveAuthorizedSigner(account),
      token: snapshot.descriptor.token,
    },
    readChannelState,
  })
  // `requiredCumulative` is a boundary the server asks for, not a signed voucher, so only the
  // verified voucher and the settled amount become cached authorization.
  const cumulativeAmount =
    acceptedCumulative > reusable.state.settled ? acceptedCumulative : reusable.state.settled
  if (cumulativeAmount > reusable.state.deposit)
    throw new Error('recovered session cumulative amount exceeds on-chain channel deposit')

  return {
    entry: {
      channelId: reusable.channelId,
      cumulativeAmount,
      deposit: reusable.state.deposit,
      descriptor: snapshot.descriptor,
      escrow: snapshot.escrow,
      chainId: snapshot.chainId,
      opened: true,
    },
    spent,
  }
}

/** Returns whether `account` can satisfy the descriptor's voucher authority. */
export function canSignDescriptor(
  account: ViemAccount,
  descriptor: Channel.ChannelDescriptor,
): boolean {
  // Only the payer can deposit into and voucher against its own channel.
  if (!isSameAddress(account.address, descriptor.payer)) return false
  return isSameAddress(
    resolveAuthorizedSigner(account),
    Channel.resolveAuthorizedSigner(descriptor),
  )
}

/** Chooses the next credential plan from local channel cache and optional caller context. */
export function planCredential(parameters: PlanCredentialParameters): CredentialPlan {
  const { account, entry, context, decimals, maxDeposit, resolved } = parameters

  if (hasSessionAction(context)) {
    if (!hasManualSessionDescriptor(context))
      throw new Error('descriptor required for TIP-1034 session action')
    return {
      type: 'manual',
      account,
      context,
      decimals,
      resolved,
    }
  }

  if (!entry && context?.channelId && !context.descriptor)
    throw new Error('descriptor required to reuse TIP-1034 channel')
  const recoverContext = resolveRecoverContext({ context, snapshot: resolved.snapshot })
  if (!entry && recoverContext && canSignDescriptor(account, recoverContext.descriptor)) {
    return {
      type: 'recover',
      account,
      context: recoverContext,
      decimals,
      maxDeposit,
      resolved,
    }
  }
  if (entry?.opened && canSignDescriptor(account, entry.descriptor))
    return { type: 'voucher', account, entry, maxDeposit, resolved }
  return { type: 'open', account, context, maxDeposit, resolved }
}

/** Executes a credential plan and returns the concrete session credential payload. */
export async function executeCredentialPlan(
  plan: CredentialPlan,
  sink: ChannelSink,
  autoSwap: AutoSwap.resolve.Resolved | false = false,
): Promise<SessionCredentialPayload> {
  switch (plan.type) {
    case 'open':
      return open(plan, sink, autoSwap)
    case 'recover':
      return recover(plan, sink)
    case 'voucher':
      return voucher(plan, sink)
    case 'manual':
      return manual(plan, sink, autoSwap)
  }
}

async function resolveAutoSwapCalls(
  autoSwap: AutoSwap.resolve.Resolved | false,
  parameters: {
    account: Address
    amountOut: bigint
    client: Client
    tokenOut: Address
  },
): Promise<readonly TempoChannelCall[] | undefined> {
  if (!autoSwap) return undefined
  return (await AutoSwap.findCalls(parameters.client, {
    account: parameters.account,
    amountOut: parameters.amountOut,
    tokenOut: parameters.tokenOut,
    tokenIn: autoSwap.tokenIn,
    slippage: autoSwap.slippage,
    maxAmountIn: autoSwap.maxAmountIn,
  })) as readonly TempoChannelCall[] | undefined
}

/**
 * Throws an error that links to the MACH onramp when a MACH channel deposit exceeds the
 * account's MACH balance, rather than signing a transaction that can only revert.
 */
async function assertMachineTokenDeposit(
  autoSwap: AutoSwap.resolve.Resolved | false,
  parameters: { account: Address; amount: bigint; chainId: number; client: Client; token: Address },
): Promise<void> {
  const { account, amount, chainId, client, token } = parameters
  if (autoSwap || !MachineTokenCharge.isMachineToken({ chainId, currency: token })) return
  const error = await MachineTokenCharge.getInsufficientBalanceError(client, {
    account,
    amount,
    chainId,
  })
  if (error) throw error
}

async function open(
  plan: Extract<CredentialPlan, { type: 'open' }>,
  sink: ChannelSink,
  autoSwap: AutoSwap.resolve.Resolved | false,
): Promise<SessionCredentialPayload> {
  const { account, resolved } = plan
  // Servers without TIP-1166 support reject configurable account vouchers, so fail before the
  // open transaction locks a deposit.
  if (isConfigurableSigner(account) && resolved.configurableVouchers !== true)
    throw new Errors.ConfigurableVouchersUnsupportedError({ signer: account.address })
  const deposit = resolveOpeningDeposit({
    contextDepositRaw: plan.context?.depositRaw,
    maxDeposit: plan.maxDeposit,
    requestAmount: resolved.amount,
    suggestedDepositRaw: resolved.suggestedDepositRaw,
  })
  await assertMachineTokenDeposit(autoSwap, {
    account: account.address,
    amount: deposit,
    chainId: resolved.chainId,
    client: resolved.client,
    token: resolved.token,
  })
  const payload = await createOpenPayload(resolved.client, account, {
    chainId: resolved.chainId,
    deposit,
    escrow: resolved.escrow,
    feePayer: resolved.feePayer,
    feeToken: await resolveChannelFeeToken(account.address, resolved),
    initialAmount: resolved.amount,
    operator: resolved.operator,
    payee: resolved.payee,
    prefixCalls: await resolveAutoSwapCalls(autoSwap, {
      account: account.address,
      amountOut: deposit,
      client: resolved.client,
      tokenOut: resolved.token,
    }),
    token: resolved.token,
  })
  await storeChannelEntry(sink, {
    channelId: payload.channelId,
    cumulativeAmount: resolved.amount,
    deposit,
    descriptor: payload.descriptor,
    escrow: resolved.escrow,
    chainId: resolved.chainId,
    opened: true,
  })
  return payload
}

async function recover(
  plan: Extract<CredentialPlan, { type: 'recover' }>,
  sink: ChannelSink,
): Promise<SessionCredentialPayload> {
  const { account, context, decimals, maxDeposit, resolved } = plan
  const { descriptor } = context
  const reusable = await resolveReusableChannel({
    channelId: context.channelId,
    client: resolved.client,
    descriptor,
    expected: {
      chainId: resolved.chainId,
      escrow: resolved.escrow,
      payee: resolved.payee,
      payer: account.address,
      authorizedSigner: resolveAuthorizedSigner(account),
      token: resolved.token,
    },
  })
  // A snapshot without a valid signed voucher for this channel cannot raise authorization. The
  // voucher is checked against the channel's own descriptor, escrow and chain rather than the
  // ones the snapshot names, so only this channel's authorized signer can vouch for it.
  const snapshot =
    resolved.snapshot &&
    typeof resolved.snapshot.channelId === 'string' &&
    resolved.snapshot.channelId.toLowerCase() === reusable.channelId.toLowerCase() &&
    (await verifySessionSnapshotVoucher({
      account,
      client: resolved.client,
      snapshot: {
        ...resolved.snapshot,
        chainId: resolved.chainId,
        descriptor,
        escrow: resolved.escrow,
      },
    }).then(
      () => true,
      () => false,
    ))
      ? resolved.snapshot
      : undefined
  const cumulativeAmount = resolveRecoveredCumulative({
    context,
    decimals,
    minVoucherDelta: readMinVoucherDelta(resolved.challenge),
    requestAmount: resolved.amount,
    settled: reusable.state.settled,
    snapshot,
  })
  if (cumulativeAmount > reusable.state.deposit)
    throw new Error('recovered voucher amount exceeds on-chain channel deposit')
  assertWithinMaxDeposit(cumulativeAmount, maxDeposit)
  const payload = await createVoucherPayload(
    resolved.client,
    account,
    descriptor,
    cumulativeAmount,
    resolved.chainId,
    resolved.escrow,
  )
  const current = await sink.store.get(resolved.key)
  await storeChannelEntry(sink, {
    ...(current?.channelId === reusable.channelId && current.uncertainTopUp
      ? { uncertainTopUp: true }
      : {}),
    channelId: reusable.channelId,
    cumulativeAmount,
    deposit: reusable.state.deposit,
    descriptor,
    escrow: resolved.escrow,
    chainId: resolved.chainId,
    opened: true,
  })
  return payload
}

async function voucher(
  plan: Extract<CredentialPlan, { type: 'voucher' }>,
  sink: ChannelSink,
): Promise<SessionCredentialPayload> {
  const { account, entry, resolved } = plan
  const cumulativeAmount = entry.cumulativeAmount + resolved.amount
  assertWithinMaxDeposit(cumulativeAmount, plan.maxDeposit)
  const payload = await createVoucherPayload(
    resolved.client,
    account,
    entry.descriptor,
    cumulativeAmount,
    resolved.chainId,
    resolved.escrow,
  )
  entry.cumulativeAmount = cumulativeAmount
  await storeChannelEntry(sink, entry)
  return payload
}

async function manual(
  plan: Extract<CredentialPlan, { type: 'manual' }>,
  sink: ChannelSink,
  autoSwap: AutoSwap.resolve.Resolved | false,
): Promise<SessionCredentialPayload> {
  const { account, context, decimals, resolved } = plan
  const { descriptor } = context
  const channelId = Channel.computeId({
    ...descriptor,
    chainId: resolved.chainId,
    escrow: resolved.escrow,
  })
  assertReusableChannelDescriptor({
    channelId: context.channelId,
    descriptor,
    expectedChannelId: channelId,
    payee: resolved.payee,
    payer: account.address,
    authorizedSigner: resolveAuthorizedSigner(account),
    token: resolved.token,
  })

  const payload = await executeManualCredential(
    {
      account,
      channelId,
      context,
      decimals,
      descriptor,
      resolved,
    },
    autoSwap,
  )
  await applyCumulative(sink, resolved.key, payload)
  return payload
}

async function executeManualCredential(
  parameters: ManualCredentialParameters,
  autoSwap: AutoSwap.resolve.Resolved | false,
): Promise<SessionCredentialPayload> {
  switch (parameters.context.action) {
    case 'open':
      return manualOpen(parameters)
    case 'topUp':
      return manualTopUp(parameters, autoSwap)
    case 'voucher':
      return manualVoucher(parameters)
    case 'close':
      return manualClose(parameters)
  }
}

async function manualOpen(
  parameters: ManualCredentialParameters,
): Promise<SessionCredentialPayload> {
  const { account, channelId, context, decimals, descriptor, resolved } = parameters
  if (!context.transaction) throw new Error('transaction required for open action')
  const cumulativeAmount = requireContextAmount(context, decimals, 'cumulativeAmount', 'open')
  const voucher = await createVoucherPayload(
    resolved.client,
    account,
    descriptor,
    cumulativeAmount,
    resolved.chainId,
    resolved.escrow,
  )
  return {
    action: 'open',
    type: 'transaction',
    channelId,
    transaction: context.transaction,
    signature: voucher.signature,
    descriptor,
    cumulativeAmount: cumulativeAmount.toString(),
    authorizedSigner: descriptor.authorizedSigner,
  }
}

async function manualTopUp(
  parameters: ManualCredentialParameters,
  autoSwap: AutoSwap.resolve.Resolved | false,
): Promise<SessionCredentialPayload> {
  const { account, channelId, context, decimals, descriptor, resolved } = parameters
  const additionalDeposit = requireContextAmount(context, decimals, 'additionalDeposit', 'topUp')
  if (context.transaction) {
    return {
      action: 'topUp',
      type: 'transaction',
      channelId,
      transaction: context.transaction,
      descriptor,
      additionalDeposit: additionalDeposit.toString(),
    }
  }
  await assertMachineTokenDeposit(autoSwap, {
    account: account.address,
    amount: additionalDeposit,
    chainId: resolved.chainId,
    client: resolved.client,
    token: resolved.token,
  })
  return createTopUpPayload(
    resolved.client,
    account,
    descriptor,
    additionalDeposit,
    resolved.chainId,
    resolved.feePayer,
    resolved.escrow,
    await resolveAutoSwapCalls(autoSwap, {
      account: account.address,
      amountOut: additionalDeposit,
      client: resolved.client,
      tokenOut: resolved.token,
    }),
    await resolveChannelFeeToken(account.address, resolved),
  )
}

/**
 * The fee token for a channel's open or top-up: the one the server names, else the channel token,
 * except MACH, which can't pay fees, so the payer's own stablecoin fee token pays them instead.
 */
async function resolveChannelFeeToken(
  account: Address,
  resolved: {
    chainId: number
    client: Client
    feePayer?: boolean | undefined
    feeToken?: Address | undefined
    token: Address
  },
): Promise<Address | undefined> {
  const { chainId, client, feePayer, feeToken, token } = resolved
  if (!MachineTokenCharge.isMachineToken({ chainId, currency: token })) return feeToken
  // MACH can't pay fees. A sponsor pays them in the server's fee token, or else a default
  // stablecoin, which the server accepts for MACH; an unsponsored payer pays in one it holds.
  if (feePayer) return feeToken ?? machineTokenFeeTokens(chainId)[0]
  return resolveMachineTokenFeeToken({ account, chainId, client, preferred: feeToken })
}

function manualVoucher(parameters: ManualCredentialParameters): Promise<SessionCredentialPayload> {
  const { account, context, decimals, descriptor, resolved } = parameters
  return createVoucherPayload(
    resolved.client,
    account,
    descriptor,
    requireContextAmount(context, decimals, 'cumulativeAmount', 'voucher'),
    resolved.chainId,
    resolved.escrow,
  )
}

function manualClose(parameters: ManualCredentialParameters): Promise<SessionCredentialPayload> {
  const { account, context, decimals, descriptor, resolved } = parameters
  return createClosePayload(
    resolved.client,
    account,
    descriptor,
    requireContextAmount(context, decimals, 'cumulativeAmount', 'close'),
    resolved.chainId,
    resolved.escrow,
  )
}
