// Offline paidFetch budget and accounting checks: `pnpm exec tsx scripts/check-paid-fetch.ts`
import { rmSync } from 'node:fs'

import { Credential, Receipt } from 'mppx'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  encodeFunctionData,
  keccak256,
  maxUint256,
  pad,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from 'viem'

import { config } from '../src/config.ts'
import { createRun, runs } from '../src/events.ts'
import {
  createGuardedFetch,
  createPaidFetch,
  matchesExpectedTransfers,
  parseAtomicAmount,
  parseCredential,
  type ExpectedTransfer,
  type PreparedRequestLike,
  type ReceiptLog,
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
const feeManagerAddress: Address = '0x3333333333333333333333333333333333333333'
const otherTokenAddress: Address = '0x9999999999999999999999999999999999999999'
const TRANSFER: Hex = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const TRANSFER_WITH_MEMO: Hex = '0x57bc7354aa85aed339e000bccffabbc529466af35f0772c8f8ee1145927de7f0'
class TestBlockedError extends Error {}

const TIP20_ABI = parseAbi(['function transferWithMemo(address to, uint256 amount, bytes32 memo)'])

function makePullCredential(opts: {
  challengeId: string
  amount: bigint
  memo: Hex
  sponsored: boolean
  sponsoredFormat?: 'feePayer' | 'standard'
}): { credential: string; serialized: Hex; txHash: Hex } {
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
  const useFeePayerEnvelope = opts.sponsored && (opts.sponsoredFormat ?? 'feePayer') === 'feePayer'
  const signature = useFeePayerEnvelope
    ? TxEnvelopeTempo.serialize(envelope, {
        format: 'feePayer',
        sender: walletAddress,
        signature: { r: 1n, s: 2n, yParity: 0 },
      })
    : TxEnvelopeTempo.serialize(envelope, {
        signature: { r: 1n, s: 2n, yParity: 0 },
      })
  const credential = Credential.serialize({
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
  return { credential, serialized: signature, txHash: keccak256(signature).toLowerCase() as Hex }
}

function makeTransferLogs(opts: {
  txHash: Hex
  token?: Address
  from?: Address
  to: Address
  amount: bigint
  memo?: Hex
}): ReceiptLog[] {
  const address = opts.token ?? config.token
  const from = pad(opts.from ?? walletAddress).toLowerCase() as Hex
  const to = pad(opts.to).toLowerCase() as Hex
  const data = toHex(opts.amount, { size: 32 })
  const logs: ReceiptLog[] = [
    { address, transactionHash: opts.txHash, topics: [TRANSFER, from, to], data },
  ]
  if (opts.memo) {
    logs.push({
      address,
      transactionHash: opts.txHash,
      topics: [TRANSFER_WITH_MEMO, from, to, opts.memo],
      data,
    })
  }
  return logs
}

function receiptHeaderFor(reference: Hex): string {
  return Receipt.serialize({
    method: 'tempo',
    reference,
    status: 'success',
    timestamp: new Date().toISOString(),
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

  // Oversized amount strings must be rejected immediately before BigInt conversion.
  {
    const huge = '9'.repeat(10_000)
    const started = performance.now()
    const hugeParsed = parseAtomicAmount(huge)
    const elapsedMs = performance.now() - started
    check(
      'parseAtomicAmount: rejects 10,000-digit string immediately',
      hugeParsed === null && elapsedMs < 50,
      `result=${String(hugeParsed)}, elapsedMs=${elapsedMs.toFixed(2)}`,
    )
    check(
      'parseAtomicAmount: rejects 79-digit string (> uint256 max length)',
      parseAtomicAmount('1' + '0'.repeat(78)) === null,
    )
    check('parseAtomicAmount: rejects 79 leading zeros', parseAtomicAmount('0'.repeat(79)) === null)
    check(
      'parseAtomicAmount: rejects 78-digit string above uint256 max',
      parseAtomicAmount('9'.repeat(78)) === null,
    )
    check(
      'parseAtomicAmount: accepts exact uint256 max (78 digits)',
      parseAtomicAmount(maxUint256.toString()) === maxUint256,
    )
  }

  // Malformed and oversized amount strings must be denied before signing.
  for (const badAmount of ['NaN', '-100', '1.5', '', '0x10', '9'.repeat(10_000)]) {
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
    const label =
      badAmount.length > 32 ? `${badAmount.slice(0, 12)}…(${badAmount.length} chars)` : badAmount
    check(
      `decimals: rejects malformed amount "${label}" before signing`,
      badRes.status === 'blocked' && payCalls === 0 && credCalls === 0,
      `status=${badRes.status}, reason=${badRes.reason}`,
    )
  }
}

// ---------------------------------------------------------------- Lost pull-payment responses
{
  let payCalls = 0
  const { credential: cred } = makePullCredential({
    challengeId: 'chal-lost-1',
    amount: 600_000n, // $0.60
    memo: ('0x' + '11'.repeat(32)) as Hex,
    sponsored: true,
  })
  let rejected = false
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
            if (rejected) return new Response(null, { status: 402 })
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

  // A merchant's response can't prove a dispatched pull credential won't settle.
  rejected = true
  const retryRun = newRun({ totalUsd: 1, inferenceUsd: 0.5, toolsUsd: 1, perCallUsd: 0.6 })
  const refusal = await fetcher(
    retryRun,
    { step: 1, kind: 'http', reason: 'paid retry' },
    'https://api.example/paid',
  )
  const retry = await fetcher(
    retryRun,
    { step: 2, kind: 'http', reason: 'repeat' },
    'https://api.example/paid',
  )
  check(
    'pull: a 402 after dispatch keeps the quote against the budget',
    refusal.status === 'paid_failed' &&
      retryRun.spent.totalUsd === 0.6 &&
      retry.status === 'blocked' &&
      payCalls === 2,
    'paid response: ' + refusal.status + ', retry: ' + retry.status,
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

  // Caller signal aborting during createCredential() must skip pay() and not debit the run budget.
  {
    let abortedPayCalls = 0
    const controller = new AbortController()
    const abortBeforePayFetcher = createPaidFetch({
      getMppx: () => ({
        prepareRequest: async (url): Promise<PreparedRequestLike> => ({
          request: { url },
          response: new Response(null, { status: 402 }),
          payment: {
            challenge: {
              id: 'chal-abort-before-pay',
              realm: 'api.example',
              request: {
                amount: '600000',
                currency: config.token,
                recipient: recipientAddress,
                methodDetails: { chainId: config.chain.id, feePayer: true },
              },
            },
            createCredential: async () => {
              controller.abort(new DOMException('caller aborted', 'AbortError'))
              return cred
            },
            pay: async () => {
              abortedPayCalls++
              return new Response('ok', { status: 200 })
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
      tracksDispatch: true,
      blockedHost: async () => null,
      receiptRetryAttempts: 1,
      receiptRetryDelayMs: 0,
    })
    const abortRun = newRun({ totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 1.0, perCallUsd: 0.6 })
    const abortRes = await abortBeforePayFetcher(
      abortRun,
      { step: 1, kind: 'http', reason: 'abort before pay' },
      'https://api.example/paid',
      { signal: controller.signal },
    )
    check(
      'pull abort: signal firing before pay() does not debit budget or increment payments',
      abortRes.status === 'failed' &&
        abortedPayCalls === 0 &&
        abortRun.spent.totalUsd === 0 &&
        abortRun.spent.payments === 0,
      `status=${abortRes.status}, payCalls=${abortedPayCalls}, spent=${abortRun.spent.totalUsd}, payments=${abortRun.spent.payments}`,
    )
  }

  // Signal aborting inside guardedFetch before fetch() is invoked must not debit the run budget.
  {
    let rawFetchCalls = 0
    const controller = new AbortController()
    const guarded = createGuardedFetch({
      BlockedError: TestBlockedError,
      blockedHost: async () => {
        controller.abort(new DOMException('aborted during host check', 'AbortError'))
        return null
      },
      fetchFn: async () => {
        rawFetchCalls++
        return new Response('ok', { status: 200 })
      },
    })
    const fetcherPreFetchAbort = createPaidFetch({
      getMppx: () => ({
        prepareRequest: async (url, init): Promise<PreparedRequestLike> => ({
          request: { url },
          response: new Response(null, { status: 402 }),
          payment: {
            challenge: {
              id: 'chal-abort-in-guarded-fetch',
              realm: 'api.example',
              request: {
                amount: '600000',
                currency: config.token,
                recipient: recipientAddress,
                methodDetails: { chainId: config.chain.id, feePayer: true },
              },
            },
            createCredential: async () => cred,
            pay: async () => guarded(new Request(url, { signal: init.signal })),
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
      tracksDispatch: true,
      blockedHost: async () => null,
      receiptRetryAttempts: 1,
      receiptRetryDelayMs: 0,
    })
    const runPreFetch = newRun({ totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 1.0, perCallUsd: 0.6 })
    const resPreFetch = await fetcherPreFetchAbort(
      runPreFetch,
      { step: 1, kind: 'http', reason: 'abort before fetch dispatch' },
      'https://api.example/paid',
      { signal: controller.signal },
    )
    check(
      'pull abort: signal firing in guardedFetch before fetch() does not debit budget or increment payments',
      resPreFetch.status === 'failed' &&
        rawFetchCalls === 0 &&
        runPreFetch.spent.totalUsd === 0 &&
        runPreFetch.spent.payments === 0,
      `status=${resPreFetch.status}, fetchCalls=${rawFetchCalls}, spent=${runPreFetch.spent.totalUsd}, payments=${runPreFetch.spent.payments}`,
    )
  }

  // Call deadline firing before paid retry reaches fetch() must not debit the run budget.
  {
    let rawFetchCalls = 0
    const prevTimeout = config.callTimeoutMs
    config.callTimeoutMs = 20
    try {
      const guarded = createGuardedFetch({
        BlockedError: TestBlockedError,
        blockedHost: async () => {
          await new Promise((r) => setTimeout(r, 40))
          return null
        },
        fetchFn: async () => {
          rawFetchCalls++
          return new Response('ok', { status: 200 })
        },
      })
      const deadlineFetcher = createPaidFetch({
        getMppx: () => ({
          prepareRequest: async (url, init): Promise<PreparedRequestLike> => ({
            request: { url },
            response: new Response(null, { status: 402 }),
            payment: {
              challenge: {
                id: 'chal-deadline-before-fetch',
                realm: 'api.example',
                request: {
                  amount: '600000',
                  currency: config.token,
                  recipient: recipientAddress,
                  methodDetails: { chainId: config.chain.id, feePayer: true },
                },
              },
              createCredential: async () => cred,
              pay: async () => guarded(new Request(url, { signal: init.signal })),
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
        tracksDispatch: true,
        blockedHost: async () => null,
        receiptRetryAttempts: 1,
        receiptRetryDelayMs: 0,
      })
      const deadlineRun = newRun({
        totalUsd: 1.0,
        inferenceUsd: 0.5,
        toolsUsd: 1.0,
        perCallUsd: 0.6,
      })
      const deadlineRes = await deadlineFetcher(
        deadlineRun,
        { step: 1, kind: 'http', reason: 'deadline before fetch dispatch' },
        'https://api.example/paid',
      )
      check(
        'pull abort: call deadline expiring before fetch() does not debit budget or increment payments',
        deadlineRes.status === 'failed' &&
          rawFetchCalls === 0 &&
          deadlineRun.spent.totalUsd === 0 &&
          deadlineRun.spent.payments === 0,
        `status=${deadlineRes.status}, fetchCalls=${rawFetchCalls}, spent=${deadlineRun.spent.totalUsd}, payments=${deadlineRun.spent.payments}`,
      )
    } finally {
      config.callTimeoutMs = prevTimeout
    }
  }

  // Pull payment that actually reaches fetch() and fails mid-flight (abort or network error) must still count.
  for (const mode of ['mid-flight abort', 'mid-flight network error'] as const) {
    let rawFetchCalls = 0
    const controller = new AbortController()
    const guarded = createGuardedFetch({
      BlockedError: TestBlockedError,
      blockedHost: async () => null,
      fetchFn: async () => {
        rawFetchCalls++
        if (mode === 'mid-flight abort') {
          controller.abort(new DOMException('timed out waiting for settlement', 'AbortError'))
          throw controller.signal.reason
        }
        throw new TypeError('fetch failed: socket hang up')
      },
    })
    const midFlightFetcher = createPaidFetch({
      getMppx: () => ({
        prepareRequest: async (url, init): Promise<PreparedRequestLike> => ({
          request: { url },
          response: new Response(null, { status: 402 }),
          payment: {
            challenge: {
              id: `chal-${mode}`,
              realm: 'api.example',
              request: {
                amount: '600000',
                currency: config.token,
                recipient: recipientAddress,
                methodDetails: { chainId: config.chain.id, feePayer: true },
              },
            },
            createCredential: async () => cred,
            pay: async () => guarded(new Request(url, { signal: init.signal })),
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
      tracksDispatch: true,
      blockedHost: async () => null,
      receiptRetryAttempts: 1,
      receiptRetryDelayMs: 0,
    })
    const midRun = newRun({ totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 1.0, perCallUsd: 0.6 })
    const midRes = await midFlightFetcher(
      midRun,
      { step: 1, kind: 'http', reason: mode },
      'https://api.example/paid',
      { signal: controller.signal },
    )
    check(
      `pull dispatch: ${mode} after reaching fetch() still counts quoted spend`,
      midRes.status === 'paid_failed' &&
        rawFetchCalls === 1 &&
        midRes.costUsd === 0.6 &&
        Math.abs(midRun.spent.totalUsd - 0.6) < 1e-9 &&
        midRun.spent.payments === 1,
      `status=${midRes.status}, fetchCalls=${rawFetchCalls}, spent=${midRun.spent.totalUsd}, payments=${midRun.spent.payments}`,
    )
  }

  // Push payment already broadcast in createCredential() must still count even if aborted before pay().
  {
    const controller = new AbortController()
    const pushCred = Credential.serialize({
      challenge: {
        id: 'chal-push-abort',
        realm: 'api.example',
        method: 'tempo',
        intent: 'charge',
        request: {
          amount: '600000',
          currency: config.token,
          recipient: recipientAddress,
          methodDetails: { chainId: config.chain.id, feePayer: false },
        },
      },
      payload: {
        type: 'hash',
        hash: ('0x' + 'ab'.repeat(32)) as Hex,
      },
    })
    const pushAbortFetcher = createPaidFetch({
      getMppx: () => ({
        prepareRequest: async (url): Promise<PreparedRequestLike> => ({
          request: { url },
          response: new Response(null, { status: 402 }),
          payment: {
            challenge: {
              id: 'chal-push-abort',
              realm: 'api.example',
              request: {
                amount: '600000',
                currency: config.token,
                recipient: recipientAddress,
                methodDetails: { chainId: config.chain.id, feePayer: false },
              },
            },
            createCredential: async () => {
              controller.abort(new DOMException('aborted after broadcast', 'AbortError'))
              return pushCred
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
      tracksDispatch: true,
      blockedHost: async () => null,
      receiptRetryAttempts: 1,
      receiptRetryDelayMs: 0,
    })
    const pushRun = newRun({ totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 1.0, perCallUsd: 0.6 })
    const pushRes = await pushAbortFetcher(
      pushRun,
      { step: 1, kind: 'http', reason: 'push abort after broadcast' },
      'https://api.example/paid',
      { signal: controller.signal },
    )
    check(
      'push abort: broadcast tx still counts quoted spend when signal fires before pay()',
      pushRes.status === 'paid_failed' &&
        pushRes.costUsd === 0.6 &&
        Math.abs(pushRun.spent.totalUsd - 0.6) < 1e-9 &&
        pushRun.spent.payments === 1,
      `status=${pushRes.status}, spent=${pushRun.spent.totalUsd}, payments=${pushRun.spent.payments}`,
    )
  }
}

// ---------------------------------------------------------------- Receipt binding
{
  const memoA = ('0x' + 'aa'.repeat(32)) as Hex
  const memoB = ('0x' + 'bb'.repeat(32)) as Hex
  const unrelatedSmallTx = ('0x' + '01'.repeat(32)) as Hex
  const wrongMemoTx = ('0x' + '02'.repeat(32)) as Hex
  const wrongTokenTx = ('0x' + '03'.repeat(32)) as Hex
  const revertedTx = ('0x' + '04'.repeat(32)) as Hex
  const matchingSponsoredTx = ('0x' + '05'.repeat(32)) as Hex
  const matchingSponsoredStandardTx = ('0x' + '06'.repeat(32)) as Hex

  const sponsored = makePullCredential({
    challengeId: 'chal-receipt-sponsored',
    amount: 600_000n, // $0.60
    memo: memoA,
    sponsored: true,
    sponsoredFormat: 'feePayer',
  })
  const sponsoredStandard = makePullCredential({
    challengeId: 'chal-receipt-sponsored-0x76',
    amount: 600_000n, // $0.60
    memo: memoA,
    sponsored: true,
    sponsoredFormat: 'standard',
  })
  const unsponsored = makePullCredential({
    challengeId: 'chal-receipt-unsponsored',
    amount: 600_000n, // $0.60
    memo: memoA,
    sponsored: false,
  })

  // Direct parseCredential checks for 0x78 fee-payer, 0x76 awaiting fee-payer, and finalized 0x76 envelopes.
  {
    const binding78 = parseCredential(sponsored.credential, 600_000n)
    const transfer78 = binding78.expectedTransfers[0]
    check(
      'parseCredential: decodes 0x78 fee-payer envelope transfers without assuming a deterministic txHash',
      sponsored.serialized.startsWith(TxEnvelopeTempo.feePayerMagic) &&
        binding78.kind === 'pull' &&
        binding78.expectedTxHash === undefined &&
        binding78.expectedTransfers.length === 1 &&
        transfer78?.token === config.token.toLowerCase() &&
        transfer78?.to === recipientAddress.toLowerCase() &&
        transfer78?.amount === 600_000n &&
        transfer78?.memo === memoA.toLowerCase(),
      `prefix=${sponsored.serialized.slice(0, 4)}, expectedTxHash=${String(binding78.expectedTxHash)}, transfers=${binding78.expectedTransfers.length}`,
    )

    const binding76Sponsored = parseCredential(sponsoredStandard.credential, 600_000n)
    check(
      'parseCredential: decodes 0x76 awaiting-fee-payer envelope transfers without assuming a deterministic txHash',
      sponsoredStandard.serialized.startsWith(TxEnvelopeTempo.serializedType) &&
        binding76Sponsored.kind === 'pull' &&
        binding76Sponsored.expectedTxHash === undefined &&
        binding76Sponsored.expectedTransfers.length === 1 &&
        binding76Sponsored.expectedTransfers[0]?.memo === memoA.toLowerCase(),
      `prefix=${sponsoredStandard.serialized.slice(0, 4)}, expectedTxHash=${String(binding76Sponsored.expectedTxHash)}, transfers=${binding76Sponsored.expectedTransfers.length}`,
    )

    const binding76Final = parseCredential(unsponsored.credential, 600_000n)
    check(
      'parseCredential: computes deterministic expectedTxHash for finalized 0x76 envelope',
      unsponsored.serialized.startsWith(TxEnvelopeTempo.serializedType) &&
        binding76Final.kind === 'pull' &&
        binding76Final.expectedTxHash === unsponsored.txHash &&
        binding76Final.expectedTransfers.length === 1,
      `prefix=${unsponsored.serialized.slice(0, 4)}, expectedTxHash=${String(binding76Final.expectedTxHash)}`,
    )
  }

  const receipts = new Map<string, TransactionReceiptLike>([
    [
      unrelatedSmallTx,
      {
        status: 'success',
        logs: makeTransferLogs({
          txHash: unrelatedSmallTx,
          to: feeManagerAddress,
          amount: 1_000n, // $0.001 unrelated transfer
        }),
      },
    ],
    [
      wrongMemoTx,
      {
        status: 'success',
        logs: makeTransferLogs({
          txHash: wrongMemoTx,
          to: recipientAddress,
          amount: 600_000n,
          memo: memoB,
        }),
      },
    ],
    [
      wrongTokenTx,
      {
        status: 'success',
        logs: makeTransferLogs({
          txHash: wrongTokenTx,
          token: otherTokenAddress,
          to: recipientAddress,
          amount: 600_000n,
          memo: memoA,
        }),
      },
    ],
    [
      revertedTx,
      {
        status: 'reverted',
        logs: makeTransferLogs({
          txHash: revertedTx,
          to: recipientAddress,
          amount: 600_000n,
          memo: memoA,
        }),
      },
    ],
    [
      matchingSponsoredTx,
      {
        status: 'success',
        logs: makeTransferLogs({
          txHash: matchingSponsoredTx,
          to: recipientAddress,
          amount: 600_000n,
          memo: memoA,
        }),
      },
    ],
    [
      matchingSponsoredStandardTx,
      {
        status: 'success',
        logs: makeTransferLogs({
          txHash: matchingSponsoredStandardTx,
          to: recipientAddress,
          amount: 600_000n,
          memo: memoA,
        }),
      },
    ],
    [
      // Decoy receipt keyed by keccak256 of the pre-cosign 0x78 envelope: must never be preferred
      // over the co-signed transaction hash returned in Payment-Receipt.
      sponsored.txHash,
      {
        status: 'success',
        logs: makeTransferLogs({
          txHash: sponsored.txHash,
          to: recipientAddress,
          amount: 900_000n,
          memo: memoA,
        }),
      },
    ],
    [
      unsponsored.txHash,
      {
        status: 'success',
        logs: [
          ...makeTransferLogs({
            txHash: unsponsored.txHash,
            to: recipientAddress,
            amount: 600_000n,
            memo: memoA,
          }),
          ...makeTransferLogs({
            txHash: unsponsored.txHash,
            to: feeManagerAddress,
            amount: 500n, // $0.0005 gas fee in same tx
          }),
        ],
      },
    ],
  ])

  const makeReceiptFetcher = (opts: {
    credential: string
    receiptRef: Hex
    feePayer: boolean
    attributed?: Set<string>
  }) => {
    let payCalls = 0
    const fetcher = createPaidFetch({
      getMppx: () => ({
        prepareRequest: async (url): Promise<PreparedRequestLike> => ({
          request: { url },
          response: new Response(null, { status: 402 }),
          payment: {
            challenge: {
              id: 'chal-receipt',
              realm: 'api.example',
              request: {
                amount: '600000',
                currency: config.token,
                recipient: recipientAddress,
                methodDetails: { chainId: config.chain.id, feePayer: opts.feePayer },
              },
            },
            createCredential: async () => opts.credential,
            pay: async () => {
              payCalls++
              return new Response('ok', {
                status: 200,
                headers: { 'payment-receipt': receiptHeaderFor(opts.receiptRef) },
              })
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
      attributed: opts.attributed,
    })
    return { fetcher, getPayCalls: () => payCalls }
  }

  // 1) Unrelated smaller wallet transfer in receipt must not undercount or admit a second payment over budget.
  {
    const run = newRun({ totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 1.0, perCallUsd: 0.6 })
    const { fetcher, getPayCalls } = makeReceiptFetcher({
      credential: sponsored.credential,
      receiptRef: unrelatedSmallTx,
      feePayer: true,
    })
    const first = await fetcher(
      run,
      { step: 1, kind: 'http', reason: 'unrelated small receipt' },
      'https://api.example/paid',
    )
    const paidEvent = run.events.find((e) => e.type === 'call.paid')
    check(
      'receipt binding: ignores smaller unrelated wallet transfer and counts quote',
      first.status === 'paid' &&
        first.costUsd === 0.6 &&
        first.costIsQuote === true &&
        Array.isArray(paidEvent?.txHashes) &&
        paidEvent.txHashes.length === 0 &&
        Math.abs(run.spent.totalUsd - 0.6) < 1e-9,
      `costUsd=${first.costUsd}, costIsQuote=${first.costIsQuote}, spent=${run.spent.totalUsd}`,
    )
    const second = await fetcher(
      run,
      { step: 2, kind: 'http', reason: 'second call exceeding budget' },
      'https://api.example/paid',
    )
    check(
      'receipt binding: blocks second call beyond run budget after unrelated receipt',
      second.status === 'blocked' && getPayCalls() === 1,
      `status=${second.status}, payCalls=${getPayCalls()}`,
    )
  }

  // 2) Wrong memo, wrong token, and reverted receipts must all be rejected.
  for (const [label, txHash] of [
    ['wrong memo', wrongMemoTx],
    ['wrong token', wrongTokenTx],
    ['reverted tx', revertedTx],
  ] as const) {
    const run = newRun()
    const { fetcher } = makeReceiptFetcher({
      credential: sponsored.credential,
      receiptRef: txHash,
      feePayer: true,
    })
    const res = await fetcher(
      run,
      { step: 1, kind: 'http', reason: label },
      'https://api.example/paid',
    )
    const paidEvent = run.events.find((e) => e.type === 'call.paid')
    check(
      `receipt binding: rejects ${label} receipt and falls back to quote`,
      res.status === 'paid' &&
        res.costUsd === 0.6 &&
        res.costIsQuote === true &&
        Array.isArray(paidEvent?.txHashes) &&
        paidEvent.txHashes.length === 0,
      `costUsd=${res.costUsd}, costIsQuote=${res.costIsQuote}`,
    )
  }

  // 3) Valid matching sponsored receipt is attributed on chain, and cannot be reused on a later call.
  {
    const attributed = new Set<string>()
    const run = newRun({ totalUsd: 2.0, inferenceUsd: 0.5, toolsUsd: 2.0, perCallUsd: 0.6 })
    const { fetcher } = makeReceiptFetcher({
      credential: sponsored.credential,
      receiptRef: matchingSponsoredTx,
      feePayer: true,
      attributed,
    })
    const first = await fetcher(
      run,
      { step: 1, kind: 'http', reason: 'matching sponsored receipt' },
      'https://api.example/paid',
    )
    const paid1 = run.events.filter((e) => e.type === 'call.paid')[0]
    check(
      'receipt binding: attributes matching 0x78 sponsored receipt on chain with explorer link',
      first.status === 'paid' &&
        first.costUsd === 0.6 &&
        first.costIsQuote === false &&
        Array.isArray(paid1?.txHashes) &&
        paid1.txHashes[0] === matchingSponsoredTx &&
        Array.isArray(paid1?.explorerUrls) &&
        typeof paid1.explorerUrls[0] === 'string' &&
        paid1.explorerUrls[0].includes(matchingSponsoredTx),
      `costUsd=${first.costUsd}, costIsQuote=${first.costIsQuote}, tx=${String((paid1?.txHashes as string[])?.[0])}`,
    )
    const second = await fetcher(
      run,
      { step: 2, kind: 'http', reason: 'replayed sponsored receipt' },
      'https://api.example/paid',
    )
    const paid2 = run.events.filter((e) => e.type === 'call.paid')[1]
    check(
      'receipt binding: rejects already-attributed receipt on subsequent call',
      second.status === 'paid' &&
        second.costUsd === 0.6 &&
        second.costIsQuote === true &&
        Array.isArray(paid2?.txHashes) &&
        paid2.txHashes.length === 0,
      `costUsd=${second.costUsd}, costIsQuote=${second.costIsQuote}`,
    )
  }

  // 3b) 0x76 awaiting-fee-payer envelope also attributes its matching on-chain receipt.
  {
    const run = newRun()
    const { fetcher } = makeReceiptFetcher({
      credential: sponsoredStandard.credential,
      receiptRef: matchingSponsoredStandardTx,
      feePayer: true,
    })
    const res = await fetcher(
      run,
      { step: 1, kind: 'http', reason: 'matching 0x76 sponsored receipt' },
      'https://api.example/paid',
    )
    const paidEvent = run.events.find((e) => e.type === 'call.paid')
    check(
      'receipt binding: attributes matching 0x76 awaiting-fee-payer receipt on chain',
      res.status === 'paid' &&
        res.costUsd === 0.6 &&
        res.costIsQuote === false &&
        Array.isArray(paidEvent?.txHashes) &&
        paidEvent.txHashes[0] === matchingSponsoredStandardTx,
      `costUsd=${res.costUsd}, costIsQuote=${res.costIsQuote}`,
    )
  }

  // 4) Unsponsored pull uses deterministic expectedTxHash even when server reports an unrelated hash.
  {
    const run = newRun()
    const { fetcher } = makeReceiptFetcher({
      credential: unsponsored.credential,
      receiptRef: unrelatedSmallTx,
      feePayer: false,
    })
    const res = await fetcher(
      run,
      { step: 1, kind: 'http', reason: 'unsponsored deterministic hash' },
      'https://api.example/paid',
    )
    const paidEvent = run.events.find((e) => e.type === 'call.paid')
    check(
      'receipt binding: unsponsored pull resolves signed tx hash (including gas fee) and ignores unrelated receipt ref',
      res.status === 'paid' &&
        Math.abs((res.costUsd ?? 0) - 0.6005) < 1e-9 &&
        res.costIsQuote === false &&
        Array.isArray(paidEvent?.txHashes) &&
        paidEvent.txHashes[0] === unsponsored.txHash,
      `costUsd=${res.costUsd}, tx=${String((paidEvent?.txHashes as string[])?.[0])}`,
    )
  }
}

// ---------------------------------------------------------------- Multi-split receipt matching
{
  const fromPadded = pad(walletAddress).toLowerCase()
  const splitTxHash = ('0x' + '55'.repeat(32)) as Hex
  const memo1 = ('0x' + '11'.repeat(32)) as Hex
  const memo2 = ('0x' + '22'.repeat(32)) as Hex
  const makeRecipient = (i: number): Address =>
    `0x${(0x1000 + i).toString(16).padStart(40, '0')}` as Address
  const makeMemo = (i: number): Hex => `0x${(0x2000 + i).toString(16).padStart(64, '0')}` as Hex

  // Build 100 split legs covering unique recipients, duplicate memo legs, duplicate non-memo legs,
  // and mixed memo + non-memo legs sharing the same (token, to, amount).
  const expected: ExpectedTransfer[] = []
  const logs: ReceiptLog[] = [
    // Unrelated fee transfer and non-uint256 Transfer-topic log (e.g. empty data) should be ignored.
    ...makeTransferLogs({
      txHash: splitTxHash,
      to: feeManagerAddress,
      amount: 500n,
    }),
    {
      address: otherTokenAddress,
      transactionHash: splitTxHash,
      topics: [TRANSFER, fromPadded as Hex, pad(recipientAddress).toLowerCase() as Hex],
      data: '0x',
    },
  ]

  const addLeg = (leg: { token?: Address; to: Address; amount: bigint; memo?: Hex }) => {
    const token = (leg.token ?? config.token).toLowerCase()
    expected.push({
      token,
      to: leg.to.toLowerCase(),
      amount: leg.amount,
      ...(leg.memo ? { memo: leg.memo.toLowerCase() } : {}),
    })
    logs.push(
      ...makeTransferLogs({
        txHash: splitTxHash,
        token: leg.token ?? config.token,
        to: leg.to,
        amount: leg.amount,
        memo: leg.memo,
      }),
    )
  }

  // 80 distinct memo-bearing legs
  for (let i = 0; i < 80; i++) {
    addLeg({ to: makeRecipient(i), amount: BigInt(1_000 + i), memo: makeMemo(i) })
  }
  // 6 duplicate identical memo-bearing legs (3 pairs)
  for (let i = 0; i < 3; i++) {
    const to = makeRecipient(200 + i)
    const memo = makeMemo(200 + i)
    addLeg({ to, amount: 5_000n, memo })
    addLeg({ to, amount: 5_000n, memo })
  }
  // 6 duplicate non-memo legs (3 pairs)
  for (let i = 0; i < 3; i++) {
    const to = makeRecipient(300 + i)
    addLeg({ to, amount: 7_500n })
    addLeg({ to, amount: 7_500n })
  }
  // 4 legs sharing (token, to, amount): two with distinct memos and two without memo
  addLeg({ to: recipientAddress, amount: 9_000n, memo: memo1 })
  addLeg({ to: recipientAddress, amount: 9_000n })
  addLeg({ to: recipientAddress, amount: 9_000n, memo: memo2 })
  addLeg({ to: recipientAddress, amount: 9_000n })
  // 4 legs on a secondary token
  for (let i = 0; i < 4; i++) {
    addLeg({ token: otherTokenAddress, to: makeRecipient(400 + i), amount: 2_000n, memo: memo1 })
  }

  check(
    'matchesExpectedTransfers: matches 100-leg split receipt with duplicate and memo legs',
    expected.length === 100 && matchesExpectedTransfers(logs, fromPadded, expected),
    `legs=${expected.length}, logs=${logs.length}`,
  )

  // Dropping one duplicate leg's TransferWithMemo log must fail even when Transfer count still matches.
  const dupMemoIdx = logs.findIndex(
    (l) =>
      l.topics[0]?.toLowerCase() === TRANSFER_WITH_MEMO &&
      l.topics[2]?.toLowerCase() === pad(makeRecipient(200)).toLowerCase(),
  )
  const missingOneDupMemo = logs.filter((_, i) => i !== dupMemoIdx)
  check(
    'matchesExpectedTransfers: rejects duplicate memo leg when one TransferWithMemo log is missing',
    dupMemoIdx !== -1 && !matchesExpectedTransfers(missingOneDupMemo, fromPadded, expected),
    `removedIdx=${dupMemoIdx}`,
  )

  // Dropping one duplicate non-memo leg's Transfer log must fail.
  const dupTransferIdx = logs.findIndex(
    (l) =>
      l.topics[0]?.toLowerCase() === TRANSFER &&
      l.topics[2]?.toLowerCase() === pad(makeRecipient(300)).toLowerCase(),
  )
  const missingOneDupTransfer = logs.filter((_, i) => i !== dupTransferIdx)
  check(
    'matchesExpectedTransfers: rejects duplicate non-memo leg when one Transfer log is missing',
    dupTransferIdx !== -1 && !matchesExpectedTransfers(missingOneDupTransfer, fromPadded, expected),
    `removedIdx=${dupTransferIdx}`,
  )

  // Order-independence for mixed memo + non-memo legs sharing (token, to, amount).
  const sharedLogs = [
    ...makeTransferLogs({ txHash: splitTxHash, to: recipientAddress, amount: 4_000n, memo: memo1 }),
    ...makeTransferLogs({ txHash: splitTxHash, to: recipientAddress, amount: 4_000n }),
  ]
  const memoLeg: ExpectedTransfer = {
    token: config.token.toLowerCase(),
    to: recipientAddress.toLowerCase(),
    amount: 4_000n,
    memo: memo1.toLowerCase(),
  }
  const plainLeg: ExpectedTransfer = {
    token: config.token.toLowerCase(),
    to: recipientAddress.toLowerCase(),
    amount: 4_000n,
  }
  check(
    'matchesExpectedTransfers: matches mixed memo and non-memo legs regardless of order',
    matchesExpectedTransfers(sharedLogs, fromPadded, [memoLeg, plainLeg]) &&
      matchesExpectedTransfers(sharedLogs, fromPadded, [plainLeg, memoLeg]) &&
      !matchesExpectedTransfers(
        makeTransferLogs({
          txHash: splitTxHash,
          to: recipientAddress,
          amount: 4_000n,
          memo: memo1,
        }),
        fromPadded,
        [plainLeg, memoLeg],
      ),
  )

  // End-to-end 84-leg sponsored pull credential through parseCredential + createPaidFetch.
  const splitAbi = parseAbi([
    'function transfer(address to, uint256 amount) returns (bool)',
    'function transferWithMemo(address to, uint256 amount, bytes32 memo)',
  ])
  const splitCalls: Array<{ to: Address; data: Hex }> = []
  const splitReceiptLogs: ReceiptLog[] = []
  let splitTotalAtomic = 0n
  for (let i = 0; i < 84; i++) {
    // Include duplicate recipients/memos every 10 legs and mix memo + plain transfers.
    const to = i < 80 ? makeRecipient(500 + (i % 70)) : recipientAddress
    const amount = 5_000n
    const hasMemo = i % 3 !== 0
    const memo = hasMemo ? makeMemo(500 + (i % 70)) : undefined
    splitTotalAtomic += amount
    splitCalls.push({
      to: config.token,
      data: memo
        ? encodeFunctionData({
            abi: splitAbi,
            functionName: 'transferWithMemo',
            args: [to, amount, memo],
          })
        : encodeFunctionData({
            abi: splitAbi,
            functionName: 'transfer',
            args: [to, amount],
          }),
    })
    splitReceiptLogs.push(
      ...makeTransferLogs({
        txHash: splitTxHash,
        to,
        amount,
        memo,
      }),
    )
  }
  const splitEnvelope = TxEnvelopeTempo.from({
    chainId: config.chain.id,
    calls: splitCalls,
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n,
    gas: 5_000_000n,
    nonce: 0n,
    nonceKey: 1n,
    validBefore: Math.floor(Date.now() / 1000) + 60,
    feePayerSignature: null,
  })
  const splitSerialized = TxEnvelopeTempo.serialize(splitEnvelope, {
    format: 'feePayer',
    sender: walletAddress,
    signature: { r: 1n, s: 2n, yParity: 0 },
  })
  const splitCredential = Credential.serialize({
    challenge: {
      id: 'chal-multi-split',
      realm: 'api.example',
      method: 'tempo',
      intent: 'charge',
      request: {
        amount: splitTotalAtomic.toString(),
        currency: config.token,
        recipient: recipientAddress,
        methodDetails: { chainId: config.chain.id, feePayer: true },
      },
    },
    payload: { type: 'transaction', signature: splitSerialized },
  })
  const splitBinding = parseCredential(splitCredential, splitTotalAtomic)
  check(
    'parseCredential: decodes all 84 calls from a multi-split 0x78 envelope',
    splitBinding.kind === 'pull' && splitBinding.expectedTransfers.length === 84,
    `transfers=${splitBinding.expectedTransfers.length}`,
  )

  const splitFetcher = createPaidFetch({
    getMppx: () => ({
      prepareRequest: async (url): Promise<PreparedRequestLike> => ({
        request: { url },
        response: new Response(null, { status: 402 }),
        payment: {
          challenge: {
            id: 'chal-multi-split',
            realm: 'api.example',
            request: {
              amount: splitTotalAtomic.toString(),
              currency: config.token,
              recipient: recipientAddress,
              methodDetails: { chainId: config.chain.id, feePayer: true },
            },
          },
          createCredential: async () => splitCredential,
          pay: async () =>
            new Response('ok', {
              status: 200,
              headers: { 'payment-receipt': receiptHeaderFor(splitTxHash) },
            }),
        },
      }),
    }),
    walletAddress,
    getTransactionReceipt: async () => ({
      status: 'success',
      logs: splitReceiptLogs,
    }),
    ensureActive: async () => {},
    allowance: async () => ({ remainingUsd: 100 }),
    walletSnapshot: async () => ({ balanceUsd: 100, allowanceUsd: 100 }),
    BlockedError: TestBlockedError,
    blockedHost: async () => null,
    receiptRetryAttempts: 1,
    receiptRetryDelayMs: 0,
  })
  const splitRun = newRun({ totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 1.0, perCallUsd: 0.6 })
  const splitRes = await splitFetcher(
    splitRun,
    { step: 1, kind: 'http', reason: 'multi-split receipt attribution' },
    'https://api.example/split',
  )
  const splitPaidEvent = splitRun.events.find((e) => e.type === 'call.paid')
  const expectedSplitUsd = Number(splitTotalAtomic) / 10 ** config.decimals
  check(
    'receipt binding: attributes 84-leg multi-split sponsored receipt on chain',
    splitRes.status === 'paid' &&
      splitRes.costIsQuote === false &&
      Math.abs((splitRes.costUsd ?? 0) - expectedSplitUsd) < 1e-9 &&
      Array.isArray(splitPaidEvent?.txHashes) &&
      splitPaidEvent.txHashes[0] === splitTxHash,
    `costUsd=${splitRes.costUsd}, costIsQuote=${splitRes.costIsQuote}`,
  )
}

for (const id of made) {
  rmSync(`runs/${id}.jsonl`, { force: true })
  runs.delete(id)
}
console.log(failed ? `${failed} FAILED` : 'all paidFetch checks passed')
process.exit(failed ? 1 : 0)
