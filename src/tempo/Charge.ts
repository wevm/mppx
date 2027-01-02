import { type Address, decodeFunctionData, type Hex } from 'viem'
import { Abis, Transaction } from 'viem/tempo'

import * as Credential from '../Credential.js'
import * as TempoAddress from './internal/address.js'
import * as FeeToken from './internal/fee-token.js'

/** A TIP-20 transfer a signed charge makes. */
export type Transfer = Readonly<{
  /** Atomic amount. */
  amount: bigint
  /** Memo of a `transferWithMemo` call. */
  memo?: Hex | undefined
  /** Payee. */
  to: Address
  /** TIP-20 token transferred. */
  token: Address
}>

/** What the signed transaction of a Tempo charge does. */
export type Inspection = Readonly<{
  /** Every call the transaction makes, in order, including swaps and approvals. */
  calls: readonly Readonly<{ data: Hex; to: Address | undefined; value: bigint }>[]
  chainId: number
  /** Whether the server pays the network fee. */
  feePayer: boolean
  /** Token the payer pays the network fee in, when the transaction names one. */
  feeToken: Address | undefined
  /**
   * Most the payer can be charged for the network fee, in atomic units of a 6-decimal stablecoin.
   * `undefined` when the server pays it.
   */
  maxFee: bigint | undefined
  /** Account that pays, recovered from its signature when it can be. */
  payer: Address | undefined
  /** The TIP-20 transfers among `calls`. */
  transfers: readonly Transfer[]
  /** Unix second from which the transaction can no longer be included. */
  validBefore: number | undefined
}>

/**
 * Reads what the signed transaction in a Tempo charge Credential does, such as to check or show a
 * payment before sending it. Reads the signed bytes, not the Challenge beside them.
 *
 * Only `transaction` (pull) Credentials hold a transaction: throws for a `hash` or `zone`
 * Credential, whose payment was already broadcast, and for a zero-amount `proof`.
 *
 * @example
 * ```ts
 * import { Charge } from 'mppx/tempo'
 *
 * const payment = await mppx.preparePayment(response)
 * const credential = await payment.createCredential()
 * const { maxFee, payer, transfers } = Charge.inspect(credential)
 * ```
 */
export function inspect(credential: string | Credential.Credential): Inspection {
  const { challenge, payload } =
    typeof credential === 'string' ? Credential.deserialize(credential) : credential
  if (challenge.method !== 'tempo' || challenge.intent !== 'charge')
    throw new Error(
      `Charge.inspect reads tempo/charge Credentials, not ${challenge.method}/${challenge.intent}.`,
    )
  const { signature, type } = payload as { signature?: unknown; type?: unknown }
  if (type !== 'transaction' || typeof signature !== 'string')
    throw new Error(
      `Charge.inspect reads \`transaction\` Credentials, which hold a signed transaction, not \`${String(type)}\`.`,
    )
  return inspectTransaction(signature)
}

/** Reads what a signed Tempo transaction does. @internal */
export function inspectTransaction(serialized: string): Inspection {
  const transaction = (() => {
    try {
      return Transaction.deserialize(serialized as Transaction.TransactionSerializedTempo)
    } catch (cause) {
      throw Object.assign(new Error('Cannot read the signed transaction of the Tempo charge.'), {
        cause,
      })
    }
  })() as {
    calls?: readonly { data?: Hex; to?: Address; value?: bigint }[] | undefined
    chainId: number
    feePayerSignature?: unknown
    feeToken?: Address | undefined
    from?: Address | undefined
    gas?: bigint | undefined
    maxFeePerGas?: bigint | undefined
    validBefore?: number | undefined
  }
  const calls = (transaction.calls ?? []).map(({ data = '0x', to, value = 0n }) => ({
    data,
    to,
    value,
  }))
  // `0x78`, or `0x76` with a `null` fee payer signature, is signed by the payer for a fee payer to
  // co-sign.
  const feePayer =
    serialized.slice(0, 4).toLowerCase() === '0x78' || transaction.feePayerSignature !== undefined
  return {
    calls,
    chainId: transaction.chainId,
    feePayer,
    feeToken: transaction.feeToken,
    maxFee: feePayer ? undefined : FeeToken.feeBudget(transaction),
    payer: transaction.from,
    transfers: calls.flatMap(readTransfer),
    validBefore: transaction.validBefore,
  }
}

/**
 * Throws unless a signed transaction does what the charge asked its account to sign, so a wallet
 * service or RPC that changed it can't redirect the payment. @internal
 */
export function assertSigned(
  serialized: string,
  expected: {
    account: Address
    calls: readonly {
      data?: Hex | undefined
      to?: Address | undefined
      value?: bigint | undefined
    }[]
    chainId: number
    /** Whether the Challenge offers a fee payer, which pays the fee. */
    feePayer: boolean
    /** Most the account may pay for the fee. */
    maxFee?: bigint | undefined
    validBefore: number
  },
) {
  const signed = inspectTransaction(serialized)
  const mismatch = (() => {
    if (signed.chainId !== expected.chainId) return 'chain ID'
    if (signed.payer && !TempoAddress.isEqual(signed.payer, expected.account)) return 'payer'
    if (
      signed.calls.length !== expected.calls.length ||
      signed.calls.some((call, index) => {
        const { data = '0x', to, value = 0n } = expected.calls[index]!
        return (
          call.to?.toLowerCase() !== to?.toLowerCase() ||
          call.data.toLowerCase() !== data.toLowerCase() ||
          call.value !== value
        )
      })
    )
      return 'calls'
    if (signed.validBefore === undefined || signed.validBefore > expected.validBefore)
      return 'expiry'
    if (expected.maxFee !== undefined) {
      // Without a fee payer in the Challenge, the account pays the fee whoever co-signs it. With
      // one, it pays the fee of a transaction signed without a fee payer.
      if (signed.feePayer ? !expected.feePayer : !(signed.maxFee! <= expected.maxFee))
        return 'network fee'
    }
    return undefined
  })()
  if (mismatch)
    throw new Error(
      `The signed transaction's ${mismatch} doesn't match the Tempo charge, so it was not sent.`,
    )
}

function readTransfer(call: Inspection['calls'][number]): Transfer[] {
  if (!call.to) return []
  try {
    const { args, functionName } = decodeFunctionData({ abi: Abis.tip20, data: call.data })
    if (functionName === 'transfer') return [{ amount: args[1], to: args[0], token: call.to }]
    if (functionName === 'transferWithMemo')
      return [{ amount: args[1], memo: args[2], to: args[0], token: call.to }]
  } catch {}
  return []
}
