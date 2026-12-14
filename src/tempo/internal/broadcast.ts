const ambiguousErrorNames = new Set([
  'AbortError',
  'SocketClosedError',
  'TimeoutError',
  'WaitForTransactionReceiptTimeoutError',
])

/**
 * Whether a failed synchronous broadcast may still have reached the mempool,
 * so its receipt is worth polling for. Every other error is a definitive
 * rejection (e.g. method not found, invalid params, insufficient funds).
 *
 * Ambiguous outcomes, matched anywhere in the `cause` chain:
 * - Timeouts and aborts: errors named `TimeoutError` or `AbortError`, or the
 *   local confirmation deadline (`WaitForTransactionReceiptTimeoutError`).
 * - Lost connections: `SocketClosedError`, or an `HttpRequestError` with no
 *   status (network failure) or a 5xx status.
 * - JSON-RPC code `4`: the EIP-7966 timeout for a pooled, unconfirmed transaction.
 * - Messages containing the words "already known" or "known transaction": already
 *   pooled ("unknown transaction type" does not match).
 * - Tempo's `ExpiringNonceReplay`: an expiring-nonce transaction with this hash was
 *   already accepted, such as when a transport retries a send the node took.
 */
export function isAmbiguousBroadcastError(error: unknown): boolean {
  for (let cause = error; cause; cause = (cause as { cause?: unknown }).cause) {
    if (typeof cause !== 'object') return false
    const { code, message, name, status } = cause as Record<string, unknown>
    if (name === 'HttpRequestError') return status === undefined || Number(status) >= 500
    if (ambiguousErrorNames.has(name as string)) return true
    if (code === 4) return true
    if (
      typeof message === 'string' &&
      /\balready ?known\b|\bknown transaction\b|\bExpiringNonceReplay\b/i.test(message)
    )
      return true
  }
  return false
}
