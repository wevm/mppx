import { Challenge, Credential, Receipt } from 'mppx'
import { Mppx } from 'mppx/server'
import { KeyAuthorization } from 'ox/tempo'
import {
  createClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  type Address,
  type Hex,
  zeroHash,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Abis, Transaction } from 'viem/tempo'
import { tempo as tempo_chain } from 'viem/tempo/chains'
import { describe, expect, test, vi } from 'vp/test'

import * as Store from '../../Store.js'
import { tokens } from '../internal/defaults.js'
import * as FeePayer from '../internal/fee-payer.js'
import * as Methods from '../Methods.js'
import { signSubscriptionKeyAuthorization } from '../subscription/KeyAuthorization.js'
import * as SubscriptionStore from '../subscription/Store.js'
import type { SubscriptionAccessKey } from '../subscription/Types.js'
import type { SubscriptionRecord } from '../subscription/Types.js'
import { tempo } from './Methods.js'
import { renew, subscription } from './Subscription.js'

const realm = 'api.example.com'
const secretKey = 'test-secret-key-test-secret-key-32'
const activeBillingAnchor = new Date(Math.floor(Date.now() / 1_000) * 1_000).toISOString()
const activeSubscriptionExpires = new Date(
  Math.ceil((Date.now() + 365 * 24 * 60 * 60 * 1_000) / 1_000) * 1_000,
).toISOString()
const chainId = 4217
const subscriptionDefaultChainId = 42431
const subscriptionAmount = '10'
const subscriptionCurrency = '0x20c0000000000000000000000000000000000001'
const subscriptionKey = 'user-1:plan:pro'
const subscriptionPeriodCount = '1'
const subscriptionPeriodUnit = 'day'
const subscriptionPeriodMilliseconds = 86_400_000
const subscriptionRecipient = '0x1234567890abcdef1234567890abcdef12345678'
const disallowedFeeToken = '0x9999999999999999999999999999999999999999'
const rootAccount = privateKeyToAccount(
  '0x0000000000000000000000000000000000000000000000000000000000000001',
)
const otherRootAccount = privateKeyToAccount(
  '0x0000000000000000000000000000000000000000000000000000000000000004',
)
const accessAccount = privateKeyToAccount(
  '0x0000000000000000000000000000000000000000000000000000000000000002',
)
const otherAccessAccount = privateKeyToAccount(
  '0x0000000000000000000000000000000000000000000000000000000000000003',
)
const accessKey = {
  accessKeyAddress: accessAccount.address,
  keyType: 'secp256k1',
} as const satisfies SubscriptionAccessKey
const hashActivate = `0x${'a'.repeat(64)}`
const hashRenewed = `0x${'b'.repeat(64)}`
const hashStale = `0x${'c'.repeat(64)}`
const hashBackground = `0x${'d'.repeat(64)}`
const hashOld = `0x${'e'.repeat(64)}`

function createReceipt(subscriptionId: string, reference = hashActivate) {
  return {
    method: 'tempo',
    reference,
    status: 'success',
    subscriptionId,
    timestamp: '2025-01-01T00:00:00.000Z',
  } as const
}

function createRecord(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
  return {
    amount: '10000000',
    billingAnchor: activeBillingAnchor,
    chainId,
    currency: subscriptionCurrency,
    lastChargedPeriod: 0,
    lookupKey: subscriptionKey,
    periodCount: subscriptionPeriodCount,
    periodUnit: subscriptionPeriodUnit,
    recipient: subscriptionRecipient,
    reference: hashActivate,
    subscriptionExpires: activeSubscriptionExpires,
    subscriptionId: 'sub_123',
    timestamp: '2025-01-01T00:00:00.000Z',
    ...overrides,
  }
}

async function createCredential(
  challenge: Challenge.Challenge,
  source = rootAccount.address,
  key: SubscriptionAccessKey = accessKey,
  account = rootAccount,
) {
  const keyAuthorization = await signSubscriptionKeyAuthorization({
    accessKey: key,
    account,
    challengeId: challenge.id,
    chainId,
    request: challenge.request as ReturnType<typeof Methods.subscription.schema.request.parse>,
  })
  if (!keyAuthorization) throw new Error('expected key authorization')
  return Credential.from({
    challenge,
    payload: {
      signature: KeyAuthorization.serialize(keyAuthorization),
      type: 'keyAuthorization',
    },
    source: `did:pkh:eip155:${chainId}:${source.toLowerCase()}`,
  })
}

function createBillingClient(
  hashes: readonly string[],
  options: {
    account?: typeof rootAccount
    afterSimulation?: ((request: Record<string, unknown>) => void) | undefined
    failSimulation?: number | undefined
    feeToken?: Address | undefined
  } = {},
) {
  const callRequests: Record<string, unknown>[] = []
  const rpcMethods: string[] = []
  let nextHash = 0
  let simulations = 0
  const client = createClient({
    account: options.account,
    chain: { ...tempo_chain, id: chainId, feeToken: options.feeToken },
    transport: custom({
      async request({ method, params }) {
        rpcMethods.push(method)
        if (method === 'eth_chainId') return `0x${chainId.toString(16)}`
        if (method === 'eth_getTransactionCount') return '0x0'
        if (method === 'eth_estimateGas') return '0x5208'
        if (method === 'eth_maxPriorityFeePerGas') return '0x1'
        if (method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
        if (method === 'eth_call') {
          callRequests.push((params as [Record<string, unknown>])[0])
          if (options.failSimulation !== undefined && ++simulations >= options.failSimulation)
            throw new Error('final sponsored simulation reverted')
          options.afterSimulation?.((params as [Record<string, unknown>])[0])
          return '0x'
        }
        if (method === 'eth_sendRawTransaction') return hashes[nextHash++] ?? hashActivate
        throw new Error(`unexpected rpc method: ${method}`)
      },
    }),
  })
  return { callRequests, client, rpcMethods }
}

/** Mock client that answers TIP-1107 `getConfigCommitment` reads, or fails them when `commitment` is null. */
function createCommitmentClient(commitment: Hex | null = zeroHash) {
  return createClient({
    chain: { ...tempo_chain, id: chainId },
    transport: custom({
      async request({ method }) {
        if (method === 'eth_call') {
          if (commitment === null) throw new Error('rpc unavailable')
          return commitment
        }
        throw new Error(`unexpected rpc method: ${method}`)
      },
      retryCount: 0,
    }),
  })
}

async function activateFeeSponsoredSubscription(options?: {
  afterSimulation?: ((request: Record<string, unknown>) => void) | undefined
  failSimulation?: number | undefined
  feeToken?: Address | undefined
}) {
  const store = Store.memory()
  const billing = createBillingClient([hashActivate], {
    account: rootAccount,
    ...options,
  })
  const method = subscription({
    amount: subscriptionAmount,
    chainId,
    currency: subscriptionCurrency,
    feePayer: rootAccount,
    getClient: async () => billing.client,
    periodCount: subscriptionPeriodCount,
    periodUnit: subscriptionPeriodUnit,
    recipient: subscriptionRecipient,
    resolve: async () => ({ key: subscriptionKey }),
    store,
    subscriptionExpires: activeSubscriptionExpires,
    waitForConfirmation: false,
  })
  const mppx = Mppx.create({ methods: [method], realm, secretKey })
  const challengeResult = await mppx.tempo.subscription({})(
    new Request('https://example.com/resource'),
  )
  if (challengeResult.status !== 402) throw new Error('expected activation challenge')
  const challenge = Challenge.fromResponse(challengeResult.challenge)
  const accessKey = (
    challenge.request as ReturnType<typeof Methods.subscription.schema.request.parse>
  ).methodDetails?.accessKey
  if (!accessKey) throw new Error('expected generated access key')
  const credential = await createCredential(challenge, rootAccount.address, accessKey)
  const result = await mppx.tempo.subscription({})(
    new Request('https://example.com/resource', {
      headers: { Authorization: Credential.serialize(credential) },
    }),
  )
  return { ...billing, result }
}

const confirmedBlockHash = `0x${'f'.repeat(64)}` as const
// Canonical TIP-1028 ReceivePolicyGuard precompile address.
const receivePolicyGuard = '0xB10C000000000000000000000000000000000000' as Address

/**
 * Mock client whose `eth_sendRawTransactionSync` returns a confirmed receipt
 * with a `TransferWithMemo` log derived from the broadcast transaction.
 *
 * `redirectTo` simulates a T6 (TIP-1028) held transfer (credits the guard, not
 * the recipient); `addUnrelatedTransfer` adds a memo-less `Transfer` to the
 * recipient. By default only the renewal (second) broadcast is affected so
 * activation succeeds; `redirectActivation` also holds the first broadcast.
 */
function createConfirmingBillingClient(options?: {
  addUnrelatedTransfer?: boolean
  redirectActivation?: boolean
  redirectTo?: Address
}) {
  const rpcMethods: string[] = []
  let broadcastIndex = 0
  const client = createClient({
    chain: { ...tempo_chain, id: chainId },
    transport: custom({
      async request({ method, params }) {
        rpcMethods.push(method)
        if (method === 'eth_chainId') return `0x${chainId.toString(16)}`
        if (method === 'eth_call') return '0x'
        if (method === 'eth_sendRawTransactionSync') {
          const index = broadcastIndex++
          const isRenewal = index >= 1
          const serialized = (params as [Hex])[0]
          const transaction = Transaction.deserialize(
            serialized as Transaction.TransactionSerializedTempo,
          ) as unknown as {
            from: Address
            calls: readonly { data: Hex; to: Address }[]
          }
          const call = transaction.calls[0]!
          const { args } = decodeFunctionData({
            abi: Abis.tip20,
            data: call.data,
          })
          const [recipient, amount, memo] = args as [Address, bigint, Hex]
          const shouldRedirect = options?.redirectTo && (isRenewal || options?.redirectActivation)
          const creditedTo = shouldRedirect ? options!.redirectTo! : recipient
          const hash = `0x${index.toString(16).padStart(64, '0')}` as Hex
          const baseLog = {
            blockHash: confirmedBlockHash,
            blockNumber: '0x1',
            data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
            logIndex: '0x0',
            removed: false,
            transactionHash: hash,
            transactionIndex: '0x0',
          } as const
          const logs: unknown[] = [
            {
              ...baseLog,
              address: call.to,
              topics: encodeEventTopics({
                abi: Abis.tip20,
                args: { from: transaction.from, memo, to: creditedTo },
                eventName: 'TransferWithMemo',
              }),
            },
          ]
          // Memo-less Transfer to the recipient: must not satisfy the check.
          if (isRenewal && options?.addUnrelatedTransfer) {
            logs.push({
              ...baseLog,
              address: call.to,
              logIndex: '0x1',
              topics: encodeEventTopics({
                abi: Abis.tip20,
                args: { from: transaction.from, to: recipient },
                eventName: 'Transfer',
              }),
            })
          }
          return {
            blockHash: confirmedBlockHash,
            blockNumber: '0x1',
            contractAddress: null,
            cumulativeGasUsed: '0x0',
            effectiveGasPrice: '0x0',
            from: transaction.from,
            gasUsed: '0x0',
            logs,
            logsBloom: `0x${'0'.repeat(512)}`,
            status: '0x1',
            to: call.to,
            transactionHash: hash,
            transactionIndex: '0x0',
            type: '0x0',
          }
        }
        throw new Error(`unexpected rpc method: ${method}`)
      },
    }),
  })
  return { client, rpcMethods }
}

describe('tempo.subscription', () => {
  test('preflights sender and final envelopes for fee-sponsored activation', async ({
    onTestFinished,
  }) => {
    const preflightGas = vi.spyOn(FeePayer, 'sponsoredPreflightGas')
    onTestFinished(() => {
      preflightGas.mockRestore()
    })
    const { callRequests, result, rpcMethods } = await activateFeeSponsoredSubscription({
      feeToken: disallowedFeeToken,
    })

    expect(result.status).toBe(200)
    const transactionCalls = callRequests.filter((request) => 'calls' in request)
    expect(transactionCalls).toHaveLength(2)
    expect(preflightGas.mock.calls[0]?.[0].keyAuthorization).toBeDefined()
    expect(transactionCalls[0]).not.toHaveProperty('feePayer')
    expect(transactionCalls[1]?.feePayer).toBe(rootAccount.address)
    // The mock answers no balance reads, so the sponsor keeps pathUSD rather than OUSD.
    expect(transactionCalls[1]?.feeToken).toBe(tokens.pathUsd)
    expect(rpcMethods).toContain('eth_sendRawTransaction')
  })

  test('does not broadcast a fee-sponsored activation after final simulation failure', async () => {
    const { callRequests, result, rpcMethods } = await activateFeeSponsoredSubscription({
      failSimulation: 2,
    })

    expect(result.status).not.toBe(200)
    expect(callRequests.length).toBeGreaterThanOrEqual(2)
    expect(rpcMethods).not.toContain('eth_sendRawTransaction')
    expect(rpcMethods).not.toContain('eth_sendRawTransactionSync')
  })

  test('does not broadcast when final simulation consumes the sponsorship deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const { result, rpcMethods } = await activateFeeSponsoredSubscription({
        afterSimulation(request) {
          if (request.feePayer) vi.setSystemTime((Number(request.validBefore) - 14) * 1_000)
        },
      })
      expect(result.status).not.toBe(200)
      expect(rpcMethods).not.toContain('eth_sendRawTransaction')
      expect(rpcMethods).not.toContain('eth_sendRawTransactionSync')
    } finally {
      vi.useRealTimers()
    }
  })

  test('stores an activated subscription and reuses it on later requests', async () => {
    const store = Store.memory()
    let activationCount = 0
    const method = subscription({
      activate: async ({ request, resolved }) => {
        activationCount += 1
        return {
          receipt: createReceipt('sub_123', hashActivate),
          subscription: createRecord({
            amount: request.amount,
            chainId: request.methodDetails?.chainId,
            currency: request.currency,
            lookupKey: resolved.key,
            periodCount: request.periodCount,
            periodUnit: request.periodUnit,
            recipient: request.recipient,
            reference: hashActivate,
            subscriptionExpires: request.subscriptionExpires,
          }),
        }
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async ({ input }) => {
        const key = input.headers.get('X-Subscription-Key')
        return key ? { accessKey, key } : null
      },
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const onPaymentSuccess = vi.fn()
    mppx.on('payment.success', onPaymentSuccess)
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { 'X-Subscription-Key': subscriptionKey },
      }),
    )

    expect(challengeResult.status).toBe(402)
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const challengeRequest = challenge.request as ReturnType<
      typeof Methods.subscription.schema.request.parse
    >
    expect(challengeRequest.methodDetails?.accessKey).toEqual({
      ...accessKey,
      accessKeyAddress: accessKey.accessKeyAddress.toLowerCase(),
    })
    const credential = await createCredential(challenge)

    const activated = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: {
          Authorization: Credential.serialize(credential),
          'X-Subscription-Key': subscriptionKey,
        },
      }),
    )

    expect(activated.status).toBe(200)
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1)
    expect(activationCount).toBe(1)

    const replayed = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: {
          Authorization: Credential.serialize(credential),
          'X-Subscription-Key': subscriptionKey,
        },
      }),
    )

    expect(replayed.status).toBe(402)
    expect(activationCount).toBe(1)

    const reused = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: {
          'X-Subscription-Key': subscriptionKey,
        },
      }),
    )

    expect(reused.status).toBe(200)
    if (reused.status !== 200) throw new Error('expected authorize reuse')

    const response = reused.withReceipt(new Response('OK'))
    const receipt = response.headers.get('Payment-Receipt')
    expect(receipt).toBeTruthy()
    expect(onPaymentSuccess).toHaveBeenCalledTimes(1)
  })

  test('automatically creates an access key and submits the activation payment', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const { client, rpcMethods } = createBillingClient([hashActivate])
    const method = subscription({
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      getClient: async () => client,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
      waitForConfirmation: false,
    })

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    expect(challengeResult.status).toBe(402)
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const challengeRequest = challenge.request as ReturnType<
      typeof Methods.subscription.schema.request.parse
    >
    const generatedAccessKey = challengeRequest.methodDetails?.accessKey
    expect(generatedAccessKey?.keyType).toBe('secp256k1')
    if (!generatedAccessKey) throw new Error('expected generated access key')

    const credential = await createCredential(challenge, rootAccount.address, generatedAccessKey)
    const activated = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(activated.status).toBe(200)
    if (activated.status !== 200) throw new Error('expected activation')
    const receipt = Receipt.fromResponse(activated.withReceipt(new Response('OK')))
    expect(receipt.reference).toBe(hashActivate)
    expect(receipt.subscriptionId).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(rpcMethods.filter((method) => method === 'eth_sendRawTransaction')).toHaveLength(1)

    const record = await subscriptions.getByKey(subscriptionKey)
    expect(record?.accessKey).toEqual(generatedAccessKey)
    expect(record?.keyAuthorization).toBe(credential.payload.signature)
    expect(record?.payer?.address.toLowerCase()).toBe(rootAccount.address.toLowerCase())
    expect(record?.lastChargedPeriod).toBe(0)

    const reused = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))
    expect(reused.status).toBe(200)
    expect(rpcMethods.filter((method) => method === 'eth_sendRawTransaction')).toHaveLength(1)
  })

  test('requires a fresh credential for active subscription reuse when configured', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    await subscriptions.put(
      createRecord({
        accessKey,
        payer: { address: rootAccount.address, chainId },
      }),
    )
    const method = subscription({
      activate: async () => {
        throw new Error('active subscription reuse should not activate')
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      getClient: async () => createCommitmentClient(),
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      requireCredential: true,
      resolve: async () => ({ accessKey, key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const unauthenticated = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )

    expect(unauthenticated.status).toBe(402)
    if (unauthenticated.status !== 402) throw new Error('expected reuse challenge')

    const challenge = Challenge.fromResponse(unauthenticated.challenge)
    const credential = await createCredential(challenge)
    const reused = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(reused.status).toBe(200)
  })

  test.each([false, true])(
    'retains anonymous challenge keys only after successful activation (fails: %s)',
    async (fails) => {
      const store = Store.memory()
      const subscriptions = SubscriptionStore.fromStore(store)
      const { client, rpcMethods } = createBillingClient([hashActivate, hashRenewed], {
        failSimulation: fails ? 1 : undefined,
      })
      const sourceKey = (source: { address: string; chainId: number }) =>
        `payer:${source.chainId}:${source.address.toLowerCase()}:pro`
      const method = subscription({
        amount: subscriptionAmount,
        chainId,
        currency: subscriptionCurrency,
        getClient: async () => client,
        periodCount: subscriptionPeriodCount,
        periodUnit: subscriptionPeriodUnit,
        recipient: subscriptionRecipient,
        requireCredential: true,
        resolve: async ({ source }) => {
          if (!source) return null
          return { key: sourceKey(source) }
        },
        store,
        subscriptionExpires: activeSubscriptionExpires,
        waitForConfirmation: false,
      })

      const mppx = Mppx.create({ methods: [method], realm, secretKey })
      const challengeResult = await mppx.tempo.subscription({})(
        new Request('https://example.com/resource'),
      )

      expect(challengeResult.status).toBe(402)
      if (challengeResult.status !== 402) throw new Error('expected source challenge')

      const challenge = Challenge.fromResponse(challengeResult.challenge)
      const challengeAccessKey = (
        challenge.request as ReturnType<typeof Methods.subscription.schema.request.parse>
      ).methodDetails?.accessKey
      if (!challengeAccessKey) throw new Error('expected challenge access key')

      const credential = await createCredential(challenge, rootAccount.address, challengeAccessKey)
      const activated = await mppx.tempo.subscription({})(
        new Request('https://example.com/resource', {
          headers: { Authorization: Credential.serialize(credential) },
        }),
      )

      if (fails) {
        expect(activated.status).toBe(402)
        expect(
          await subscriptions.getAccessKey(sourceKey({ address: rootAccount.address, chainId })),
        ).toBeNull()
        expect(
          await store.get(
            `tempo:subscription:access-key:address:${challengeAccessKey.accessKeyAddress.toLowerCase()}`,
          ),
        ).toBeNull()
        return
      }
      expect(activated.status).toBe(200)
      const lookupKey = sourceKey({ address: rootAccount.address, chainId })
      const record = await subscriptions.getByKey(lookupKey)
      expect(record?.lookupKey).toBe(lookupKey)
      expect(record?.payer?.address.toLowerCase()).toBe(rootAccount.address.toLowerCase())
      expect(record?.accessKey).toEqual(challengeAccessKey)
      expect(rpcMethods.filter((method) => method === 'eth_sendRawTransaction')).toHaveLength(1)
      if (!record) throw new Error('expected activated subscription')
      await subscriptions.put({
        ...record,
        subscriptionExpires: new Date(Date.now() - 1_000).toISOString(),
      })
      const next = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))
      if (next.status !== 402) throw new Error('expected re-subscription challenge')
      const freshChallenge = Challenge.fromResponse(next.challenge)
      const freshKey = (
        freshChallenge.request as ReturnType<typeof Methods.subscription.schema.request.parse>
      ).methodDetails?.accessKey
      if (!freshKey) throw new Error('expected fresh key')
      expect(freshKey.accessKeyAddress).not.toBe(challengeAccessKey.accessKeyAddress)
      const freshCredential = await createCredential(freshChallenge, rootAccount.address, freshKey)
      const reactivated = await mppx.tempo.subscription({})(
        new Request('https://example.com/resource', {
          headers: { Authorization: Credential.serialize(freshCredential) },
        }),
      )
      expect(reactivated.status).toBe(200)
      expect((await subscriptions.getAccessKey(lookupKey))?.accessKeyAddress).toBe(
        freshKey.accessKeyAddress,
      )
      expect(rpcMethods.filter((method) => method === 'eth_sendRawTransaction')).toHaveLength(2)
    },
  )

  test('rejects credential reuse when the signer does not match the stored payer', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    await subscriptions.put(
      createRecord({
        accessKey,
        payer: { address: rootAccount.address, chainId },
      }),
    )
    const method = subscription({
      activate: async () => {
        throw new Error('active subscription reuse should not activate')
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      requireCredential: true,
      resolve: async () => ({ accessKey, key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected reuse challenge')

    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const credential = await createCredential(
      challenge,
      otherRootAccount.address,
      accessKey,
      otherRootAccount,
    )
    const rejected = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(rejected.status).toBe(402)
    if (rejected.status !== 402) throw new Error('expected payer mismatch challenge')
    const body = await rejected.challenge.json()
    expect(body.detail).toBe('Payment verification failed: subscription payer mismatch.')
  })

  test.each([
    [
      'a retired root key',
      `0x${'1'.repeat(64)}` as Hex,
      'keyAuthorization signer is a retired root key',
    ],
    ['an unreadable config', null, 'keyAuthorization signer could not be checked'],
  ] as const)('rejects active subscription reuse signed with %s', async (_, commitment, reason) => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    await subscriptions.put(
      createRecord({
        accessKey,
        payer: { address: rootAccount.address, chainId },
      }),
    )
    const method = subscription({
      activate: async () => {
        throw new Error('active subscription reuse should not activate')
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      getClient: async () => createCommitmentClient(commitment),
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      requireCredential: true,
      resolve: async () => ({ accessKey, key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected reuse challenge')

    // The account was upgraded in place, so its root key still recovers to the stored payer.
    const credential = await createCredential(Challenge.fromResponse(challengeResult.challenge))
    const rejected = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(rejected.status).toBe(402)
    if (rejected.status !== 402) throw new Error('expected retired signer challenge')
    const body = await rejected.challenge.json()
    expect(body.detail).toBe(`Payment verification failed: ${reason}.`)
  })

  test('checks the signer before a custom activate hook takes payment', async () => {
    let activated = false
    const method = subscription({
      activate: async () => {
        activated = true
        throw new Error('activation should not run when the signer cannot be checked')
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      getClient: async () => createCommitmentClient(null),
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      requireCredential: true,
      resolve: async () => ({ accessKey, key: subscriptionKey }),
      store: Store.memory(),
      subscriptionExpires: activeSubscriptionExpires,
    })

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const credential = await createCredential(Challenge.fromResponse(challengeResult.challenge))
    const rejected = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(rejected.status).toBe(402)
    if (rejected.status !== 402) throw new Error('expected unchecked signer challenge')
    const body = await rejected.challenge.json()
    expect(body.detail).toBe(
      'Payment verification failed: keyAuthorization signer could not be checked.',
    )
    expect(activated).toBe(false)
  })

  test('renews an overdue active subscription after credential-required payer proof', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    await subscriptions.put(
      createRecord({
        accessKey,
        billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
        lastChargedPeriod: 0,
        payer: { address: rootAccount.address, chainId },
        reference: hashStale,
      }),
    )
    const method = subscription({
      activate: async () => {
        throw new Error('active subscription renewal should not activate')
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      getClient: async () => createCommitmentClient(),
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      renew: async ({ periodIndex, subscription }) => ({
        receipt: createReceipt(subscription.subscriptionId, hashRenewed),
        subscription: {
          ...subscription,
          lastChargedPeriod: periodIndex,
          reference: hashRenewed,
        },
      }),
      requireCredential: true,
      resolve: async () => ({ accessKey, key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected reuse challenge')

    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const credential = await createCredential(challenge)
    const renewed = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(renewed.status).toBe(200)
    if (renewed.status !== 200) throw new Error('expected credential renewal')
    const receipt = Receipt.fromResponse(renewed.withReceipt(new Response('OK')))
    expect(receipt.reference).toBe(hashRenewed)
    expect((await subscriptions.getByKey(subscriptionKey))?.lastChargedPeriod).toBeGreaterThan(0)
  })

  test('broadcastCredential activates a subscription credential with a canonical challenge request', async () => {
    const store = Store.memory()
    const { client } = createBillingClient([hashActivate])
    const method = subscription({
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      getClient: async () => client,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
      waitForConfirmation: false,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challenge = await mppx.challenge.tempo.subscription({})
    const generatedAccessKey = (
      challenge.request as ReturnType<typeof Methods.subscription.schema.request.parse>
    ).methodDetails?.accessKey
    if (!generatedAccessKey) throw new Error('expected generated access key')
    const credential = await createCredential(challenge, rootAccount.address, generatedAccessKey)

    const receipt = await mppx.broadcastCredential(credential)

    expect(receipt.status).toBe('success')
    expect(receipt.reference).toBe(hashActivate)
  })

  test('automatically renews overdue subscriptions on the request path', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const { client, rpcMethods } = createBillingClient([hashActivate, hashRenewed])
    const method = subscription({
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      getClient: async () => client,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
      waitForConfirmation: false,
    })

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')
    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const accessKey = (
      challenge.request as ReturnType<typeof Methods.subscription.schema.request.parse>
    ).methodDetails?.accessKey
    if (!accessKey) throw new Error('expected generated access key')
    const credential = await createCredential(challenge, rootAccount.address, accessKey)
    const activated = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )
    expect(activated.status).toBe(200)

    const record = await subscriptions.getByKey(subscriptionKey)
    if (!record) throw new Error('expected subscription record')
    await subscriptions.put({
      ...record,
      billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
      keyAuthorization: undefined,
      lastChargedPeriod: 0,
      reference: hashStale,
    })

    const renewed = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))
    expect(renewed.status).toBe(200)
    if (renewed.status !== 200) throw new Error('expected renewal')

    const receipt = Receipt.fromResponse(renewed.withReceipt(new Response('OK')))
    expect(receipt.reference).toBe(hashRenewed)
    expect(rpcMethods.filter((method) => method === 'eth_sendRawTransaction')).toHaveLength(2)
    expect((await subscriptions.get(record.subscriptionId))?.lastChargedPeriod).toBeGreaterThan(0)
  })

  async function activateConfirmedSubscription(parameters: {
    client: ReturnType<typeof createConfirmingBillingClient>['client']
    store: ReturnType<typeof Store.memory>
  }) {
    const { client, store } = parameters
    const method = subscription({
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      getClient: async () => client,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')
    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const accessKey = (
      challenge.request as ReturnType<typeof Methods.subscription.schema.request.parse>
    ).methodDetails?.accessKey
    if (!accessKey) throw new Error('expected generated access key')
    const credential = await createCredential(challenge, rootAccount.address, accessKey)
    const activated = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )
    expect(activated.status).toBe(200)
    return { mppx }
  }

  test('renews when the confirmed receipt credits the recipient', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const { client } = createConfirmingBillingClient()
    const { mppx } = await activateConfirmedSubscription({ client, store })

    const record = await subscriptions.getByKey(subscriptionKey)
    if (!record) throw new Error('expected subscription record')
    await subscriptions.put({
      ...record,
      billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
      lastChargedPeriod: 0,
    })

    const renewed = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))
    expect(renewed.status).toBe(200)
    expect((await subscriptions.get(record.subscriptionId))?.lastChargedPeriod).toBeGreaterThan(0)
  })

  test('rejects renewal when a receive policy holds the confirmed transfer', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const { client } = createConfirmingBillingClient({ redirectTo: receivePolicyGuard })
    const { mppx } = await activateConfirmedSubscription({ client, store })

    const record = await subscriptions.getByKey(subscriptionKey)
    if (!record) throw new Error('expected subscription record')
    await subscriptions.put({
      ...record,
      billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
      lastChargedPeriod: 0,
    })

    const renewed = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))
    expect(renewed.status).toBe(402)
    // The held renewal must not advance the billing period.
    expect((await subscriptions.get(record.subscriptionId))?.lastChargedPeriod).toBe(0)
  })

  test('rejects a held renewal even when a memo-less Transfer credits the recipient', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    // Settlement is held, but the receipt also has a memo-less Transfer to the
    // recipient; the memo-bound check must still reject it.
    const { client } = createConfirmingBillingClient({
      addUnrelatedTransfer: true,
      redirectTo: receivePolicyGuard,
    })
    const { mppx } = await activateConfirmedSubscription({ client, store })

    const record = await subscriptions.getByKey(subscriptionKey)
    if (!record) throw new Error('expected subscription record')
    await subscriptions.put({
      ...record,
      billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
      lastChargedPeriod: 0,
    })

    const renewed = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))
    expect(renewed.status).toBe(402)
    expect((await subscriptions.get(record.subscriptionId))?.lastChargedPeriod).toBe(0)
  })

  test('rejects activation when a receive policy holds the confirmed transfer', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const { client } = createConfirmingBillingClient({
      redirectActivation: true,
      redirectTo: receivePolicyGuard,
    })
    const method = subscription({
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      getClient: async () => client,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')
    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const generatedAccessKey = (
      challenge.request as ReturnType<typeof Methods.subscription.schema.request.parse>
    ).methodDetails?.accessKey
    if (!generatedAccessKey) throw new Error('expected generated access key')
    const credential = await createCredential(challenge, rootAccount.address, generatedAccessKey)
    const activated = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(activated.status).toBe(402)
    // A held activation must not persist an active subscription.
    expect(await subscriptions.getByKey(subscriptionKey)).toBeNull()
  })

  test('returns a management response while renewal is already in flight', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async () => ({
        receipt: createReceipt('unused'),
        subscription: createRecord({ subscriptionId: 'unused' }),
      }),
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      renew: async () => {
        throw new Error('renew should not run')
      },
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    await subscriptions.put(
      createRecord({
        billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
        inFlightPeriod: 1,
        inFlightStartedAt: new Date().toISOString(),
        lastChargedPeriod: 0,
        subscriptionId: 'sub_due',
      }),
    )
    const mppx = Mppx.create({ methods: [method], realm, secretKey })

    const result = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))

    expect(result.status).toBe(200)
    if (result.status !== 200) throw new Error('expected management response')
    const response = (result.withReceipt as () => Response)()
    expect(response.status).toBe(409)
    expect(response.headers.get('Retry-After')).toBe('1')
  })

  test('does not verify a credential while renewal is still in flight', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const method = subscription({
      accessKey: async () => accessKey,
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      getClient: async () => createCommitmentClient(),
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      requireCredential: true,
      resolve: async () => ({ accessKey, key: subscriptionKey }),
      renew: async () => {
        throw new Error('renew should not run')
      },
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    await subscriptions.put(
      createRecord({
        accessKey,
        billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
        inFlightPeriod: 1,
        inFlightStartedAt: new Date().toISOString(),
        lastChargedPeriod: 0,
        payer: { address: rootAccount.address, chainId },
        subscriptionId: 'sub_due',
      }),
    )
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected subscription challenge')
    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const challengeAccessKey = (
      challenge.request as ReturnType<typeof Methods.subscription.schema.request.parse>
    ).methodDetails?.accessKey
    if (!challengeAccessKey) throw new Error('expected challenge access key')
    const credential = await createCredential(challenge, rootAccount.address, challengeAccessKey)

    const result = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error('expected in-flight renewal challenge')
    expect(result.challenge.headers.get('Retry-After')).toBe('1')

    await subscriptions.put(
      createRecord({
        accessKey,
        billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
        lastChargedPeriod: 3,
        payer: { address: rootAccount.address, chainId },
        subscriptionId: 'sub_due',
      }),
    )
    const retried = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )
    expect(retried.status).toBe(200)
  })

  test('does not authorize an active subscription whose request binding differs', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    await subscriptions.put(
      createRecord({
        accessKey,
        amount: '1000000',
        lookupKey: subscriptionKey,
        subscriptionId: 'sub_basic',
      }),
    )
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async () => ({
        receipt: createReceipt('sub_unused'),
        subscription: createRecord({ subscriptionId: 'sub_unused' }),
      }),
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })

    const result = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))

    expect(result.status).toBe(402)
  })

  test('requires an access key before issuing a subscription challenge', async () => {
    const method = subscription({
      activate: async () => ({
        receipt: createReceipt('unused'),
        subscription: createRecord({ subscriptionId: 'unused' }),
      }),
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store: Store.memory(),
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })

    const result = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))
    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error('expected challenge')
    const body = (await result.challenge.json()) as { detail?: string }
    expect(body.detail).toBe('Payment verification failed: subscription accessKey is missing.')
  })

  test('defaults omitted subscription chainId to Tempo testnet', async () => {
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async () => ({
        receipt: createReceipt('unused'),
        subscription: createRecord({ subscriptionId: 'unused' }),
      }),
      amount: subscriptionAmount,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store: Store.memory(),
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const challengeRequest = challenge.request as ReturnType<
      typeof Methods.subscription.schema.request.parse
    >
    expect(challengeRequest.methodDetails?.chainId).toBe(subscriptionDefaultChainId)
  })

  test('reuses a stored active subscription access key without a resolver callback', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    await subscriptions.put(createRecord({ accessKey, lookupKey: subscriptionKey }))
    const method = subscription({
      activate: async () => ({
        receipt: createReceipt('unused'),
        subscription: createRecord({ subscriptionId: 'unused' }),
      }),
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })

    const reused = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))

    expect(reused.status).toBe(200)
  })

  test('serializes concurrent fresh activations for the same lookup key', async () => {
    const store = Store.memory()
    let activationCount = 0
    let releaseActivation!: () => void
    let markActivationStarted!: () => void
    const activationStarted = new Promise<void>((resolve) => {
      markActivationStarted = resolve
    })
    const activationReleased = new Promise<void>((resolve) => {
      releaseActivation = resolve
    })
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async ({ request, resolved }) => {
        activationCount += 1
        markActivationStarted()
        await activationReleased
        return {
          receipt: createReceipt('sub_123', hashActivate),
          subscription: createRecord({
            amount: request.amount,
            chainId: request.methodDetails?.chainId,
            currency: request.currency,
            lookupKey: resolved.key,
            periodCount: request.periodCount,
            periodUnit: request.periodUnit,
            recipient: request.recipient,
            reference: hashActivate,
            subscriptionExpires: request.subscriptionExpires,
          }),
        }
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const firstChallengeResult = await mppx.tempo.subscription({
      expires: new Date(Date.now() + 60_000).toISOString(),
    })(new Request('https://example.com/resource'))
    const secondChallengeResult = await mppx.tempo.subscription({
      expires: new Date(Date.now() + 120_000).toISOString(),
    })(new Request('https://example.com/resource'))
    if (firstChallengeResult.status !== 402 || secondChallengeResult.status !== 402) {
      throw new Error('expected activation challenges')
    }

    const firstChallenge = Challenge.fromResponse(firstChallengeResult.challenge)
    const secondChallenge = Challenge.fromResponse(secondChallengeResult.challenge)
    expect(firstChallenge.id).not.toBe(secondChallenge.id)

    const firstCredential = await createCredential(firstChallenge)
    const secondCredential = await createCredential(secondChallenge)
    const firstActivation = mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(firstCredential) },
      }),
    )
    await activationStarted

    const secondActivation = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(secondCredential) },
      }),
    )
    releaseActivation()
    const activated = await firstActivation

    expect(activated.status).toBe(200)
    expect(secondActivation.status).toBe(402)
    if (secondActivation.status !== 402) throw new Error('expected in-flight activation challenge')
    expect(secondActivation.challenge.headers.get('Retry-After')).toBe('1')
    expect(await secondActivation.challenge.json()).toMatchObject({
      detail: 'Payment verification failed: subscription activation is already in flight.',
    })
    expect(activationCount).toBe(1)
  })

  test('allows retry after a stale failed activation attempt', async () => {
    const store = Store.memory()
    let activationCount = 0
    const method = subscription({
      accessKey: async () => accessKey,
      activationTimeoutMs: 0,
      activate: async ({ request, resolved }) => {
        activationCount += 1
        if (activationCount === 1) throw new Error('activation failed before charge')
        return {
          receipt: createReceipt('sub_123', hashActivate),
          subscription: createRecord({
            amount: request.amount,
            chainId: request.methodDetails?.chainId,
            currency: request.currency,
            lookupKey: resolved.key,
            periodCount: request.periodCount,
            periodUnit: request.periodUnit,
            recipient: request.recipient,
            reference: hashActivate,
            subscriptionExpires: request.subscriptionExpires,
          }),
        }
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const firstChallengeResult = await mppx.tempo.subscription({
      expires: new Date(Date.now() + 60_000).toISOString(),
    })(new Request('https://example.com/resource'))
    const secondChallengeResult = await mppx.tempo.subscription({
      expires: new Date(Date.now() + 120_000).toISOString(),
    })(new Request('https://example.com/resource'))
    if (firstChallengeResult.status !== 402 || secondChallengeResult.status !== 402) {
      throw new Error('expected activation challenges')
    }

    const firstCredential = await createCredential(
      Challenge.fromResponse(firstChallengeResult.challenge),
    )
    const firstRejected = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(firstCredential) },
      }),
    )
    expect(firstRejected.status).toBe(402)

    const secondCredential = await createCredential(
      Challenge.fromResponse(secondChallengeResult.challenge),
    )
    const retried = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(secondCredential) },
      }),
    )

    expect(retried.status).toBe(200)
    expect(activationCount).toBe(2)
  })

  test('new activation replaces the previous subscription for the same lookup key', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)

    // Seed an expired subscription so authorize() falls through to a new challenge.
    const expiredDate = new Date(Date.now() - 1_000).toISOString()
    await subscriptions.put(
      createRecord({
        lookupKey: subscriptionKey,
        subscriptionId: 'sub_old',
        reference: hashOld,
        subscriptionExpires: expiredDate,
      }),
    )

    const method = subscription({
      accessKey: async () => accessKey,
      activate: async ({ request, resolved }) => ({
        receipt: createReceipt('sub_new', hashActivate),
        subscription: createRecord({
          amount: request.amount,
          chainId: request.methodDetails?.chainId,
          currency: request.currency,
          lookupKey: resolved.key,
          periodCount: request.periodCount,
          periodUnit: request.periodUnit,
          recipient: request.recipient,
          reference: hashActivate,
          subscriptionExpires: request.subscriptionExpires,
          subscriptionId: 'sub_new',
        }),
      }),
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })

    const mppx = Mppx.create({ methods: [method], realm, secretKey })

    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    expect(challengeResult.status).toBe(402)
    if (challengeResult.status !== 402) throw new Error('expected challenge')

    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const credential = await createCredential(challenge)

    const activated = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: {
          Authorization: Credential.serialize(credential),
          'X-Subscription-Key': subscriptionKey,
        },
      }),
    )
    expect(activated.status).toBe(200)
    if (activated.status !== 200) throw new Error('expected activation')

    const receipt = Receipt.fromResponse(activated.withReceipt(new Response('OK')))
    expect(receipt.subscriptionId).toBe('sub_new')

    const current = await subscriptions.getByKey(subscriptionKey)
    expect(current?.subscriptionId).toBe('sub_new')
  })

  test('does not reuse an active subscription whose request binding differs during verify', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    let activationCount = 0
    await subscriptions.put(
      createRecord({
        accessKey,
        amount: '1000000',
        lookupKey: subscriptionKey,
        subscriptionId: 'sub_basic',
      }),
    )
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async ({ request, resolved }) => {
        activationCount += 1
        return {
          receipt: createReceipt('sub_premium'),
          subscription: createRecord({
            amount: request.amount,
            chainId: request.methodDetails?.chainId,
            currency: request.currency,
            lookupKey: resolved.key,
            periodCount: request.periodCount,
            periodUnit: request.periodUnit,
            recipient: request.recipient,
            subscriptionExpires: request.subscriptionExpires,
            subscriptionId: 'sub_premium',
          }),
        }
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const credential = await createCredential(Challenge.fromResponse(challengeResult.challenge))
    const activated = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(activated.status).toBe(200)
    expect(activationCount).toBe(1)
    if (activated.status !== 200) throw new Error('expected activation')
    const receipt = Receipt.fromResponse(activated.withReceipt(new Response('OK')))
    expect(receipt.subscriptionId).toBe('sub_premium')
  })

  test('does not reuse an overdue subscription during verify', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    let activationCount = 0
    await subscriptions.put(
      createRecord({
        accessKey,
        billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
        lastChargedPeriod: 0,
        lookupKey: subscriptionKey,
        reference: hashStale,
        subscriptionId: 'sub_due',
      }),
    )
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async () => {
        activationCount += 1
        throw new Error('overdue subscription must renew')
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const credential = await createCredential(Challenge.fromResponse(challengeResult.challenge))
    const rejected = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(rejected.status).toBe(402)
    expect(activationCount).toBe(1)
  })

  test('rejects activation when the dynamic access key does not match the credential', async () => {
    const store = Store.memory()
    const activateCalls: unknown[] = []
    const method = subscription({
      accessKey: async () => ({
        accessKeyAddress: accessAccount.address,
        keyType: 'p256',
      }),
      activate: async (parameters) => {
        activateCalls.push(parameters)
        return {
          receipt: createReceipt('sub_unused'),
          subscription: createRecord({ subscriptionId: 'sub_unused' }),
        }
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const credential = await createCredential(challenge)
    const rejected = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(rejected.status).toBe(402)
    expect(activateCalls.length).toBe(0)
  })

  test('rejects activation settlements that do not match the challenged request', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async ({ request, resolved }) => ({
        receipt: createReceipt('sub_bad', hashActivate),
        subscription: createRecord({
          amount: String(BigInt(request.amount) + 1n),
          chainId: request.methodDetails?.chainId,
          currency: request.currency,
          lookupKey: resolved.key,
          periodCount: request.periodCount,
          periodUnit: request.periodUnit,
          recipient: request.recipient,
          reference: hashActivate,
          subscriptionExpires: request.subscriptionExpires,
          subscriptionId: 'sub_bad',
        }),
      }),
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const credential = await createCredential(challenge)
    const rejected = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(rejected.status).toBe(402)
    expect(await subscriptions.getByKey(subscriptionKey)).toBe(null)
  })

  test('rejects activation settlements with a mismatched chainId', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async ({ request, resolved }) => ({
        receipt: createReceipt('sub_bad', hashActivate),
        subscription: createRecord({
          amount: request.amount,
          chainId: chainId + 1,
          currency: request.currency,
          lookupKey: resolved.key,
          periodCount: request.periodCount,
          periodUnit: request.periodUnit,
          recipient: request.recipient,
          reference: hashActivate,
          subscriptionExpires: request.subscriptionExpires,
          subscriptionId: 'sub_bad',
        }),
      }),
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const credential = await createCredential(challenge)
    const rejected = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(rejected.status).toBe(402)
    expect(await subscriptions.getByKey(subscriptionKey)).toBe(null)
  })

  test('rejects activation settlements with a mismatched externalId', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async ({ request, resolved }) => ({
        receipt: createReceipt('sub_bad', hashActivate),
        subscription: createRecord({
          amount: request.amount,
          chainId: request.methodDetails?.chainId,
          currency: request.currency,
          externalId: 'external_2',
          lookupKey: resolved.key,
          periodCount: request.periodCount,
          periodUnit: request.periodUnit,
          recipient: request.recipient,
          reference: hashActivate,
          subscriptionExpires: request.subscriptionExpires,
          subscriptionId: 'sub_bad',
        }),
      }),
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      externalId: 'external_1',
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const credential = await createCredential(challenge)
    const rejected = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(rejected.status).toBe(402)
    expect(await subscriptions.getByKey(subscriptionKey)).toBe(null)
  })

  test('rejects credentials when the current request externalId differs from the challenge', async () => {
    const store = Store.memory()
    let activationCount = 0
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async ({ request, resolved }) => {
        activationCount += 1
        return {
          receipt: createReceipt('sub_unused'),
          subscription: createRecord({
            amount: request.amount,
            chainId: request.methodDetails?.chainId,
            currency: request.currency,
            externalId: request.externalId,
            lookupKey: resolved.key,
            periodCount: request.periodCount,
            periodUnit: request.periodUnit,
            recipient: request.recipient,
            subscriptionExpires: request.subscriptionExpires,
            subscriptionId: 'sub_unused',
          }),
        }
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({ externalId: 'external_1' })(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const credential = await createCredential(Challenge.fromResponse(challengeResult.challenge))
    const rejected = await mppx.tempo.subscription({ externalId: 'external_2' })(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(rejected.status).toBe(402)
    expect(activationCount).toBe(0)
  })

  test('rejects credentials whose declared source does not match the key authorization signer', async () => {
    const store = Store.memory()
    const activateCalls: unknown[] = []
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async (parameters) => {
        activateCalls.push(parameters)
        return {
          receipt: createReceipt('sub_unused'),
          subscription: createRecord({ subscriptionId: 'sub_unused' }),
        }
      },
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')

    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const credential = await createCredential(challenge, otherAccessAccount.address)
    const rejected = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(rejected.status).toBe(402)
    expect(activateCalls.length).toBe(0)
  })

  test('renews an overdue matching subscription before falling back to 402', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const renewCalls: number[] = []
    const renewalReferences: string[] = []
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async () => ({
        receipt: createReceipt('unused'),
        subscription: createRecord({ subscriptionId: 'unused' }),
      }),
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      renew: async ({ inFlightReference, periodIndex, subscription }) => {
        renewCalls.push(periodIndex)
        renewalReferences.push(inFlightReference)
        expect(subscription.inFlightReference).toBe(inFlightReference)
        return {
          receipt: createReceipt(subscription.subscriptionId, hashRenewed),
          subscription: {
            ...subscription,
            lastChargedPeriod: periodIndex,
            reference: hashRenewed,
          },
        }
      },
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })

    await subscriptions.put(
      createRecord({
        billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
        lastChargedPeriod: 0,
        lookupKey: subscriptionKey,
        reference: hashStale,
        subscriptionId: 'sub_due',
      }),
    )

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const result = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { 'X-Subscription-Key': subscriptionKey },
      }),
    )

    expect(result.status).toBe(200)
    expect(renewCalls.length).toBe(1)
    expect(renewCalls[0]).toBeGreaterThan(0)
    expect(renewalReferences[0]).toBe(`renewal:sub_due:${renewCalls[0]}`)
    if (result.status !== 200) throw new Error('expected renewal success')

    const receipt = Receipt.fromResponse(result.withReceipt(new Response('OK')))
    expect(receipt.reference).toBe(hashRenewed)
    expect(receipt.subscriptionId).toBe('sub_due')
    expect((await subscriptions.get('sub_due'))?.inFlightReference).toBe(undefined)
  })

  test('rejects renewals that change the active subscriptionId', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const method = subscription({
      accessKey: async () => accessKey,
      activate: async () => ({
        receipt: createReceipt('unused'),
        subscription: createRecord({ subscriptionId: 'unused' }),
      }),
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      renew: async ({ periodIndex, subscription }) => {
        const record = {
          ...subscription,
          lastChargedPeriod: periodIndex,
          reference: hashRenewed,
          subscriptionId: 'sub_other',
        }
        return {
          receipt: createReceipt(record.subscriptionId, hashRenewed),
          subscription: record,
        }
      },
      store,
      subscriptionExpires: activeSubscriptionExpires,
    })

    await subscriptions.put(
      createRecord({
        billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
        lastChargedPeriod: 0,
        lookupKey: subscriptionKey,
        reference: hashStale,
        subscriptionId: 'sub_due',
      }),
    )

    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const rejected = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { 'X-Subscription-Key': subscriptionKey },
      }),
    )

    expect(rejected.status).toBe(402)
    expect((await subscriptions.getByKey(subscriptionKey))?.subscriptionId).toBe('sub_due')
    expect((await subscriptions.get('sub_due'))?.lastChargedPeriod).toBe(0)
  })

  test('charges an overdue subscription outside the request path', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const renewCalls: number[] = []

    await subscriptions.put(
      createRecord({
        billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
        lastChargedPeriod: 0,
        lookupKey: subscriptionKey,
        amount: subscriptionAmount,
        reference: hashStale,
        subscriptionId: 'sub_background',
      }),
    )

    const result = await renew({
      renew: async ({ periodIndex, subscription }) => {
        renewCalls.push(periodIndex)
        return {
          receipt: createReceipt(subscription.subscriptionId, hashBackground),
          subscription: {
            ...subscription,
            lastChargedPeriod: periodIndex,
            reference: hashBackground,
          },
        }
      },
      store,
      subscriptionId: 'sub_background',
    })

    expect(result?.receipt.reference).toBe(hashBackground)
    expect(renewCalls.length).toBe(1)
    expect((await subscriptions.get('sub_background'))?.reference).toBe(hashBackground)
  })

  test('rejects background renewals that mutate economic fields', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)

    await subscriptions.put(
      createRecord({
        billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
        lastChargedPeriod: 0,
        lookupKey: subscriptionKey,
        amount: subscriptionAmount,
        reference: hashStale,
        subscriptionId: 'sub_background',
      }),
    )

    await expect(
      renew({
        renew: async ({ periodIndex, subscription }) => {
          const mutated = {
            ...subscription,
            amount: '999',
            lastChargedPeriod: periodIndex,
            reference: hashBackground,
          }
          return {
            receipt: createReceipt(subscription.subscriptionId, hashBackground),
            subscription: mutated,
          }
        },
        store,
        subscriptionId: 'sub_background',
      }),
    ).rejects.toThrow('subscription record does not match request')

    expect((await subscriptions.get('sub_background'))?.inFlightReference).toBe(undefined)
    expect((await subscriptions.get('sub_background'))?.amount).toBe(subscriptionAmount)
  })

  test('does not charge a superseded subscription outside the request path', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    let renewCalls = 0

    await subscriptions.put(
      createRecord({
        billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
        lastChargedPeriod: 0,
        reference: hashStale,
        subscriptionId: 'sub_old',
      }),
    )
    await subscriptions.put(
      createRecord({
        reference: hashBackground,
        subscriptionId: 'sub_new',
      }),
    )

    const result = await renew({
      renew: async ({ subscription }) => {
        renewCalls += 1
        return {
          receipt: createReceipt(subscription.subscriptionId, hashBackground),
          subscription,
        }
      },
      store,
      subscriptionId: 'sub_old',
    })

    expect(result).toBe(null)
    expect(renewCalls).toBe(0)
    expect((await subscriptions.getByKey(subscriptionKey))?.subscriptionId).toBe('sub_new')
  })

  test('automatically renews an overdue subscription outside the request path', async () => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    const { client, rpcMethods } = createBillingClient([hashActivate, hashBackground])
    const method = subscription({
      amount: subscriptionAmount,
      chainId,
      currency: subscriptionCurrency,
      getClient: async () => client,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      resolve: async () => ({ key: subscriptionKey }),
      store,
      subscriptionExpires: activeSubscriptionExpires,
      waitForConfirmation: false,
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const challengeResult = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource'),
    )
    if (challengeResult.status !== 402) throw new Error('expected activation challenge')
    const challenge = Challenge.fromResponse(challengeResult.challenge)
    const accessKey = (
      challenge.request as ReturnType<typeof Methods.subscription.schema.request.parse>
    ).methodDetails?.accessKey
    if (!accessKey) throw new Error('expected generated access key')
    const credential = await createCredential(challenge, rootAccount.address, accessKey)
    const activated = await mppx.tempo.subscription({})(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )
    expect(activated.status).toBe(200)

    const record = await subscriptions.getByKey(subscriptionKey)
    if (!record) throw new Error('expected subscription record')
    await subscriptions.put({
      ...record,
      billingAnchor: new Date(Date.now() - 3 * subscriptionPeriodMilliseconds).toISOString(),
      lastChargedPeriod: 0,
      reference: hashStale,
    })

    const result = await mppx.tempo.subscription.renew({
      subscriptionId: record.subscriptionId,
    })

    expect(result?.receipt.reference).toBe(hashBackground)
    expect(rpcMethods.filter((method) => method === 'eth_sendRawTransaction')).toHaveLength(2)
    const renewed = await subscriptions.get(record.subscriptionId)
    expect(renewed?.reference).toBe(hashBackground)
  })
})

test.each([tokens.ousd, tokens.usdc])(
  'grouped subscriptions renew the authorized currency %s',
  async (currency) => {
    const store = Store.memory()
    const subscriptions = SubscriptionStore.fromStore(store)
    await subscriptions.put(
      createRecord({
        accessKey,
        currency,
        billingAnchor: new Date(
          Math.floor(Date.now() / 1000) * 1000 - 3 * subscriptionPeriodMilliseconds,
        ).toISOString(),
      }),
    )
    const renewedCurrencies: string[] = []
    const mppx = Mppx.create({
      methods: [
        tempo.subscription({
          amount: subscriptionAmount,
          chainId,
          periodCount: subscriptionPeriodCount,
          periodUnit: subscriptionPeriodUnit,
          recipient: subscriptionRecipient,
          resolve: async () => ({ accessKey, key: subscriptionKey }),
          renew: async ({ periodIndex, subscription }) => {
            renewedCurrencies.push(subscription.currency)
            return {
              receipt: createReceipt(subscription.subscriptionId, hashRenewed),
              subscription: {
                ...subscription,
                lastChargedPeriod: periodIndex,
                reference: hashRenewed,
              },
            }
          },
          store,
          subscriptionExpires: activeSubscriptionExpires,
        }),
      ],
      realm,
      secretKey,
    })
    const response = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))
    expect(response.status).toBe(200)
    expect(renewedCurrencies).toEqual([currency])
    expect((await subscriptions.getByKey(subscriptionKey))?.currency).toBe(currency)
  },
)

test.each([tokens.ousd, tokens.usdc])(
  'grouped subscriptions activate the selected currency %s',
  async (currency) => {
    const store = Store.memory()
    const activatedCurrencies: string[] = []
    const mppx = Mppx.create({
      methods: [
        tempo.subscription({
          amount: subscriptionAmount,
          chainId,
          periodCount: subscriptionPeriodCount,
          periodUnit: subscriptionPeriodUnit,
          recipient: subscriptionRecipient,
          resolve: async () => ({ accessKey, key: subscriptionKey }),
          activate: async ({ request }) => {
            activatedCurrencies.push(request.currency)
            return {
              receipt: createReceipt('sub_123'),
              subscription: createRecord({ currency: request.currency, accessKey }),
            }
          },
          store,
          subscriptionExpires: activeSubscriptionExpires,
        }),
      ],
      realm,
      secretKey,
    })
    const handler = mppx.tempo.subscription({})
    const initial = await handler(new Request('https://example.com/resource'))
    if (initial.status !== 402) throw new Error('Expected activation offers')
    const challenge = Challenge.fromResponseList(initial.challenge).find(
      ({ request }) => String(request.currency).toLowerCase() === currency.toLowerCase(),
    )!
    const credential = await createCredential(challenge)
    const activated = await handler(
      new Request('https://example.com/resource', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )
    expect(activated.status).toBe(200)
    expect(activatedCurrencies).toEqual([currency.toLowerCase()])
    const record = await SubscriptionStore.fromStore(store).getByKey(subscriptionKey)
    expect(record?.currency).toBe(currency.toLowerCase())
  },
)

test('anonymous subscription probes do not create permanent key indexes', async () => {
  const backing = Store.memory()
  const written = new Set<string>()
  const store: Store.AtomicStore = {
    ...backing,
    async put(key, value) {
      written.add(key)
      return backing.put(key, value)
    },
    async update(key, fn) {
      written.add(key)
      return backing.update(key, fn)
    },
  }
  const method = subscription({
    amount: subscriptionAmount,
    chainId,
    currency: subscriptionCurrency,
    periodCount: subscriptionPeriodCount,
    periodUnit: subscriptionPeriodUnit,
    recipient: subscriptionRecipient,
    requireCredential: true,
    resolve: async () => null,
    store,
    subscriptionExpires: activeSubscriptionExpires,
  })
  const mppx = Mppx.create({ methods: [method], realm, secretKey })
  for (let i = 0; i < 1030; i++) {
    const result = await mppx.tempo.subscription({})(new Request('https://example.com/resource'))
    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error('expected challenge')
    const challenge = Challenge.fromResponse(result.challenge)
    expect(challenge.request).toMatchObject({
      methodDetails: { accessKey: { keyToken: expect.any(String) } },
    })
  }
  expect([...written]).toEqual(['tempo:subscription:pending-access-key:sealing-key'])
})

test.each([false, true])(
  'refuses overlapping identity policies with an unresolved chain: %s',
  (reverse) => {
    const method = subscription({
      amount: subscriptionAmount,
      currency: subscriptionCurrency,
      periodCount: subscriptionPeriodCount,
      periodUnit: subscriptionPeriodUnit,
      recipient: subscriptionRecipient,
      subscriptionExpires: activeSubscriptionExpires,
      resolve: async () => ({ accessKey, key: subscriptionKey }),
      store: Store.memory(),
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const checked = mppx.tempo.subscription({
      identity: {
        payment: {
          requires: [{ type: 'kyc' }],
          verify: () => ({ status: 'missing' as const }),
        },
      },
    })
    const unchecked = mppx.tempo.subscription({ chainId: subscriptionDefaultChainId })
    expect(() => Mppx.compose(...(reverse ? [unchecked, checked] : [checked, unchecked]))).toThrow(
      'identity',
    )
  },
)

test('a rejected subscription credential cannot mutate the configured dispatch binding', async () => {
  const method = subscription({
    amount: subscriptionAmount,
    currency: subscriptionCurrency,
    periodCount: subscriptionPeriodCount,
    periodUnit: subscriptionPeriodUnit,
    recipient: subscriptionRecipient,
    subscriptionExpires: activeSubscriptionExpires,
    resolve: async () => ({ accessKey, key: subscriptionKey }),
    store: Store.memory(),
  })
  const mppx = Mppx.create({ methods: [method], realm, secretKey })
  const handler = mppx.tempo.subscription({})
  const internal = (handler as typeof handler & { _internal: { _canonicalRequest: unknown } })
    ._internal
  const before = structuredClone(internal._canonicalRequest)
  const offered = await handler(new Request('https://api.example.com/data'))
  if (offered.status !== 402) throw new Error('expected challenge')
  const challenge = Challenge.fromResponse(offered.challenge)
  const changed = {
    ...challenge,
    request: {
      ...challenge.request,
      methodDetails: { ...(challenge.request.methodDetails as Record<string, unknown>), chainId },
    },
  }
  await handler(
    new Request('https://api.example.com/data', {
      headers: {
        Authorization: Credential.serialize({ challenge: changed, payload: {} }),
      },
    }),
  )
  expect(internal._canonicalRequest).toEqual(before)
})
