import { DatabaseSync } from 'node:sqlite'

import { BodyDigest, Challenge, Credential, Errors } from 'mppx'
import { Fetch } from 'mppx/client'
import type * as Identity from 'mppx/identity'
import { Mppx, tempo } from 'mppx/server'
import {
  type BaseError,
  createClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  HttpRequestError,
  keccak256,
  maxUint256,
  SocketClosedError,
  TimeoutError,
  WaitForTransactionReceiptTimeoutError,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { signTransaction } from 'viem/actions'
import { tempoModerato } from 'viem/chains'
import { Abis, Transaction } from 'viem/tempo'
import { afterEach, describe, expect, test, vi } from 'vp/test'

import * as Store from '../../Store.js'
import * as Attribution from '../Attribution.js'

const url = 'https://rpc.example.com'
// Ambiguous: the transaction may be pooled, so its receipt is polled for.
const alreadyKnown = { code: -32000, message: 'already known' }
const knownTransaction = { code: -32000, message: 'known transaction: 0x12' }
const expiringNonceReplay = {
  code: -32000,
  message:
    'nonce manager error: Tempo Transaction nonce error: ExpiringNonceReplay(ExpiringNonceReplay)',
}
const syncTimeout = { code: 4, message: 'Transaction was added to the mempool but not confirmed' }
const transportTimeout = new TimeoutError({ body: {}, url })
const aborted = new DOMException('The operation was aborted.', 'AbortError')
const networkFailure = new HttpRequestError({ cause: new Error('socket hang up'), url })
const gateway = new HttpRequestError({ status: 502, url })
const socketClosed = new SocketClosedError({ url })
// Definitive: the node rejected the request, so no receipt is polled for.
const methodNotFound = { code: -32601, message: 'method not found' }
const invalidParams = { code: -32602, message: 'invalid params' }
const insufficientFunds = { code: -32000, message: 'insufficient funds for gas * price + value' }
const invalidSignature = { code: -32000, message: 'invalid signature' }
const rateLimited = new HttpRequestError({ status: 429, url })
const unknownType = { code: -32000, message: 'unknown transaction type' }

type Outcome =
  | 'included'
  | 'pending'
  | 'missing'
  | 'lookup-error'
  | 'reverted'
  | 'wrong-transfer'
  | 'wrong-hash'
  | 'normal'
  | 'expired'
  | 'expired-mined'
  | 'expiring'
  | 'rejected'
  /** Already included onchain before this server's broadcast. */
  | 'mined-before'
  /** Already included onchain, and reverted, before this server's broadcast. */
  | 'reverted-before'
  /** The receipt lookup before any broadcast fails. */
  | 'lookup-error-before'

/** Whether `error` or any error in its `cause` chain is `expected`. */
function causedBy(error: unknown, expected: unknown): boolean {
  for (let cause = error; cause; cause = (cause as { cause?: unknown }).cause)
    if (cause === expected) return true
  return false
}

async function setup(parameters: {
  /** With a body, the Challenge binds its digest. */
  body?: string | undefined
  /** Whether each Challenge carries a per-issuance nonce (default). */
  challengeNonce?: boolean | undefined
  confirmationTimeoutMs?: number | undefined
  /** Whether the transfer carries this challenge's attribution memo (default) or a memo that binds nothing. */
  bound?: boolean | undefined
  /** Thrown by broadcasts unless the outcome is `normal`; `hang` never settles. */
  error?: unknown
  /** The route's payment-stage identity check. */
  identity?: Identity.PaymentCheck | undefined
  serverMemo?: `0x${string}` | undefined
  plainTransfer?: boolean | undefined
  sponsorBudgetStore?: Store.AtomicStore | undefined
  sponsored: boolean
  store?: Store.AtomicStore | undefined
  /** Seconds from now until the transaction's `validBefore`. */
  validFor?: number | undefined
  waitForConfirmation?: boolean | undefined
}) {
  const {
    body,
    bound = true,
    challengeNonce,
    confirmationTimeoutMs = 200,
    error = gateway,
    identity,
    sponsorBudgetStore,
    sponsored,
    store = Store.memory(),
    validFor = 25,
    waitForConfirmation,
  } = parameters
  const payer = privateKeyToAccount(`0x${'01'.repeat(32)}`)
  const sponsor = privateKeyToAccount(`0x${'02'.repeat(32)}`)
  const recipient = '0x2222222222222222222222222222222222222222'
  const currency = '0x20c0000000000000000000000000000000000001'
  const otherHash = `0x${'12'.repeat(32)}` as const
  const calls: string[] = []
  const lookupHashes: string[] = []
  let blockNumber = 0
  let syncParams: unknown[] = []
  const onPaymentSuccess = vi.fn()
  // `gate` holds broadcasts in flight until it resolves.
  const state: {
    error?: unknown
    gate?: Promise<void> | undefined
    outcome: Outcome
    /** Thrown by simulations, as for a transaction whose payment already moved the funds. */
    simulationError?: unknown
    /** Overrides the hash of receipts returned. */
    receiptHash?: `0x${string}` | undefined
  } = {
    outcome: 'normal',
  }
  let finalHash: `0x${string}` | undefined
  let memo: `0x${string}`

  const client = createClient({
    account: payer,
    chain: tempoModerato,
    pollingInterval: 10,
    transport: custom(
      {
        async request({ method, params }) {
          calls.push(method)
          const { outcome } = state
          if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
          if (method === 'eth_call') {
            if (state.simulationError) throw state.simulationError
            return '0x'
          }
          if (method === 'eth_blockNumber') return `0x${(++blockNumber).toString(16)}`
          if (method === 'eth_sendRawTransaction') {
            finalHash = keccak256(params[0])
            await state.gate
            if (outcome !== 'normal') throw state.error ?? error
            return finalHash
          }
          if (method === 'eth_sendRawTransactionSync') {
            syncParams = params
            finalHash = keccak256(params[0])
            await state.gate
            if (outcome === 'normal') {
            } else if (error === 'hang') return new Promise(() => {})
            else throw state.error ?? error
          } else if (method === 'eth_getTransactionReceipt') {
            // Before any broadcast, only a transaction someone else already mined has a receipt.
            if (
              finalHash === undefined &&
              outcome !== 'mined-before' &&
              outcome !== 'reverted-before'
            ) {
              if (outcome === 'lookup-error-before') throw new Error('Lookup unavailable')
              return null
            }
            finalHash ??= params[0]
            lookupHashes.push(params[0])
            // A broadcast the node rejected was never included, so it has no receipt either.
            if (
              outcome === 'missing' ||
              outcome === 'expired' ||
              outcome === 'expiring' ||
              outcome === 'rejected'
            )
              return null
            if (outcome === 'pending' && lookupHashes.length < 3) return null
            if (outcome === 'lookup-error') throw new Error('Lookup unavailable')
          } else throw new Error(`Unexpected RPC method: ${method}`)

          const transactionHash =
            state.receiptHash ?? (outcome === 'wrong-hash' ? otherHash : finalHash)
          return {
            blockHash: otherHash,
            blockNumber: '0x1',
            contractAddress: null,
            cumulativeGasUsed: '0x1',
            effectiveGasPrice: '0x1',
            from: payer.address,
            gasUsed: '0x1',
            logs: [
              {
                address: currency,
                blockHash: otherHash,
                blockNumber: '0x1',
                data: encodeAbiParameters(
                  [{ type: 'uint256' }],
                  [outcome === 'wrong-transfer' ? 1n : 1_000_000n],
                ),
                logIndex: '0x0',
                removed: false,
                topics: encodeEventTopics({
                  abi: Abis.tip20,
                  eventName: 'TransferWithMemo',
                  args: { from: payer.address, to: recipient, memo },
                }),
                transactionHash,
                transactionIndex: '0x0',
              },
            ],
            logsBloom: `0x${'00'.repeat(256)}`,
            status: outcome === 'reverted' || outcome === 'reverted-before' ? '0x0' : '0x1',
            to: currency,
            transactionHash,
            transactionIndex: '0x0',
            type: '0x76',
          }
        },
      },
      { retryCount: 0 },
    ),
  })
  const secretKey = 'test-secret-key-test-secret-key-32'
  const server = Mppx.create({
    ...(challengeNonce === undefined ? {} : { challengeNonce }),
    realm: 'api.example.com',
    secretKey,
    methods: [
      tempo.charge({
        account: recipient,
        confirmationTimeoutMs,
        currencies: [currency],
        ...(sponsored
          ? { feePayer: sponsor, feeToken: currency, allowedFeeTokens: [currency] }
          : {}),
        getClient: () => client,
        ...(sponsorBudgetStore ? { sponsorBudget: { store: sponsorBudgetStore } } : {}),
        store,
        testnet: true,
        waitForConfirmation,
      }),
    ],
  })
  server.on('payment.success', onPaymentSuccess)
  const route = server.charge({
    amount: '1',
    decimals: 6,
    ...(identity ? { identity: { payment: identity } } : {}),
  })
  const challengeResponse = await route(new Request('https://example.com'))
  if (challengeResponse.status !== 402) throw new Error('Expected challenge')
  const issued = Challenge.fromResponse(challengeResponse.challenge)
  const { id: _, ...fields } = issued
  const challenge =
    body === undefined && parameters.serverMemo === undefined
      ? issued
      : Challenge.from({
          ...fields,
          ...(body !== undefined ? { digest: BodyDigest.compute(body) } : {}),
          request: parameters.serverMemo
            ? {
                ...issued.request,
                methodDetails: {
                  ...(issued.request.methodDetails as object),
                  memo: parameters.serverMemo,
                },
              }
            : issued.request,
          secretKey,
        })
  memo = bound
    ? Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })
    : `0x${'ab'.repeat(32)}`
  // Each call signs a new transaction (its own nonce) for the same payment.
  let nonce = 0
  const sign = () =>
    signTransaction(client, {
      account: payer,
      calls: [
        {
          to: currency,
          data: parameters.plainTransfer
            ? encodeFunctionData({
                abi: Abis.tip20,
                functionName: 'transfer',
                args: [recipient, 1_000_000n],
              })
            : encodeFunctionData({
                abi: Abis.tip20,
                functionName: 'transferWithMemo',
                args: [recipient, 1_000_000n, memo],
              }),
        },
      ],
      gas: 100_000n,
      ...(sponsored ? { feePayer: true, feeToken: currency, nonceKey: maxUint256 } : {}),
      maxFeePerGas: 1_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      nonce: nonce++,
      validBefore: Math.floor(Date.now() / 1_000) + validFor,
    })
  const signature = await sign()
  const credential = Credential.serialize(
    Credential.from({ challenge, payload: { signature, type: 'transaction' } }),
  )

  const routeHandled = vi.fn()
  return {
    broadcast: (options?: Parameters<typeof server.broadcastCredential>[1]) =>
      server.broadcastCredential(credential, options),
    challenge,
    challengeId: challenge.id,
    validate: (options?: Parameters<typeof server.validateCredential>[1]) =>
      server.validateCredential(credential, options),
    /** Sends the credential to the route, which answers `ok` with the receipt once paid. */
    async pay(url = 'https://example.com', init?: RequestInit, authorization = credential) {
      const result = await route(
        new Request(url, { ...init, headers: { Authorization: authorization } }),
      )
      if (result.status === 402) return result.challenge
      routeHandled()
      return result.withReceipt(new Response('ok'))
    },
    routeHandled,
    finalHash: () => finalHash!,
    lookupHashes,
    onPaymentSuccess,
    sends: () => calls.filter((method) => method.startsWith('eth_sendRawTransaction')).length,
    sign,
    signature,
    signatureHashKey: `mppx:charge:${keccak256(signature)}`,
    sponsorBudgetKey: `mppx:charge:sponsor-budget:${tempoModerato.id}:${sponsor.address.toLowerCase()}`,
    state,
    store,
    syncParams: () => syncParams,
  }
}

test.each(['matching', 'different', 'missing'])(
  'sponsored transfer with a %s server memo',
  async (kind) => {
    const payment = await setup({
      sponsored: true,
      bound: false,
      plainTransfer: kind === 'missing',
      serverMemo: `0x${(kind === 'different' ? 'cd' : 'ab').repeat(32)}`,
    })
    for (const options of [undefined, { request: { amount: '1', decimals: 6 } }]) {
      if (kind === 'matching')
        await expect(payment.validate(options)).resolves.toMatchObject({ intent: 'charge' })
      else await expect(payment.validate(options)).rejects.toThrow('no matching payment call')
    }
    expect(payment.sends()).toBe(0)
    const response = await payment.pay()
    expect(response.status).toBe(kind === 'matching' ? 200 : 402)
    expect(payment.sends()).toBe(kind === 'matching' ? 1 : 0)
  },
)

test('a transfer that paid a shared server memo stays claimed after its challenge expires', async () => {
  // Any later challenge with the same server memo would accept the same transfer, so its claim
  // must outlast every challenge that memo can be issued for, not only this one.
  const payment = await setup({
    sponsored: true,
    bound: false,
    serverMemo: `0x${'ab'.repeat(32)}`,
  })
  const response = await payment.pay()
  expect(response.status).toBe(200)
  for (const key of [
    payment.signatureHashKey,
    `mppx:charge:${payment.finalHash().toLowerCase()}`,
  ]) {
    const claim = (await payment.store.get(key as never)) as { expires?: unknown } | null
    expect(claim, key).toMatchObject({ expires: 8.64e15 })
  }
})

test('an explicit memo cannot replace the attribution memo for a body digest', async () => {
  const payment = await setup({
    body: 'payment',
    sponsored: true,
    bound: false,
    serverMemo: `0x${'ab'.repeat(32)}`,
  })
  await expect(payment.validate()).rejects.toThrow('memo is not bound to this challenge')
  expect(payment.sends()).toBe(0)
})

async function expectReplayed(promise: Promise<unknown>) {
  const replay = await promise.catch((error: unknown) => error)
  expect(replay).toBeInstanceOf(Errors.CredentialReplayedError)
  expect(replay).toMatchObject({
    message: 'Challenge is invalid: Transaction hash has already been used.',
    status: 402,
    type: 'https://paymentauth.org/problems/invalid-challenge',
  })
}

test.each([
  { name: 'included', sponsored: false, outcome: 'included', error: gateway },
  { name: 'sponsored', sponsored: true, outcome: 'included', error: gateway },
  { name: 'sponsored pending', sponsored: true, outcome: 'pending', error: syncTimeout },
  { name: 'missing receipt', sponsored: false, outcome: 'missing', error: alreadyKnown },
  { name: 'lookup error', sponsored: false, outcome: 'lookup-error', error: gateway },
  { name: 'reverted receipt', sponsored: false, outcome: 'reverted', error: gateway },
  { name: 'wrong transfer', sponsored: false, outcome: 'wrong-transfer', error: gateway },
  { name: 'wrong hash', sponsored: false, outcome: 'wrong-hash', error: gateway },
  { name: 'normal broadcast', sponsored: false, outcome: 'normal', error: gateway },
  { name: 'already known', sponsored: false, outcome: 'pending', error: alreadyKnown },
  { name: 'known transaction', sponsored: false, outcome: 'pending', error: knownTransaction },
  {
    name: 'expiring nonce replay',
    sponsored: false,
    outcome: 'included',
    error: expiringNonceReplay,
  },
  {
    name: 'sponsored expiring nonce replay',
    sponsored: true,
    outcome: 'included',
    error: expiringNonceReplay,
  },
  { name: 'sync timeout', sponsored: false, outcome: 'pending', error: syncTimeout },
  { name: 'transport timeout', sponsored: false, outcome: 'pending', error: transportTimeout },
  { name: 'aborted', sponsored: false, outcome: 'pending', error: aborted },
  { name: 'network failure', sponsored: false, outcome: 'pending', error: networkFailure },
  { name: 'gateway error', sponsored: false, outcome: 'pending', error: gateway },
  { name: 'socket closed', sponsored: false, outcome: 'pending', error: socketClosed },
  { name: 'local deadline', sponsored: false, outcome: 'pending', error: 'hang' },
  { name: 'local deadline missing', sponsored: false, outcome: 'missing', error: 'hang' },
  { name: 'expired', sponsored: false, outcome: 'expired', error: alreadyKnown },
  { name: 'expired mined', sponsored: false, outcome: 'expired-mined', error: alreadyKnown },
  { name: 'expiring', sponsored: false, outcome: 'expiring', error: alreadyKnown },
  { name: 'method not found', sponsored: false, outcome: 'rejected', error: methodNotFound },
  { name: 'invalid params', sponsored: false, outcome: 'rejected', error: invalidParams },
  { name: 'insufficient funds', sponsored: false, outcome: 'rejected', error: insufficientFunds },
  { name: 'invalid signature', sponsored: false, outcome: 'rejected', error: invalidSignature },
  { name: 'rate limited', sponsored: false, outcome: 'rejected', error: rateLimited },
  { name: 'unknown transaction type', sponsored: false, outcome: 'rejected', error: unknownType },
] as const)('synchronous charge recovery: $name', async ({ sponsored, outcome, error }) => {
  // Expiry cases use a long budget so `validBefore` bounds the receipt wait instead.
  const expiry = outcome === 'expired' || outcome === 'expired-mined' || outcome === 'expiring'
  const confirmationTimeoutMs = expiry ? 10_000 : 200
  const {
    broadcast,
    finalHash,
    lookupHashes,
    onPaymentSuccess,
    sends,
    signature,
    state,
    syncParams,
  } = await setup({
    confirmationTimeoutMs,
    error,
    sponsored,
    validFor:
      outcome === 'expired' || outcome === 'expired-mined' ? -3 : outcome === 'expiring' ? 1 : 25,
  })
  state.outcome = outcome
  const settled =
    outcome === 'included' ||
    outcome === 'pending' ||
    outcome === 'normal' ||
    outcome === 'expired-mined'

  if (settled) {
    const receipt = await broadcast()
    expect(receipt).toMatchObject({ status: 'success', reference: finalHash() })
    expect(onPaymentSuccess).toHaveBeenCalledOnce()
  } else if (
    outcome === 'missing' ||
    outcome === 'lookup-error' ||
    outcome === 'rejected' ||
    outcome === 'expired' ||
    outcome === 'expiring'
  ) {
    const started = Date.now()
    const thrown = (await broadcast().catch((e) => e)) as BaseError
    if (outcome === 'rejected') expect(thrown.walk((cause) => cause === error)).toBe(error)
    else {
      // The node may have accepted the transaction, so its hash is surfaced for reconciliation.
      expect(thrown).toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
      expect(thrown).toMatchObject({
        transactionHash: finalHash(),
        validBefore: expect.any(Number),
      })
      const cause = (thrown as { cause?: unknown }).cause
      if (error === 'hang') expect(cause).toBeInstanceOf(WaitForTransactionReceiptTimeoutError)
      else expect(causedBy(thrown, error)).toBe(true)
    }
    if (expiry) expect(Date.now() - started).toBeLessThan(confirmationTimeoutMs / 2)
    expect(onPaymentSuccess).not.toHaveBeenCalled()
  } else {
    await expect(broadcast()).rejects.toThrow()
    expect(onPaymentSuccess).not.toHaveBeenCalled()
  }
  expect(syncParams()[1]).toBe(Math.floor((confirmationTimeoutMs * 2) / 3))
  const polled = outcome !== 'normal' && outcome !== 'rejected'
  expect(new Set(lookupHashes)).toEqual(new Set(polled ? [finalHash()] : []))
  if (outcome === 'pending') expect(lookupHashes).toHaveLength(3)
  if (outcome === 'expired' || outcome === 'expired-mined') expect(lookupHashes).toHaveLength(1)
  if (sponsored) expect(finalHash()).not.toBe(keccak256(signature))

  if (settled) {
    await expectReplayed(broadcast())
    expect(sends()).toBe(1)
  } else if (outcome === 'reverted' || outcome === 'wrong-hash' || outcome === 'wrong-transfer') {
    // The receipt found before broadcast is final (reverted), not this transaction's, or this
    // server's own that doesn't pay the Challenge, so the retry fails before sending, without
    // being refused as a replay.
    const retry = await broadcast().catch((error: unknown) => error)
    expect(retry).toBeInstanceOf(Error)
    expect(retry).not.toBeInstanceOf(Errors.CredentialReplayedError)
    if (outcome !== 'wrong-transfer') expect(retry).toBeInstanceOf(Errors.VerificationFailedError)
    if (outcome === 'reverted')
      expect(retry).toMatchObject({ details: { revertedTransaction: finalHash() } })
    expect(onPaymentSuccess).not.toHaveBeenCalled()
    expect(sends()).toBe(1)
  } else if (outcome === 'lookup-error') {
    // The retry can't tell whether the transaction is already onchain, so it sends nothing.
    const retry = await broadcast().catch((error: unknown) => error)
    expect(retry).toBeInstanceOf(Error)
    expect(retry).not.toBeInstanceOf(Errors.CredentialReplayedError)
    expect(onPaymentSuccess).not.toHaveBeenCalled()
    expect(sends()).toBe(1)
  } else {
    // A failed settlement does not consume the credential, so the retry re-broadcasts.
    const retry = await broadcast().catch((error: unknown) => error)
    expect(retry).toBeInstanceOf(Error)
    expect(retry).not.toBeInstanceOf(Errors.CredentialReplayedError)
    expect(onPaymentSuccess).not.toHaveBeenCalled()
    expect(sends()).toBe(2)
  }
})

test.each<{
  name: string
  first: Outcome
  retry: Outcome
  sponsored: boolean
  waitForConfirmation?: boolean
}>([
  { name: 'receipt lookup error', sponsored: false, first: 'lookup-error', retry: 'included' },
  { name: 'missing receipt', sponsored: false, first: 'missing', retry: 'included' },
  { name: 'sponsored', sponsored: true, first: 'lookup-error', retry: 'included' },
  {
    name: 'optimistic',
    sponsored: false,
    first: 'lookup-error',
    retry: 'normal',
    waitForConfirmation: false,
  },
])(
  'settles a retried charge once after a post-broadcast failure: $name',
  async ({ first, retry, sponsored, waitForConfirmation }) => {
    const { broadcast, finalHash, onPaymentSuccess, sends, sponsorBudgetKey, state, store } =
      await setup({ sponsored, waitForConfirmation })
    let open!: () => void
    state.gate = new Promise((resolve) => (open = resolve))
    state.outcome = first

    const inFlight = broadcast()
    await vi.waitFor(() => expect(sends()).toBe(1))
    await expectReplayed(broadcast())
    open()
    expect(causedBy(await inFlight.catch((error: unknown) => error), gateway)).toBe(true)
    expect(onPaymentSuccess).not.toHaveBeenCalled()

    state.outcome = retry
    await expect(broadcast()).resolves.toMatchObject({
      status: 'success',
      reference: finalHash(),
    })
    expect(onPaymentSuccess).toHaveBeenCalledOnce()
    if (sponsored) expect(await store.get(sponsorBudgetKey)).toBeNull()

    await expectReplayed(broadcast())
    expect(onPaymentSuccess).toHaveBeenCalledOnce()
    // The retry settles from the receipt of the first broadcast without sending it again.
    expect(sends()).toBe(1)
  },
)

const budgetFailure = new Error('Budget store unavailable')

test.each([
  // Updates: reserve, broadcasting, pending (fails).
  { name: 'pending transition after broadcast', failFrom: 3, error: gateway, sends: 1 },
  // Updates: reserve, broadcasting (fails), release (fails).
  { name: 'release before broadcast', failFrom: 2, error: budgetFailure, sends: 0 },
])(
  'releases charge claims when sponsor budget cleanup fails: $name',
  async ({ error, failFrom, sends: expectedSends }) => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const budget = Store.memory()
    let updates = 0
    let failUpdatesFrom = failFrom
    const sponsorBudgetStore = {
      ...budget,
      update: (async (key, fn) => {
        if (++updates >= failUpdatesFrom) throw budgetFailure
        return budget.update(key, fn)
      }) satisfies Store.Update,
    }
    const { broadcast, onPaymentSuccess, sends, signatureHashKey, state, store } = await setup({
      sponsorBudgetStore,
      sponsored: true,
    })
    state.outcome = 'lookup-error'

    expect(causedBy(await broadcast().catch((error: unknown) => error), error)).toBe(true)
    expect(consoleError).toHaveBeenCalledWith('mppx: sponsor budget cleanup error', budgetFailure)
    expect(await store.get(signatureHashKey)).toBeNull()
    expect(sends()).toBe(expectedSends)

    failUpdatesFrom = Number.POSITIVE_INFINITY
    state.outcome = 'included'
    // The claims are free; the uncleaned reservation holds the fee until it expires.
    const retry = await broadcast().catch((error: unknown) => error)
    expect(retry).not.toBeInstanceOf(Errors.CredentialReplayedError)
    if (expectedSends === 0)
      expect(retry).toMatchObject({
        message: expect.stringContaining('Sponsored transaction already has a budget reservation'),
      })
    else {
      // The first broadcast landed: the retry settles from its receipt without sending again.
      expect(retry).toMatchObject({ status: 'success' })
      expect(onPaymentSuccess).toHaveBeenCalledOnce()
      expect(sends()).toBe(1)
      consoleError.mockRestore()
      return
    }
    expect(onPaymentSuccess).not.toHaveBeenCalled()
    consoleError.mockRestore()
  },
)

test.each([
  { name: 'ambiguous', error: gateway, unknown: true },
  { name: 'definitive', error: insufficientFunds, unknown: false },
])('optimistic charge broadcast failure: $name', async ({ error, unknown }) => {
  const { broadcast, finalHash, lookupHashes, onPaymentSuccess, state } = await setup({
    error,
    sponsored: false,
    waitForConfirmation: false,
  })
  state.outcome = 'rejected'
  const thrown = await broadcast().catch((e: unknown) => e)
  if (unknown) {
    expect(thrown).toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
    expect(thrown).toMatchObject({ transactionHash: finalHash(), validBefore: expect.any(Number) })
  } else expect(thrown).not.toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
  expect(causedBy(thrown, error)).toBe(true)
  // The optimistic path never polls for a receipt.
  expect(lookupHashes).toHaveLength(0)
  expect(onPaymentSuccess).not.toHaveBeenCalled()
})

test.each([undefined, 'another-attempt'])(
  'stale settlement cleanup preserves replacement owner %s',
  async (owner) => {
    const { broadcast, sends, signatureHashKey, state, store } = await setup({ sponsored: false })
    let open!: () => void
    state.gate = new Promise((resolve) => (open = resolve))
    state.outcome = 'lookup-error'
    const inFlight = broadcast()
    await vi.waitFor(() => expect(sends()).toBe(1))
    const replacement = {
      expires: Date.now() + 60_000,
      ...(owner ? { owner } : {}),
      type: 'mppx:replay' as const,
    }
    await store.update(signatureHashKey, () => ({
      op: 'set',
      value: replacement,
      result: undefined,
    }))
    open()
    await expect(inFlight).rejects.toBeInstanceOf(Error)
    expect(await store.get(signatureHashKey)).toEqual(replacement)
    await expectReplayed(broadcast())
  },
)

describe('a retry of a broadcast whose outcome was unknown, once it no longer simulates', () => {
  const insufficientBalance = { code: 3, message: 'execution reverted: InsufficientBalance' }

  test('settles from the receipt of its own broadcast that landed', async () => {
    const { broadcast, finalHash, onPaymentSuccess, sends, state, store } = await setup({
      sponsored: false,
    })
    state.outcome = 'lookup-error'
    await expect(broadcast()).rejects.toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
    expect(sends()).toBe(1)

    // The first broadcast landed: its transfer spent the payer's balance, so the same
    // transaction now fails simulation.
    state.outcome = 'included'
    state.simulationError = insufficientBalance
    await expect(broadcast()).resolves.toMatchObject({ status: 'success', reference: finalHash() })
    expect(onPaymentSuccess).toHaveBeenCalledOnce()
    expect(sends()).toBe(1)
    expect(
      await store.get(`mppx:charge:broadcast:${finalHash().toLowerCase()}` as never),
    ).toBeNull()
    await expectReplayed(broadcast())
  })

  test('settles through the route', async () => {
    const { onPaymentSuccess, pay, routeHandled, sends, state } = await setup({ sponsored: false })
    state.outcome = 'lookup-error'
    expect((await pay()).status).not.toBe(200)
    state.outcome = 'included'
    state.simulationError = insufficientBalance
    expect((await pay()).status).toBe(200)
    expect(routeHandled).toHaveBeenCalledOnce()
    expect(onPaymentSuccess).toHaveBeenCalledOnce()
    expect(sends()).toBe(1)
  })

  test('validation refuses its own broadcast whose receipt reverted', async () => {
    const { broadcast, finalHash, sends, state, store, validate } = await setup({
      sponsored: false,
    })
    state.outcome = 'lookup-error'
    await expect(broadcast()).rejects.toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
    expect(sends()).toBe(1)

    state.outcome = 'reverted'
    state.simulationError = insufficientBalance
    await expect(validate()).rejects.toMatchObject({
      details: { revertedTransaction: expect.any(String) },
    })
    expect(
      await store.get(`mppx:charge:broadcast:${finalHash().toLowerCase()}` as never),
    ).toBeNull()
  })

  test('a reverted receipt for another hash keeps the broadcast record', async () => {
    const { broadcast, finalHash, onPaymentSuccess, state, store, validate } = await setup({
      sponsored: false,
    })
    state.outcome = 'lookup-error'
    await expect(broadcast()).rejects.toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
    const record = `mppx:charge:broadcast:${finalHash().toLowerCase()}` as never

    state.outcome = 'reverted'
    state.receiptHash = `0x${'ab'.repeat(32)}`
    state.simulationError = insufficientBalance
    await expect(validate()).rejects.toThrow('does not match the signed transaction')
    expect(await store.get(record)).not.toBeNull()

    // The correct receipt still settles the retry.
    state.outcome = 'included'
    state.receiptHash = undefined
    await expect(broadcast()).resolves.toMatchObject({ status: 'success', reference: finalHash() })
    expect(onPaymentSuccess).toHaveBeenCalledOnce()
  })

  test('a failed broadcast record read is not answered as a replay', async () => {
    const base = Store.memory()
    let failRead = false
    const store: Store.AtomicStore = {
      ...base,
      get: (async (key) => {
        if (failRead && String(key).startsWith('mppx:charge:broadcast:'))
          throw new Error('Store unavailable')
        return base.get(key)
      }) as typeof base.get,
    }
    const { broadcast, onPaymentSuccess, state, validate } = await setup({
      sponsored: false,
      store,
    })
    state.outcome = 'lookup-error'
    await expect(broadcast()).rejects.toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)

    state.outcome = 'included'
    state.simulationError = insufficientBalance
    failRead = true
    const error = await validate().catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(Errors.CredentialReplayedError)

    failRead = false
    await expect(broadcast()).resolves.toMatchObject({ status: 'success' })
    expect(onPaymentSuccess).toHaveBeenCalledOnce()
  })

  test('still refuses a transaction another server broadcast', async () => {
    const { broadcast, onPaymentSuccess, sends, state } = await setup({ sponsored: false })
    state.outcome = 'mined-before'
    state.simulationError = insufficientBalance
    await expectReplayed(broadcast())
    expect(onPaymentSuccess).not.toHaveBeenCalled()
    expect(sends()).toBe(0)
  })
})

test('deletes the broadcast record of a transaction whose receipt reverted', async () => {
  const { broadcast, finalHash, state, store } = await setup({ sponsored: false })
  state.outcome = 'reverted'
  await expect(broadcast()).rejects.toMatchObject({
    details: { revertedTransaction: expect.any(String) },
  })
  expect(await store.get(`mppx:charge:broadcast:${finalHash().toLowerCase()}` as never)).toBeNull()
})

test('a broadcast record delete that throws synchronously still reports the reverted receipt', async () => {
  const { broadcast, state, store } = await setup({ sponsored: false })
  state.outcome = 'reverted'
  const originalDelete = store.delete
  store.delete = vi.fn(() => {
    throw new Error('store unavailable')
  })
  try {
    await expect(broadcast()).rejects.toMatchObject({
      details: { revertedTransaction: expect.any(String) },
    })
    expect(store.delete).toHaveBeenCalled()
  } finally {
    store.delete = originalDelete
  }
})

test('settles unsponsored transactions without global Web Crypto', async () => {
  const { broadcast, state } = await setup({ sponsored: false })
  state.outcome = 'included'
  vi.stubGlobal('crypto', undefined)
  try {
    await expect(broadcast()).resolves.toMatchObject({ status: 'success' })
  } finally {
    vi.unstubAllGlobals()
  }
})

test.each(['signature', 'final'] as const)(
  'preserves a sponsored %s claim replaced during cleanup',
  async (target) => {
    const db = new DatabaseSync(':memory:')
    let key: string | undefined
    let replaced = false
    const replacement = { expires: Date.now() + 60_000, owner: 'new-attempt', type: 'mppx:replay' }
    const store = Store.sql({
      dialect: 'sqlite',
      async query(text, params) {
        const rows = db.prepare(text).all(...(params as never[])) as Store.sql.Row[]
        if (key && params[0] === key && text.startsWith('SELECT') && !replaced) {
          replaced = true
          db.prepare('UPDATE mppx_store SET value = ?, expires = ? WHERE key = ?').run(
            JSON.stringify(replacement),
            replacement.expires,
            key,
          )
        }
        return rows
      },
    })
    try {
      const { broadcast, finalHash, sends, signatureHashKey, state } = await setup({
        sponsored: true,
        store,
      })
      let open!: () => void
      state.gate = new Promise((resolve) => (open = resolve))
      state.outcome = 'lookup-error'
      const inFlight = broadcast()
      await vi.waitFor(() => expect(sends()).toBe(1))
      key = target === 'signature' ? signatureHashKey : `mppx:charge:${finalHash()}`
      expect(`mppx:charge:${finalHash()}`).not.toBe(signatureHashKey)
      open()
      await expect(inFlight).rejects.toBeInstanceOf(Error)
      expect(replaced).toBe(true)
      expect(await store.get(key)).toEqual(replacement)
      expect(await Store.tryClaim(store, key, replacement.expires)).toBe(false)
    } finally {
      db.close()
    }
  },
)

test('failed replay cleanup preserves the settlement error and its claim', async () => {
  const { broadcast, signatureHashKey, state, store } = await setup({ sponsored: false })
  state.outcome = 'lookup-error'
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  const originalRelease = store.releaseClaim
  store.releaseClaim = vi.fn().mockRejectedValue(new Error('store unavailable'))
  try {
    const error = await broadcast().catch((error: unknown) => error)
    expect(causedBy(error, gateway)).toBe(true)
    expect(await store.get(signatureHashKey)).toMatchObject({ type: 'mppx:replay' })
    expect(log).toHaveBeenCalledWith(
      'mppx: replay claim cleanup failed; claims remain consumed until expiry',
    )
  } finally {
    store.releaseClaim = originalRelease
    log.mockRestore()
  }
})

test('an unsponsored pull without the challenge-bound attribution memo is never broadcast', async () => {
  // Anyone holding the signed transaction can submit it, so without this challenge's
  // attribution memo its settlement does not pay this challenge.
  const { broadcast, onPaymentSuccess, sends, state } = await setup({
    bound: false,
    error: transportTimeout,
    sponsored: false,
  })
  state.outcome = 'pending'
  const thrown = await broadcast().catch((e: unknown) => e)
  expect(thrown).toMatchObject({
    message: expect.stringContaining('not bound to this challenge'),
  })
  expect(sends()).toBe(0)
  expect(onPaymentSuccess).not.toHaveBeenCalled()
})
test.each(['own', 'own through HTTP', 'other challenge', 'expired', 'other transaction'] as const)(
  'explicit memo on a prior broadcast: %s',
  async (record) => {
    const { broadcast, challengeId, pay, sends, signature, state, store } = await setup({
      error: alreadyKnown,
      serverMemo: `0x${'ab'.repeat(32)}`,
      sponsored: false,
    })
    const hash = keccak256(await Transaction.serialize(Transaction.deserialize(signature as never)))
    const recordedHash = record === 'other transaction' ? keccak256('0x') : hash
    await store.put(`mppx:charge:broadcast:${recordedHash}`, {
      challengeId: record === 'other challenge' ? 'another-challenge' : challengeId,
      expires: Date.now() + (record === 'expired' ? -1 : 60_000),
      type: 'mppx:broadcast',
    })
    state.outcome = 'pending'
    if (record === 'own through HTTP') {
      const response = await pay()
      expect(response.status).toBe(200)
      expect(response.headers.get('Payment-Receipt')).toBeTruthy()
      expect(await store.get(`mppx:charge:broadcast:${hash}`)).toBeNull()
      expect(sends()).toBe(1)
    } else if (record === 'own')
      await expect(broadcast()).resolves.toMatchObject({ status: 'success', reference: hash })
    else {
      await expect(broadcast()).rejects.toThrow('no matching payment call')
      expect(sends()).toBe(0)
    }
  },
)

test('an unbound pull this server already broadcast for the challenge is recovered on retry', async () => {
  // A transaction sent without the attribution memo before it was required, whose outcome was
  // unknown, is still recovered from this server's own broadcast record for the challenge.
  const { broadcast, challengeId, finalHash, signature, state, store } = await setup({
    bound: false,
    error: alreadyKnown,
    sponsored: false,
  })
  const hash = keccak256(await Transaction.serialize(Transaction.deserialize(signature as never)))
  await store.put(`mppx:charge:broadcast:${hash.toLowerCase()}`, {
    challengeId,
    expires: Date.now() + 60_000,
    type: 'mppx:broadcast',
  })
  state.outcome = 'pending'
  const receipt = await broadcast()
  expect(receipt).toMatchObject({ status: 'success', reference: finalHash() })
  expect(finalHash().toLowerCase()).toBe(hash.toLowerCase())
})
test("an unbound pull with another challenge's broadcast record still needs the memo", async () => {
  const { broadcast, sends, signature, state, store } = await setup({
    bound: false,
    error: alreadyKnown,
    sponsored: false,
  })
  const hash = keccak256(await Transaction.serialize(Transaction.deserialize(signature as never)))
  await store.put(`mppx:charge:broadcast:${hash.toLowerCase()}`, {
    challengeId: 'another-challenge',
    expires: Date.now() + 60_000,
    type: 'mppx:broadcast',
  })
  state.outcome = 'pending'
  const thrown = await broadcast().catch((e: unknown) => e)
  expect(thrown).toMatchObject({ message: expect.stringContaining('not bound to this challenge') })
  expect(sends()).toBe(0)
})
test('a pull retried after an unknown outcome recovers its own duplicate broadcast', async () => {
  // The first attempt's own send timed out with an unknown outcome, so the server remembers its
  // broadcast for this challenge; the retry that finds the node already holding it settles it.
  const { broadcast, finalHash, state } = await setup({
    error: transportTimeout,
    sponsored: false,
  })
  state.outcome = 'missing'
  const thrown = await broadcast().catch((e: unknown) => e)
  expect(thrown).toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
  state.error = alreadyKnown
  state.outcome = 'pending'
  const receipt = await broadcast()
  expect(receipt).toMatchObject({ status: 'success', reference: finalHash() })
})

test('an unknown broadcast outcome answers payment-outcome-unknown without a Challenge', async () => {
  const { challenge, pay, state } = await setup({ error: transportTimeout, sponsored: false })
  state.outcome = 'missing'
  const response = await pay()
  expect(response.status).toBe(402)
  // Nothing to pay: a client may only send the same credential again.
  expect(response.headers.get('WWW-Authenticate')).toBeNull()
  expect(response.headers.get('Content-Type')).toBe('application/problem+json')
  const problem = (await response.json()) as Record<string, unknown>
  expect(problem).toMatchObject({
    status: 402,
    type: 'https://paymentauth.org/problems/payment-outcome-unknown',
  })
  expect(problem.detail).toContain(challenge.id)
})

test('a sponsored credential sent again after an unknown outcome resumes its budget reservation', async () => {
  // The first broadcast leaves its fee reserved while its receipt isn't visible. The same
  // credential sent again broadcasts the same transaction and checks its receipt rather than
  // being refused for that reservation.
  const { finalHash, lookupHashes, onPaymentSuccess, pay, sends, sponsorBudgetKey, state, store } =
    await setup({ error: transportTimeout, sponsored: true })
  const outcomeUnknown = async () => {
    const response = await pay()
    expect(response.status).toBe(402)
    expect(response.headers.get('WWW-Authenticate')).toBeNull()
    expect(await response.json()).toMatchObject({
      type: 'https://paymentauth.org/problems/payment-outcome-unknown',
    })
  }
  state.outcome = 'missing'
  await outcomeUnknown()
  expect(sends()).toBe(1)
  expect(await store.get(sponsorBudgetKey)).not.toBeNull()

  // The node now holds the first broadcast, still without a visible receipt.
  state.error = alreadyKnown
  await outcomeUnknown()
  expect(sends()).toBe(2)

  // Its receipt appears while the third attempt polls.
  lookupHashes.length = 0
  state.outcome = 'pending'
  const response = await pay()
  expect(response.status).toBe(200)
  expect(response.headers.get('Payment-Receipt')).not.toBeNull()
  expect(sends()).toBe(3)
  expect(new Set(lookupHashes)).toEqual(new Set([finalHash()]))
  expect(onPaymentSuccess).toHaveBeenCalledOnce()
  expect(await store.get(sponsorBudgetKey)).toBeNull()
})

test('a resumed budget reservation stays reserved when the retry fails before sending', async () => {
  const base = Store.memory()
  let failRecord = false
  const store: Store.AtomicStore = {
    ...base,
    put: (async (key, value, options) => {
      if (failRecord && String(key).startsWith('mppx:charge:broadcast:'))
        throw new Error('Store unavailable')
      return base.put(key, value, options)
    }) as typeof base.put,
  }
  const { finalHash, pay, sends, sponsorBudgetKey, state } = await setup({
    error: transportTimeout,
    sponsored: true,
    store,
  })
  const reservation = async () =>
    (
      (await store.get(sponsorBudgetKey as never)) as {
        reservations?: Record<string, { phase: string }>
      } | null
    )?.reservations?.[finalHash().toLowerCase()]
  state.outcome = 'missing'
  expect((await pay()).status).toBe(402)
  expect(sends()).toBe(1)
  expect(await reservation()).toMatchObject({ phase: 'pending' })

  // The retry resumes the reservation, then fails before it sends anything. The first broadcast
  // can still land, so its fee stays reserved.
  failRecord = true
  await pay().catch(() => {})
  expect(sends()).toBe(1)
  expect(await reservation()).toMatchObject({ phase: 'pending' })

  // Once that reservation is gone, a retry reserves afresh. Nothing is sent on its behalf
  // when it fails, so its reservation is released.
  await store.delete(sponsorBudgetKey as never)
  await pay().catch(() => {})
  expect(sends()).toBe(1)
  expect(await reservation()).toBeUndefined()
})

test('a client that pays only an offered Challenge does not pay again after an unknown outcome', async () => {
  // A client that knows nothing of payment-outcome-unknown signs a new payment only for a
  // Challenge the 402 offers, and the answer offers none.
  const { challenge, pay, sign, state } = await setup({
    error: transportTimeout,
    sponsored: false,
  })
  state.outcome = 'missing'
  const signs = vi.fn(async (offered: Challenge.Challenge) =>
    Credential.serialize(
      Credential.from({
        challenge: offered,
        payload: { signature: await sign(), type: 'transaction' },
      }),
    ),
  )
  let response = new Response(null, {
    status: 402,
    headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
  })
  for (let round = 0; round < 3 && response.status === 402; round++) {
    const header = response.headers.get('WWW-Authenticate')
    if (!header) break
    response = await pay(undefined, undefined, await signs(Challenge.deserialize(header)))
  }
  expect(response.status).toBe(402)
  expect(signs).toHaveBeenCalledOnce()
})

test('a client sends the same credential again after an unknown broadcast outcome', async () => {
  // The first broadcast's outcome is unknown, but the transaction landed. Signing a new
  // transaction would pay twice; sending the same credential again settles the first.
  const { challenge, pay, sign, state } = await setup({
    error: transportTimeout,
    sponsored: false,
  })
  state.outcome = 'missing'
  const createCredential = vi.fn(async () =>
    Credential.serialize(
      Credential.from({ challenge, payload: { signature: await sign(), type: 'transaction' } }),
    ),
  )
  const authorizations: string[] = []
  const fetch = Fetch.from({
    methods: [{ name: 'tempo', intent: 'charge', createCredential }],
    async fetch(_input, init) {
      const authorization = new Headers(init?.headers).get('Authorization')
      if (!authorization)
        return new Response(null, {
          status: 402,
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        })
      authorizations.push(authorization)
      const response = await pay(undefined, undefined, authorization)
      // From now on the node holds the first transaction.
      state.error = alreadyKnown
      state.outcome = 'pending'
      return response
    },
  })

  expect((await fetch('https://example.com')).status).toBe(200)
  expect(createCredential).toHaveBeenCalledOnce()
  expect(authorizations).toHaveLength(2)
  expect(authorizations[1]).toBe(authorizations[0])
})

test('a client does not pay again after an unknown outcome answers a credential the caller attached', async () => {
  // The client can't send the caller's credential again, and its payment may still settle, so the
  // 402 is final.
  const { challenge, pay, sign, state } = await setup({
    error: transportTimeout,
    sponsored: false,
  })
  state.outcome = 'missing'
  const createCredential = vi.fn(async () =>
    Credential.serialize(
      Credential.from({ challenge, payload: { signature: await sign(), type: 'transaction' } }),
    ),
  )
  const attached = await createCredential()
  createCredential.mockClear()
  const eventDispatcher = Fetch.createEventDispatcher()
  const failed = vi.fn()
  eventDispatcher.on('payment.failed', failed)
  const fetch = Fetch.from({
    eventDispatcher,
    methods: [{ name: 'tempo', intent: 'charge', createCredential }],
    async fetch(_input, init) {
      const authorization = new Headers(init?.headers).get('Authorization')
      return pay(undefined, undefined, authorization ?? undefined)
    },
  })

  const response = await fetch('https://example.com', { headers: { Authorization: attached } })
  expect(response.status).toBe(402)
  expect(createCredential).not.toHaveBeenCalled()
  // The caller gets the credential back to reconcile.
  expect(failed).toHaveBeenCalledOnce()
  expect(failed.mock.calls[0]![0].error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
  expect(failed.mock.calls[0]![0].error).toMatchObject({ credential: attached })
})

test('a client reports its credential when resends after an unknown outcome run out', async () => {
  const { challenge, pay, sign, state } = await setup({
    error: transportTimeout,
    sponsored: false,
  })
  state.outcome = 'missing'
  const createCredential = vi.fn(async () =>
    Credential.serialize(
      Credential.from({ challenge, payload: { signature: await sign(), type: 'transaction' } }),
    ),
  )
  const eventDispatcher = Fetch.createEventDispatcher()
  const failed = vi.fn()
  eventDispatcher.on('payment.failed', failed)
  const authorizations: string[] = []
  const fetch = Fetch.from({
    eventDispatcher,
    methods: [{ name: 'tempo', intent: 'charge', createCredential }],
    async fetch(_input, init) {
      const authorization = new Headers(init?.headers).get('Authorization')
      if (!authorization)
        return new Response(null, {
          status: 402,
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        })
      authorizations.push(authorization)
      return pay(undefined, undefined, authorization)
    },
  })

  expect((await fetch('https://example.com')).status).toBe(402)
  expect(createCredential).toHaveBeenCalledOnce()
  expect(new Set(authorizations).size).toBe(1)
  expect(failed).toHaveBeenCalledOnce()
  expect(failed.mock.calls[0]![0].error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
  expect(failed.mock.calls[0]![0].error).toMatchObject({ credential: authorizations[0] })
})

test('an optimistic charge sent again after an unknown outcome settles on its own broadcast', async () => {
  const { broadcast, finalHash, sends, state } = await setup({
    error: transportTimeout,
    sponsored: false,
    waitForConfirmation: false,
  })
  state.outcome = 'missing'
  expect(await broadcast().catch((e: unknown) => e)).toBeInstanceOf(
    Errors.BroadcastOutcomeUnknownError,
  )
  // The node now holds the first broadcast.
  state.error = alreadyKnown
  await expect(broadcast()).resolves.toMatchObject({ status: 'success', reference: finalHash() })
  expect(sends()).toBe(2)
})

test.each([false, true])(
  'a transaction already mined before its broadcast is refused as a replay (sponsored: %s)',
  async (sponsored) => {
    // Another server or an earlier settlement may have counted it already, so an empty store is
    // no evidence it is unpaid.
    const { broadcast, onPaymentSuccess, sends, state } = await setup({
      error: alreadyKnown,
      sponsored,
    })
    state.outcome = 'mined-before'
    const thrown = await broadcast().catch((e: unknown) => e)
    expect(thrown).toBeInstanceOf(Errors.CredentialReplayedError)
    expect(sends()).toBe(0)
    expect(onPaymentSuccess).not.toHaveBeenCalled()
  },
)

test.each([false, true])(
  'a transaction that reverted before its broadcast reports the reverted hash (sponsored: %s)',
  async (sponsored) => {
    // A reverted transaction can never settle, so callers may release what they held for it.
    const { broadcast, onPaymentSuccess, sends, state } = await setup({
      error: alreadyKnown,
      sponsored,
    })
    state.outcome = 'reverted-before'
    const thrown = await broadcast().catch((e: unknown) => e)
    expect(thrown).toBeInstanceOf(Errors.VerificationFailedError)
    expect(thrown).toMatchObject({ details: { revertedTransaction: expect.any(String) } })
    expect(sends()).toBe(0)
    expect(onPaymentSuccess).not.toHaveBeenCalled()
  },
)

test("a broadcast of this server's own that fails settlement is remembered for its retry", async () => {
  // The transaction is onchain after this server sent it, so a retry must recover it as this
  // server's own rather than refuse it as a replay, whatever made the first settlement fail.
  const { broadcast, challengeId, finalHash, state, store } = await setup({
    error: gateway,
    sponsored: false,
  })
  state.outcome = 'wrong-transfer'
  await expect(broadcast()).rejects.toThrow()
  await expect(
    store.get(`mppx:charge:broadcast:${finalHash().toLowerCase()}` as never),
  ).resolves.toMatchObject({ challengeId, type: 'mppx:broadcast' })
})

test('stores the broadcast record as is, so servers that read it before ttlMs still recover it', async () => {
  const database = new DatabaseSync(':memory:')
  const { broadcast, challengeId, finalHash, state } = await setup({
    error: gateway,
    sponsored: false,
    store: Store.sqlite(database),
  })
  state.outcome = 'wrong-transfer'
  await expect(broadcast()).rejects.toThrow()
  const rows = database
    .prepare('SELECT value, expires FROM mppx_store WHERE key = ?')
    .all(`mppx:charge:broadcast:${finalHash().toLowerCase()}`) as {
    expires: number
    value: string
  }[]
  expect(rows).toHaveLength(1)
  const record = JSON.parse(rows[0]!.value) as {
    challengeId: string
    expires: number
    type: string
  }
  expect(record).toMatchObject({ challengeId, type: 'mppx:broadcast' })
  // The store drops it at the record's own expiry.
  expect(rows[0]!.expires).toBeGreaterThanOrEqual(record.expires)
  expect(rows[0]!.expires).toBeLessThanOrEqual(record.expires + 5_000)
})

test.each([false, true])(
  'a send the node rejected leaves no broadcast record (waitForConfirmation: %s)',
  async (waitForConfirmation) => {
    // A copy someone else submitted or mined later must not be recovered as this server's own.
    const { broadcast, finalHash, sends, state, store } = await setup({
      error: invalidParams,
      sponsored: false,
      waitForConfirmation,
    })
    state.outcome = 'rejected'
    await expect(broadcast()).rejects.toThrow()
    expect(sends()).toBe(1)
    await expect(
      store.get(`mppx:charge:broadcast:${finalHash().toLowerCase()}` as never),
    ).resolves.toBeNull()
  },
)

test('a failed receipt lookup before broadcast sends nothing and is not a replay', async () => {
  const { broadcast, onPaymentSuccess, sends, state } = await setup({
    error: alreadyKnown,
    sponsored: true,
  })
  state.outcome = 'lookup-error-before'
  const thrown = await broadcast().catch((e: unknown) => e)
  expect(thrown).toBeInstanceOf(Error)
  expect(thrown).not.toBeInstanceOf(Errors.CredentialReplayedError)
  expect(sends()).toBe(0)
  expect(onPaymentSuccess).not.toHaveBeenCalled()
})

test('a failed broadcast record read for a mined transaction is not a replay', async () => {
  const { broadcast, sends, state, store } = await setup({ error: alreadyKnown, sponsored: false })
  const originalGet = store.get
  store.get = vi.fn(async (...args: Parameters<typeof store.get>) => {
    if (String(args[0]).includes(':broadcast:')) throw new Error('Store unavailable')
    return originalGet.apply(store, args)
  }) as typeof store.get
  state.outcome = 'mined-before'
  const thrown = await broadcast().catch((e: unknown) => e)
  expect(thrown).toBeInstanceOf(Error)
  expect(thrown).not.toBeInstanceOf(Errors.CredentialReplayedError)
  expect(sends()).toBe(0)
})

test.each([
  'hash payment',
  'other attempt',
  'read error',
  'other challenge',
  'expired',
  'pending',
] as const)('a claimed transfer during recovery: %s', async (record) => {
  const { challengeId, pay, sends, signature, state, store, onPaymentSuccess } = await setup({
    error: alreadyKnown,
    sponsored: false,
  })
  const hash = keccak256(await Transaction.serialize(Transaction.deserialize(signature as never)))
  const expires = Date.now() + 60_000
  await store.put(`mppx:charge:broadcast:${hash}`, {
    challengeId: record === 'other challenge' ? 'another-challenge' : challengeId,
    expires: record === 'expired' ? Date.now() - 1 : expires,
    type: 'mppx:broadcast',
  })
  const key = `mppx:charge:${hash}` as const
  expect(
    await Store.tryClaim(store, key, expires, record === 'other attempt' ? 'other' : undefined),
  ).toBe(true)
  if (record === 'read error') {
    const get = store.get.bind(store)
    store.get = async (k) => {
      if (k === key) throw new Error('unavailable')
      return get(k)
    }
  }
  state.outcome = record === 'pending' ? 'missing' : 'mined-before'
  const response = await pay()
  expect(response.status).toBe(402)
  expect(response.headers.get('Payment-Receipt')).toBeNull()
  const problem = record === 'hash payment' ? 'verification-failed' : 'invalid-challenge'
  expect(await response.json()).toMatchObject({
    type: `https://paymentauth.org/problems/${problem}`,
  })
  expect(await Store.tryClaim(store, key, expires)).toBe(false)
  expect(sends()).toBe(0)
  expect(onPaymentSuccess).not.toHaveBeenCalled()
})

test("a transaction already mined after this server's own broadcast settles on retry", async () => {
  const { broadcast, challengeId, finalHash, sends, signature, state, store } = await setup({
    error: alreadyKnown,
    sponsored: false,
  })
  const hash = keccak256(await Transaction.serialize(Transaction.deserialize(signature as never)))
  await store.put(`mppx:charge:broadcast:${hash.toLowerCase()}`, {
    challengeId,
    expires: Date.now() + 60_000,
    type: 'mppx:broadcast',
  })
  state.outcome = 'mined-before'
  await expect(broadcast()).resolves.toMatchObject({ status: 'success', reference: hash })
  expect(finalHash().toLowerCase()).toBe(hash.toLowerCase())
  // It settles from the receipt without sending the mined transaction again.
  expect(sends()).toBe(0)
  expect(await store.get(`mppx:charge:broadcast:${hash.toLowerCase()}`)).toBeNull()
})

test('a broadcast record that cannot be written sends nothing and is not a replay', async () => {
  const { broadcast, onPaymentSuccess, sends, state, store } = await setup({
    error: transportTimeout,
    sponsored: false,
  })
  const originalPut = store.put
  store.put = vi.fn(async (...args: Parameters<typeof store.put>) => {
    if (String(args[0]).includes(':broadcast:')) throw new Error('Store unavailable')
    return originalPut.apply(store, args)
  }) as typeof store.put
  state.outcome = 'normal'
  const thrown = await broadcast().catch((e: unknown) => e)
  expect(thrown).toBeInstanceOf(Error)
  expect(thrown).not.toBeInstanceOf(Errors.CredentialReplayedError)
  expect(sends()).toBe(0)
  expect(onPaymentSuccess).not.toHaveBeenCalled()

  store.put = originalPut
  await expect(broadcast()).resolves.toMatchObject({ status: 'success' })
  expect(sends()).toBe(1)
})

test("a retry that can't read the broadcast record sends nothing and keeps the earlier one", async () => {
  const { broadcast, challengeId, finalHash, sends, state, store } = await setup({
    error: transportTimeout,
    sponsored: false,
  })
  state.outcome = 'missing'
  await expect(broadcast()).rejects.toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
  const key = `mppx:charge:broadcast:${finalHash().toLowerCase()}`

  const originalGet = store.get
  store.get = vi.fn(async (...args: Parameters<typeof store.get>) => {
    if (String(args[0]).includes(':broadcast:')) throw new Error('Store unavailable')
    return originalGet.apply(store, args)
  }) as typeof store.get
  state.error = invalidParams
  state.outcome = 'rejected'
  const thrown = await broadcast().catch((e: unknown) => e)
  expect(thrown).toBeInstanceOf(Error)
  expect(thrown).not.toBeInstanceOf(Errors.CredentialReplayedError)
  expect(sends()).toBe(1)
  store.get = originalGet
  expect(await store.get(key)).toMatchObject({ challengeId, type: 'mppx:broadcast' })

  state.outcome = 'mined-before'
  await expect(broadcast()).resolves.toMatchObject({ status: 'success', reference: finalHash() })
  expect(sends()).toBe(1)
})

test("a retry whose send is rejected keeps the earlier attempt's broadcast record", async () => {
  // The first broadcast may still land, so a later retry must still recover it as its own.
  const { broadcast, challengeId, finalHash, sends, state, store } = await setup({
    error: transportTimeout,
    sponsored: false,
  })
  state.outcome = 'missing'
  await expect(broadcast()).rejects.toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
  const key = `mppx:charge:broadcast:${finalHash().toLowerCase()}`
  expect(await store.get(key)).toMatchObject({ challengeId, type: 'mppx:broadcast' })

  state.error = invalidParams
  state.outcome = 'rejected'
  await expect(broadcast()).rejects.toThrow()
  expect(sends()).toBe(2)
  expect(await store.get(key)).toMatchObject({ challengeId, type: 'mppx:broadcast' })

  state.outcome = 'mined-before'
  await expect(broadcast()).resolves.toMatchObject({ status: 'success', reference: finalHash() })
  expect(sends()).toBe(2)
})

test('a duplicate whose receipt never appeared is not remembered as its own', async () => {
  // A first attempt that found the node already holding the transaction has no evidence this
  // server sent it, so its unknown outcome leaves no broadcast record.
  const { broadcast, finalHash, state, store } = await setup({
    error: alreadyKnown,
    sponsored: false,
  })
  state.outcome = 'missing'
  const thrown = await broadcast().catch((e: unknown) => e)
  expect(thrown).toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
  expect(await store.get(`mppx:charge:broadcast:${finalHash().toLowerCase()}`)).toBeNull()
})

test('an unknown outcome records its own broadcast before releasing its replay claims', async () => {
  const { broadcast, state, store } = await setup({
    error: transportTimeout,
    sponsored: false,
  })
  const order: string[] = []
  const originalPut = store.put
  const originalRelease = store.releaseClaim
  store.put = vi.fn(async (...args: Parameters<typeof store.put>) => {
    if (String(args[0]).includes(':broadcast:')) order.push('record')
    return originalPut.apply(store, args)
  }) as typeof store.put
  store.releaseClaim = vi.fn(async (key: string, owner: string) => {
    order.push('release')
    return originalRelease!.call(store, key as never, owner)
  }) as typeof store.releaseClaim
  state.outcome = 'missing'
  const thrown = await broadcast().catch((e: unknown) => e)
  expect(thrown).toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
  expect(order[0]).toBe('record')
  expect(order).toContain('release')
})

test('a duplicate whose own broadcast record appears while polling settles as its own', async () => {
  // A concurrent retry can see "already known" before the first attempt's broadcast record is
  // visible; once its receipt arrives, the record written meanwhile makes it this server's own.
  const { broadcast, finalHash, state, store } = await setup({
    error: transportTimeout,
    sponsored: false,
  })
  state.outcome = 'missing'
  await broadcast().catch(() => {})
  const key = `mppx:charge:broadcast:${finalHash().toLowerCase()}`
  const record = await store.get(key)
  expect(record).toMatchObject({ type: 'mppx:broadcast' })
  await store.delete(key)
  const originalGet = store.get
  let reads = 0
  store.get = vi.fn(async (...args: Parameters<typeof store.get>) => {
    if (args[0] === key && reads++ === 0) {
      await store.put(key, record as never)
      return null
    }
    return originalGet.apply(store, args)
  }) as typeof store.get
  state.error = alreadyKnown
  state.outcome = 'pending'
  const receipt = await broadcast()
  expect(receipt).toMatchObject({ status: 'success', reference: finalHash() })
})

test('a failed broadcast record delete does not fail a settled payment', async () => {
  const { broadcast, finalHash, onPaymentSuccess, signatureHashKey, store } = await setup({
    sponsored: false,
  })
  const originalDelete = store.delete
  store.delete = vi.fn().mockRejectedValue(new Error('store unavailable'))
  try {
    const receipt = await broadcast()
    expect(receipt).toMatchObject({ status: 'success', reference: finalHash() })
    expect(store.delete).toHaveBeenCalled()
    expect(await store.get(signatureHashKey)).toMatchObject({ type: 'mppx:replay' })
    expect(onPaymentSuccess).toHaveBeenCalledOnce()
  } finally {
    store.delete = originalDelete
  }
})

async function expectExpiredResponse(response: Response) {
  expect(response.status).toBe(402)
  expect(await response.json()).toMatchObject({
    type: 'https://paymentauth.org/problems/payment-expired',
  })
}

async function expectReplayedResponse(response: Response) {
  expect(response.status).toBe(402)
  expect(await response.json()).toMatchObject({
    type: 'https://paymentauth.org/problems/invalid-challenge',
  })
}

/** Keys of payment recovery records among the store calls `spy` saw. */
function settledKeys(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls
    .map(([key]) => String(key))
    .filter((key) => key.startsWith('mppx:charge:settled:'))
}

describe('a credential sent again after its payment settled', () => {
  test('a stale broadcast record cannot hide a recovered Receipt', async () => {
    const { challengeId, pay, sends, signature, state, store, onPaymentSuccess } = await setup({
      error: alreadyKnown,
      sponsored: false,
    })
    const hash = keccak256(await Transaction.serialize(Transaction.deserialize(signature as never)))
    const key = `mppx:charge:broadcast:${hash}` as const
    const marker = {
      challengeId,
      expires: Date.now() + 60_000,
      type: 'mppx:broadcast',
    } as const
    await store.put(key, marker)
    state.outcome = 'mined-before'
    // Pause after claiming the included transfer, then leave the old marker behind.
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const remove = store.delete.bind(store)
    const deleting = vi.spyOn(store, 'delete').mockImplementation(async (k) => {
      if (k !== key) return remove(k)
      await gate
      throw new Error('unavailable')
    })
    const first = pay()
    try {
      await vi.waitFor(() => expect(deleting).toHaveBeenCalledWith(key))
      await expectReplayedResponse(await pay())
    } finally {
      release()
    }
    const paid = await first
    expect(paid.status).toBe(200)
    expect(paid.headers.get('Payment-Receipt')).toBeTruthy()
    const retry = await pay()
    expect(retry.status).toBe(200)
    expect(retry.headers.get('Payment-Receipt')).toBe(paid.headers.get('Payment-Receipt'))
    await expectReplayedResponse(await pay())
    expect(sends()).toBe(0)
    expect(onPaymentSuccess).toHaveBeenCalledOnce()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  test('recovers the original receipt once without settling again', async () => {
    const store = Store.memory()
    const put = vi.spyOn(store, 'put')
    const { onPaymentSuccess, pay, routeHandled, sends } = await setup({ sponsored: false, store })
    const paid = await pay()
    expect(paid.status).toBe(200)
    const receipt = paid.headers.get('Payment-Receipt')
    expect(receipt).toBeTruthy()
    const key = settledKeys(put)[0]!
    expect(await store.get(key)).not.toBeNull()

    // The response was lost: the same credential is sent again.
    const retry = await pay()
    expect(retry.status).toBe(200)
    expect(retry.headers.get('Payment-Receipt')).toBe(receipt)
    expect(routeHandled).toHaveBeenCalledTimes(2)
    // The one replay deletes the record.
    expect(await store.get(key)).toBeNull()

    await expectReplayedResponse(await pay())
    expect(routeHandled).toHaveBeenCalledTimes(2)
    expect(sends()).toBe(1)
    expect(onPaymentSuccess).toHaveBeenCalledOnce()
  })

  test('recovers a sponsored payment', async () => {
    const { pay, sends } = await setup({ sponsored: true })
    const receipt = (await pay()).headers.get('Payment-Receipt')
    const retry = await pay()
    expect(retry.status).toBe(200)
    expect(retry.headers.get('Payment-Receipt')).toBe(receipt)
    expect(sends()).toBe(1)
  })

  test('does not recover it for another request', async () => {
    const { pay, sends } = await setup({ sponsored: false })
    expect((await pay()).status).toBe(200)
    await expectReplayedResponse(await pay('https://example.com/other'))
    // The one recovery is still there for the same request.
    expect((await pay()).status).toBe(200)
    expect(sends()).toBe(1)
  })

  test.each([
    { name: 'without request context', options: undefined },
    {
      name: 'with the same request',
      options: {
        capturedRequest: {
          headers: new Headers(),
          method: 'GET',
          url: new URL('https://example.com'),
        },
        request: { amount: '1', decimals: 6 },
      },
    },
  ])('does not recover a payment settled outside a route ($name)', async ({ options }) => {
    const { broadcast, pay } = await setup({ sponsored: false })
    await broadcast(options)
    await expectReplayedResponse(await pay())
  })

  test('does not recover a POST whose challenge binds no body digest, nor record it', async () => {
    const store = Store.memory()
    const put = vi.spyOn(store, 'put')
    const update = vi.spyOn(store, 'update')
    const { challenge, pay, routeHandled, sends } = await setup({ sponsored: false, store })
    const post = { body: '{"prompt":"a cat"}', method: 'POST' }
    expect((await pay(undefined, post)).status).toBe(200)
    await expectReplayedResponse(await pay(undefined, post))
    vi.useFakeTimers({ now: Date.parse(challenge.expires!) + 60_000, toFake: ['Date'] })
    await expectExpiredResponse(await pay(undefined, post))
    expect(settledKeys(put)).toEqual([])
    expect(settledKeys(update)).toEqual([])
    expect(routeHandled).toHaveBeenCalledOnce()
    expect(sends()).toBe(1)
  })

  test('recovers a POST whose challenge binds its body digest', async () => {
    const body = '{"prompt":"a cat"}'
    const { pay, sends } = await setup({ body, sponsored: false })
    const paid = await pay(undefined, { body, method: 'POST' })
    expect(paid.status).toBe(200)
    // Another body does not match the digest, and leaves the recovery in place.
    await expectReplayedResponse(
      await pay(undefined, { body: '{"prompt":"a dog"}', method: 'POST' }),
    )
    const retry = await pay(undefined, { body, method: 'POST' })
    expect(retry.status).toBe(200)
    expect(retry.headers.get('Payment-Receipt')).toBe(paid.headers.get('Payment-Receipt'))
    expect(sends()).toBe(1)
  })

  test('does not recover it for a credential with another source', async () => {
    const { challenge, pay, signature } = await setup({ sponsored: false })
    expect((await pay()).status).toBe(200)
    const other = Credential.serialize(
      Credential.from({
        challenge,
        payload: { signature, type: 'transaction' },
        source: `did:pkh:eip155:42431:0x${'33'.repeat(20)}`,
      }),
    )
    const started = Date.now()
    expect((await pay(undefined, undefined, other)).status).toBe(402)
    expect(Date.now() - started).toBeLessThan(1_000)
    // The one recovery is still there for the credential that paid.
    expect((await pay()).status).toBe(200)
  })

  test('recovers it after the challenge expired, within the grace window', async () => {
    const { challenge, pay, sends } = await setup({ sponsored: false })
    const receipt = (await pay()).headers.get('Payment-Receipt')
    vi.useFakeTimers({ now: Date.parse(challenge.expires!) + 60_000, toFake: ['Date'] })
    const retry = await pay()
    expect(retry.status).toBe(200)
    expect(retry.headers.get('Payment-Receipt')).toBe(receipt)
    await expectExpiredResponse(await pay())
    expect(sends()).toBe(1)
  })

  test('keeps the recovery for a retry after a failed identity check', async () => {
    let verification: Identity.Verification = { status: 'valid', value: true }
    const { challenge, pay, sends } = await setup({
      identity: { requires: [], verify: () => verification },
      sponsored: false,
    })
    const receipt = (await pay()).headers.get('Payment-Receipt')
    vi.useFakeTimers({ now: Date.parse(challenge.expires!) + 60_000, toFake: ['Date'] })
    verification = { status: 'unavailable', reason: 'Identity provider is down.' }
    expect((await pay()).status).toBe(503)
    verification = { status: 'valid', value: true }
    const retry = await pay()
    expect(retry.status).toBe(200)
    expect(retry.headers.get('Payment-Receipt')).toBe(receipt)
    await expectExpiredResponse(await pay())
    expect(sends()).toBe(1)
  })

  test('deletes the record of a payment once it can no longer be recovered', async () => {
    const store = Store.memory()
    const put = vi.spyOn(store, 'put')
    const { challenge, pay } = await setup({ sponsored: false, store })
    expect((await pay()).status).toBe(200)
    const key = settledKeys(put)[0]!
    expect(await store.get(key)).not.toBeNull()
    vi.useFakeTimers({ now: Date.parse(challenge.expires!) + 5 * 60_000 + 1, toFake: ['Date'] })
    await expectExpiredResponse(await pay())
    expect(await store.get(key)).toBeNull()
  })

  test('writes the record to expire with its recovery window', async () => {
    const store = Store.memory()
    const put = vi.spyOn(store, 'put')
    const { pay } = await setup({ sponsored: false, store })
    const before = Date.now()
    expect((await pay()).status).toBe(200)
    const after = Date.now()
    const [key, value, options] = put.mock.calls.find(([key]) =>
      String(key).startsWith('mppx:charge:settled:'),
    )!
    const { expires } = value as { expires: number }
    expect(options!.ttlMs).toBeGreaterThanOrEqual(expires - after)
    expect(options!.ttlMs).toBeLessThanOrEqual(expires - before)
    // The store drops it at its expiry, without a later replay reading it.
    vi.useFakeTimers({ now: expires, toFake: ['Date'] })
    expect(await store.get(key)).toBeNull()
  })

  test('stores the record as is, so servers that read it before ttlMs still recover it', async () => {
    const database = new DatabaseSync(':memory:')
    const store = Store.sqlite(database)
    const { pay } = await setup({ sponsored: false, store })
    expect((await pay()).status).toBe(200)
    const rows = database
      .prepare("SELECT value, expires FROM mppx_store WHERE key LIKE 'mppx:charge:settled:%'")
      .all() as { expires: number; value: string }[]
    expect(rows).toHaveLength(1)
    const record = JSON.parse(rows[0]!.value) as { expires: number; type: string }
    expect(record.type).toBe('mppx:settled')
    expect(rows[0]!.expires).toBeGreaterThanOrEqual(record.expires)
  })

  test('does not recover it after the grace window', async () => {
    const { challenge, pay } = await setup({ sponsored: false })
    expect((await pay()).status).toBe(200)
    vi.useFakeTimers({
      now: Date.parse(challenge.expires!) + 5 * 60_000 + 1,
      toFake: ['Date'],
    })
    await expectExpiredResponse(await pay())
  })

  test('recovers it when the challenge expires while the credential is verified', async () => {
    let expireDuringCheck = false
    const { challenge, pay, sends } = await setup({
      identity: {
        requires: [],
        verify: () => {
          // The handler's own expiry check has passed; the method's check runs after this.
          if (expireDuringCheck) vi.setSystemTime(Date.parse(challenge.expires!) + 1_000)
          return { status: 'valid', value: true }
        },
      },
      sponsored: false,
    })
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
    const receipt = (await pay()).headers.get('Payment-Receipt')
    expireDuringCheck = true
    const retry = await pay()
    expect(retry.status).toBe(200)
    expect(retry.headers.get('Payment-Receipt')).toBe(receipt)
    expect(sends()).toBe(1)
  })

  test('does not recover nor record it when challenges carry no nonce', async () => {
    const store = Store.memory()
    const put = vi.spyOn(store, 'put')
    const { pay, routeHandled, sends } = await setup({
      challengeNonce: false,
      sponsored: false,
      store,
    })
    expect((await pay()).status).toBe(200)
    // Every requester of the route gets this same Challenge, so a copy of the credential is
    // not taken for the payer's own retry.
    await expectReplayedResponse(await pay())
    expect(settledKeys(put)).toEqual([])
    expect(routeHandled).toHaveBeenCalledOnce()
    expect(sends()).toBe(1)
  })

  test('keeps the record of each challenge one transaction paid', async () => {
    const merchant = '0x2222222222222222222222222222222222222222'
    const payer = '0x5555555555555555555555555555555555555555'
    const currency = '0x20c0000000000000000000000000000000000001'
    const hash = `0x${'cd'.repeat(32)}` as const
    let memos: `0x${string}`[] = []
    const client = createClient({
      chain: tempoModerato,
      transport: custom({
        async request({ method }) {
          if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
          if (method !== 'eth_getTransactionReceipt') throw new Error(`unexpected ${method}`)
          return {
            blockHash: hash,
            blockNumber: '0x10',
            contractAddress: null,
            cumulativeGasUsed: '0x1',
            effectiveGasPrice: '0x1',
            from: payer,
            gasUsed: '0x1',
            logs: memos.map((memo, index) => ({
              address: currency,
              blockHash: hash,
              blockNumber: '0x10',
              data: encodeAbiParameters([{ type: 'uint256' }], [1_000_000n]),
              logIndex: `0x${index.toString(16)}`,
              removed: false,
              topics: encodeEventTopics({
                abi: Abis.tip20,
                eventName: 'TransferWithMemo',
                args: { from: payer, to: merchant, memo },
              }),
              transactionHash: hash,
              transactionIndex: '0x0',
            })),
            logsBloom: `0x${'00'.repeat(256)}`,
            status: '0x1',
            to: currency,
            transactionHash: hash,
            transactionIndex: '0x0',
            type: '0x76',
          }
        },
      }),
    })
    const server = Mppx.create({
      realm: 'api.example.com',
      secretKey: 'test-secret-key-test-secret-key-32',
      methods: [
        tempo.charge({
          account: merchant,
          currencies: [currency],
          getClient: () => client,
          store: Store.memory(),
          testnet: true,
        }),
      ],
    })
    const route = server.charge({ amount: '1', decimals: 6 })
    const issue = async () => {
      const result = await route(new Request('https://example.com'))
      if (result.status !== 402) throw new Error('Expected challenge')
      return Challenge.fromResponse(result.challenge)
    }
    const pay = async (challenge: Challenge.Challenge) => {
      const result = await route(
        new Request('https://example.com', {
          headers: {
            Authorization: Credential.serialize(
              Credential.from({ challenge, payload: { hash, type: 'hash' } }),
            ),
          },
        }),
      )
      return result.status === 402 ? result.challenge : result.withReceipt(new Response('ok'))
    }

    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
    const first = await issue()
    vi.setSystemTime(Date.now() + 2 * 60_000)
    const second = await issue()
    // One transaction pays both challenges.
    memos = [first, second].map((challenge) =>
      Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm }),
    )
    vi.setSystemTime(Date.parse(first.expires!) - 1_000)
    const receipt = (await pay(first)).headers.get('Payment-Receipt')
    expect(receipt).toBeTruthy()
    // After the first challenge expired, the same transaction pays the second.
    vi.setSystemTime(Date.parse(first.expires!) + 1_000)
    expect((await pay(second)).status).toBe(200)
    // The first credential's retry still recovers its own receipt.
    const retry = await pay(first)
    expect(retry.status).toBe(200)
    expect(retry.headers.get('Payment-Receipt')).toBe(receipt)
  })

  test('answers a duplicate of a payment still settling with the replay error at once', async () => {
    const { onPaymentSuccess, pay, sends, state } = await setup({ sponsored: false })
    let release!: () => void
    state.gate = new Promise((resolve) => {
      release = resolve
    })
    const first = pay()
    await vi.waitFor(() => expect(sends()).toBe(1))
    await expectReplayedResponse(await pay())
    release()
    expect((await first).status).toBe(200)
    // Once settled, the payment is recovered once.
    expect((await pay()).status).toBe(200)
    expect(sends()).toBe(1)
    expect(onPaymentSuccess).toHaveBeenCalledOnce()
  })
})

test('rejects unmigrated custom replay stores before configuring a payment method', () => {
  const { releaseClaim: _, ...store } = Store.memory()
  expect(() =>
    tempo.charge({
      store,
      currencies: ['0x20c0000000000000000000000000000000000000'],
      recipient: '0x0000000000000000000000000000000000000001',
    }),
  ).toThrow('Migrate the store before use')
})
