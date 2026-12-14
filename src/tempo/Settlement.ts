import { TxEnvelopeTempo } from 'ox/tempo'
import { type Client, type Hash, type Hex, type TransactionReceipt, keccak256 } from 'viem'
import { getTransactionReceipt, sendRawTransactionSync } from 'viem/actions'

import { isAmbiguousBroadcastError } from './internal/broadcast.js'

/** A node rejection describes this submission only, not any earlier attempts. */
export type Outcome =
  | { status: 'notSubmitted'; cause: unknown }
  | { status: 'rejected'; hash: Hash; cause: unknown }
  | { status: 'unknown'; hash: Hash; cause?: unknown }
  | { status: 'success' | 'reverted'; hash: Hash; receipt: TransactionReceipt }

/**
 * Makes one send call for a signed Tempo transaction. The prepare callback must only build and
 * sign, never broadcast. Return the final bytes, including any fee payer signature.
 * Only direct HTTP and WebSocket transports report explicit rejections.
 * Other transports may hide an earlier attempt behind the final RPC error.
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
        if (isRejection(client, error)) return finish({ status: 'rejected', hash, cause: error })
        cause = error
        void recover()
      },
    )
  })
}

// Only explicit JSON-RPC request errors are conclusive. Transport failures,
// generic node errors and duplicate submissions still need receipt lookup.
function isRejection(client: Client, error: unknown) {
  // A fallback or custom provider can try several nodes and expose only the
  // last rejection. An earlier node may have accepted the same signed bytes.
  if (client.transport.type !== 'http' && client.transport.type !== 'webSocket') return false
  if (!error || typeof error !== 'object' || !('code' in error)) return false
  const { code } = error
  // JSON-RPC invalid request/method/params and EIP-1474 rejected/unsupported.
  return (
    (code === -32600 || code === -32601 || code === -32602 || code === -32003 || code === -32004) &&
    !isAmbiguousBroadcastError(error)
  )
}
