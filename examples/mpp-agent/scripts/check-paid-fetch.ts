// Offline paidFetch budget and accounting checks: `pnpm exec tsx scripts/check-paid-fetch.ts`
import { rmSync } from 'node:fs'

import { Credential } from 'mppx'
import { TxEnvelopeTempo } from 'ox/tempo'
import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem'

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

const TIP20_ABI = parseAbi(['function transferWithMemo(address to, uint256 amount, bytes32 memo)'])

function makePullCredential(opts: {
  challengeId: string
  amount: bigint
  memo: Hex
  sponsored: boolean
}): string {
  const data = encodeFunctionData({
    abi: TIP20_ABI,
    functionName: 'transferWithMemo',
    args: [recipientAddress, opts.amount, opts.memo],
  })
  const envelope = TxEnvelopeTempo.from({
    chainId: config.chain.id,
    calls: [{ to: config.token, data }],
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n,
    gas: 100_000n,
    nonce: 0n,
    nonceKey: 1n,
    validBefore: Math.floor(Date.now() / 1000) + 60,
    ...(opts.sponsored ? { feePayerSignature: null } : {}),
  })
  const signature = TxEnvelopeTempo.serialize(envelope, {
    signature: { r: 1n, s: 2n, yParity: 0 },
  })
  return Credential.serialize({
    challenge: {
      id: opts.challengeId,
      realm: 'api.example',
      method: 'tempo',
      intent: 'charge',
      request: {
        amount: opts.amount.toString(),
        currency: config.token,
        recipient: recipientAddress,
        methodDetails: { chainId: config.chain.id, feePayer: opts.sponsored },
      },
    },
    payload: { type: 'transaction', signature },
  })
}

const made: string[] = []
const newRun = (budget = { totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 1.0, perCallUsd: 0.6 }) => {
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

// ---------------------------------------------------------------- Lost pull-payment responses
{
  let payCalls = 0
  const cred = makePullCredential({
    challengeId: 'chal-lost-1',
    amount: 600_000n, // $0.60
    memo: ('0x' + '11'.repeat(32)) as Hex,
    sponsored: true,
  })
  const fetcher = createPaidFetch({
    getMppx: () => ({
      prepareRequest: async (url): Promise<PreparedRequestLike> => ({
        request: { url },
        response: new Response(null, { status: 402 }),
        payment: {
          challenge: {
            id: 'chal-lost-1',
            realm: 'api.example',
            request: {
              amount: '600000',
              currency: config.token,
              recipient: recipientAddress,
              methodDetails: { chainId: config.chain.id, feePayer: true },
            },
          },
          createCredential: async () => cred,
          pay: async () => {
            payCalls++
            throw new TypeError('fetch failed: connection reset')
          },
        },
      }),
    }),
    walletAddress,
    getTransactionReceipt: async () => {
      throw new Error('not found')
    },
    ensureActive: async () => {},
    allowance: async () => ({ remainingUsd: 100 }),
    walletSnapshot: async () => ({ balanceUsd: 100, allowanceUsd: 100 }),
    BlockedError: TestBlockedError,
    blockedHost: async () => null,
    receiptRetryAttempts: 1,
    receiptRetryDelayMs: 0,
  })

  const run = newRun({ totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 1.0, perCallUsd: 0.6 })
  const first = await fetcher(
    run,
    { step: 1, kind: 'http', reason: 'lost response call 1' },
    'https://api.example/paid',
  )
  check(
    'lost pull response: counts quoted spend when pay() throws after dispatch',
    first.status === 'paid_failed' &&
      first.costUsd === 0.6 &&
      first.costIsQuote === true &&
      Math.abs(run.spent.totalUsd - 0.6) < 1e-9 &&
      run.spent.payments === 1,
    `status=${first.status}, costUsd=${first.costUsd}, spent=${run.spent.totalUsd}`,
  )

  const second = await fetcher(
    run,
    { step: 2, kind: 'http', reason: 'retry that would exceed budget' },
    'https://api.example/paid',
  )
  check(
    'lost pull response: blocks subsequent call that would exceed run budget',
    second.status === 'blocked' && payCalls === 1,
    `status=${second.status}, payCalls=${payCalls}`,
  )

  // A failure during createCredential() before signing must not charge the budget.
  const preSignRun = newRun({ totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 1.0, perCallUsd: 0.6 })
  const preSignFetcher = createPaidFetch({
    getMppx: () => ({
      prepareRequest: async (url): Promise<PreparedRequestLike> => ({
        request: { url },
        response: new Response(null, { status: 402 }),
        payment: {
          challenge: {
            id: 'chal-presign',
            realm: 'api.example',
            request: {
              amount: '600000',
              currency: config.token,
              recipient: recipientAddress,
              methodDetails: { chainId: config.chain.id, feePayer: true },
            },
          },
          createCredential: async () => {
            throw new Error('simulation reverted')
          },
          pay: async () => new Response('ok', { status: 200 }),
        },
      }),
    }),
    walletAddress,
    getTransactionReceipt: async () => {
      throw new Error('not found')
    },
    ensureActive: async () => {},
    allowance: async () => ({ remainingUsd: 100 }),
    walletSnapshot: async () => ({ balanceUsd: 100, allowanceUsd: 100 }),
    BlockedError: TestBlockedError,
    blockedHost: async () => null,
    receiptRetryAttempts: 1,
    receiptRetryDelayMs: 0,
  })
  const preSignRes = await preSignFetcher(
    preSignRun,
    { step: 1, kind: 'http', reason: 'pre-sign failure' },
    'https://api.example/paid',
  )
  check(
    'lost pull response: does not count spend when createCredential() fails before signing',
    preSignRes.status === 'failed' &&
      preSignRun.spent.totalUsd === 0 &&
      preSignRun.spent.payments === 0,
    `status=${preSignRes.status}, spent=${preSignRun.spent.totalUsd}`,
  )

  // A BlockedError thrown by guardedFetch before network dispatch must not charge a pull budget.
  const preDispatchRun = newRun({
    totalUsd: 1.0,
    inferenceUsd: 0.5,
    toolsUsd: 1.0,
    perCallUsd: 0.6,
  })
  const preDispatchFetcher = createPaidFetch({
    getMppx: () => ({
      prepareRequest: async (url): Promise<PreparedRequestLike> => ({
        request: { url },
        response: new Response(null, { status: 402 }),
        payment: {
          challenge: {
            id: 'chal-predispatch',
            realm: 'api.example',
            request: {
              amount: '600000',
              currency: config.token,
              recipient: recipientAddress,
              methodDetails: { chainId: config.chain.id, feePayer: true },
            },
          },
          createCredential: async () => cred,
          pay: async () => {
            throw new TestBlockedError('blocked private address')
          },
        },
      }),
    }),
    walletAddress,
    getTransactionReceipt: async () => {
      throw new Error('not found')
    },
    ensureActive: async () => {},
    allowance: async () => ({ remainingUsd: 100 }),
    walletSnapshot: async () => ({ balanceUsd: 100, allowanceUsd: 100 }),
    BlockedError: TestBlockedError,
    blockedHost: async () => null,
    receiptRetryAttempts: 1,
    receiptRetryDelayMs: 0,
  })
  const preDispatchRes = await preDispatchFetcher(
    preDispatchRun,
    { step: 1, kind: 'http', reason: 'pre-dispatch block' },
    'https://api.example/paid',
  )
  check(
    'lost pull response: does not count spend when BlockedError prevents pull dispatch',
    preDispatchRes.status === 'blocked' && preDispatchRun.spent.totalUsd === 0,
    `status=${preDispatchRes.status}, spent=${preDispatchRun.spent.totalUsd}`,
  )
}

for (const id of made) {
  rmSync(`runs/${id}.jsonl`, { force: true })
  runs.delete(id)
}
console.log(failed ? `${failed} FAILED` : 'all paidFetch checks passed')
process.exit(failed ? 1 : 0)
