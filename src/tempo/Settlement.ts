import { TxEnvelopeTempo } from 'ox/tempo'
import { type Client, type Hash, type Hex, type TransactionReceipt, keccak256 } from 'viem'
import { getTransactionReceipt, sendRawTransactionSync } from 'viem/actions'

/** Only a matching receipt confirms the transaction's execution status. */
export type Outcome =
  | { status: 'unknown'; hash: Hash; cause?: unknown }
  | { status: 'success' | 'reverted'; hash: Hash; receipt: TransactionReceipt }

/**
 * Broadcasts a fully signed Tempo transaction. Invalid inputs throw before submission.
 * A transport can retry internally, so even a final RPC refusal cannot rule
 * out an earlier submission. Keep the error as context, not proof of failure.
 * On an unknown outcome, reconcile the returned hash before attempting another
 * payment. Success confirms execution, not that the calls match a Challenge.
 */
export async function broadcast(
  client: Client,
  options: {
    /** Final signed bytes, including any fee payer signature. */
    serializedTransaction: Hex
    /** Total confirmation budget in milliseconds, including recovery. Defaults to 30 seconds. */
    timeout?: number
  },
): Promise<Outcome> {
  const timeout = options.timeout ?? 30_000
  if (!Number.isSafeInteger(timeout) || timeout < 2 || timeout > 2_147_483_647)
    throw new RangeError('Invalid confirmation timeout')
  const signed = options.serializedTransaction
  if (!signed.startsWith(TxEnvelopeTempo.serializedType))
    throw new Error('Expected a fully signed Tempo transaction.')
  const transaction = TxEnvelopeTempo.deserialize(signed as TxEnvelopeTempo.Serialized)
  if (!transaction.signature || transaction.feePayerSignature === null)
    throw new Error('Expected a fully signed Tempo transaction.')
  // Nodes normalize recovery IDs. Send and track the same canonical bytes.
  const serializedTransaction = TxEnvelopeTempo.serialize(transaction)
  const hash = keccak256(serializedTransaction)

  // The RPC timeout starts recovery, not a second submission. Keep listening
  // to the send until the same relative timer ends both paths.
  const sendTimeout = Math.floor((timeout * 2) / 3)
  return new Promise<Outcome>((resolve) => {
    let done = false
    let cause: unknown
    let polling = false
    const deadline = setTimeout(
      () => finish({ status: 'unknown', hash, ...(cause !== undefined && { cause }) }),
      timeout,
    )
    let timer = setTimeout(recover, sendTimeout)

    function finish(outcome: Outcome) {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(deadline)
      resolve(outcome)
    }

    function accept(receipt: TransactionReceipt | undefined) {
      if (
        typeof receipt?.transactionHash !== 'string' ||
        receipt.transactionHash.toLowerCase() !== hash ||
        (receipt.status !== 'success' && receipt.status !== 'reverted')
      )
        return false
      finish({ status: receipt.status, hash, receipt })
      return true
    }

    // Single lookups avoid creating a block watcher that outlives the caller.
    async function recover() {
      if (done || polling) return
      clearTimeout(timer)
      polling = true
      const receipt = await getTransactionReceipt(client, { hash }).catch(() => undefined)
      polling = false
      if (!done && !accept(receipt)) timer = setTimeout(recover, client.pollingInterval)
    }

    void sendRawTransactionSync(client, {
      serializedTransaction,
      throwOnReceiptRevert: false,
      timeout: sendTimeout,
    }).then(
      (receipt) => {
        if (!accept(receipt)) void recover()
      },
      (error: unknown) => {
        if (done) return
        cause = error
        void recover()
      },
    )
  })
}
