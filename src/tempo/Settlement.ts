import { TxEnvelopeTempo } from 'ox/tempo'
import { type Client, type Hash, type Hex, type TransactionReceipt, keccak256 } from 'viem'
import { sendRawTransactionSync } from 'viem/actions'

import { recoverReceipt, withDeadline } from './internal/broadcast.js'

/** Only a failed preparation or a confirmed revert rules out a transfer. */
export type Outcome =
  | { status: 'notSubmitted'; cause: unknown }
  | { status: 'unknown'; hash: Hash }
  | { status: 'success' | 'reverted'; hash: Hash; receipt: TransactionReceipt }

/**
 * Broadcasts a signed Tempo transaction once. The prepare callback must only build and
 * sign, never broadcast. Return the final bytes, including any fee payer signature.
 * On an unknown outcome, reconcile the returned hash before attempting another
 * payment. Success confirms execution, not that the calls match a Challenge.
 */
export async function broadcast(
  client: Client,
  options: {
    /** Produces signed bytes without submitting them. */
    prepare: () => Promise<Hex>
    /** Total confirmation budget in milliseconds, including recovery. Defaults to 30 seconds. */
    confirmationTimeoutMs?: number
  },
): Promise<Outcome> {
  const timeout = options.confirmationTimeoutMs ?? 30_000
  if (!Number.isSafeInteger(timeout) || timeout < 2 || timeout > 2_147_483_647)
    throw new RangeError('Invalid confirmation timeout')
  let serializedTransaction: Hex
  let hash: Hash
  try {
    const signed = await options.prepare()
    if (!signed.startsWith(TxEnvelopeTempo.serializedType))
      throw new Error('Expected a signed Tempo transaction.')
    const transaction = TxEnvelopeTempo.deserialize(signed as TxEnvelopeTempo.Serialized)
    if (!transaction.signature || transaction.feePayerSignature === null)
      throw new Error('Expected a fully signed Tempo transaction.')
    // Nodes normalize signature recovery IDs before indexing a transaction.
    // Send and track the same canonical bytes, even for externally signed input.
    serializedTransaction = TxEnvelopeTempo.serialize(transaction)
    hash = keccak256(serializedTransaction)
  } catch (cause) {
    return { status: 'notSubmitted', cause }
  }

  const start = Date.now()
  const sendTimeout = Math.floor((timeout * 2) / 3)
  let receipt: TransactionReceipt | undefined
  try {
    receipt = await withDeadline(
      sendRawTransactionSync(client, {
        serializedTransaction,
        throwOnReceiptRevert: false,
        timeout: sendTimeout,
      }),
      start + sendTimeout,
      new Error('Transaction confirmation timed out'),
    )
  } catch {
    // A transport failure cannot tell us whether the node accepted the transaction.
    receipt = await recoverReceipt(client, hash, start + timeout).catch(() => undefined)
  }
  if (
    typeof receipt?.transactionHash !== 'string' ||
    receipt.transactionHash.toLowerCase() !== hash ||
    (receipt.status !== 'success' && receipt.status !== 'reverted')
  )
    return { status: 'unknown', hash }
  return { status: receipt.status, hash, receipt }
}
