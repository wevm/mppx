// Offline paidFetch budget and accounting checks: `pnpm exec tsx scripts/check-paid-fetch.ts`
import { rmSync } from 'node:fs'

import type { Address } from 'viem'

import { config } from '../src/config.ts'
import { createRun, runs } from '../src/events.ts'
import {
  createPaidFetch,
  type PreparedRequestLike,
  type TransactionReceiptLike,
} from '../src/paidFetchCore.ts'

let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
  if (!ok) failed++
}

config.dryRun = false
const walletAddress: Address = '0x1111111111111111111111111111111111111111'
const recipientAddress: Address = '0x2222222222222222222222222222222222222222'
class TestBlockedError extends Error {}

const made: string[] = []
const newRun = (budget = { totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 0.5, perCallUsd: 0.6 }) => {
  const r = createRun('check-paid-fetch', false, budget)
  made.push(r.id)
  return r
}

// ---------------------------------------------------------------- Counterparty-supplied decimals
{
  let payCalls = 0
  let credCalls = 0
  const receipts = new Map<string, TransactionReceiptLike>()
  const makeFetcher = (request: Record<string, unknown>) =>
    createPaidFetch({
      getMppx: () => ({
        prepareRequest: async (url): Promise<PreparedRequestLike> => ({
          request: { url },
          response: new Response(null, { status: 402 }),
          payment: {
            challenge: { id: 'chal-decimals', realm: 'api.example', request },
            createCredential: async () => {
              credCalls++
              return 'Payment dummy'
            },
            pay: async () => {
              payCalls++
              return new Response('ok', { status: 200 })
            },
          },
        }),
      }),
      walletAddress,
      getTransactionReceipt: async ({ hash }) => {
        const r = receipts.get(hash.toLowerCase())
        if (!r) throw new Error('not found')
        return r
      },
      ensureActive: async () => {},
      allowance: async () => ({ remainingUsd: 100 }),
      walletSnapshot: async () => ({ balanceUsd: 100, allowanceUsd: 100 }),
      BlockedError: TestBlockedError,
      blockedHost: async () => null,
      receiptRetryAttempts: 1,
      receiptRetryDelayMs: 0,
    })

  // 50_000_000 atomic units of 6-decimal USDC.e is $50, even if the server claims decimals: 12.
  const run = newRun({ totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 1.0, perCallUsd: 0.6 })
  const fetchWithHighDecimals = makeFetcher({
    amount: '50000000',
    currency: config.token,
    decimals: 12,
    recipient: recipientAddress,
    methodDetails: { chainId: config.chain.id, feePayer: true },
  })
  const res = await fetchWithHighDecimals(
    run,
    { step: 1, kind: 'http', reason: 'decimals test' },
    'https://api.example/resource',
  )
  const challengeEvent = run.events.find((e) => e.type === 'call.challenge')
  check(
    'decimals: ignores server-supplied decimals and blocks over-cap atomic amount',
    res.status === 'blocked' &&
      challengeEvent?.quotedUsd === 50 &&
      payCalls === 0 &&
      credCalls === 0,
    `status=${res.status}, quotedUsd=${String(challengeEvent?.quotedUsd)}, payCalls=${payCalls}`,
  )

  // Malformed amount strings must be denied before signing.
  for (const badAmount of ['NaN', '-100', '1.5', '', '0x10']) {
    const badRun = newRun()
    const badFetch = makeFetcher({
      amount: badAmount,
      currency: config.token,
      recipient: recipientAddress,
      methodDetails: { chainId: config.chain.id },
    })
    const badRes = await badFetch(
      badRun,
      { step: 1, kind: 'http', reason: 'bad amount' },
      'https://api.example/resource',
    )
    check(
      `decimals: rejects malformed amount "${badAmount}" before signing`,
      badRes.status === 'blocked' && payCalls === 0 && credCalls === 0,
      `status=${badRes.status}, reason=${badRes.reason}`,
    )
  }
}

for (const id of made) {
  rmSync(`runs/${id}.jsonl`, { force: true })
  runs.delete(id)
}
console.log(failed ? `${failed} FAILED` : 'all paidFetch checks passed')
process.exit(failed ? 1 : 0)
