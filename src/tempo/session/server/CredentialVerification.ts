import { TxEnvelopeTempo } from 'ox/tempo'
import {
  isAddress,
  isAddressEqual,
  zeroAddress,
  type Account as viem_Account,
  type Address,
  type Hex,
} from 'viem'
import { Actions } from 'viem/tempo'

import type * as Challenge from '../../../Challenge.js'
import {
  AmountExceedsDepositError,
  ChannelClosedError,
  ChannelNotFoundError,
  DeltaTooSmallError,
  InsufficientBalanceError,
  InternalPaymentError,
  InvalidSignatureError,
  VerificationFailedError,
} from '../../../Errors.js'
import * as ConfigurableAccount from '../../internal/configurable-account.js'
import type * as FeePayer from '../../internal/fee-payer.js'
import { paysWithAccessKey, settlementFeeTokens } from '../../internal/fee-token.js'
import * as Chain from '../precompile/Chain.js'
import { readChannelClosedReceiptFields } from '../precompile/Chain.js'
import * as Channel from '../precompile/Channel.js'
import {
  createSessionReceipt,
  parseUint96Amount,
  uint96,
  type ChannelDescriptor,
  type SessionCredentialPayload,
  type SessionReceipt,
  type SignedVoucher,
} from '../precompile/Protocol.js'
import * as Voucher from '../precompile/Voucher.js'
import * as ChannelStore from './ChannelStore.js'
import { getChallengePaymentFields } from './RequestState.js'
import {
  assertSettlementSender,
  getClientAccount,
  maybeSettleScheduled,
  type OnSessionSettlement,
  type OnSessionSettlementFailure,
  reportSessionSettlementFailure,
  trackSendAttempts,
} from './Settlement.js'
import * as SponsorshipLimit from './SponsorshipLimit.js'

/** Returns the effective voucher signer for a TIP-1034 descriptor. */
export function authorizedSigner(descriptor: Channel.ChannelDescriptor): Address {
  return isAddressEqual(descriptor.authorizedSigner, zeroAddress)
    ? descriptor.payer
    : descriptor.authorizedSigner
}

/**
 * Verifies an open credential's initial voucher before its open lands, when the TIP-1166 signer
 * opening commitment is not known yet: the escrow records `descriptor.salt` as the opening
 * commitment when the signer has a config commitment, and none otherwise. After the open, the
 * voucher is verified again against the opening commitment from the receipt.
 */
function verifyOpenVoucher(
  escrow: Address,
  chainId: number,
  voucher: SignedVoucher,
  descriptor: Channel.ChannelDescriptor,
  configurableVouchers: boolean | undefined,
): boolean {
  const signer = authorizedSigner(descriptor)
  if (!configurableVouchers) return Voucher.verifyVoucher(escrow, chainId, voucher, signer)
  return (
    Voucher.verifyVoucher(escrow, chainId, voucher, signer, { configurable: true }) ||
    Voucher.verifyVoucher(escrow, chainId, voucher, signer, {
      configurable: true,
      openingCommitment: descriptor.salt,
    })
  )
}

/** Asserts that a credential payload includes a TIP-1034 descriptor. */
export function assertDescriptor(payload: {
  descriptor?: Channel.ChannelDescriptor | undefined
}): asserts payload is { descriptor: Channel.ChannelDescriptor } {
  if (!payload.descriptor)
    throw new VerificationFailedError({
      reason: 'descriptor required for TIP-1034 session action',
    })
}

/** Asserts that two TIP-1034 descriptors identify the same channel. */
export function assertSameDescriptor(a: Channel.ChannelDescriptor, b: Channel.ChannelDescriptor) {
  if (
    !isAddressEqual(a.payer, b.payer) ||
    !isAddressEqual(a.payee, b.payee) ||
    !isAddressEqual(a.operator, b.operator) ||
    !isAddressEqual(a.token, b.token) ||
    !isAddressEqual(a.authorizedSigner, b.authorizedSigner) ||
    a.salt.toLowerCase() !== b.salt.toLowerCase() ||
    a.expiringNonceHash.toLowerCase() !== b.expiringNonceHash.toLowerCase()
  )
    throw new VerificationFailedError({
      reason: 'credential descriptor does not match stored channel',
    })
}

/**
 * Validates a TIP-1034 descriptor against channel ID, server destination, and token.
 */
export function validateChannelDescriptor(
  descriptor: Channel.ChannelDescriptor,
  channelId: Address | `0x${string}`,
  chainId: number,
  escrow: Address,
  recipient: Address,
  currency: Address,
  expectedOperator?: Address | undefined,
): void {
  const computed = Channel.computeId({ ...descriptor, chainId, escrow })
  if (computed.toLowerCase() !== channelId.toLowerCase()) {
    throw new VerificationFailedError({ reason: 'channel descriptor does not match channelId' })
  }
  if (!isAddressEqual(descriptor.payee, recipient)) {
    throw new VerificationFailedError({
      reason: 'channel descriptor payee does not match server destination',
    })
  }
  if (!isAddressEqual(descriptor.token, currency)) {
    throw new VerificationFailedError({
      reason: 'channel descriptor token does not match server token',
    })
  }
  if (expectedOperator !== undefined && !isAddressEqual(descriptor.operator, expectedOperator)) {
    throw new VerificationFailedError({
      reason: 'channel descriptor operator does not match server operator',
    })
  }
}

/** Accepts the advertised fee token while preserving pre-advertisement direct clients. */
function allowedSponsoredFeeTokens(currency: Address, feeToken?: Address | undefined) {
  if (!feeToken || isAddressEqual(feeToken, currency)) return [currency]
  return [feeToken, currency]
}

/** Validates on-chain channel state before accepting or charging a credential. */
export function validateChannelState(state: Chain.ChannelState, amount?: bigint): void {
  if (state.deposit === 0n) {
    throw new ChannelNotFoundError({ reason: 'channel not funded on-chain' })
  }
  if (state.closeRequestedAt !== 0) {
    throw new ChannelClosedError({ reason: 'channel has a pending close request' })
  }
  if (amount !== undefined && state.deposit - state.settled < amount) {
    throw new InsufficientBalanceError({
      reason: 'channel available balance insufficient for requested amount',
    })
  }
}

/** Asserts that an opening channel covers the route's requested payment. */
export function assertOpenCredentialCoversRequest(parameters: {
  cumulativeAmount: bigint
  openDeposit: bigint
  requestAmount: bigint
}): void {
  const { cumulativeAmount, openDeposit, requestAmount } = parameters
  if (openDeposit < requestAmount)
    throw new VerificationFailedError({ reason: 'open deposit is less than request amount' })
  if (cumulativeAmount < requestAmount)
    throw new VerificationFailedError({ reason: 'voucher amount is less than request amount' })
}

/** Verifies that the credential source is authorized to spend from the channel. */
export function assertCredentialSourceCanSpend(parameters: {
  chainId: number
  channel: Pick<ChannelStore.State, 'authorizedSigner' | 'payer'>
  source?: string | undefined
}): void {
  const sourceAddress = readCredentialSourceAddress(parameters.source, parameters.chainId)
  if (isAddressEqual(sourceAddress, parameters.channel.payer)) return
  throw new VerificationFailedError({
    reason: 'credential source does not match channel payer',
  })
}

/** Binds an opening payment to the payer authenticated by its signed transaction. */
export async function assertCredentialSourceIsPayer(
  source: string | undefined,
  chainId: number,
  payer: Address,
  serializedTransaction: Hex,
  client: Chain.TransactionClient,
) {
  if (source === undefined) return
  if (!isAddressEqual(readCredentialSourceAddress(source, chainId), payer))
    throw new VerificationFailedError({
      reason: 'credential source does not match transaction payer',
    })
  let valid = false
  try {
    const { signature, keyAuthorization } = TxEnvelopeTempo.deserialize(
      serializedTransaction as TxEnvelopeTempo.Serialized,
    )
    const signer =
      signature?.type === 'configurable'
        ? null
        : SponsorshipLimit.verifiedPayer(serializedTransaction, {
            // A key that a TIP-1166 configurable account authorizes proves the payer only against
            // the payer's on-chain config commitment.
            configCommitment:
              signature?.type === 'keychain' &&
              keyAuthorization?.signature?.type === 'configurable' &&
              isAddressEqual(signature.userAddress, payer)
                ? await readConfigCommitment(client, payer)
                : undefined,
          })
    if (signature?.type === 'configurable')
      valid = await verifyConfigurableTransactionPayer(serializedTransaction, payer, client)
    else if (signer && signature?.type !== 'keychain') valid = isAddressEqual(signer, payer)
    else if (
      signer &&
      signature?.type === 'keychain' &&
      isAddressEqual(signature.userAddress, payer)
    ) {
      if (keyAuthorization)
        valid =
          isAddressEqual(signer, payer) &&
          // T1C rejects a wildcard chain ID; configurable accounts exist only from T14, so their
          // grants must name this chain.
          (keyAuthorization.chainId === BigInt(chainId) ||
            (keyAuthorization.chainId === 0n &&
              keyAuthorization.signature?.type !== 'configurable')) &&
          (keyAuthorization.expiry == null || keyAuthorization.expiry > Date.now() / 1_000)
      else {
        const metadata = await Actions.accessKey.getMetadata(client, {
          account: payer,
          accessKey: signer,
        })
        valid = !metadata.isRevoked && metadata.expiry > BigInt(Math.floor(Date.now() / 1_000))
      }
    }
  } catch (error) {
    // A config commitment read failed: retryable, never authenticated.
    if (error instanceof InternalPaymentError) throw error
    // Unavailable authorization state cannot authenticate a claimed identity.
  }
  if (!valid)
    throw new VerificationFailedError({
      reason: 'credential source is not authenticated by transaction signature',
    })
}

/**
 * Authenticates a TIP-1107 configurable account transaction signature as `payer`: the envelope must
 * name `payer`, its config must match the payer's on-chain commitment (or, when the payer has none,
 * be the version-zero config that derives its address, which the transaction registers), and its
 * owner approvals over the transaction's sign payload must reach the threshold.
 */
async function verifyConfigurableTransactionPayer(
  serializedTransaction: Hex,
  payer: Address,
  client: Chain.TransactionClient,
): Promise<boolean> {
  if (!/^0x7[68][0-9a-fA-F]+$/.test(serializedTransaction)) return false
  const { from: _claimedSender, ...fields } = TxEnvelopeTempo.deserialize(
    serializedTransaction as TxEnvelopeTempo.Serialized,
  )
  const { signature } = fields
  if (signature?.type !== 'configurable') return false
  if (!isAddressEqual(signature.account, payer)) return false
  const commitment = await readConfigCommitment(client, payer)
  return ConfigurableAccount.verify(signature, {
    account: payer,
    commitment,
    payload: TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(fields)),
  })
}

/**
 * Reads `account`'s TIP-1107 config commitment. A failed read proves nothing either way, so it
 * throws a retryable error rather than rejecting or accepting the signature.
 */
async function readConfigCommitment(client: Chain.TransactionClient, account: Address) {
  try {
    return await Actions.accounts.getConfigCommitment(client, { account })
  } catch (cause) {
    throw new InternalPaymentError({ cause, retryAfter: 1 })
  }
}

function readCredentialSourceAddress(source: string | undefined, chainId: number): Address {
  const prefix = `did:pkh:eip155:${chainId}:`
  if (!source?.startsWith(prefix))
    throw new VerificationFailedError({ reason: 'credential source does not match channel' })
  const address = source.slice(prefix.length)
  if (isAddress(address, { strict: false })) return address
  throw new VerificationFailedError({ reason: 'invalid credential source' })
}

const sessionCredentialActions = [
  'open',
  'topUp',
  'voucher',
  'close',
] as const satisfies readonly SessionCredentialPayload['action'][]
const sessionCredentialActionSet = new Set<string>(sessionCredentialActions)

/** Shared action and channel fields required on every session credential payload. */
export type SessionCredentialPayloadHeader = {
  /** Credential action discriminator. */
  action: SessionCredentialPayload['action']
  /** Channel ID the credential acts on. */
  channelId: Hex
}

type SessionCredentialPayloadData = {
  candidate: Record<string, unknown>
  header: SessionCredentialPayloadHeader
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

function isSessionCredentialAction(value: unknown): value is SessionCredentialPayload['action'] {
  return typeof value === 'string' && sessionCredentialActionSet.has(value)
}

function isHex(value: unknown): value is Hex {
  return typeof value === 'string' && /^0x[0-9a-fA-F]*$/.test(value)
}

function isHash(value: unknown): value is Hex {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value)
}

function readAddress(value: unknown, field: string): Address {
  if (typeof value === 'string' && isAddress(value, { strict: false })) return value
  throw new VerificationFailedError({ reason: `invalid session credential ${field}` })
}

function readHash(value: unknown, field: string): Hex {
  if (isHash(value)) return value
  throw new VerificationFailedError({ reason: `invalid session credential ${field}` })
}

function readHex(value: unknown, field: string): Hex {
  if (isHex(value)) return value
  throw new VerificationFailedError({ reason: `invalid session credential ${field}` })
}

function readRawAmount(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value))
    throw new VerificationFailedError({ reason: `invalid session credential ${field}` })
  // Preserve the wire spelling; only significant digits count toward the uint96 limit.
  if (parseUint96Amount(value.replace(/^0+(?=\d)/, '')) === undefined)
    throw new VerificationFailedError({
      reason: `session credential ${field} outside uint96 bounds`,
    })
  return value
}

function readPayloadObject(payload: unknown): Record<string, unknown> {
  if (!isObject(payload))
    throw new VerificationFailedError({ reason: 'invalid session credential payload' })
  return payload
}

function readDescriptor(value: unknown): ChannelDescriptor {
  if (value === undefined)
    throw new VerificationFailedError({
      reason: 'descriptor required for TIP-1034 session action',
    })
  const candidate = readPayloadObject(value)
  return {
    payer: readAddress(candidate.payer, 'descriptor.payer'),
    payee: readAddress(candidate.payee, 'descriptor.payee'),
    operator: readAddress(candidate.operator, 'descriptor.operator'),
    token: readAddress(candidate.token, 'descriptor.token'),
    salt: readHash(candidate.salt, 'descriptor.salt'),
    authorizedSigner: readAddress(candidate.authorizedSigner, 'descriptor.authorizedSigner'),
    expiringNonceHash: readHash(candidate.expiringNonceHash, 'descriptor.expiringNonceHash'),
  }
}

function readPayloadHeader(payload: unknown): SessionCredentialPayloadData {
  const candidate = readPayloadObject(payload)
  if (!isSessionCredentialAction(candidate.action)) {
    throw new VerificationFailedError({ reason: 'invalid session credential action' })
  }
  return {
    candidate,
    header: {
      action: candidate.action,
      channelId: ChannelStore.normalizeChannelId(readHash(candidate.channelId, 'channelId')),
    },
  }
}

/** Validates the action discriminator for a TIP-1034 session credential payload. */
export function requireSessionCredentialAction(
  payload: unknown,
): SessionCredentialPayload['action'] {
  const candidate = readPayloadObject(payload)
  if (!isSessionCredentialAction(candidate.action)) {
    throw new VerificationFailedError({ reason: 'invalid session credential action' })
  }
  return candidate.action
}

/** Validates the shared action and channel fields for a TIP-1034 session credential payload. */
export function requireSessionCredentialPayloadHeader(
  payload: unknown,
): SessionCredentialPayloadHeader {
  return readPayloadHeader(payload).header
}

/** Validates action-specific fields for a TIP-1034 session credential payload. */
export function requireSessionCredentialPayload(payload: unknown): SessionCredentialPayload {
  const { candidate, header } = readPayloadHeader(payload)
  switch (header.action) {
    case 'open':
      return {
        action: 'open',
        type: readTransactionType(candidate.type),
        channelId: header.channelId,
        transaction: readHex(candidate.transaction, 'transaction'),
        signature: readHex(candidate.signature, 'signature'),
        descriptor: readDescriptor(candidate.descriptor),
        cumulativeAmount: readRawAmount(candidate.cumulativeAmount, 'cumulativeAmount'),
        ...(candidate.authorizedSigner === undefined
          ? {}
          : {
              authorizedSigner: readAddress(candidate.authorizedSigner, 'authorizedSigner'),
            }),
      }
    case 'topUp':
      return {
        action: 'topUp',
        type: readTransactionType(candidate.type),
        channelId: header.channelId,
        transaction: readHex(candidate.transaction, 'transaction'),
        descriptor: readDescriptor(candidate.descriptor),
        additionalDeposit: readRawAmount(candidate.additionalDeposit, 'additionalDeposit'),
      }
    case 'voucher':
      return {
        action: 'voucher',
        channelId: header.channelId,
        descriptor: readDescriptor(candidate.descriptor),
        cumulativeAmount: readRawAmount(candidate.cumulativeAmount, 'cumulativeAmount'),
        signature: readHex(candidate.signature, 'signature'),
      }
    case 'close':
      return {
        action: 'close',
        channelId: header.channelId,
        descriptor: readDescriptor(candidate.descriptor),
        cumulativeAmount: readRawAmount(candidate.cumulativeAmount, 'cumulativeAmount'),
        signature: readHex(candidate.signature, 'signature'),
        closeSignature: readHex(candidate.closeSignature, 'closeSignature'),
      }
  }
}

function readTransactionType(value: unknown): 'transaction' {
  if (value === 'transaction') return value
  throw new VerificationFailedError({ reason: 'invalid session credential transaction type' })
}

/** Shared inputs required to broadcast a verified precompile session credential payload. */
export type BroadcastCredentialPayloadParameters = {
  /** Optional account override used for payee-side close settlement. */
  account?: viem_Account | undefined
  /** Challenge echoed by the credential. */
  challenge: Challenge.Challenge
  /** Milliseconds before voucher verification refreshes on-chain channel state. */
  channelStateTtl: number
  /** Chain ID used for channel ID derivation and voucher domain separation. */
  chainId: number
  /** viem client used for precompile reads and transaction broadcasts. */
  client: Chain.TransactionClient
  /** Optional payer identifier from the HTTP credential source field. */
  credentialSource?: string | undefined
  /** TIP20EscrowChannel precompile address for this session method. */
  escrow: Address
  /** Operator address advertised in the HMAC-bound challenge details. */
  expectedOperator?: Address | undefined
  /** Fee-payer account, or `true` when the client transport delegates co-signing to a hosted relay. */
  feePayer?: viem_Account | true | undefined
  /** Optional policy for fee-sponsored close/open/top-up transactions. */
  feePayerPolicy?: Partial<FeePayer.Policy> | undefined
  /** Optional fee token override for sponsored management and settlement transactions. */
  feeToken?: Address | undefined
  /**
   * Whether to accept TIP-1166 configurable account (`0x05`) vouchers and close authorizations.
   * See `session.Parameters.configurableVouchers`.
   * @default false
   */
  configurableVouchers?: boolean | undefined
  /** Last successful on-chain refresh timestamp per channel ID. */
  lastOnChainVerified: Map<Hex, number>
  /** Minimum allowed voucher delta in raw units. */
  minVoucherDelta: bigint
  /** Daily limit a sponsored close that captures nothing new counts against. See `session.Parameters.sponsorshipLimit`. */
  sponsorshipLimit?: SponsorshipLimit.Resolved | undefined
  /** Callback invoked after an on-chain settlement or close transaction is confirmed. */
  onSessionSettlement?: OnSessionSettlement | undefined
  /** Callback invoked when a scheduled settlement or close transaction fails. */
  onSessionSettlementFailure?: OnSessionSettlementFailure | undefined
  /** Discriminated session credential payload to verify. */
  payload: SessionCredentialPayload
  /** Whether an open or voucher credential must add new funds for this request. */
  requireVoucherAdvance?: boolean | undefined
  /** Server-side channel store. */
  store: ChannelStore.ChannelStore
  /** Maximum age of verified on-chain state a voucher may be accepted against. See `session.Parameters`. @default 0 */
  voucherStateMaxAge?: number | undefined
  /** Request price a voucher credential pays in the same store update that accepts it. */
  chargeAmount?: bigint | undefined
  /** Durable delivery key for an SSE request charged before its first item. */
  prepaidRefundKey?: string | undefined
  /** Called with the stored channel after `chargeAmount` was charged. */
  onCharged?: ((channel: ChannelStore.State) => void) | undefined
}

/** Narrows shared credential broadcast inputs to one payload action. */
export type BroadcastCredentialActionParameters<action extends SessionCredentialPayload['action']> =
  Omit<BroadcastCredentialPayloadParameters, 'payload'> & {
    /** Credential payload for the selected action. */
    payload: Extract<SessionCredentialPayload, { action: action }>
  }

/** Inputs for broadcasting an open transaction credential and initial voucher. */
export type OpenCredentialActionParameters = BroadcastCredentialActionParameters<'open'>

/** Inputs for broadcasting a top-up transaction credential. */
export type TopUpCredentialActionParameters = BroadcastCredentialActionParameters<'topUp'>

/** Inputs for broadcasting and accepting an incremental voucher credential. */
export type VoucherCredentialActionParameters = BroadcastCredentialActionParameters<'voucher'>

/** Inputs for broadcasting and settling a cooperative close credential. */
export type CloseCredentialActionParameters = BroadcastCredentialActionParameters<'close'>

const refreshOnChainVerificationCache = {
  close: false,
  open: true,
  topUp: true,
  voucher: false,
} satisfies Record<SessionCredentialPayload['action'], boolean>

/** Inputs for validating a session credential without applying its state transition. */
export type ValidateCredentialPayloadParameters = Pick<
  BroadcastCredentialPayloadParameters,
  | 'account'
  | 'channelStateTtl'
  | 'chainId'
  | 'client'
  | 'configurableVouchers'
  | 'credentialSource'
  | 'escrow'
  | 'expectedOperator'
  | 'feePayer'
  | 'feePayerPolicy'
  | 'feeToken'
  | 'lastOnChainVerified'
  | 'minVoucherDelta'
  | 'payload'
  | 'store'
  | 'challenge'
  | 'voucherStateMaxAge'
> & {
  /** Allows terminal broadcast to recover accepted funds before rejecting a pending close. */
  allowPendingClose?: boolean | undefined
}

/** Non-mutating result produced by session credential validation. */
export type CredentialPayloadValidation = {
  /** Session action validated from the credential. */
  action: SessionCredentialPayload['action']
  /** Normalized channel ID targeted by the credential. */
  channelId: Hex
}

/** Validates all action-specific session credential invariants without changing payment state. */
export async function validateCredentialPayload(
  parameters: ValidateCredentialPayloadParameters,
): Promise<CredentialPayloadValidation> {
  const { payload } = parameters
  switch (payload.action) {
    case 'open':
      await validateOpenCredential(parameters, payload)
      break
    case 'topUp':
      await validateTopUpCredential(parameters, payload)
      break
    case 'voucher':
      await validateVoucherCredential(parameters, payload)
      break
    case 'close':
      await validateCloseCredential(parameters, payload)
      break
  }
  return { action: payload.action, channelId: ChannelStore.normalizeChannelId(payload.channelId) }
}

async function validateOpenCredential(
  parameters: ValidateCredentialPayloadParameters,
  payload: Extract<SessionCredentialPayload, { action: 'open' }>,
) {
  const { challenge, chainId, client, escrow } = parameters
  const request = getChallengePaymentFields(challenge)
  const expectedOperator = parameters.expectedOperator ?? zeroAddress
  const cumulativeAmount = uint96(BigInt(payload.cumulativeAmount))
  assertDescriptor(payload)
  if (
    payload.authorizedSigner !== undefined &&
    !isAddressEqual(payload.authorizedSigner, payload.descriptor.authorizedSigner)
  )
    throw new VerificationFailedError({
      reason: 'credential authorizedSigner does not match descriptor',
    })
  const channelId = ChannelStore.normalizeChannelId(payload.channelId)
  validateChannelDescriptor(
    payload.descriptor,
    channelId,
    chainId,
    escrow,
    request.recipient,
    request.currency,
    expectedOperator,
  )
  const transaction = Chain.validateOpenCredentialTransaction({
    allowedFeeTokens: allowedSponsoredFeeTokens(request.currency, parameters.feeToken),
    challengeExpires: challenge.expires,
    chainId,
    escrowContract: escrow,
    expectedAuthorizedSigner: payload.descriptor.authorizedSigner,
    expectedChannelId: channelId,
    expectedCurrency: request.currency,
    expectedOperator,
    expectedPayee: request.recipient,
    expectedExpiringNonceHash: payload.descriptor.expiringNonceHash,
    expectedPayer: payload.descriptor.payer,
    feePayer: parameters.feePayer,
    feePayerPolicy: parameters.feePayerPolicy,
    serializedTransaction: payload.transaction,
  })
  assertOpenCredentialCoversRequest({
    cumulativeAmount,
    openDeposit: transaction.openDeposit,
    requestAmount: request.amount,
  })
  assertSameDescriptor(transaction.descriptor, payload.descriptor)
  await assertCredentialSourceIsPayer(
    parameters.credentialSource,
    chainId,
    transaction.descriptor.payer,
    payload.transaction,
    client,
  )
  if (cumulativeAmount > transaction.openDeposit)
    throw new AmountExceedsDepositError({ reason: 'voucher amount exceeds open deposit' })
  const valid = verifyOpenVoucher(
    escrow,
    chainId,
    { channelId, cumulativeAmount, signature: payload.signature },
    transaction.descriptor,
    parameters.configurableVouchers,
  )
  if (!valid) throw new InvalidSignatureError({ reason: 'invalid voucher signature' })
  await Chain.simulateCredentialTransaction({
    client,
    feePayer: parameters.feePayer,
    transaction: transaction.transaction,
  })
}

async function validateTopUpCredential(
  parameters: ValidateCredentialPayloadParameters,
  payload: Extract<SessionCredentialPayload, { action: 'topUp' }>,
) {
  const { challenge, chainId, client, credentialSource, escrow, store } = parameters
  const request = getChallengePaymentFields(challenge)
  const expectedOperator = parameters.expectedOperator ?? zeroAddress
  const additionalDeposit = uint96(BigInt(payload.additionalDeposit))
  assertDescriptor(payload)
  const channelId = ChannelStore.normalizeChannelId(payload.channelId)
  validateChannelDescriptor(
    payload.descriptor,
    channelId,
    chainId,
    escrow,
    request.recipient,
    request.currency,
    expectedOperator,
  )
  const channel = await ChannelStore.loadPrecompileChannel({
    descriptor: payload.descriptor,
    channelId,
    chainId,
    escrow,
    store,
    validateDescriptor: true,
  })
  if (credentialSource !== undefined)
    assertCredentialSourceCanSpend({ chainId, channel, source: credentialSource })
  const transaction = Chain.validateTopUpCredentialTransaction({
    additionalDeposit,
    allowedFeeTokens: allowedSponsoredFeeTokens(request.currency, parameters.feeToken),
    challengeExpires: challenge.expires,
    chainId,
    descriptor: channel.descriptor,
    escrowContract: escrow,
    expectedChannelId: channelId,
    expectedCurrency: request.currency,
    feePayer: parameters.feePayer,
    feePayerPolicy: parameters.feePayerPolicy,
    serializedTransaction: payload.transaction,
  })
  validateChannelState(await Chain.getChannelState(client, channelId, escrow))
  await Chain.simulateCredentialTransaction({
    client,
    feePayer: parameters.feePayer,
    transaction: transaction.transaction,
  })
}

async function validateVoucherCredential(
  parameters: ValidateCredentialPayloadParameters,
  payload: Extract<SessionCredentialPayload, { action: 'voucher' }>,
) {
  const {
    challenge,
    chainId,
    client,
    credentialSource,
    escrow,
    minVoucherDelta,
    store,
    channelStateTtl,
    lastOnChainVerified,
  } = parameters
  const request = getChallengePaymentFields(challenge)
  const expectedOperator = parameters.expectedOperator ?? zeroAddress
  const channelId = ChannelStore.normalizeChannelId(payload.channelId)
  const voucher = Voucher.parseVoucherFromPayload(
    channelId,
    payload.cumulativeAmount,
    payload.signature,
  )
  assertDescriptor(payload)
  validateChannelDescriptor(
    payload.descriptor,
    channelId,
    chainId,
    escrow,
    request.recipient,
    request.currency,
    expectedOperator,
  )
  const channel = await ChannelStore.loadPrecompileChannel({
    descriptor: payload.descriptor,
    channelId,
    chainId,
    escrow,
    store,
    validateDescriptor: true,
  })
  assertCredentialSourceCanSpend({ chainId, channel, source: credentialSource })
  if (channel.finalized) throw new ChannelClosedError({ reason: 'channel is finalized' })
  const channelState = canUseStoredChannelState({
    channel,
    channelId,
    lastOnChainVerified,
    voucher,
    voucherStateMaxAge: parameters.voucherStateMaxAge ?? 0,
  })
    ? storedChannelState(channel)
    : await resolveVoucherChannelState({
        channel,
        channelId,
        channelStateTtl,
        client,
        escrow,
        lastOnChainVerified,
      })
  if (parameters.allowPendingClose && channelState.closeRequestedAt !== 0) return
  await ChannelStore.validateVoucher({
    channel,
    channelState,
    methodDetails: { chainId, escrowContract: escrow },
    configurableVouchers: parameters.configurableVouchers,
    minVoucherDelta,
    voucher,
  })
}

async function resolveVoucherChannelState(parameters: {
  channel: ChannelStore.State | (() => Promise<ChannelStore.State>)
  channelId: Hex
  channelStateTtl: number
  client: Chain.TransactionClient
  escrow: Address
  forceRefresh?: boolean | undefined
  lastOnChainVerified: Map<Hex, number>
}): Promise<Chain.ChannelState> {
  const { channelId, channelStateTtl, client, escrow, forceRefresh, lastOnChainVerified } =
    parameters
  const shouldRefresh =
    forceRefresh || Date.now() - (lastOnChainVerified.get(channelId) ?? 0) > channelStateTtl
  const state = shouldRefresh ? await Chain.getChannelState(client, channelId, escrow) : undefined
  if (state && (state.closeRequestedAt !== 0 || state.deposit === 0n))
    lastOnChainVerified.delete(channelId)
  else if (state) lastOnChainVerified.set(channelId, Date.now())
  if (state) return state
  const { channel } = parameters
  return storedChannelState(typeof channel === 'function' ? await channel() : channel)
}

/**
 * Whether a voucher may be checked against the stored channel instead of waiting for a chain read.
 * A payer can withdraw only after the escrow's close grace period, so a voucher within the deposit
 * of recently verified open state stays settleable while a fresh read finishes.
 */
function canUseStoredChannelState(parameters: {
  channel: ChannelStore.State
  channelId: Hex
  lastOnChainVerified: Map<Hex, number>
  voucher: { cumulativeAmount: bigint }
  voucherStateMaxAge: number
}): boolean {
  const { channel, channelId, lastOnChainVerified, voucher, voucherStateMaxAge } = parameters
  const verifiedAt = Math.max(
    lastOnChainVerified.get(channelId) ?? 0,
    channel.onChainVerifiedAt ?? 0,
  )
  return (
    voucherStateMaxAge > 0 &&
    channel.closeRequestedAt === 0n &&
    Date.now() - verifiedAt <= voucherStateMaxAge &&
    voucher.cumulativeAmount <= channel.deposit
  )
}

function storedChannelState(channel: ChannelStore.State): Chain.ChannelState {
  return {
    deposit: uint96(channel.deposit),
    settled: uint96(channel.settledOnChain),
    closeRequestedAt: Number(channel.closeRequestedAt),
  }
}

/**
 * Verifies a cooperative close authorization against the channel's authorities.
 *
 * The voucher signer's signature follows the opening commitment rules the escrow applies to its
 * vouchers. A distinct payer may also authorize the close with a primitive signature, but only
 * while its root key still controls the account: once the payer registers an account config (a
 * nonzero config commitment), the root key is retired and its signature no longer counts. A failed
 * commitment read throws its error rather than reporting the signature as invalid.
 */
async function verifyChannelCloseAuthorization(parameters: {
  authorization: SignedVoucher
  chainId: number
  channel: ChannelStore.State
  client: Chain.TransactionClient
  configurableVouchers: boolean | undefined
  escrow: Address
}): Promise<boolean> {
  const { authorization, chainId, channel, client, configurableVouchers, escrow } = parameters
  if (
    Voucher.verifyCloseAuthorization(escrow, chainId, authorization, [channel.authorizedSigner], {
      ...ChannelStore.resolveVoucherOptions(channel, configurableVouchers),
      voucherSigner: channel.authorizedSigner,
    })
  )
    return true
  if (isAddressEqual(channel.payer, channel.authorizedSigner)) return false
  if (!Voucher.verifyCloseAuthorization(escrow, chainId, authorization, [channel.payer]))
    return false
  const commitment = await Actions.accounts.getConfigCommitment(client, {
    account: channel.payer,
  })
  return BigInt(commitment) === 0n
}

async function validateCloseCredential(
  parameters: ValidateCredentialPayloadParameters,
  payload: Extract<SessionCredentialPayload, { action: 'close' }>,
) {
  const { challenge, chainId, client, credentialSource, escrow, store } = parameters
  const request = getChallengePaymentFields(challenge)
  const expectedOperator = parameters.expectedOperator ?? zeroAddress
  const cumulativeAmount = uint96(BigInt(payload.cumulativeAmount))
  const channelId = ChannelStore.normalizeChannelId(payload.channelId)
  assertDescriptor(payload)
  validateChannelDescriptor(
    payload.descriptor,
    channelId,
    chainId,
    escrow,
    request.recipient,
    request.currency,
    expectedOperator,
  )
  const channel = await ChannelStore.loadPrecompileChannel({
    descriptor: payload.descriptor,
    channelId,
    chainId,
    escrow,
    store,
  })
  if (credentialSource !== undefined)
    assertCredentialSourceCanSpend({ chainId, channel, source: credentialSource })
  const closeAuthorized = await verifyChannelCloseAuthorization({
    authorization: { channelId, cumulativeAmount, signature: payload.closeSignature },
    chainId,
    channel,
    client,
    configurableVouchers: parameters.configurableVouchers,
    escrow,
  })
  if (!closeAuthorized)
    throw new InvalidSignatureError({ reason: 'invalid close authorization signature' })
  if (channel.finalized) throw new ChannelClosedError({ reason: 'channel is already finalized' })
  const state = await Chain.getChannelState(client, channelId, escrow)
  if (state.closeRequestedAt !== 0)
    throw new ChannelClosedError({ reason: 'channel has a pending close request' })
  if (state.deposit === 0n && (cumulativeAmount !== 0n || channel.spent !== 0n))
    throw new ChannelClosedError({ reason: 'channel deposit is zero (settled)' })
  if (cumulativeAmount < channel.spent)
    throw new VerificationFailedError({
      reason: `close voucher amount must be >= ${channel.spent} (spent)`,
    })
  if (cumulativeAmount < state.settled)
    throw new VerificationFailedError({
      reason: `close voucher amount must be >= ${state.settled} (on-chain settled)`,
    })
  const valid = await Voucher.verifyVoucher(
    escrow,
    chainId,
    { channelId, cumulativeAmount, signature: payload.signature },
    channel.authorizedSigner,
    ChannelStore.resolveVoucherOptions(channel, parameters.configurableVouchers),
  )
  if (!valid) throw new InvalidSignatureError({ reason: 'invalid voucher signature' })
  const captureAmount = uint96(channel.spent > state.settled ? channel.spent : state.settled)
  if (captureAmount > state.deposit)
    throw new AmountExceedsDepositError({ reason: 'close capture amount exceeds on-chain deposit' })
  const account = parameters.account ?? getClientAccount(client)
  assertSettlementSender({
    operation: 'close',
    channelId,
    operator: channel.operator,
    payee: channel.payee,
    sender: account?.address,
  })
}

/** Broadcasts a validated session credential payload and applies its state transition. */
export async function broadcastCredentialPayload(
  context: BroadcastCredentialPayloadParameters,
): Promise<SessionReceipt> {
  const receipt = await broadcastCredentialAction(context)
  if (refreshOnChainVerificationCache[context.payload.action])
    context.lastOnChainVerified.set(receipt.channelId, Date.now())
  return receipt
}

function broadcastCredentialAction(
  context: BroadcastCredentialPayloadParameters,
): Promise<SessionReceipt> {
  const { payload } = context
  switch (payload.action) {
    case 'open':
      return handleOpenCredential(actionContext(context, payload))
    case 'topUp':
      return handleTopUpCredential(actionContext(context, payload))
    case 'voucher':
      return handleVoucherCredential(actionContext(context, payload))
    case 'close':
      return handleCloseCredential(actionContext(context, payload))
  }
}

function actionContext<action extends SessionCredentialPayload['action']>(
  context: BroadcastCredentialPayloadParameters,
  payload: Extract<SessionCredentialPayload, { action: action }>,
): BroadcastCredentialActionParameters<action> {
  return { ...context, payload }
}

async function handleOpenCredential(
  parameters: OpenCredentialActionParameters,
): Promise<SessionReceipt> {
  const { store, client, challenge, payload, chainId, escrow } = parameters
  const request = getChallengePaymentFields(challenge)
  const expectedOperator = parameters.expectedOperator ?? zeroAddress
  const cumulativeAmount = uint96(BigInt(payload.cumulativeAmount))
  assertDescriptor(payload)
  if (
    payload.authorizedSigner !== undefined &&
    !isAddressEqual(payload.authorizedSigner, payload.descriptor.authorizedSigner)
  )
    throw new VerificationFailedError({
      reason: 'credential authorizedSigner does not match descriptor',
    })
  const channelId = ChannelStore.normalizeChannelId(payload.channelId)
  validateChannelDescriptor(
    payload.descriptor,
    channelId,
    chainId,
    escrow,
    request.recipient,
    request.currency,
    expectedOperator,
  )

  const result = await Chain.broadcastOpenTransaction({
    allowedFeeTokens: allowedSponsoredFeeTokens(request.currency, parameters.feeToken),
    challengeExpires: challenge.expires,
    chainId,
    client,
    escrowContract: escrow,
    expectedAuthorizedSigner: payload.descriptor.authorizedSigner,
    expectedChannelId: channelId,
    expectedCurrency: request.currency,
    expectedOperator,
    expectedPayee: request.recipient,
    expectedExpiringNonceHash: payload.descriptor.expiringNonceHash,
    expectedPayer: payload.descriptor.payer,
    feePayer: parameters.feePayer,
    feePayerPolicy: parameters.feePayerPolicy,
    serializedTransaction: payload.transaction,
    async beforeBroadcast(prepared) {
      assertOpenCredentialCoversRequest({
        cumulativeAmount,
        openDeposit: prepared.openDeposit,
        requestAmount: request.amount,
      })
      assertSameDescriptor(prepared.descriptor, payload.descriptor)
      await assertCredentialSourceIsPayer(
        parameters.credentialSource,
        chainId,
        prepared.descriptor.payer,
        payload.transaction,
        client,
      )
      if (cumulativeAmount > prepared.openDeposit)
        throw new AmountExceedsDepositError({ reason: 'voucher amount exceeds open deposit' })
      const valid = verifyOpenVoucher(
        escrow,
        chainId,
        { channelId, cumulativeAmount: cumulativeAmount, signature: payload.signature },
        prepared.descriptor,
        parameters.configurableVouchers,
      )
      if (!valid) throw new InvalidSignatureError({ reason: 'invalid voucher signature' })
    },
  })
  const { descriptor, openingCommitment, state } = result
  assertSameDescriptor(descriptor, payload.descriptor)
  validateChannelState(state, request.amount)
  // The open voucher was checked against both possible opening commitments before broadcast; always check it
  // again against the one the escrow recorded. With none (no OpeningCommitmentRecorded in the receipt),
  // this applies the zero-commitment rules: a primitive signature recovering to the signer, or a
  // configurable signature whose version-zero config derives the signer's address.
  if (
    !Voucher.verifyVoucher(
      escrow,
      chainId,
      { channelId, cumulativeAmount, signature: payload.signature },
      authorizedSigner(descriptor),
      {
        configurable: parameters.configurableVouchers,
        ...(openingCommitment ? { openingCommitment } : {}),
      },
    )
  )
    throw new InvalidSignatureError({ reason: 'invalid voucher signature for opening commitment' })

  const updated = await store.updateChannel(channelId, (current) => {
    if (
      parameters.requireVoucherAdvance &&
      current !== null &&
      cumulativeAmount <= current.highestVoucherAmount
    )
      throw new DeltaTooSmallError({
        reason: 'voucher does not add new funds for this request',
      })
    return ChannelStore.openChannelState({
      authorizedSigner: authorizedSigner(descriptor),
      chainId,
      channelId,
      current,
      descriptor,
      escrow,
      expiringNonceHash: result.expiringNonceHash,
      ...(openingCommitment ? { openingCommitment } : {}),
      cumulativeAmount,
      signature: payload.signature,
      state,
    })
  })
  if (!updated) throw new VerificationFailedError({ reason: 'failed to create channel' })
  return createSessionReceipt({
    challengeId: challenge.id,
    channelId,
    acceptedCumulative: updated.highestVoucherAmount,
    spent: updated.spent,
    units: updated.units,
    txHash: result.txHash,
  })
}

async function handleTopUpCredential(
  parameters: TopUpCredentialActionParameters,
): Promise<SessionReceipt> {
  const { store, client, challenge, credentialSource, payload, chainId, escrow } = parameters
  const request = getChallengePaymentFields(challenge)
  const expectedOperator = parameters.expectedOperator ?? zeroAddress
  const additionalDeposit = uint96(BigInt(payload.additionalDeposit))
  assertDescriptor(payload)
  const channelId = ChannelStore.normalizeChannelId(payload.channelId)
  validateChannelDescriptor(
    payload.descriptor,
    channelId,
    chainId,
    escrow,
    request.recipient,
    request.currency,
    expectedOperator,
  )
  const channel = await ChannelStore.loadPrecompileChannel({
    descriptor: payload.descriptor,
    channelId,
    chainId,
    escrow,
    store,
    validateDescriptor: true,
  })
  if (credentialSource !== undefined)
    assertCredentialSourceCanSpend({ chainId, channel, source: credentialSource })
  const result = await Chain.broadcastTopUpTransaction({
    additionalDeposit,
    allowedFeeTokens: allowedSponsoredFeeTokens(request.currency, parameters.feeToken),
    challengeExpires: challenge.expires,
    chainId,
    client,
    descriptor: channel.descriptor,
    escrowContract: escrow,
    expectedChannelId: channelId,
    expectedCurrency: request.currency,
    feePayer: parameters.feePayer,
    feePayerPolicy: parameters.feePayerPolicy,
    serializedTransaction: payload.transaction,
  })
  const { state } = result
  validateChannelState(state)

  const updated = await store.updateChannel(channelId, (current) =>
    ChannelStore.topUpChannelState({ current, state }),
  )
  return createSessionReceipt({
    challengeId: challenge.id,
    channelId,
    acceptedCumulative: updated?.highestVoucherAmount ?? channel.highestVoucherAmount,
    spent: updated?.spent ?? channel.spent,
    units: updated?.units ?? channel.units,
    txHash: result.txHash,
  })
}

async function handleVoucherCredential(
  parameters: VoucherCredentialActionParameters,
): Promise<SessionReceipt> {
  const {
    store,
    client,
    challenge,
    credentialSource,
    payload,
    chainId,
    escrow,
    minVoucherDelta,
    channelStateTtl,
    lastOnChainVerified,
  } = parameters
  const request = getChallengePaymentFields(challenge)
  const expectedOperator = parameters.expectedOperator ?? zeroAddress
  const channelId = ChannelStore.normalizeChannelId(payload.channelId)
  const voucher = Voucher.parseVoucherFromPayload(
    channelId,
    payload.cumulativeAmount,
    payload.signature,
  )
  assertDescriptor(payload)
  validateChannelDescriptor(
    payload.descriptor,
    channelId,
    chainId,
    escrow,
    request.recipient,
    request.currency,
    expectedOperator,
  )
  const voucherStateMaxAge = parameters.voucherStateMaxAge ?? 0
  const { chargeAmount, onCharged } = parameters
  let loadingChannel: Promise<ChannelStore.StoredPrecompileChannel> | undefined
  const loadChannel = () => {
    loadingChannel ??= ChannelStore.loadPrecompileChannel({
      descriptor: payload.descriptor,
      channelId,
      chainId,
      escrow,
      store,
      validateDescriptor: true,
    })
    return loadingChannel
  }
  // The on-chain read does not depend on the stored channel, so it overlaps the store read.
  // Store errors still take precedence because the stored channel is awaited first.
  let reading: OnChainRead | undefined
  const readChannelState = (): OnChainRead => {
    if (reading) return reading
    const startedAt = Date.now()
    const state = resolveVoucherChannelState({
      channel: loadChannel,
      channelId,
      channelStateTtl,
      client,
      escrow,
      forceRefresh: true,
      lastOnChainVerified,
    })
    state.catch(() => {})
    reading = { startedAt, state }
    return reading
  }
  const recentlyRead =
    voucherStateMaxAge > 0 &&
    Date.now() - (lastOnChainVerified.get(channelId) ?? 0) <=
      Math.min(channelStateTtl, voucherStateMaxAge)
  if (!recentlyRead) readChannelState()
  if (voucherStateMaxAge > 0 && store.updateChannelResult) {
    const receipt = await acceptVoucherInOneUpdate(parameters, voucher, payload.descriptor)
    if (receipt) {
      if (reading) recordOnChainReadInBackground(parameters, channelId, reading)
      return receipt
    }
  }
  const channel = await loadChannel()
  assertCredentialSourceCanSpend({ chainId, channel, source: credentialSource })
  if (channel.finalized) throw new ChannelClosedError({ reason: 'channel is finalized' })
  if (
    canUseStoredChannelState({
      channel,
      channelId,
      lastOnChainVerified,
      voucher,
      voucherStateMaxAge,
    })
  ) {
    if (reading) recordOnChainReadInBackground(parameters, channelId, reading)
    return ChannelStore.verifyAndAcceptVoucher({
      store,
      minVoucherDelta,
      requireAdvance: parameters.requireVoucherAdvance,
      challenge,
      channel,
      voucher,
      channelState: storedChannelState(channel),
      methodDetails: { chainId, escrowContract: escrow },
      configurableVouchers: parameters.configurableVouchers,
      chargeAmount,
      prepaidRefundKey: parameters.prepaidRefundKey,
      onCharged,
    })
  }
  const { startedAt, state } = readChannelState()
  const channelState = await state
  const reconciled =
    channel.closeRequestedAt === 0n
      ? channel
      : ((await store.updateChannel(channelId, (current) =>
          ChannelStore.reconcileExpiredPendingClose({
            current,
            now: Math.floor(Date.now() / 1000),
            state: channelState,
          }),
        )) ?? channel)
  if (channelState.closeRequestedAt !== 0) {
    await recordPendingClose(parameters, channelId, channelState)
    throw new ChannelClosedError({ reason: 'channel has a pending close request' })
  }
  return ChannelStore.verifyAndAcceptVoucher({
    store,
    minVoucherDelta,
    requireAdvance: parameters.requireVoucherAdvance,
    challenge,
    channel: reconciled,
    voucher,
    channelState,
    methodDetails: { chainId, escrowContract: escrow },
    configurableVouchers: parameters.configurableVouchers,
    verifiedAt: startedAt,
    chargeAmount,
    prepaidRefundKey: parameters.prepaidRefundKey,
    onCharged,
  })
}

/**
 * Accepts a voucher, and charges its request, in one store update with no separate read: the
 * update checks the stored channel itself. Returns `undefined` without writing when the stored
 * on-chain state was not verified recently enough to accept against.
 */
async function acceptVoucherInOneUpdate(
  parameters: VoucherCredentialActionParameters,
  voucher: ReturnType<typeof Voucher.parseVoucherFromPayload>,
  descriptor: Channel.ChannelDescriptor,
): Promise<SessionReceipt | undefined> {
  const {
    challenge,
    chainId,
    chargeAmount,
    credentialSource,
    escrow,
    lastOnChainVerified,
    minVoucherDelta,
    requireVoucherAdvance,
    store,
  } = parameters
  const voucherStateMaxAge = parameters.voucherStateMaxAge ?? 0
  // Configurable account vouchers depend on the stored TIP-1166 opening commitment, so they are
  // verified inside the update, against the stored channel.
  if (!parameters.configurableVouchers) {
    const valid = await Voucher.verifyVoucher(
      escrow,
      chainId,
      voucher,
      authorizedSigner(descriptor),
    )
    if (!valid) throw new InvalidSignatureError({ reason: 'invalid voucher signature' })
  }
  // Compare-and-swap stores rerun the update after a conflicting write, so verify each distinct
  // signer and options once per request.
  const verified = new Map<string, boolean>()
  const verifyStoredVoucher = (signer: Address, options: Voucher.VerifyVoucherOptions) => {
    const key = `${signer.toLowerCase()}:${options.configurable ? 1 : 0}:${options.openingCommitment ?? ''}`
    let valid = verified.get(key)
    if (valid === undefined) {
      valid = Voucher.verifyVoucher(escrow, chainId, voucher, signer, options)
      verified.set(key, valid)
    }
    return valid
  }
  const outcome = await store.updateChannelResult!<
    { channel: ChannelStore.State; charged: boolean } | undefined
  >(voucher.channelId, (current) => {
    if (!current) throw new ChannelNotFoundError({ reason: 'channel not found' })
    if (!ChannelStore.isPrecompileState(current))
      throw new VerificationFailedError({ reason: 'channel is not precompile-backed' })
    assertSameDescriptor(descriptor, current.descriptor)
    validateChannelDescriptor(
      descriptor,
      voucher.channelId,
      chainId,
      escrow,
      current.payee,
      current.token,
    )
    assertCredentialSourceCanSpend({ chainId, channel: current, source: credentialSource })
    if (current.finalized) throw new ChannelClosedError({ reason: 'channel is finalized' })
    if (
      (parameters.configurableVouchers || ChannelStore.resolveOpeningCommitment(current)) &&
      !verifyStoredVoucher(
        current.authorizedSigner,
        ChannelStore.resolveVoucherOptions(current, parameters.configurableVouchers),
      )
    )
      throw new InvalidSignatureError({ reason: 'invalid voucher signature' })
    if (
      !canUseStoredChannelState({
        channel: current,
        channelId: voucher.channelId,
        lastOnChainVerified,
        voucher,
        voucherStateMaxAge,
      })
    )
      return { op: 'noop', result: undefined }
    if (requireVoucherAdvance && voucher.cumulativeAmount <= current.highestVoucherAmount)
      throw new DeltaTooSmallError({ reason: 'voucher does not add new funds for this request' })
    const channelState = storedChannelState(current)
    const { alreadyAccepted } = ChannelStore.assertVoucherAmounts({
      channel: current,
      channelState,
      minVoucherDelta,
      voucher,
    })
    if (alreadyAccepted && chargeAmount === undefined)
      return { op: 'noop', result: { channel: current, charged: false } }
    const acceptance = ChannelStore.planVoucherAcceptance({
      accepted: ChannelStore.acceptVoucherStateUpdate({ channelState, current, voucher }),
      chargeAmount,
      prepaidRefundKey: parameters.prepaidRefundKey,
    })
    return { op: 'set', value: acceptance.channel, result: acceptance }
  })
  if (!outcome) return undefined
  if (chargeAmount !== undefined) {
    if (!outcome.charged)
      throw ChannelStore.insufficientBalanceForCharge(outcome.channel, chargeAmount)
    parameters.onCharged?.(outcome.channel)
  }
  return createSessionReceipt({
    challengeId: challenge.id,
    channelId: voucher.channelId,
    acceptedCumulative: outcome.channel.highestVoucherAmount,
    spent: outcome.channel.spent,
    units: outcome.channel.units,
  })
}

/** An on-chain channel read and when it was issued. */
type OnChainRead = { startedAt: number; state: Promise<Chain.ChannelState> }

/** Persists a pending close seen on chain and settles the channel while the payee still can. */
async function recordPendingClose(
  parameters: VoucherCredentialActionParameters,
  channelId: Hex,
  channelState: Chain.ChannelState,
) {
  const { client, store } = parameters
  const closing = await store.updateChannel(channelId, (current) =>
    current
      ? {
          ...current,
          ...ChannelStore.mergeActiveOnChainState(current, channelState),
        }
      : current,
  )
  if (closing && !closing.finalized && channelState.deposit > 0n)
    await maybeSettleScheduled({
      account: parameters.account,
      channel: closing,
      client,
      feePayer: parameters.feePayer,
      feePayerPolicy: parameters.feePayerPolicy,
      feeToken: parameters.feeToken,
      onSessionSettlement: parameters.onSessionSettlement,
      onSessionSettlementFailure: parameters.onSessionSettlementFailure,
      schedule: {},
      store,
    })
}

/**
 * Records an on-chain read that a voucher did not wait for: a pending close is persisted so later
 * vouchers are rejected, and open state extends the verified age of the stored channel.
 */
function recordOnChainReadInBackground(
  parameters: VoucherCredentialActionParameters,
  channelId: Hex,
  read: OnChainRead,
) {
  read.state
    .then(async (state) => {
      if (state.closeRequestedAt !== 0) return recordPendingClose(parameters, channelId, state)
      if (state.deposit === 0n) return
      await parameters.store.updateChannel(channelId, (current) =>
        current && !current.finalized && current.closeRequestedAt === 0n
          ? {
              ...current,
              ...ChannelStore.mergeActiveOnChainState(current, state),
              onChainVerifiedAt: Math.max(read.startedAt, current.onChainVerifiedAt ?? 0),
            }
          : current,
      )
    })
    .catch(() => {})
}

async function handleCloseCredential(
  parameters: CloseCredentialActionParameters,
): Promise<SessionReceipt> {
  const { store, client, challenge, credentialSource, payload, chainId, escrow } = parameters
  const request = getChallengePaymentFields(challenge)
  const expectedOperator = parameters.expectedOperator ?? zeroAddress
  const cumulativeAmount = uint96(BigInt(payload.cumulativeAmount))
  const channelId = ChannelStore.normalizeChannelId(payload.channelId)
  assertDescriptor(payload)
  validateChannelDescriptor(
    payload.descriptor,
    channelId,
    chainId,
    escrow,
    request.recipient,
    request.currency,
    expectedOperator,
  )
  const channel = await ChannelStore.loadPrecompileChannel({
    descriptor: payload.descriptor,
    channelId,
    chainId,
    escrow,
    store,
  })
  if (credentialSource !== undefined)
    assertCredentialSourceCanSpend({ chainId, channel, source: credentialSource })
  const closeAuthorized = await verifyChannelCloseAuthorization({
    authorization: { channelId, cumulativeAmount, signature: payload.closeSignature },
    chainId,
    channel,
    client,
    configurableVouchers: parameters.configurableVouchers,
    escrow,
  })
  if (!closeAuthorized)
    throw new InvalidSignatureError({ reason: 'invalid close authorization signature' })
  if (channel.finalized) throw new ChannelClosedError({ reason: 'channel is already finalized' })
  const state = await Chain.getChannelState(client, channelId, escrow)
  if (state.closeRequestedAt !== 0)
    throw new ChannelClosedError({ reason: 'channel has a pending close request' })
  if (state.deposit === 0n && (cumulativeAmount !== 0n || channel.spent !== 0n))
    throw new ChannelClosedError({ reason: 'channel deposit is zero (settled)' })
  if (cumulativeAmount < channel.spent)
    throw new VerificationFailedError({
      reason: `close voucher amount must be >= ${channel.spent} (spent)`,
    })
  if (cumulativeAmount < state.settled)
    throw new VerificationFailedError({
      reason: `close voucher amount must be >= ${state.settled} (on-chain settled)`,
    })
  const valid = await Voucher.verifyVoucher(
    escrow,
    chainId,
    { channelId, cumulativeAmount: cumulativeAmount, signature: payload.signature },
    channel.authorizedSigner,
    ChannelStore.resolveVoucherOptions(channel, parameters.configurableVouchers),
  )
  if (!valid) throw new InvalidSignatureError({ reason: 'invalid voucher signature' })
  let captureAmount = uint96(channel.spent > state.settled ? channel.spent : state.settled)
  if (captureAmount > state.deposit)
    throw new AmountExceedsDepositError({ reason: 'close capture amount exceeds on-chain deposit' })
  // A sponsored close that settles nothing beyond what is already settled on chain pays fees for no
  // revenue, so it counts against the payer's daily sponsored transactions. Over the limit the payer
  // closes the channel on chain. The slot is given back if the close provably does not land.
  const sponsorshipLimit = parameters.sponsorshipLimit
  const sponsorshipDate = new Date()
  let sponsorshipReserved = false
  if (parameters.feePayer && sponsorshipLimit && captureAmount <= state.settled) {
    if (
      !(await SponsorshipLimit.reserve(sponsorshipLimit.store, {
        chainId,
        payer: channel.payer,
        perDay: sponsorshipLimit.perDay,
        now: sponsorshipDate,
      }))
    )
      throw new VerificationFailedError({
        reason: 'daily sponsored transaction limit reached; close the channel on chain',
      })
    sponsorshipReserved = true
  }
  const releaseSponsorship = async () => {
    if (!sponsorshipReserved || !sponsorshipLimit) return
    sponsorshipReserved = false
    await SponsorshipLimit.release(sponsorshipLimit.store, {
      chainId,
      payer: channel.payer,
      now: sponsorshipDate,
    })
  }
  const now = Math.floor(Date.now() / 1000) || 1
  const pendingCloseStartedAt = BigInt(now)
  let pendingCloseMarked = false
  try {
    await store.updateChannel(channelId, (current) => {
      const next = ChannelStore.markPendingClose({
        closeRequestedAt: pendingCloseStartedAt,
        cumulativeAmount,
        current: ChannelStore.reconcileExpiredPendingClose({ current, now, state }),
        onChainDeposit: state.deposit,
        onChainSettled: state.settled,
      })
      if (next.state) {
        captureAmount = next.captureAmount
        pendingCloseMarked = true
      }
      return next.state
    })
  } catch (error) {
    await releaseSponsorship()
    throw error
  }
  const account = parameters.account ?? getClientAccount(client)
  // Pin the close transaction's expiry to the marker so an expired marker proves it can no longer land.
  const validBefore = now + ChannelStore.pendingCloseValiditySeconds
  const send = trackSendAttempts(client)
  let receipt: Awaited<ReturnType<typeof Chain.waitForSuccessfulReceipt>>
  let txHash: Hex | undefined
  try {
    assertSettlementSender({
      operation: 'close',
      channelId,
      operator: channel.operator,
      payee: channel.payee,
      sender: account?.address,
    })
    txHash = await Chain.closeOnChain(
      send.client,
      channel.descriptor,
      cumulativeAmount,
      captureAmount,
      payload.signature,
      escrow,
      account
        ? {
            account,
            ...(parameters.feePayer ? { feePayer: parameters.feePayer } : {}),
            ...(parameters.feePayerPolicy ? { feePayerPolicy: parameters.feePayerPolicy } : {}),
            ...(parameters.feeToken ? { feeToken: parameters.feeToken } : {}),
            candidateFeeTokens: settlementFeeTokens({
              accessKey: paysWithAccessKey(account, parameters.feePayer),
              chainId,
              token: channel.token,
            }),
            validBefore,
          }
        : { validBefore },
    )
    receipt = await Chain.waitForSuccessfulReceipt(client, txHash)
  } catch (error) {
    await reportSessionSettlementFailure(parameters.onSessionSettlementFailure, {
      chainId,
      channelId,
      error,
      trigger: 'close',
    })
    // A close whose send RPC was attempted may still land, so it keeps the marker until it expires and
    // a later credential reconciles it. Verification errors prove a rejection or revert.
    const closeFailed = !send.tracked.attempted || error instanceof VerificationFailedError
    if (pendingCloseMarked && closeFailed) {
      await store.updateChannel(channelId, (current) =>
        current && current.closeRequestedAt === pendingCloseStartedAt
          ? { ...current, closeRequestedAt: 0n, pendingCloseAt: undefined }
          : current,
      )
    }
    if (closeFailed) await releaseSponsorship()
    throw error
  }
  const closed = readChannelClosedReceiptFields(
    Chain.getChannelEvent(receipt, 'ChannelClosed', channelId),
  )
  const { refundedToPayer, settledToPayee } = closed
  if (settledToPayee > captureAmount || settledToPayee + refundedToPayer > state.deposit)
    throw new VerificationFailedError({ reason: 'ChannelClosed amounts do not match state' })
  const updated = await store.updateChannel(channelId, (current) =>
    ChannelStore.finalizeClosedChannelState({
      captureAmount,
      channelId,
      cumulativeAmount,
      current,
      signature: payload.signature,
    }),
  )
  if (parameters.onSessionSettlement && txHash) {
    try {
      await parameters.onSessionSettlement(
        Object.freeze({
          txHash,
          channelId,
          trigger: 'close' as const,
          amount: settledToPayee,
          delta: settledToPayee - state.settled,
        }),
      )
    } catch {
      // Errors are isolated — observers cannot break the settlement flow.
    }
  }
  return createSessionReceipt({
    challengeId: challenge.id,
    channelId,
    acceptedCumulative: cumulativeAmount,
    spent: updated?.spent ?? channel.spent,
    units: updated?.units ?? channel.units,
    txHash,
  })
}
