import { TxEnvelopeTempo } from 'ox/tempo'
import { type Client, type Hash, type Hex, type TransactionReceipt, keccak256 } from 'viem'
import { sendRawTransactionSync, waitForTransactionReceipt } from 'viem/actions'

/** What happened to a broadcast transaction. Only a receipt for its exact hash is conclusive. */
export type Outcome =
  | { status: 'success' | 'reverted'; hash: Hash; receipt: TransactionReceipt }
  | { status: 'unknown'; hash: Hash }

/**
 * Broadcasts a fully signed Tempo transaction and reports the outcome of that exact transaction.
 *
 * `success` and `reverted` come only from a receipt for the transaction's hash. Anything else,
 * including an RPC error, is `unknown`: the node may still include the transaction, so reconcile
 * `hash` before paying again. Success means the transaction executed, not that its calls pay a
 * particular Challenge.
 *
 * @example
 * ```ts
 * const outcome = await Settlement.broadcast(client, { serializedTransaction })
 * if (outcome.status === 'unknown') await reconcileLater(outcome.hash)
 * ```
 */
export async function broadcast(
  client: Client,
  options: {
    /** Signed transaction, including any fee payer signature. */
    serializedTransaction: Hex
    /** Milliseconds to wait for a receipt, including recovery. Defaults to 30 seconds. */
    timeout?: number | undefined
  },
): Promise<Outcome> {
  const { timeout = 30_000 } = options
  if (!Number.isSafeInteger(timeout) || timeout <= 0) throw new RangeError('Invalid timeout.')
  const transaction = TxEnvelopeTempo.deserialize(
    options.serializedTransaction as TxEnvelopeTempo.Serialized,
  )
  if (!transaction.signature || transaction.feePayerSignature === null)
    throw new Error('Expected a fully signed Tempo transaction.')
  // Nodes index a transaction by its canonical encoding, so send and track those bytes.
  const serializedTransaction = TxEnvelopeTempo.serialize(transaction)
  const hash = keccak256(serializedTransaction)
  const deadline = Date.now() + timeout

  // Only a well-formed receipt for this exact hash is conclusive.
  const matches = (receipt: TransactionReceipt | undefined): receipt is TransactionReceipt =>
    typeof receipt?.transactionHash === 'string' &&
    receipt.transactionHash.toLowerCase() === hash &&
    (receipt.status === 'success' || receipt.status === 'reverted')
  // Keep part of the budget to look the hash up after a failed or timed-out send.
  let receipt = await within(
    sendRawTransactionSync(client, { serializedTransaction, throwOnReceiptRevert: false }),
    Math.floor((timeout * 2) / 3),
  ).catch(() => undefined)
  if (!matches(receipt))
    receipt = await waitForTransactionReceipt(client, {
      checkReplacement: false,
      hash,
      timeout: Math.max(deadline - Date.now(), 1),
    }).catch(() => undefined)
  if (!matches(receipt)) return { status: 'unknown', hash }
  return { status: receipt.status, hash, receipt }
}

function within<value>(promise: Promise<value>, ms: number): Promise<value> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out.')), ms)
    }),
  ]).finally(() => clearTimeout(timer))
}
