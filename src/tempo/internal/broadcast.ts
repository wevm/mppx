import type { Client, Hash, TransactionReceipt } from 'viem'
import { getTransactionReceipt, waitForTransactionReceipt } from 'viem/actions'

/** Poll only for the signed transaction. A replacement cannot prove this payment. */
export async function recoverReceipt(
  client: Client,
  hash: Hash,
  deadline: number,
  validUntil = Number.POSITIVE_INFINITY,
): Promise<TransactionReceipt | undefined> {
  const timeout = Math.min(deadline, validUntil) - Date.now()
  let receipt: TransactionReceipt | undefined
  if (timeout > 0)
    receipt = await waitForTransactionReceipt(client, {
      checkReplacement: false,
      hash,
      timeout,
    }).catch(() => undefined)
  // A transaction mined just before expiry may only now be visible.
  if (!receipt && validUntil < deadline)
    receipt = await withDeadline(
      getTransactionReceipt(client, { hash }),
      Math.max(deadline, Date.now() + client.pollingInterval),
      new Error('Receipt lookup timed out'),
    ).catch(() => undefined)
  return receipt
}

/** Rejects with `error` if `promise` has not settled by `deadline` (epoch ms). */
export async function withDeadline<value>(
  promise: Promise<value>,
  deadline: number,
  error: unknown,
): Promise<value> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(error), deadline - Date.now())
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
