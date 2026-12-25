import {
  type Account,
  type Address,
  type Client,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAbiItem,
  type Hex,
  type ReadContractReturnType,
  toFunctionSelector,
} from 'viem'
import {
  call,
  prepareTransactionRequest,
  readContract,
  sendRawTransaction,
  sendRawTransactionSync,
  signTransaction,
} from 'viem/actions'
import { Transaction } from 'viem/tempo'

import { BadRequestError, ChannelClosedError, VerificationFailedError } from '../../../Errors.js'
import * as TempoAddress from '../../internal/address.js'
import * as defaults from '../../internal/defaults.js'
import * as FeePayer from '../../internal/fee-payer.js'
import { resolveFeeToken } from '../../internal/fee-token.js'
import * as Channel from './Channel.js'
import { escrowAbi } from './escrow.abi.js'
import type { LegacySignedVoucher } from './Types.js'

export { escrowAbi }

type SenderSignedTransaction = {
  from?: Address | undefined
  signature?: unknown
}

/**
 * Asserts that a deserialized transaction has an existing sender signature —
 * required before fee payer co-signing to prevent the fee payer from becoming
 * the sender.
 */
function assertSenderSigned(transaction: SenderSignedTransaction): void {
  if (!transaction.signature || !transaction.from)
    throw new BadRequestError({
      reason: 'Transaction must be signed by the sender before fee payer co-signing',
    })
}

const UINT128_MAX = 2n ** 128n - 1n

/**
 * On-chain channel state from the escrow contract.
 */
export type OnChainChannel = ReadContractReturnType<typeof escrowAbi, 'getChannel'>

/**
 * Read channel state from the escrow contract.
 */
export async function getOnChainChannel(
  client: Client,
  escrowContract: Address,
  channelId: Hex,
): Promise<OnChainChannel> {
  return readContract(client, {
    address: escrowContract,
    abi: escrowAbi,
    functionName: 'getChannel',
    args: [channelId],
  })
}

/**
 * Verify a topUp by re-reading on-chain channel state.
 */
export async function verifyTopUpTransaction(
  client: Client,
  escrowContract: Address,
  channelId: Hex,
  previousDeposit: bigint,
): Promise<{ deposit: bigint }> {
  const channel = await getOnChainChannel(client, escrowContract, channelId)

  if (channel.finalized) {
    throw new ChannelClosedError({ reason: 'channel is finalized on-chain' })
  }

  if (channel.deposit <= previousDeposit) {
    throw new VerificationFailedError({ reason: 'channel deposit did not increase' })
  }

  return { deposit: channel.deposit }
}

function assertUint128(amount: bigint): void {
  if (amount < 0n || amount > UINT128_MAX) {
    throw new VerificationFailedError({ reason: 'cumulativeAmount exceeds uint128 range' })
  }
}

/** Options for {@link settleOnChain}. */
export type SettleOptions =
  | { candidateFeeTokens?: readonly Address[] | undefined; feePayer: Account; account: Account }
  | {
      candidateFeeTokens?: readonly Address[] | undefined
      feePayer?: undefined
      account?: Account | undefined
    }

/**
 * Submit a settle transaction on-chain.
 */
export async function settleOnChain(
  client: Client,
  escrowContract: Address,
  voucher: LegacySignedVoucher,
  options?: SettleOptions,
): Promise<Hex> {
  assertUint128(voucher.cumulativeAmount)
  const resolved = options?.account ?? client.account
  if (!resolved)
    throw new Error(
      'Cannot settle channel: no account available. Pass an `account` to tempo.settle(), or provide a `getClient` that returns an account-bearing client.',
    )
  const args = [voucher.channelId, voucher.cumulativeAmount, voucher.signature] as const
  if (options?.feePayer) {
    const data = encodeFunctionData({ abi: escrowAbi, functionName: 'settle', args })
    return sendFeePayerTx(
      client,
      resolved,
      options.feePayer,
      escrowContract,
      data,
      'settle',
      options.candidateFeeTokens,
    )
  }
  return sendAccountTx(
    client,
    resolved,
    escrowContract,
    encodeFunctionData({ abi: escrowAbi, functionName: 'settle', args }),
    'settle',
    options?.candidateFeeTokens,
  )
}

/** Options for {@link closeOnChain}. */
export type CloseOptions =
  | {
      candidateFeeTokens?: readonly Address[] | undefined
      feePayer: Account
      account: Account
    }
  | {
      candidateFeeTokens?: readonly Address[] | undefined
      feePayer?: undefined
      account?: Account | undefined
    }

/**
 * Submit a close transaction on-chain.
 */
export async function closeOnChain(
  client: Client,
  escrowContract: Address,
  voucher: LegacySignedVoucher,
  options?: CloseOptions,
): Promise<Hex> {
  assertUint128(voucher.cumulativeAmount)
  const resolved = options?.account ?? client.account
  if (!resolved)
    throw new Error(
      'Cannot close channel: no account available. Pass an `account` (viem Account, e.g. privateKeyToAccount("0x...")) to tempo.session(), or provide a `getClient` that returns an account-bearing client.',
    )
  const args = [voucher.channelId, voucher.cumulativeAmount, voucher.signature] as const
  if (options?.feePayer) {
    const data = encodeFunctionData({ abi: escrowAbi, functionName: 'close', args })
    return sendFeePayerTx(
      client,
      resolved,
      options.feePayer,
      escrowContract,
      data,
      'close',
      options.candidateFeeTokens,
    )
  }
  return sendAccountTx(
    client,
    resolved,
    escrowContract,
    encodeFunctionData({ abi: escrowAbi, functionName: 'close', args }),
    'close',
    options?.candidateFeeTokens,
  )
}

async function sendAccountTx(
  client: Client,
  account: Account,
  to: Address,
  data: Hex,
  label: string,
  candidateFeeTokens?: readonly Address[] | undefined,
): Promise<Hex> {
  const feeToken = await resolveFeeToken({
    account: account.address,
    candidateTokens: candidateFeeTokens,
    client,
  })
  const prepared = await prepareTransactionRequest(client, {
    account,
    calls: [{ to, data }],
    ...(feeToken ? { feeToken } : {}),
  } as never)
  prepared.gas = prepared.gas! + 5_000n

  const serialized = (await signTransaction(client, {
    ...prepared,
    account,
  } as never)) as Hex

  const receipt = await sendRawTransactionSync(client, {
    serializedTransaction: serialized as Transaction.TransactionSerializedTempo,
  })

  if (receipt.status !== 'success') {
    throw new VerificationFailedError({
      reason: `${label} transaction reverted: ${receipt.transactionHash}`,
    })
  }

  return receipt.transactionHash
}

/**
 * Build, sign, and broadcast a fee-sponsored type-0x76 transaction.
 *
 * Follows the same signTransaction + sendRawTransactionSync pattern used
 * by broadcastOpenTransaction / broadcastTopUpTransaction, but originates
 * the transaction server-side (estimating gas and fees first).
 *
 * @param account - The logical sender / msg.sender (e.g. the payee).
 * @param feePayer - The gas sponsor — only co-signs to cover fees.
 */
async function sendFeePayerTx(
  client: Client,
  account: Account,
  feePayer: Account,
  to: Address,
  data: Hex,
  label: string,
  candidateFeeTokens?: readonly Address[] | undefined,
): Promise<Hex> {
  const feeToken = await resolveFeeToken({
    account: feePayer.address,
    candidateTokens: candidateFeeTokens,
    client,
  })

  const prepared = await prepareTransactionRequest(client, {
    account,
    calls: [{ to, data }],
    ...(feeToken ? { feeToken } : {}),
    nonceKey: 'expiring',
    validBefore: Math.floor(Date.now() / 1_000) + 25,
  } as never)
  // Estimate before enabling fee-payer mode so Tempo includes sender
  // signature verification costs in the gas budget.
  prepared.gas = (prepared.gas ?? 0n) + 5_000n
  ;(prepared as Record<string, unknown>).feePayer = true

  const serialized = (await signTransaction(client, {
    ...prepared,
    account,
    feePayer,
  } as never)) as Hex

  const receipt = await sendRawTransactionSync(client, {
    serializedTransaction: serialized as Transaction.TransactionSerializedTempo,
  })

  if (receipt.status !== 'success') {
    throw new VerificationFailedError({
      reason: `${label} transaction reverted: ${receipt.transactionHash}`,
    })
  }

  return receipt.transactionHash
}

const escrowOpenSelector = /*#__PURE__*/ toFunctionSelector(
  getAbiItem({ abi: escrowAbi, name: 'open' }),
)

const escrowTopUpSelector = /*#__PURE__*/ toFunctionSelector(
  getAbiItem({ abi: escrowAbi, name: 'topUp' }),
)

const erc20ApproveSelector = /*#__PURE__*/ toFunctionSelector(
  'function approve(address spender, uint256 amount)',
)

/** Result returned after a legacy open transaction is broadcast or recovered from on-chain state. */
export type BroadcastResult = {
  txHash: Hex | undefined
  onChain: OnChainChannel
}

/** Inputs for validating an ERC-20 approve call inside a fee-sponsored legacy channel transaction. */
type SponsoredApproveCallParameters = {
  action: 'open' | 'topUp'
  call: TempoCall
  currency: Address
  escrowContract: Address
  expectedAmount: bigint
}

/** Inputs for extracting the escrow open call from a fee-sponsored legacy channel transaction. */
type SponsoredOpenCallsParameters = {
  calls: readonly TempoCall[]
  currency: Address
  deposit: bigint
  escrowContract: Address
}

/** Inputs for extracting the escrow top-up call from a fee-sponsored legacy channel transaction. */
type SponsoredTopUpCallsParameters = {
  calls: readonly TempoCall[]
  currency: Address
  escrowContract: Address
  topUpAmount: bigint
}

/** Inputs for broadcasting and validating a legacy contract-backed open transaction. */
export type BroadcastOpenTransactionParameters = {
  beforeBroadcast?: ((onChain: OnChainChannel) => Promise<void> | void) | undefined
  challengeExpires?: string | undefined
  channelId: Hex
  client: Client
  currency: Address
  escrowContract: Address
  feePayer?: Account | undefined
  feePayerPolicy?: Partial<FeePayer.Policy> | undefined
  isSponsored?: boolean | undefined
  recipient: Address
  serializedTransaction: Hex
  /** When false, simulates instead of waiting for confirmation and returns derived on-chain state. @default true */
  waitForConfirmation?: boolean | undefined
}

/** Inputs for broadcasting and validating a legacy contract-backed top-up transaction. */
export type BroadcastTopUpTransactionParameters = {
  challengeExpires?: string | undefined
  channelId: Hex
  client: Client
  currency: Address
  declaredDeposit: bigint
  escrowContract: Address
  feePayer?: Account | undefined
  feePayerPolicy?: Partial<FeePayer.Policy> | undefined
  isSponsored?: boolean | undefined
  previousDeposit: bigint
  serializedTransaction: Hex
}

/** Result returned after a legacy top-up transaction is broadcast and verified. */
export type BroadcastTopUpTransactionResult = {
  newDeposit: bigint
  txHash: Hex
}

type TempoCall = NonNullable<ReturnType<(typeof Transaction)['deserialize']>['calls']>[number]

function assertCallHasTargetAndData(call: TempoCall): { to: Address; data: Hex } {
  if (!call.to || !call.data) {
    throw new BadRequestError({
      reason: 'fee-sponsored transactions must not contain calls without target or data',
    })
  }
  return { to: call.to, data: call.data }
}

function validateSponsoredApproveCall(parameters: SponsoredApproveCallParameters) {
  const { action, call, currency, escrowContract, expectedAmount } = parameters
  const { to, data } = assertCallHasTargetAndData(call)

  if (!TempoAddress.isEqual(to, currency) || data.slice(0, 10) !== erc20ApproveSelector) {
    throw new BadRequestError({
      reason: `fee-sponsored ${action} transaction contains an unauthorized call`,
    })
  }

  const { args } = decodeFunctionData({ abi: erc20Abi, data })
  const [spender, amount] = args as readonly [Address, bigint]

  if (!TempoAddress.isEqual(spender, escrowContract)) {
    throw new BadRequestError({
      reason: `fee-sponsored ${action} transaction approve spender does not match escrow contract`,
    })
  }

  if (amount !== expectedAmount) {
    throw new BadRequestError({
      reason: `fee-sponsored ${action} transaction approve amount does not match requested amount`,
    })
  }
}

function validateSponsoredOpenCalls(parameters: SponsoredOpenCallsParameters) {
  const { calls, currency, escrowContract, deposit } = parameters

  let openCall: TempoCall | undefined
  let approveCall: TempoCall | undefined

  for (const call of calls) {
    const { to, data } = assertCallHasTargetAndData(call)
    const selector = data.slice(0, 10)
    const isOpen = TempoAddress.isEqual(to, escrowContract) && selector === escrowOpenSelector
    const isApprove = TempoAddress.isEqual(to, currency) && selector === erc20ApproveSelector

    if (isApprove) {
      if (approveCall || openCall) {
        throw new BadRequestError({
          reason: 'fee-sponsored open transaction contains a smuggled call',
        })
      }
      approveCall = call
      continue
    }

    if (isOpen) {
      if (openCall) {
        throw new BadRequestError({
          reason: 'fee-sponsored open transaction contains a smuggled call',
        })
      }
      openCall = call
      continue
    }

    throw new BadRequestError({
      reason: 'fee-sponsored open transaction contains an unauthorized call',
    })
  }

  if (approveCall) {
    validateSponsoredApproveCall({
      action: 'open',
      call: approveCall,
      currency,
      escrowContract,
      expectedAmount: deposit,
    })
  }

  return openCall
}

function validateSponsoredTopUpCalls(parameters: SponsoredTopUpCallsParameters) {
  const { calls, currency, escrowContract, topUpAmount } = parameters

  let topUpCall: TempoCall | undefined
  let approveCall: TempoCall | undefined

  for (const call of calls) {
    const { to, data } = assertCallHasTargetAndData(call)
    const selector = data.slice(0, 10)
    const isTopUp = TempoAddress.isEqual(to, escrowContract) && selector === escrowTopUpSelector
    const isApprove = TempoAddress.isEqual(to, currency) && selector === erc20ApproveSelector

    if (isApprove) {
      if (approveCall || topUpCall) {
        throw new BadRequestError({
          reason: 'fee-sponsored topUp transaction contains a smuggled call',
        })
      }
      approveCall = call
      continue
    }

    if (isTopUp) {
      if (topUpCall) {
        throw new BadRequestError({
          reason: 'fee-sponsored topUp transaction contains a smuggled call',
        })
      }
      topUpCall = call
      continue
    }

    throw new BadRequestError({
      reason: 'fee-sponsored topUp transaction contains an unauthorized call',
    })
  }

  if (approveCall) {
    validateSponsoredApproveCall({
      action: 'topUp',
      call: approveCall,
      currency,
      escrowContract,
      expectedAmount: topUpAmount,
    })
  }

  return topUpCall
}

export async function broadcastOpenTransaction(
  parameters: BroadcastOpenTransactionParameters,
): Promise<BroadcastResult> {
  const {
    client,
    serializedTransaction,
    escrowContract,
    channelId,
    recipient,
    currency,
    challengeExpires,
    feePayerPolicy,
    feePayer,
    isSponsored = Boolean(feePayer),
    beforeBroadcast,
    waitForConfirmation = true,
  } = parameters

  if (isSponsored && !FeePayer.isTempoTransaction(serializedTransaction))
    throw new BadRequestError({
      reason: 'Only Tempo (0x76/0x78) transactions are supported',
    })

  const transaction = Transaction.deserialize(
    serializedTransaction as Transaction.TransactionSerializedTempo,
  )

  if (isSponsored) assertSenderSigned(transaction)

  const calls = transaction.calls ?? []

  const sponsoredOpenCall = isSponsored
    ? validateSponsoredOpenCalls({
        calls,
        currency,
        escrowContract,
        deposit: (() => {
          const candidate = calls.find((call) => {
            if (!call.to || !TempoAddress.isEqual(call.to, escrowContract)) return false
            if (!call.data) return false
            return call.data.slice(0, 10) === escrowOpenSelector
          })
          if (!candidate?.data)
            throw new BadRequestError({
              reason: 'transaction does not contain a valid escrow open call',
            })
          const { args } = decodeFunctionData({ abi: escrowAbi, data: candidate.data })
          return (args as readonly [Address, Address, bigint, Hex, Address])[2]
        })(),
      })
    : undefined

  const openCall =
    sponsoredOpenCall ??
    calls.find((call) => {
      if (!call.to || !TempoAddress.isEqual(call.to, escrowContract)) return false
      if (!call.data) return false
      return call.data.slice(0, 10) === escrowOpenSelector
    })

  if (!openCall)
    throw new BadRequestError({
      reason: 'transaction does not contain a valid escrow open call',
    })

  const { args: openArgs } = decodeFunctionData({ abi: escrowAbi, data: openCall.data! })
  const [payee, token, deposit, salt, authorizedSigner] = openArgs as readonly [
    Address,
    Address,
    bigint,
    Hex,
    Address,
  ]

  if (!TempoAddress.isEqual(payee, recipient)) {
    throw new VerificationFailedError({
      reason: 'open transaction payee does not match server recipient',
    })
  }
  if (!TempoAddress.isEqual(token, currency)) {
    throw new VerificationFailedError({
      reason: 'open transaction token does not match server currency',
    })
  }

  if (!transaction.from) throw new BadRequestError({ reason: 'open transaction has no sender' })

  const derivedChannelId = Channel.computeId({
    payer: transaction.from as `0x${string}`,
    payee,
    token,
    salt,
    authorizedSigner,
    escrowContract,
    chainId: client.chain!.id,
  })
  if (derivedChannelId.toLowerCase() !== channelId.toLowerCase())
    throw new VerificationFailedError({
      reason: 'open transaction does not match claimed channelId',
    })

  const defaultFeeToken = defaults.currency[client.chain?.id as keyof typeof defaults.currency]
  const resolvedFeeToken = transaction.feeToken ?? defaultFeeToken

  const pendingOnChain = {
    finalized: false,
    closeRequestedAt: 0n,
    payer: transaction.from,
    payee,
    token,
    authorizedSigner,
    deposit,
    settled: 0n,
  } as OnChainChannel

  await beforeBroadcast?.(pendingOnChain)

  const completeTransaction = async () => {
    if (feePayer) {
      if (!sponsoredOpenCall)
        throw new BadRequestError({
          reason: 'transaction does not contain a valid escrow open call',
        })

      const completed = await FeePayer.preflightSponsorship({
        policy: feePayerPolicy,
        transaction,
        simulate: (request) => call(client, request as never),
        async complete() {
          const sponsored = FeePayer.prepareSponsoredTransaction({
            account: feePayer,
            allowedFeeTokens: defaultFeeToken ? [defaultFeeToken] : undefined,
            challengeExpires,
            chainId: client.chain!.id,
            details: { channelId, currency, recipient },
            policy: feePayerPolicy,
            transaction: {
              ...transaction,
              ...(resolvedFeeToken ? { feeToken: resolvedFeeToken } : {}),
            },
          })
          return { feePayer: feePayer.address, transaction: sponsored }
        },
      })
      FeePayer.assertRemainingValidity({ transaction: completed.transaction })
      const serialized = await FeePayer.signSponsoredTransaction(
        completed.transaction,
        (transaction) => signTransaction(client, transaction as never),
      )
      FeePayer.assertRemainingValidity({ transaction: completed.transaction })
      return serialized
    }
    return serializedTransaction
  }

  if (!waitForConfirmation) {
    const serializedTransaction_final = await completeTransaction()
    // Local sponsorship already ran sender-context preflight above. Every
    // other optimistic path must still simulate before returning calldata as
    // pending on-chain state, including hosted sponsorship (`isSponsored`).
    if (!feePayer)
      await call(
        client,
        FeePayer.simulationTransaction(transaction, { feePayer: isSponsored }) as never,
      )
    const txHash = await sendRawTransaction(client, {
      serializedTransaction: serializedTransaction_final as Transaction.TransactionSerializedTempo,
    })

    return {
      txHash,
      onChain: pendingOnChain,
    }
  }

  let txHash: Hex | undefined
  try {
    // Keep local preflight inside recovery: a retry can legitimately revert
    // during simulation after the original open was mined.
    const serializedTransaction_final = await completeTransaction()
    const receipt = await sendRawTransactionSync(client, {
      serializedTransaction: serializedTransaction_final as Transaction.TransactionSerializedTempo,
    })

    if (receipt.status !== 'success') {
      throw new VerificationFailedError({
        reason: `open transaction reverted: ${receipt.transactionHash}`,
      })
    }

    txHash = receipt.transactionHash
  } catch (error) {
    const onChain = await getOnChainChannel(client, escrowContract, channelId)
    if (onChain.deposit > 0n) {
      return { txHash: undefined, onChain }
    }
    throw error
  }

  const onChain = await getOnChainChannel(client, escrowContract, channelId)

  return { txHash, onChain }
}

export async function broadcastTopUpTransaction(
  parameters: BroadcastTopUpTransactionParameters,
): Promise<BroadcastTopUpTransactionResult> {
  const {
    client,
    serializedTransaction,
    escrowContract,
    channelId,
    currency,
    declaredDeposit,
    previousDeposit,
    challengeExpires,
    feePayerPolicy,
    feePayer,
    isSponsored = Boolean(feePayer),
  } = parameters

  if (isSponsored && !FeePayer.isTempoTransaction(serializedTransaction))
    throw new BadRequestError({
      reason: 'Only Tempo (0x76/0x78) transactions are supported',
    })

  const transaction = Transaction.deserialize(
    serializedTransaction as Transaction.TransactionSerializedTempo,
  )

  if (isSponsored) assertSenderSigned(transaction)

  const calls = transaction.calls ?? []

  const sponsoredTopUpCall = isSponsored
    ? validateSponsoredTopUpCalls({
        calls,
        currency,
        escrowContract,
        topUpAmount: declaredDeposit,
      })
    : undefined

  const topUpCall =
    sponsoredTopUpCall ??
    calls.find((call) => {
      if (!call.to || !TempoAddress.isEqual(call.to, escrowContract)) return false
      if (!call.data) return false
      return call.data.slice(0, 10) === escrowTopUpSelector
    })

  if (!topUpCall)
    throw new BadRequestError({
      reason: 'transaction does not contain a valid escrow topUp call',
    })

  const { args: topUpArgs } = decodeFunctionData({ abi: escrowAbi, data: topUpCall.data! })
  const [txChannelId, txAmount] = topUpArgs as [Hex, bigint]

  if (txChannelId.toLowerCase() !== channelId.toLowerCase()) {
    throw new VerificationFailedError({
      reason: 'topUp transaction channelId does not match payload channelId',
    })
  }
  if (BigInt(txAmount) !== declaredDeposit) {
    throw new VerificationFailedError({
      reason: `topUp transaction amount (${txAmount}) does not match declared additionalDeposit (${declaredDeposit})`,
    })
  }

  const serializedTransaction_final = await (async () => {
    if (feePayer) {
      if (!sponsoredTopUpCall)
        throw new BadRequestError({
          reason: 'transaction does not contain a valid escrow topUp call',
        })

      const defaultFeeToken = defaults.currency[client.chain?.id as keyof typeof defaults.currency]
      const completed = await FeePayer.preflightSponsorship({
        policy: feePayerPolicy,
        transaction,
        simulate: (request) => call(client, request as never),
        async complete() {
          const sponsored = FeePayer.prepareSponsoredTransaction({
            account: feePayer,
            allowedFeeTokens: defaultFeeToken ? [defaultFeeToken] : undefined,
            challengeExpires,
            chainId: client.chain!.id,
            details: {
              additionalDeposit: declaredDeposit.toString(),
              channelId,
              currency,
            },
            policy: feePayerPolicy,
            transaction: {
              ...transaction,
              ...((transaction.feeToken ?? defaultFeeToken)
                ? { feeToken: transaction.feeToken ?? defaultFeeToken }
                : {}),
            },
          })
          return { feePayer: feePayer.address, transaction: sponsored }
        },
      })
      FeePayer.assertRemainingValidity({ transaction: completed.transaction })
      const serialized = await FeePayer.signSponsoredTransaction(
        completed.transaction,
        (transaction) => signTransaction(client, transaction as never),
      )
      FeePayer.assertRemainingValidity({ transaction: completed.transaction })
      return serialized
    }
    return serializedTransaction
  })()

  const receipt = await sendRawTransactionSync(client, {
    serializedTransaction: serializedTransaction_final as Transaction.TransactionSerializedTempo,
  })

  if (receipt.status !== 'success') {
    throw new VerificationFailedError({
      reason: `topUp transaction reverted: ${receipt.transactionHash}`,
    })
  }

  const onChain = await getOnChainChannel(client, escrowContract, channelId)

  if (onChain.deposit <= previousDeposit) {
    throw new VerificationFailedError({ reason: 'channel deposit did not increase after topUp' })
  }

  return { txHash: receipt.transactionHash, newDeposit: onChain.deposit }
}
