import { createPaidFetch } from './paidFetchCore.ts'
import {
  allowance,
  BlockedError,
  chain,
  ensureActive,
  mppx,
  walletAddress,
  walletSnapshot,
} from './wallet.ts'

export { forLlm } from './events.ts' // moved to events.ts so src/jobs.ts can use it without loading the wallet
export type { CallResult, JobTag } from './paidFetchCore.ts'

/**
 * Send an HTTP request and handle any MPP 402 payment challenge under the run's budget and policy.
 */
export const paidFetch = createPaidFetch({
  getMppx: () => mppx,
  walletAddress,
  getTransactionReceipt: (args) => chain.getTransactionReceipt(args),
  ensureActive,
  allowance,
  walletSnapshot,
  BlockedError,
  tracksDispatch: true,
})
