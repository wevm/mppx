import { Challenge, Credential } from 'mppx'
import { Budget, Mppx as Mppx_client, tempo as tempo_client } from 'mppx/client'
import { Mppx, tempo } from 'mppx/server'
import { TempoAddress, TxEnvelopeTempo } from 'ox/tempo'
import {
  BaseError,
  ContractFunctionExecutionError,
  createClient,
  custom,
  decodeFunctionData,
  defineChain,
  encodeAbiParameters,
  encodeEventTopics,
  http,
  HttpRequestError,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { tempoModerato } from 'viem/chains'
import { Abis, Addresses } from 'viem/tempo'
import { describe, expect, test, vi } from 'vp/test'

import * as FundsMoved from '../../client/internal/FundsMoved.js'
import * as MethodChallenge from '../../client/internal/MethodChallenge.js'
import * as MethodResponse from '../../client/internal/MethodResponse.js'
import * as Errors from '../../Errors.js'
import * as Store from '../../Store.js'

const merchant = '0x2222222222222222222222222222222222222222'
const currency = '0x20c0000000000000000000000000000000000001'
const payer = privateKeyToAccount(
  '0x0000000000000000000000000000000000000000000000000000000000000001',
)

const l1 = createClient({
  chain: tempoModerato,
  transport: custom({
    async request({ method }) {
      if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
      throw new Error(`l1: ${method}`)
    },
  }),
})

/** A Zone client whose every RPC call fails loudly, to show whether the client used it. */
function zoneClient(chainId: number, calls: string[] = []) {
  return createClient({
    account: payer,
    chain: defineChain({ ...tempoModerato, id: chainId, name: 'Zone' }),
    transport: custom(
      {
        async request({ method }) {
          calls.push(method)
          await new Promise((resolve) => setTimeout(resolve, 10))
          throw new Error('zone used')
        },
      },
      { retryCount: 0 },
    ),
  })
}

async function challenge(
  request: Record<string, unknown> = {},
  zones: number[] | true = [3],
  credentialGraceMs = 0,
) {
  const server = Mppx.create({
    realm: 'api.example.com',
    secretKey: 'test-secret-key-test-secret-key-32',
    methods: [
      tempo.charge({
        store: Store.memory(),
        account: merchant,
        credentialGraceMs,
        currencies: [currency],
        getClient: () => l1,
        testnet: true,
        zones,
      }),
    ],
  })
  const result = await server.charge({ amount: '1', decimals: 6, ...request })(
    new Request('https://example.com'),
  )
  if (result.status !== 402) throw new Error('Expected challenge')
  return Challenge.fromResponse(result.challenge)
}

describe('tempo.charge client zone selection', () => {
  test.each([
    { name: 'the Zone can pay', zones: [3], mode: undefined, known: false },
    { name: 'a context can select the Zone', zones: [3], mode: 'pull', known: false },
    { name: 'the server does not accept the Zone', zones: [4], mode: undefined, known: true },
  ] as const)(
    'onChallenge gets a requirement only without a withdrawal fee: $name',
    async ({ known, mode, zones }) => {
      const c = await challenge({}, [...zones])
      const seen: unknown[] = []
      const client = Mppx_client.create({
        fetch: async () =>
          new Response(null, {
            status: 402,
            headers: { 'WWW-Authenticate': Challenge.serialize(c) },
          }),
        methods: [
          tempo_client.charge({
            getClient: () => l1,
            ...(mode ? { mode } : {}),
            zone: { client: zoneClient(1_424_310_003) },
          }),
        ],
        onChallenge: async (_, { requirement }) => {
          seen.push(requirement?.amount)
          throw new Error('declined')
        },
        polyfill: false,
      })
      await expect(client.fetch('https://api.example.com')).rejects.toThrow('declined')
      expect(seen).toEqual([known ? 1_000_000n : undefined])
    },
  )

  test('pays from a Zone on the challenge chain', async () => {
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zoneClient(1_424_310_003) },
    })
    await expect(
      method.createCredential({ challenge: (await challenge()) as never, context: {} }),
    ).rejects.toThrow('zone used')
  })

  test('pays from a Zone for a challenge with line breaks in its description', async () => {
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zoneClient(1_424_310_003) },
    })
    // MCP challenges are not HTTP headers, so their fields may hold line breaks.
    const c = { ...(await challenge()), description: 'line one\nline two' }
    await expect(method.createCredential({ challenge: c as never, context: {} })).rejects.toThrow(
      'zone used',
    )
  })

  test('pays from a Zone when the challenge accepts any Zone', async () => {
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zoneClient(1_424_310_003) },
    })
    await expect(
      method.createCredential({ challenge: (await challenge({}, true)) as never, context: {} }),
    ).rejects.toThrow('zone used')
  })

  test('pays on Tempo when the challenge does not accept the Zone', async () => {
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zoneClient(1_424_310_004) },
    })
    const error = await method
      .createCredential({ challenge: (await challenge()) as never, context: {} })
      .catch((error: Error) => error)
    expect(String(error)).not.toContain('zone used')
  })

  test('pays on Tempo when the challenge expires before the Zone withdrawal could settle', async () => {
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zoneClient(1_424_310_003), settlementTimeoutMs: 60_000 },
    })
    const expires = new Date(Date.now() + 30_000).toISOString()
    const error = await method
      .createCredential({ challenge: (await challenge({ expires })) as never, context: {} })
      .catch((error: Error) => error)
    expect(String(error)).not.toContain('zone used')
  })

  test.each([Number.NaN, Number.POSITIVE_INFINITY, -1])(
    'rejects zone.settlementTimeoutMs %s before any withdrawal',
    (settlementTimeoutMs) => {
      expect(() =>
        tempo_client.charge({
          getClient: () => l1,
          zone: { client: zoneClient(1_424_310_003), settlementTimeoutMs },
        }),
      ).toThrow('settlementTimeoutMs')
    },
  )

  test('rejects a zoneId that does not match the Zone client chain', () => {
    expect(() =>
      tempo_client.charge({
        getClient: () => l1,
        zone: { client: zoneClient(1_424_310_003), zoneId: 4 },
      }),
    ).toThrow('does not match Zone 3')
  })

  const revertedReceipt = {
    blockHash: `0x${'11'.repeat(32)}`,
    blockNumber: '0x1',
    contractAddress: null,
    cumulativeGasUsed: '0x1',
    effectiveGasPrice: '0x1',
    from: payer.address,
    gasUsed: '0x1',
    logs: [],
    logsBloom: `0x${'00'.repeat(256)}`,
    status: '0x0',
    to: null,
    transactionHash: `0x${'22'.repeat(32)}`,
    transactionIndex: '0x0',
    type: '0x76',
  }

  /** A Zone client that prepares and signs withdrawals, then fails to send them or earlier. */
  function failingZoneClient(calls: string[], failing: 'prepare' | 'send' | 'revert') {
    let sent = false
    return createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
      transport: custom(
        {
          async request({ method }) {
            calls.push(method)
            if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
            if (method === 'eth_call') return `0x${'00'.repeat(32)}`
            if (failing === 'prepare' || sent) throw new Error('connection lost')
            if (method === 'eth_sendRawTransactionSync' && failing === 'revert')
              return revertedReceipt
            if (method === 'eth_sendRawTransactionSync') {
              sent = true
              throw new Error('connection lost')
            }
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
  }

  test('withdraws to a Tempo-formatted recipient the allowlist admits', async () => {
    const calls: string[] = []
    const method = tempo_client.charge({
      expectedRecipients: [merchant],
      getClient: () => l1,
      zone: { client: failingZoneClient(calls, 'prepare') },
    })
    const c = await challenge({ recipient: TempoAddress.format(merchant) })
    // The withdrawal is built from the resolved address, so it reaches the Zone RPC.
    await expect(method.createCredential({ challenge: c as never, context: {} })).rejects.toThrow(
      'connection lost',
    )
    expect(calls).toContain('eth_call')
  })

  test('does not withdraw again after a withdrawal with an unknown outcome', async () => {
    const calls: string[] = []
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: failingZoneClient(calls, 'send') },
    })
    const c = await challenge()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    try {
      // The client looks for the receipt of the signed transaction before it gives up.
      const first = method
        .createCredential({ challenge: c as never, context: {} })
        .catch((error: Error) => error)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(String(await first)).toMatch(/Zone withdrawal outcome is unknown: transaction 0x/)
    } finally {
      vi.useRealTimers()
    }
    expect(calls).toContain('eth_sendRawTransactionSync')
    expect(calls).toContain('eth_getTransactionReceipt')
    const sent = calls.length
    await expect(method.createCredential({ challenge: c as never, context: {} })).rejects.toThrow(
      'Zone withdrawal outcome is unknown',
    )
    expect(calls).toHaveLength(sent)
  })

  test('keeps a withdrawal with an unknown outcome charged to the budget', async () => {
    const calls: string[] = []
    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_500_000n },
    })
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: vi.fn() as never,
      methods: [
        tempo_client.charge({
          getClient: () => l1,
          zone: { client: failingZoneClient(calls, 'send') },
        }),
      ],
      polyfill: false,
    })
    const c = await challenge()
    const response = new Response(null, {
      headers: { 'WWW-Authenticate': Challenge.serialize(c) },
      status: 402,
    })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    let error: unknown
    try {
      const result = mppx.createCredential(response).catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(30_000)
      error = await result
    } finally {
      vi.useRealTimers()
    }

    // The message is unchanged; the type tells spending limits that funds may have moved.
    expect(error).toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
    expect(String(error)).toMatch(/Zone withdrawal outcome is unknown: transaction 0x/)
    expect(calls).toContain('eth_sendRawTransactionSync')
    expect(budget.spent().amount).toBe(1_000_000n)
    expect(budget.reserved().amount).toBe(0n)
  })

  test.each([
    { name: 'default AbortError', abort: (c: AbortController) => c.abort() },
    { name: 'non-Error abort reason', abort: (c: AbortController) => c.abort('canceled') },
  ])(
    'keeps an aborted Zone settlement recovery charged to the budget ($name)',
    async ({ abort }) => {
      const calls: string[] = []
      const controller = new AbortController()
      const l1Slow = createClient({
        chain: tempoModerato,
        transport: custom(
          {
            async request({ method }) {
              if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
              if (method === 'eth_blockNumber') return '0x10'
              if (method === 'eth_getLogs') {
                abort(controller)
                return []
              }
              throw new Error(`unexpected l1 call: ${method}`)
            },
          },
          { retryCount: 0 },
        ),
      })
      // Also answer lastFallbackNonce so senderTagCandidates returns 1 candidate.
      const zoneWithNonce = createClient({
        account: payer,
        chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
        transport: custom(
          {
            async request({ method, params }) {
              calls.push(method)
              if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
              if (method === 'eth_call') {
                const blockTag = (params as [unknown, string | undefined])?.[1]
                if (blockTag === '0x0') return `0x${'00'.repeat(32)}`
                if (blockTag === '0x1') return `0x${'00'.repeat(31)}01`
                return `0x${'00'.repeat(32)}`
              }
              if (method === 'eth_sendRawTransactionSync')
                return { ...revertedReceipt, status: '0x1' }
              if (method === 'eth_getBlockByNumber')
                return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
              return '0x1'
            },
          },
          { retryCount: 0 },
        ),
      })
      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_500_000n },
      })
      let issued = 0
      const serverFetch = vi.fn(async () => {
        issued++
        const c = await challenge({ amount: issued === 1 ? '1' : '0.6' })
        return new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(c) },
          status: 402,
        })
      })
      const mppx = Mppx_client.create({
        authorize: budget,
        fetch: serverFetch as never,
        methods: [
          tempo_client.charge({
            getClient: () => l1Slow,
            zone: { client: zoneWithNonce, settlementTimeoutMs: 0 },
          }),
        ],
        polyfill: false,
      })

      await expect(
        mppx.fetch('https://example.com/resource', { signal: controller.signal }),
      ).rejects.toBeDefined()
      expect(calls).toContain('eth_sendRawTransactionSync')
      expect(budget.spent().amount).toBe(1_000_000n)
      expect(budget.reserved().amount).toBe(0n)

      // A subsequent payment for a new challenge must not bypass the remaining budget.
      await expect(mppx.fetch('https://example.com/resource')).rejects.toMatchObject({
        limit: 'budget',
        name: 'PaymentLimitExceededError',
        reason: 'amount',
      })
    },
  )

  test.each([
    { name: 'default AbortError', abort: (c: AbortController) => c.abort() },
    {
      name: 'custom Error abort reason',
      abort: (c: AbortController) => c.abort(new Error('canceled')),
    },
  ])(
    'does not charge a second payment sharing an AbortController when the first aborts during Zone recovery ($name)',
    async ({ abort }) => {
      const controller = new AbortController()
      const l1Slow = createClient({
        chain: tempoModerato,
        transport: custom(
          {
            async request({ method }) {
              if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
              if (method === 'eth_blockNumber') return '0x10'
              if (method === 'eth_getLogs') {
                abort(controller)
                return []
              }
              throw new Error(`unexpected l1 call: ${method}`)
            },
          },
          { retryCount: 0 },
        ),
      })
      const zoneWithNonce = createClient({
        account: payer,
        chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
        transport: custom(
          {
            async request({ method, params }) {
              if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
              if (method === 'eth_call') {
                const blockTag = (params as [unknown, string | undefined])?.[1]
                if (blockTag === '0x0') return `0x${'00'.repeat(32)}`
                if (blockTag === '0x1') return `0x${'00'.repeat(31)}01`
                return `0x${'00'.repeat(32)}`
              }
              if (method === 'eth_sendRawTransactionSync')
                return { ...revertedReceipt, status: '0x1' }
              if (method === 'eth_getBlockByNumber')
                return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
              return '0x1'
            },
          },
          { retryCount: 0 },
        ),
      })
      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
      })

      let resolvePayment2Entered!: () => void
      const payment2Entered = new Promise<void>((resolve) => {
        resolvePayment2Entered = resolve
      })
      let resolvePayment1Done!: () => void
      const payment1Done = new Promise<void>((resolve) => {
        resolvePayment1Done = resolve
      })

      const c1 = await challenge({ amount: '1' })
      const c2 = await challenge({ amount: '0.5' })

      const mppx1 = Mppx_client.create({
        authorize: budget,
        fetch: vi.fn(
          async () =>
            new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(c1) },
              status: 402,
            }),
        ) as never,
        methods: [
          tempo_client.charge({
            getClient: () => l1Slow,
            zone: { client: zoneWithNonce, settlementTimeoutMs: 0 },
          }),
        ],
        polyfill: false,
      })
      const mppx2 = Mppx_client.create({
        authorize: budget,
        fetch: vi.fn(
          async () =>
            new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(c2) },
              status: 402,
            }),
        ) as never,
        methods: [
          tempo_client.charge({
            account: payer,
            getClient: async () => {
              resolvePayment2Entered()
              await payment1Done
              controller.signal.throwIfAborted()
              return l1
            },
          }),
        ],
        polyfill: false,
      })

      // Start payment 2 so it reserves 500_000n in Budget and pauses before dispatch.
      const payment2 = mppx2
        .fetch('https://example.com/resource-2', { signal: controller.signal })
        .catch((e: unknown) => e)
      await payment2Entered
      expect(budget.reserved().amount).toBe(500_000n)

      // Payment 1 enters Zone pending settlement recovery and aborts the shared controller.
      const payment1Error = await mppx1
        .fetch('https://example.com/resource-1', { signal: controller.signal })
        .catch((e: unknown) => e)
      expect(payment1Error).toBe(controller.signal.reason)
      expect(FundsMoved.has(controller.signal.reason)).toBe(false)

      // Now let payment 2 abort before dispatch with the same signal.reason.
      resolvePayment1Done()
      const payment2Error = await payment2
      expect(payment2Error).toBe(controller.signal.reason)
      expect(FundsMoved.has(payment2Error)).toBe(false)

      // Payment 1 stays charged to Budget; payment 2 is released and not charged.
      expect(budget.spent().amount).toBe(1_000_000n)
      expect(budget.reserved().amount).toBe(0n)
      expect(budget.remaining().amount).toBe(1_000_000n)
    },
  )

  test.each([1_500_000n, 3_000_000n])(
    'resumes an outstanding withdrawal on a later payment without counting it again (budget %s)',
    async (total) => {
      const calls: string[] = []
      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: total },
      })
      const mppx = Mppx_client.create({
        authorize: budget,
        fetch: vi.fn() as never,
        methods: [
          tempo_client.charge({
            getClient: () => l1,
            zone: { client: failingZoneClient(calls, 'send') },
          }),
        ],
        polyfill: false,
      })
      const c = await challenge()
      const pay = async () => {
        const response = new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(c) },
          status: 402,
        })
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
        try {
          const result = mppx.createCredential(response).catch((error: unknown) => error)
          await vi.advanceTimersByTimeAsync(30_000)
          return await result
        } finally {
          vi.useRealTimers()
        }
      }

      expect(await pay()).toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
      const sent = calls.length
      expect(budget.spent().amount).toBe(1_000_000n)

      // The retry resumes the same withdrawal: the budget it is counted in neither blocks it
      // nor counts it twice.
      expect(await pay()).toBeInstanceOf(Errors.BroadcastOutcomeUnknownError)
      expect(calls).toHaveLength(sent)
      expect(budget.spent().amount).toBe(1_000_000n)
      expect(budget.reserved().amount).toBe(0n)
    },
  )

  test('keeps a mined withdrawal charged to the budget when its sender tag cannot be read', async () => {
    const calls: string[] = []
    let sent = false
    // Mines the withdrawal with a receipt that hides the outbox event, then fails every read.
    const zone = createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
      transport: custom(
        {
          async request({ method }) {
            calls.push(method)
            if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
            if (sent) throw new Error('connection lost')
            if (method === 'eth_call') return `0x${'00'.repeat(32)}`
            if (method === 'eth_sendRawTransactionSync') {
              sent = true
              return { ...revertedReceipt, status: '0x1' }
            }
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_500_000n },
    })
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: vi.fn() as never,
      methods: [tempo_client.charge({ getClient: () => l1, zone: { client: zone } })],
      polyfill: false,
    })
    const response = new Response(null, {
      headers: { 'WWW-Authenticate': Challenge.serialize(await challenge()) },
      status: 402,
    })

    await expect(mppx.createCredential(response)).rejects.toThrow(
      /was sent, but its sender tag could not be read/,
    )
    expect(calls).toContain('eth_sendRawTransactionSync')
    expect(budget.spent().amount).toBe(1_000_000n)
    expect(budget.reserved().amount).toBe(0n)
  })

  describe('a new challenge for a payment whose withdrawal is outstanding', () => {
    /** Leaves a withdrawal for a first challenge with an unknown outcome. */
    async function outstanding(origin?: string, credentialGraceMs = 0) {
      const calls: string[] = []
      const method = tempo_client.charge({
        getClient: () => l1,
        zone: { client: failingZoneClient(calls, 'send') },
      })
      const first = await challenge({}, [3], credentialGraceMs)
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
      try {
        const result = method
          .createCredential(parameters(first, origin))
          .catch((error: Error) => error)
        await vi.advanceTimersByTimeAsync(30_000)
        expect(String(await result)).toContain('Zone withdrawal outcome is unknown')
      } finally {
        vi.useRealTimers()
      }
      return { calls, first, method, sent: calls.length }
    }

    function parameters(c: Challenge.Challenge, origin?: string) {
      const parameters = { challenge: c as never, context: {} }
      if (origin) MethodResponse.attachOrigin(parameters, origin)
      return parameters
    }

    test('resumes that withdrawal from the origin that issued the first challenge', async () => {
      const { calls, method, sent } = await outstanding('https://example.com')
      const second = await challenge()
      await expect(
        method.createCredential(parameters(second, 'https://example.com')),
      ).rejects.toThrow('Zone withdrawal outcome is unknown')
      expect(calls).toHaveLength(sent)
    })

    test.each([
      ['another origin', 'https://other.example'],
      ['an unknown origin', undefined],
    ])('fails closed under %s', async (_, origin) => {
      const { calls, first, method, sent } = await outstanding('https://example.com')
      const error = await method
        .createCredential(parameters(await challenge(), origin))
        .catch((error: Error) => error)
      expect(error).toBeInstanceOf(Errors.ZoneSettlementPendingError)
      expect((error as Errors.ZoneSettlementPendingError).challengeId).toBe(first.id)
      expect(calls).toHaveLength(sent)
    })

    test('fails closed between two servers of a scheme with an opaque origin', async () => {
      // Fetch passes `URL.origin`, which is "null" for every non-HTTP(S) URL.
      const { calls, first, method, sent } = await outstanding(new URL('app://first').origin)
      const error = await method
        .createCredential(parameters(await challenge(), new URL('app://second').origin))
        .catch((error: Error) => error)
      expect(error).toBeInstanceOf(Errors.ZoneSettlementPendingError)
      expect((error as Errors.ZoneSettlementPendingError).challengeId).toBe(first.id)
      expect(calls).toHaveLength(sent)
    })

    test('fails closed while the first challenge can still be redeemed', async () => {
      const { calls, first, method, sent } = await outstanding('https://example.com', 5 * 60_000)
      vi.useFakeTimers({
        now: new Date(first.expires!).getTime() + 5 * 60_000 - 1_000,
        toFake: ['Date'],
      })
      try {
        await expect(
          method.createCredential(parameters(await challenge(), 'https://example.com')),
        ).rejects.toThrow('Zone withdrawal outcome is unknown')
      } finally {
        vi.useRealTimers()
      }
      expect(calls).toHaveLength(sent)
    })

    test('fails closed after the first challenge can no longer be redeemed, until its hold ends', async () => {
      const { calls, first, method, sent } = await outstanding('https://example.com')
      const window = new Date(first.expires!).getTime() + 5 * 60_000
      vi.useFakeTimers({ now: window + 1, toFake: ['Date'] })
      try {
        // Its transaction may have been sent and may have paid, and no lookup can tell.
        const error = await method
          .createCredential(parameters(await challenge(), 'https://example.com'))
          .catch((error: Error) => error)
        expect(error).toBeInstanceOf(Errors.ZoneSettlementPendingError)
        expect((error as Errors.ZoneSettlementPendingError).challengeId).toBe(first.id)
        expect(FundsMoved.isNotMoved(error)).toBe(true)
        // It asks the Zone for the transaction's receipt again, and sends nothing.
        expect(calls.slice(sent)).toEqual(['eth_getTransactionReceipt'])

        // Held for the redemption grace from then, it stops blocking a new payment after that.
        vi.setSystemTime(window + 5 * 60_000 + 2)
        const next = await method
          .createCredential(parameters(await challenge(), 'https://example.com'))
          .catch((error: Error) => error)
        expect(next).not.toBeInstanceOf(Errors.ZoneSettlementPendingError)
      } finally {
        vi.useRealTimers()
      }
      expect(calls.length).toBeGreaterThan(sent)
    })

    test('withdraws separately for a concurrent challenge with the same terms', async () => {
      const calls: string[] = []
      const method = tempo_client.charge({
        getClient: () => l1,
        zone: { client: zoneClient(1_424_310_003, calls) },
      })
      const [a, b] = [await challenge(), await challenge()]
      expect(a.id).not.toBe(b.id)
      const results = await Promise.allSettled([
        method.createCredential(parameters(a, 'https://example.com')),
        method.createCredential(parameters(b, 'https://example.com')),
      ])
      expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])
      expect(calls).toHaveLength(2)
    })

    test('fails closed for a challenge with another amount', async () => {
      const { calls, first, method, sent } = await outstanding('https://example.com')
      const error = await method
        .createCredential(parameters(await challenge({ amount: '2' }), 'https://example.com'))
        .catch((error: Error) => error)
      expect(error).toBeInstanceOf(Errors.ZoneSettlementPendingError)
      expect((error as Errors.ZoneSettlementPendingError).challengeId).toBe(first.id)
      expect(FundsMoved.isNotMoved(error)).toBe(true)
      expect(calls).toHaveLength(sent)
    })

    // Without a verified origin, as for MCP, a server can't be told from another naming its realm.
    test.each([
      ['after one from a verified origin', 'https://example.com'],
      ['after one from an unknown origin', undefined],
    ])('withdraws for a challenge with other terms from an unknown origin %s', async (_, first) => {
      const { calls, method, sent } = await outstanding(first)
      await method.createCredential(parameters(await challenge({ amount: '2' }))).catch(() => {})
      expect(calls.length).toBeGreaterThan(sent)
    })

    test.each([
      [
        'another recipient',
        { amount: '2', recipient: '0x3333333333333333333333333333333333333333' },
      ],
      ['another route', { amount: '2', scope: 'other-route' }],
    ])('withdraws for a challenge with other terms to %s', async (_, request) => {
      const { calls, method, sent } = await outstanding('https://example.com')
      await method
        .createCredential(parameters(await challenge(request), 'https://example.com'))
        .catch(() => {})
      expect(calls.length).toBeGreaterThan(sent)
    })

    test('withdraws for a challenge with other terms from another origin', async () => {
      const { calls, method, sent } = await outstanding('https://example.com')
      await method
        .createCredential(parameters(await challenge({ amount: '2' }), 'https://other.example'))
        .catch(() => {})
      expect(calls.length).toBeGreaterThan(sent)
    })
  })

  test('retries a withdrawal that reverted', async () => {
    const calls: string[] = []
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: failingZoneClient(calls, 'revert') },
    })
    const c = await challenge()
    await expect(method.createCredential({ challenge: c as never, context: {} })).rejects.toThrow(
      'reverted',
    )
    await expect(method.createCredential({ challenge: c as never, context: {} })).rejects.toThrow(
      'reverted',
    )
    expect(calls.filter((call) => call === 'eth_sendRawTransactionSync')).toHaveLength(2)
  })

  test('retries a withdrawal that failed before it was sent', async () => {
    const calls: string[] = []
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: failingZoneClient(calls, 'prepare') },
    })
    const c = await challenge()
    const first = await method
      .createCredential({ challenge: c as never, context: {} })
      .catch((error: Error) => error)
    expect(String(first)).not.toContain('outcome is unknown')
    const sent = calls.length
    await method.createCredential({ challenge: c as never, context: {} }).catch(() => {})
    expect(calls.length).toBeGreaterThan(sent)
    expect(calls).not.toContain('eth_sendRawTransactionSync')
  })

  test('pays on Tempo when the challenge leaves no time to send the withdrawal', async () => {
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zoneClient(1_424_310_003), settlementTimeoutMs: 60_000 },
    })
    // More than the settlement timeout, but not enough to also send the withdrawal.
    const expires = new Date(Date.now() + 65_000).toISOString()
    const error = await method
      .createCredential({ challenge: (await challenge({ expires })) as never, context: {} })
      .catch((error: Error) => error)
    expect(String(error)).not.toContain('zone used')
  })

  test('shares one withdrawal request between concurrent calls for a challenge', async () => {
    const calls: string[] = []
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zoneClient(1_424_310_003, calls) },
    })
    const c = await challenge()
    const results = await Promise.allSettled([
      // Different accounts make different signing operations, but both withdraw from the Zone account.
      method.createCredential({ challenge: c as never, context: { account: payer } as never }),
      method.createCredential({
        challenge: c as never,
        context: {
          account: privateKeyToAccount(
            '0x0000000000000000000000000000000000000000000000000000000000000002',
          ),
        } as never,
      }),
    ])
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected'])
    expect(calls).toHaveLength(1)
  })

  test.each([
    ['the Zone settles on another parent chain', 421_700_003, {}, {}],
    ['the challenge only accepts pull payments', 1_424_310_003, { supportedModes: ['pull'] }, {}],
    ['the client asks for pull mode', 1_424_310_003, {}, { mode: 'pull' }],
    [
      'the challenge has splits',
      1_424_310_003,
      { splits: [{ amount: '0.1', recipient: merchant }] },
      {},
    ],
  ] as const)('pays on Tempo when %s', async (_, zoneChainId, request, context) => {
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zoneClient(zoneChainId) },
    })
    const error = await method
      .createCredential({
        challenge: (await challenge(request)) as never,
        context: context as never,
      })
      .catch((error: Error) => error)
    expect(String(error)).not.toContain('zone used')
  })
})

describe('tempo.charge client zone withdrawal fee', () => {
  // The challenge charges 1 token (1_000_000 base units at 6 decimals); the Zone charges a fee of 5.
  const fee = 5n

  /** A Zone client that quotes `fee`, then fails to send the withdrawal. */
  function feeZoneClient(calls: string[]) {
    return createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
      transport: custom(
        {
          async request({ method }) {
            calls.push(method)
            if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
            if (method === 'eth_call') return `0x${fee.toString(16).padStart(64, '0')}`
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            if (method === 'eth_sendRawTransactionSync') throw new Error('send refused')
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
  }

  test.each([
    {
      name: 'atomic cap below amount plus fee',
      caps: { maxAtomicAmount: '1000004' },
      error: 'Tempo charge amount plus Zone withdrawal fee exceeds maxAtomicAmount.',
    },
    {
      name: 'display cap below amount plus fee',
      caps: { decimals: 6, maxAmount: '1.000004' },
      error: 'Tempo charge amount plus Zone withdrawal fee exceeds maxAmount.',
    },
  ])('rejects a withdrawal before sending it: $name', async ({ caps, error }) => {
    const calls: string[] = []
    const method = tempo_client.charge({
      currencies: [currency],
      getClient: () => l1,
      zone: { client: feeZoneClient(calls) },
      ...caps,
    })
    await expect(
      method.createCredential({ challenge: (await challenge()) as never, context: {} }),
    ).rejects.toThrow(error)
    expect(calls).not.toContain('eth_sendRawTransactionSync')
  })

  test.each([
    { name: 'atomic cap equal to amount plus fee', caps: { maxAtomicAmount: '1000005' } },
    { name: 'display cap equal to amount plus fee', caps: { decimals: 6, maxAmount: '1.000005' } },
  ])('withdraws when the amount plus fee fits: $name', async ({ caps }) => {
    const calls: string[] = []
    const method = tempo_client.charge({
      currencies: [currency],
      getClient: () => l1,
      zone: { client: feeZoneClient(calls) },
      ...caps,
    })
    await expect(
      method.createCredential({ challenge: (await challenge()) as never, context: {} }),
    ).rejects.toThrow()
    expect(calls).toContain('eth_sendRawTransactionSync')
  })

  test.each([
    {
      name: 'maxPayment Money limit below amount plus fee',
      options: () => ({
        maxPayment: { value: '1', currency: 'USD' },
        tokens: [
          {
            address: currency as `0x${string}`,
            chainId: tempoModerato.id,
            currency: 'USD',
            decimals: 6,
            name: 'Test USD',
            symbol: 'TUSD',
          },
        ],
      }),
      limit: 'maxPayment' as const,
    },
    {
      name: 'maxPayment AssetLimit below amount plus fee',
      options: () => ({
        maxPayment: [
          { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_000_004n },
        ],
      }),
      limit: 'maxPayment' as const,
    },
    {
      name: 'Budget Money cap below amount plus fee',
      options: () => ({
        authorize: Budget.create({ total: { value: '1', currency: 'USD' } }),
        tokens: [
          {
            address: currency as `0x${string}`,
            chainId: tempoModerato.id,
            currency: 'USD',
            decimals: 6,
            name: 'Test USD',
            symbol: 'TUSD',
          },
        ],
      }),
      limit: 'budget' as const,
    },
    {
      name: 'Budget AssetLimit cap below amount plus fee',
      options: () => ({
        authorize: Budget.create({
          total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_000_004n },
        }),
      }),
      limit: 'budget' as const,
    },
  ])(
    'rejects a Zone withdrawal before sending when global $name is exceeded',
    async ({ limit, options }) => {
      const calls: string[] = []
      const c = await challenge()
      const mppx = Mppx_client.create({
        ...options(),
        fetch: vi.fn(
          async () =>
            new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(c) },
              status: 402,
            }),
        ) as never,
        methods: [
          tempo_client.charge({
            getClient: () => l1,
            zone: { client: feeZoneClient(calls) },
          }),
        ],
        polyfill: false,
      })

      await expect(mppx.fetch('https://example.com/resource')).rejects.toMatchObject({
        limit,
        name: 'PaymentLimitExceededError',
        reason: 'amount',
      })
      expect(calls).not.toContain('eth_sendRawTransactionSync')
    },
  )

  test('charges the Zone withdrawal fee against Budget when the total fits', async () => {
    const minedReceipt = {
      blockHash: `0x${'11'.repeat(32)}`,
      blockNumber: '0x1',
      contractAddress: null,
      cumulativeGasUsed: '0x1',
      effectiveGasPrice: '0x1',
      from: payer.address,
      gasUsed: '0x1',
      logs: [],
      logsBloom: `0x${'00'.repeat(256)}`,
      status: '0x1',
      to: null,
      transactionHash: `0x${'22'.repeat(32)}`,
      transactionIndex: '0x0',
      type: '0x76',
    }
    const calls: string[] = []
    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_000_010n },
    })
    const c = await challenge()
    // Mines the withdrawal with fee = 5n; L1 fails settlement so withdrawal stays pending and committed.
    const zone = createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
      transport: custom(
        {
          async request({ method, params }) {
            calls.push(method)
            if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
            if (method === 'eth_call') {
              const blockTag = (params as [unknown, string | undefined])?.[1]
              if (blockTag === '0x0') return `0x${'00'.repeat(32)}`
              if (blockTag === '0x1') return `0x${'00'.repeat(31)}01`
              return `0x${fee.toString(16).padStart(64, '0')}`
            }
            if (method === 'eth_sendRawTransactionSync') return minedReceipt
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
    const l1NoLogs = createClient({
      chain: tempoModerato,
      transport: custom(
        {
          async request({ method }) {
            if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
            if (method === 'eth_blockNumber') return '0x10'
            if (method === 'eth_getLogs') return []
            throw new Error(`unexpected l1 call: ${method}`)
          },
        },
        { retryCount: 0 },
      ),
    })
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: vi.fn() as never,
      methods: [
        tempo_client.charge({
          getClient: () => l1NoLogs,
          zone: { client: zone, settlementTimeoutMs: 0 },
        }),
      ],
      polyfill: false,
    })
    const response = new Response(null, {
      headers: { 'WWW-Authenticate': Challenge.serialize(c) },
      status: 402,
    })

    await expect(mppx.createCredential(response)).rejects.toBeInstanceOf(
      Errors.ZoneSettlementPendingError,
    )
    expect(calls).toContain('eth_sendRawTransactionSync')
    expect(budget.spent().amount).toBe(1_000_005n)
    expect(budget.remaining().amount).toBe(5n)
  })

  test('rejects a Zone withdrawal when the fee increases after global limit checks', async () => {
    const calls: string[] = []
    let feeReads = 0
    const zone = createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
      transport: custom(
        {
          async request({ method }) {
            calls.push(method)
            if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
            if (method === 'eth_call') {
              feeReads++
              const currentFee = feeReads === 1 ? 5n : 20n
              return `0x${currentFee.toString(16).padStart(64, '0')}`
            }
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            if (method === 'eth_sendRawTransactionSync') throw new Error('send refused')
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_000_010n },
    })
    const c = await challenge()
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: vi.fn() as never,
      methods: [
        tempo_client.charge({
          getClient: () => l1,
          zone: { client: zone },
        }),
      ],
      polyfill: false,
    })
    const response = new Response(null, {
      headers: { 'WWW-Authenticate': Challenge.serialize(c) },
      status: 402,
    })

    await expect(mppx.createCredential(response)).rejects.toMatchObject({
      limit: 'budget',
      name: 'PaymentLimitExceededError',
      reason: 'amount',
    })
    expect(calls).not.toContain('eth_sendRawTransactionSync')
    expect(budget.spent().amount).toBe(0n)
    expect(budget.reserved().amount).toBe(0n)
  })

  test('includes the Zone withdrawal fee when configured mode pull is overridden with context mode push', async () => {
    const calls: string[] = []
    const c = await challenge()
    const response = () =>
      new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(c) },
        status: 402,
      })

    const tightBudget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_000_004n },
    })
    const tightMppx = Mppx_client.create({
      authorize: tightBudget,
      fetch: vi.fn() as never,
      methods: [
        tempo_client.charge({
          getClient: () => l1,
          mode: 'pull',
          zone: { client: feeZoneClient(calls) },
        }),
      ],
      polyfill: false,
    })

    await expect(tightMppx.createCredential(response(), { mode: 'push' })).rejects.toMatchObject({
      limit: 'budget',
      name: 'PaymentLimitExceededError',
      reason: 'amount',
    })
    expect(calls).not.toContain('eth_sendRawTransactionSync')
    expect(tightBudget.spent().amount).toBe(0n)
    expect(tightBudget.reserved().amount).toBe(0n)

    const minedReceipt = {
      blockHash: `0x${'11'.repeat(32)}`,
      blockNumber: '0x1',
      contractAddress: null,
      cumulativeGasUsed: '0x1',
      effectiveGasPrice: '0x1',
      from: payer.address,
      gasUsed: '0x1',
      logs: [],
      logsBloom: `0x${'00'.repeat(256)}`,
      status: '0x1',
      to: null,
      transactionHash: `0x${'22'.repeat(32)}`,
      transactionIndex: '0x0',
      type: '0x76',
    }
    const zoneCalls: string[] = []
    const zone = createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
      transport: custom(
        {
          async request({ method, params }) {
            zoneCalls.push(method)
            if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
            if (method === 'eth_call') {
              const blockTag = (params as [unknown, string | undefined])?.[1]
              if (blockTag === '0x0') return `0x${'00'.repeat(32)}`
              if (blockTag === '0x1') return `0x${'00'.repeat(31)}01`
              return `0x${fee.toString(16).padStart(64, '0')}`
            }
            if (method === 'eth_sendRawTransactionSync') return minedReceipt
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
    const l1NoLogs = createClient({
      chain: tempoModerato,
      transport: custom(
        {
          async request({ method }) {
            if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
            if (method === 'eth_blockNumber') return '0x10'
            if (method === 'eth_getLogs') return []
            throw new Error(`unexpected l1 call: ${method}`)
          },
        },
        { retryCount: 0 },
      ),
    })
    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_000_010n },
    })
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: vi.fn() as never,
      methods: [
        tempo_client.charge({
          getClient: () => l1NoLogs,
          mode: 'pull',
          zone: { client: zone, settlementTimeoutMs: 0 },
        }),
      ],
      polyfill: false,
    })

    await expect(mppx.createCredential(response(), { mode: 'push' })).rejects.toBeInstanceOf(
      Errors.ZoneSettlementPendingError,
    )
    expect(zoneCalls).toContain('eth_sendRawTransactionSync')
    expect(budget.spent().amount).toBe(1_000_005n)
    expect(budget.remaining().amount).toBe(5n)
  })

  test('omits the Zone withdrawal fee when configured mode push is overridden with context mode pull', async () => {
    const zoneCalls: string[] = []
    const c = await challenge()
    const l1Pull = createClient({
      chain: tempoModerato,
      transport: custom(
        {
          async request({ method }) {
            if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
            if (method === 'eth_getTransactionCount') return '0x0'
            if (method === 'eth_estimateGas') return '0x5208'
            if (method === 'eth_gasPrice' || method === 'eth_maxPriorityFeePerGas') return '0x1'
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_000_000n },
    })
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: vi.fn() as never,
      maxPayment: [{ network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_000_000n }],
      methods: [
        tempo_client.charge({
          account: payer,
          getClient: () => l1Pull,
          mode: 'push',
          zone: { client: feeZoneClient(zoneCalls) },
        }),
      ],
      polyfill: false,
    })
    const response = new Response(null, {
      headers: { 'WWW-Authenticate': Challenge.serialize(c) },
      status: 402,
    })

    const credential = await mppx.createCredential(response, { mode: 'pull' })
    expect(credential).toMatch(/^Payment /)
    expect(zoneCalls).toEqual([])
    expect(budget.spent().amount).toBe(1_000_000n)
    expect(budget.remaining().amount).toBe(0n)
  })

  test('reuses spending preparation when a challenge.received handler overrides context without increasing the fee', async () => {
    const c = await challenge()
    const l1Pull = createClient({
      chain: tempoModerato,
      transport: custom(
        {
          async request({ method }) {
            if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
            if (method === 'eth_getTransactionCount') return '0x0'
            if (method === 'eth_estimateGas') return '0x5208'
            if (method === 'eth_gasPrice' || method === 'eth_maxPriorityFeePerGas') return '0x1'
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })

    // Case 1: unrelated context field (account) keeps effective mode unchanged — no extra
    // authorize or funder calls.
    {
      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_010n },
      })
      const authorize = vi.fn((plan) => budget(plan))
      const fund = vi.fn(async () => {})
      const minedReceipt = {
        blockHash: `0x${'11'.repeat(32)}`,
        blockNumber: '0x1',
        contractAddress: null,
        cumulativeGasUsed: '0x1',
        effectiveGasPrice: '0x1',
        from: payer.address,
        gasUsed: '0x1',
        logs: [],
        logsBloom: `0x${'00'.repeat(256)}`,
        status: '0x1',
        to: null,
        transactionHash: `0x${'22'.repeat(32)}`,
        transactionIndex: '0x0',
        type: '0x76',
      }
      const zone = createClient({
        account: payer,
        chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
        transport: custom(
          {
            async request({ method, params }) {
              if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
              if (method === 'eth_call') {
                const blockTag = (params as [unknown, string | undefined])?.[1]
                if (blockTag === '0x0') return `0x${'00'.repeat(32)}`
                if (blockTag === '0x1') return `0x${'00'.repeat(31)}01`
                return `0x${fee.toString(16).padStart(64, '0')}`
              }
              if (method === 'eth_sendRawTransactionSync') return minedReceipt
              if (method === 'eth_getBlockByNumber')
                return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
              return '0x1'
            },
          },
          { retryCount: 0 },
        ),
      })
      const l1NoLogs = createClient({
        chain: tempoModerato,
        transport: custom(
          {
            async request({ method }) {
              if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
              if (method === 'eth_blockNumber') return '0x10'
              if (method === 'eth_getLogs') return []
              throw new Error(`unexpected l1 call: ${method}`)
            },
          },
          { retryCount: 0 },
        ),
      })
      const mppx = Mppx_client.create({
        authorize,
        fetch: vi.fn(
          async () =>
            new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(c) },
              status: 402,
            }),
        ) as never,
        funders: [{ fund }],
        methods: [
          tempo_client.charge({
            account: payer,
            getClient: () => l1NoLogs,
            zone: { client: zone, settlementTimeoutMs: 0 },
          }),
        ],
        polyfill: false,
      })
      mppx.on('challenge.received', async ({ createCredential }) => {
        await createCredential({ account: payer })
      })

      const prepared = await mppx.prepareRequest('https://example.com/resource', undefined, {
        requirePayment: true,
      })
      await expect(prepared.payment.createCredential()).rejects.toBeInstanceOf(
        Errors.ZoneSettlementPendingError,
      )
      expect(authorize).toHaveBeenCalledTimes(1)
      expect(fund).toHaveBeenCalledTimes(1)
      expect(budget.spent().amount).toBe(1_000_005n)
      expect(budget.reserved().amount).toBe(0n)
    }

    // Case 2: handler overrides mode to pull — reuses preparation without re-running authorize or
    // funders and releases the unused Zone withdrawal fee before committing.
    {
      const zoneCalls: string[] = []
      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
      })
      const authorize = vi.fn((plan) => budget(plan))
      const fund = vi.fn(async () => {})
      const mppx = Mppx_client.create({
        authorize,
        fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const auth =
            new Headers(init?.headers).get('Authorization') ??
            (input instanceof Request ? input.headers.get('Authorization') : null)
          if (auth) return new Response('ok', { status: 200 })
          return new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(c) },
            status: 402,
          })
        }) as never,
        funders: [{ fund }],
        methods: [
          tempo_client.charge({
            account: payer,
            getClient: () => l1Pull,
            zone: { client: feeZoneClient(zoneCalls) },
          }),
        ],
        polyfill: false,
      })
      mppx.on('challenge.received', async ({ createCredential }) => {
        await createCredential({ mode: 'pull' })
      })

      const prepared = await mppx.prepareRequest('https://example.com/resource', undefined, {
        requirePayment: true,
      })
      const response = await prepared.payment.pay()
      expect(response.status).toBe(200)
      expect(authorize).toHaveBeenCalledTimes(1)
      expect(fund).toHaveBeenCalledTimes(1)
      expect(budget.spent().amount).toBe(1_000_000n)
      expect(budget.remaining().amount).toBe(1_000_000n)
      expect(budget.reserved().amount).toBe(0n)
    }
  })

  test('refuses a pull retry while a Zone withdrawal for the same challenge is still settling', async () => {
    const minedReceipt = {
      blockHash: `0x${'11'.repeat(32)}`,
      blockNumber: '0x1',
      contractAddress: null,
      cumulativeGasUsed: '0x1',
      effectiveGasPrice: '0x1',
      from: payer.address,
      gasUsed: '0x1',
      logs: [],
      logsBloom: `0x${'00'.repeat(256)}`,
      status: '0x1',
      to: null,
      transactionHash: `0x${'33'.repeat(32)}`,
      transactionIndex: '0x0',
      type: '0x76',
    }
    const l1Calls: string[] = []
    const c = await challenge()
    const zone = createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
      transport: custom(
        {
          async request({ method, params }) {
            if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
            if (method === 'eth_call') {
              const blockTag = (params as [unknown, string | undefined])?.[1]
              if (blockTag === '0x0') return `0x${'00'.repeat(32)}`
              if (blockTag === '0x1') return `0x${'00'.repeat(31)}01`
              return `0x${fee.toString(16).padStart(64, '0')}`
            }
            if (method === 'eth_sendRawTransactionSync') return minedReceipt
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
    const l1Tracked = createClient({
      chain: tempoModerato,
      transport: custom(
        {
          async request({ method }) {
            l1Calls.push(method)
            if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
            if (method === 'eth_blockNumber') return '0x10'
            if (method === 'eth_getLogs') return []
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 3_000_000n },
    })
    const authorize = vi.fn((plan) => budget(plan))
    const fund = vi.fn(async () => {})
    const mppx = Mppx_client.create({
      authorize,
      fetch: vi.fn() as never,
      funders: [{ fund }],
      methods: [
        tempo_client.charge({
          account: payer,
          getClient: () => l1Tracked,
          zone: { client: zone, settlementTimeoutMs: 0 },
        }),
      ],
      polyfill: false,
    })
    const response = () =>
      new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(c) },
        status: 402,
      })

    await expect(mppx.createCredential(response())).rejects.toBeInstanceOf(
      Errors.ZoneSettlementPendingError,
    )
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(fund).toHaveBeenCalledTimes(1)
    expect(budget.spent().amount).toBe(1_000_005n)

    const l1CallsBeforePull = l1Calls.length
    await expect(mppx.createCredential(response(), { mode: 'pull' })).rejects.toBeInstanceOf(
      Errors.ZoneSettlementPendingError,
    )
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(fund).toHaveBeenCalledTimes(1)
    expect(l1Calls.slice(l1CallsBeforePull)).not.toContain('eth_getTransactionCount')
    expect(l1Calls.slice(l1CallsBeforePull)).not.toContain('eth_estimateGas')
    expect(budget.spent().amount).toBe(1_000_005n)
    expect(budget.reserved().amount).toBe(0n)
  })

  test('releases the quoted Zone withdrawal fee from Budget when signing falls back to L1', async () => {
    const start = Date.now()
    let now = start
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const zoneCalls: string[] = []
      // Expires just past the Zone settlement margin (0 + 15_000ms) so prepare quotes the fee,
      // then time advances inside the funder so createCredential falls back to an L1 transfer.
      const c1 = await challenge({
        expires: new Date(start + 16_000).toISOString(),
      })
      const c2 = await challenge({
        expires: new Date(start + 10_000).toISOString(),
      })
      const l1Pull = createClient({
        chain: tempoModerato,
        transport: custom(
          {
            async request({ method }) {
              if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
              if (method === 'eth_getTransactionCount') return '0x0'
              if (method === 'eth_estimateGas') return '0x5208'
              if (method === 'eth_gasPrice' || method === 'eth_maxPriorityFeePerGas') return '0x1'
              if (method === 'eth_getBlockByNumber')
                return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
              return '0x1'
            },
          },
          { retryCount: 0 },
        ),
      })
      // Fits two 1_000_000n L1 payments, but not 1_000_005n + 1_000_000n.
      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
      })
      let fundingCalls = 0
      const mppx = Mppx_client.create({
        authorize: budget,
        fetch: vi.fn() as never,
        funders: [
          {
            fund: async () => {
              fundingCalls++
              if (fundingCalls === 1) now = start + 2_000
            },
          },
        ],
        methods: [
          tempo_client.charge({
            account: payer,
            getClient: () => l1Pull,
            zone: { client: feeZoneClient(zoneCalls), settlementTimeoutMs: 0 },
          }),
        ],
        polyfill: false,
      })

      const cred1 = await mppx.createCredential(
        new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(c1) },
          status: 402,
        }),
      )
      expect(cred1).toMatch(/^Payment /)
      expect(zoneCalls).toContain('eth_call')
      expect(zoneCalls).not.toContain('eth_sendRawTransactionSync')
      expect(budget.spent().amount).toBe(1_000_000n)
      expect(budget.remaining().amount).toBe(1_000_000n)
      expect(budget.reserved().amount).toBe(0n)

      const cred2 = await mppx.createCredential(
        new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(c2) },
          status: 402,
        }),
      )
      expect(cred2).toMatch(/^Payment /)
      expect(budget.spent().amount).toBe(2_000_000n)
      expect(budget.remaining().amount).toBe(0n)
    } finally {
      nowSpy.mockRestore()
    }
  })

  test('does not double-count Budget when a same-terms Zone withdrawal becomes resumable during the fee quote', async () => {
    const minedReceipt = {
      blockHash: `0x${'11'.repeat(32)}`,
      blockNumber: '0x1',
      contractAddress: null,
      cumulativeGasUsed: '0x1',
      effectiveGasPrice: '0x1',
      from: payer.address,
      gasUsed: '0x1',
      logs: [],
      logsBloom: `0x${'00'.repeat(256)}`,
      status: '0x1',
      to: null,
      transactionHash: `0x${'44'.repeat(32)}`,
      transactionIndex: '0x0',
      type: '0x76',
    }
    const baseChallenge = await challenge()
    const challengeA = { ...baseChallenge, id: 'challenge-a' }
    const challengeB = { ...baseChallenge, id: 'challenge-b' }

    let releaseAWait!: () => void
    const aWaiting = new Promise<void>((resolve) => {
      releaseAWait = resolve
    })
    let aInLogs!: () => void
    const aReachedLogs = new Promise<void>((resolve) => {
      aInLogs = resolve
    })
    let releaseBFee!: () => void
    const bFeeGate = new Promise<void>((resolve) => {
      releaseBFee = resolve
    })
    let bInFee!: () => void
    const bReachedFee = new Promise<void>((resolve) => {
      bInFee = resolve
    })

    let feeCalls = 0
    let sendCalls = 0
    const zone = createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
      transport: custom(
        {
          async request({ method, params }) {
            if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
            if (method === 'eth_call') {
              const blockTag = (params as [unknown, string | undefined])?.[1]
              if (blockTag === '0x0') return `0x${'00'.repeat(32)}`
              if (blockTag === '0x1') return `0x${'00'.repeat(31)}01`
              feeCalls++
              // Call 1: A's SpendGate.prepare; Call 2: A's requestZoneWithdrawal; Call 3: B's SpendGate.prepare.
              if (feeCalls === 3) {
                bInFee()
                await bFeeGate
              }
              return `0x${fee.toString(16).padStart(64, '0')}`
            }
            if (method === 'eth_sendRawTransactionSync') {
              sendCalls++
              return minedReceipt
            }
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })

    let logCalls = 0
    const l1Controlled = createClient({
      chain: tempoModerato,
      transport: custom(
        {
          async request({ method }) {
            if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
            if (method === 'eth_blockNumber') return '0x10'
            if (method === 'eth_getLogs') {
              logCalls++
              if (logCalls === 1) {
                aInLogs()
                await aWaiting
              }
              return []
            }
            throw new Error(`unexpected l1 call: ${method}`)
          },
        },
        { retryCount: 0 },
      ),
    })

    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 3_000_000n },
    })
    const authorize = vi.fn((plan) => budget(plan))
    const fund = vi.fn(async () => {})
    const mppx = Mppx_client.create({
      authorize,
      fetch: vi.fn(async (input: RequestInfo | URL) => {
        const url = input instanceof Request ? input.url : String(input)
        const c = url.endsWith('/a') ? challengeA : challengeB
        return new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(c) },
          status: 402,
        })
      }) as never,
      funders: [{ fund }],
      methods: [
        tempo_client.charge({
          getClient: () => l1Controlled,
          zone: { client: zone, settlementTimeoutMs: 0 },
        }),
      ],
      polyfill: false,
    })

    const callA = mppx
      .fetch('https://example.com/a', { maxPaymentRetries: 0 } as never)
      .catch((error: unknown) => error)
    await aReachedLogs

    // Start B while A is actively waiting on settlement (waiters === 1), so B's initial resumes()
    // check is false and B pauses inside the withdrawal-fee RPC.
    const callB = mppx
      .fetch('https://example.com/b', { maxPaymentRetries: 0 } as never)
      .catch((error: unknown) => error)
    await bReachedFee

    // Let A time out so its withdrawal becomes resumable (waiters === 0) and commits to Budget.
    releaseAWait()
    const errorA = await callA
    expect(errorA).toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(budget.spent().amount).toBe(1_000_005n)

    // Resume B's fee RPC: B re-checks resumes() after the fee quote, skips authorize/funders, and
    // resumes A's withdrawal without counting a second debit.
    releaseBFee()
    const errorB = await callB
    expect(errorB).toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(sendCalls).toBe(1)
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(fund).toHaveBeenCalledTimes(1)
    expect(budget.spent().amount).toBe(1_000_005n)
    expect(budget.reserved().amount).toBe(0n)
  })

  test('commits reconciled Zone withdrawal fee once when settlement recovery aborts', async () => {
    const quotedFee = 50_000n
    const actualFee = 10_000n
    const controller = new AbortController()
    const minedReceipt = {
      blockHash: `0x${'11'.repeat(32)}`,
      blockNumber: '0x1',
      contractAddress: null,
      cumulativeGasUsed: '0x1',
      effectiveGasPrice: '0x1',
      from: payer.address,
      gasUsed: '0x1',
      logs: [],
      logsBloom: `0x${'00'.repeat(256)}`,
      status: '0x1',
      to: null,
      transactionHash: `0x${'55'.repeat(32)}`,
      transactionIndex: '0x0',
      type: '0x76',
    }
    let feeCalls = 0
    const zone = createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
      transport: custom(
        {
          async request({ method, params }) {
            if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
            if (method === 'eth_call') {
              const blockTag = (params as [unknown, string | undefined])?.[1]
              if (blockTag === '0x0') return `0x${'00'.repeat(32)}`
              if (blockTag === '0x1') return `0x${'00'.repeat(31)}01`
              feeCalls++
              const nextFee = feeCalls === 1 ? quotedFee : actualFee
              return `0x${nextFee.toString(16).padStart(64, '0')}`
            }
            if (method === 'eth_sendRawTransactionSync') return minedReceipt
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
    const l1Aborting = createClient({
      chain: tempoModerato,
      transport: custom(
        {
          async request({ method }) {
            if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
            if (method === 'eth_blockNumber') return '0x10'
            if (method === 'eth_getLogs') {
              controller.abort('canceled')
              return []
            }
            throw new Error(`unexpected l1 call: ${method}`)
          },
        },
        { retryCount: 0 },
      ),
    })

    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_500_000n },
    })
    let issued = 0
    const serverFetch = vi.fn(async () => {
      issued++
      const c = await challenge({ amount: issued === 1 ? '1' : '0.5' })
      return new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(c) },
        status: 402,
      })
    })
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: serverFetch as never,
      methods: [
        tempo_client.charge({
          getClient: () => l1Aborting,
          zone: { client: zone, settlementTimeoutMs: 0 },
        }),
      ],
      polyfill: false,
    })

    await expect(
      mppx.fetch('https://example.com/resource', { signal: controller.signal }),
    ).rejects.toBe('canceled')
    expect(budget.spent().amount).toBe(1_000_000n + actualFee)
    expect(budget.reserved().amount).toBe(0n)
    expect(budget.remaining().amount).toBe(490_000n)

    // Remaining budget is 490_000n, so a 500_000n challenge must be refused.
    await expect(mppx.fetch('https://example.com/resource')).rejects.toMatchObject({
      limit: 'budget',
      name: 'PaymentLimitExceededError',
      reason: 'amount',
    })
  })

  /** Builds mock Zone and L1 clients that can settle withdrawals and change live fees between calls. */
  function settledZoneHarness(
    options: {
      initialFee?: bigint
      l1TxHash?: `0x${string}`
      parentChainId?: number
      receiptFee?: bigint
      receiptLogAddress?: `0x${string}`
      redacted?: boolean
      settled?: boolean
      zoneChainId?: number
      zoneTxHash?: `0x${string}`
    } = {},
  ) {
    const parentChainId = options.parentChainId ?? tempoModerato.id
    const zoneChainId = options.zoneChainId ?? 1_424_310_003
    let currentFee = options.initialFee ?? fee
    let settleNext = options.settled ?? true
    let sendCount = 0
    const parentChain = defineChain({
      ...tempoModerato,
      id: parentChainId,
      name: `Tempo-${parentChainId}`,
    })
    const zoneClientMock = createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: zoneChainId, name: `Zone-${zoneChainId}` }),
      transport: custom(
        {
          async request({ method, params }) {
            if (method === 'eth_chainId') return `0x${zoneChainId.toString(16)}`
            if (method === 'eth_call') {
              const blockTag = (params as [unknown, string | undefined])?.[1]
              if (blockTag === '0x0') return `0x${'00'.repeat(32)}`
              if (blockTag === '0x1') return `0x${'00'.repeat(31)}01`
              return `0x${currentFee.toString(16).padStart(64, '0')}`
            }
            if (method === 'eth_sendRawTransactionSync') {
              sendCount++
              const hash =
                options.zoneTxHash ??
                (`0x${sendCount.toString(16).padStart(64, 'a')}` as `0x${string}`)
              const logs: unknown[] = []
              if (!options.redacted) {
                const serialized = (params as [TxEnvelopeTempo.Serialized])[0]
                const tx = TxEnvelopeTempo.deserialize(serialized)
                const outboxCall = tx.calls.find(
                  (call) => call.to?.toLowerCase() === Addresses.zoneOutbox.toLowerCase(),
                )
                if (outboxCall?.data) {
                  const decoded = decodeFunctionData({
                    abi: Abis.zoneOutbox,
                    data: outboxCall.data,
                  })
                  if (decoded.functionName === 'requestWithdrawal') {
                    const [token, to, amount, memo, gasLimit, , data, revealTo] = decoded.args
                    logs.push({
                      address: options.receiptLogAddress ?? Addresses.zoneOutbox,
                      blockHash: `0x${'11'.repeat(32)}`,
                      blockNumber: '0x1',
                      data: encodeAbiParameters(
                        [
                          { type: 'address' },
                          { type: 'address' },
                          { type: 'uint128' },
                          { type: 'uint128' },
                          { type: 'bytes32' },
                          { type: 'uint64' },
                          { type: 'uint64' },
                          { type: 'bytes' },
                          { type: 'bytes' },
                        ],
                        [
                          token,
                          to,
                          amount,
                          options.receiptFee ?? currentFee,
                          memo,
                          gasLimit,
                          1n,
                          data,
                          revealTo,
                        ],
                      ),
                      logIndex: '0x0',
                      removed: false,
                      topics: encodeEventTopics({
                        abi: Abis.zoneOutbox,
                        args: { sender: payer.address, withdrawalIndex: BigInt(sendCount) },
                        eventName: 'WithdrawalRequested',
                      }),
                      transactionHash: hash,
                      transactionIndex: '0x0',
                    })
                  }
                }
              }
              return {
                blockHash: `0x${'11'.repeat(32)}`,
                blockNumber: '0x1',
                contractAddress: null,
                cumulativeGasUsed: '0x1',
                effectiveGasPrice: '0x1',
                from: payer.address,
                gasUsed: '0x1',
                logs,
                logsBloom: `0x${'00'.repeat(256)}`,
                status: '0x1',
                to: null,
                transactionHash: hash,
                transactionIndex: '0x0',
                type: '0x76',
              }
            }
            if (method === 'eth_getBlockByNumber')
              return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
    const l1ClientMock = createClient({
      chain: parentChain,
      transport: custom(
        {
          async request({ method, params }) {
            if (method === 'eth_chainId') return `0x${parentChainId.toString(16)}`
            if (method === 'eth_blockNumber') return '0x10'
            if (method === 'eth_getLogs') {
              if (!settleNext) return []
              const filter = (
                params as [{ address: `0x${string}`; topics: (string | string[])[] }]
              )[0]
              const eventTopic = Array.isArray(filter.topics[0])
                ? filter.topics[0][0]
                : filter.topics[0]
              const toTopic = Array.isArray(filter.topics[1])
                ? filter.topics[1][0]
                : filter.topics[1]
              const senderTagTopic = Array.isArray(filter.topics[2])
                ? filter.topics[2][0]
                : filter.topics[2]
              return [
                {
                  address: filter.address,
                  blockHash: `0x${'22'.repeat(32)}`,
                  blockNumber: '0x10',
                  data: encodeAbiParameters(
                    [{ type: 'address' }, { type: 'uint128' }, { type: 'bool' }],
                    [currency, 1_000_000n, true],
                  ),
                  logIndex: '0x0',
                  removed: false,
                  topics: [eventTopic, toTopic, senderTagTopic],
                  transactionHash: options.l1TxHash ?? (`0x${'aa'.repeat(32)}` as `0x${string}`),
                  transactionIndex: '0x0',
                },
              ]
            }
            throw new Error(`unexpected l1 call: ${method}`)
          },
        },
        { retryCount: 0 },
      ),
    })
    return {
      l1: l1ClientMock,
      setFee(next: bigint) {
        currentFee = next
      },
      setSettled(next: boolean) {
        settleNext = next
      },
      zone: zoneClientMock,
    }
  }

  test('uses the recorded Zone withdrawal fee when a handler returns a replacement Zone credential for another offer even after live fees drift', async () => {
    const selectedOffer = await challenge({ amount: '0.5' })
    const otherOffer = await challenge({ amount: '1' })
    const twoOfferResponse = () =>
      new Response(null, {
        headers: {
          'WWW-Authenticate': `${Challenge.serialize(selectedOffer)}, ${Challenge.serialize(otherOffer)}`,
        },
        status: 402,
      })

    // Settle a withdrawal for otherOffer at fee = 20n, then lower the live fee to 5n.
    const tightHarness = settledZoneHarness({ initialFee: 20n })
    const tightMethod = tempo_client.charge({
      account: payer,
      getClient: () => tightHarness.l1,
      zone: { client: tightHarness.zone, settlementTimeoutMs: 0 },
    })
    const tightReplacement = await tightMethod.createCredential({
      challenge: otherOffer as never,
      context: {},
    })
    tightHarness.setFee(5n)

    // maxPayment below otherOffer amount + recorded paid fee (1_000_020n) rejects, even though live fee is now 5n.
    const tightFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).has('Authorization') ? new Response('OK') : twoOfferResponse(),
    )
    const tightMppx = Mppx_client.create({
      fetch: tightFetch as never,
      maxPayment: [{ network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_000_019n }],
      methods: [tightMethod],
      onChallenge: async () => tightReplacement,
      polyfill: false,
    })
    await expect(tightMppx.fetch('https://example.com/resource')).rejects.toMatchObject({
      limit: 'maxPayment',
      name: 'PaymentLimitExceededError',
      reason: 'amount',
    })

    // Budget debits otherOffer principal + recorded paid fee (1_000_020n), not the drifted live quote (5n).
    const budgetHarness = settledZoneHarness({ initialFee: 20n })
    const budgetMethod = tempo_client.charge({
      account: payer,
      getClient: () => budgetHarness.l1,
      zone: { client: budgetHarness.zone, settlementTimeoutMs: 0 },
    })
    const budgetReplacement = await budgetMethod.createCredential({
      challenge: otherOffer as never,
      context: {},
    })
    budgetHarness.setFee(5n)

    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
    })
    const okFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).has('Authorization') ? new Response('OK') : twoOfferResponse(),
    )
    const budgetMppx = Mppx_client.create({
      authorize: budget,
      fetch: okFetch as never,
      methods: [budgetMethod],
      onChallenge: async () => budgetReplacement,
      polyfill: false,
    })
    const response = await budgetMppx.fetch('https://example.com/resource')
    expect(response.status).toBe(200)
    expect(budget.spent().amount).toBe(1_000_020n)
    expect(budget.remaining().amount).toBe(999_980n)
    expect(budget.reserved().amount).toBe(0n)
  })

  test('fails closed when a handler returns an external or unconfigured replacement Zone credential', async () => {
    const c = await challenge()
    const externalZone3 = Credential.serialize({
      challenge: c,
      payload: {
        hash: `0x${'aa'.repeat(32)}`,
        senderTag: `0x${'bb'.repeat(32)}`,
        type: 'zone',
        zoneId: 3,
      },
    })
    const externalZone99 = Credential.serialize({
      challenge: c,
      payload: {
        hash: `0x${'cc'.repeat(32)}`,
        senderTag: `0x${'dd'.repeat(32)}`,
        type: 'zone',
        zoneId: 99,
      },
    })
    const challengeResponse = () =>
      new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(c) },
        status: 402,
      })

    for (const [label, method, replacement] of [
      [
        'external credential for configured Zone',
        tempo_client.charge({
          account: payer,
          getClient: () => l1,
          zone: { client: feeZoneClient([]) },
        }),
        externalZone3,
      ],
      [
        'credential for unconfigured Zone',
        tempo_client.charge({
          account: payer,
          getClient: () => l1,
          zone: { client: feeZoneClient([]) },
        }),
        externalZone99,
      ],
      [
        'credential on plain tempo.charge without Zone',
        tempo_client.charge({
          account: payer,
          getClient: () => l1,
        }),
        externalZone3,
      ],
    ] as const) {
      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
      })
      const mppx = Mppx_client.create({
        authorize: budget,
        fetch: vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
          new Headers(init?.headers).has('Authorization')
            ? new Response('OK')
            : challengeResponse(),
        ) as never,
        methods: [method],
        onChallenge: async () => replacement,
        polyfill: false,
      })
      await expect(mppx.fetch('https://example.com/resource'), label).rejects.toThrow(
        'Cannot check spending limits: the Zone withdrawal fee paid by a replacement credential cannot be verified.',
      )
      expect(budget.spent().amount, label).toBe(0n)
      expect(budget.reserved().amount, label).toBe(0n)
    }
  })

  test('isolates recorded Zone withdrawal fees by parent chain when multiple methods share a zoneId', async () => {
    const mainnetId = 4_217
    const mainnetHarness = settledZoneHarness({
      initialFee: 100n,
      l1TxHash: `0x${'12'.repeat(32)}`,
      parentChainId: mainnetId,
      zoneChainId: 421_700_003,
    })
    const moderatoHarness = settledZoneHarness({
      initialFee: 20n,
      l1TxHash: `0x${'34'.repeat(32)}`,
      parentChainId: tempoModerato.id,
      zoneChainId: 1_424_310_003,
    })
    const mainnetMethod = tempo_client.charge({
      account: payer,
      getClient: () => mainnetHarness.l1,
      zone: { client: mainnetHarness.zone, settlementTimeoutMs: 0 },
    })
    const moderatoMethod = tempo_client.charge({
      account: payer,
      getClient: () => moderatoHarness.l1,
      zone: { client: moderatoHarness.zone, settlementTimeoutMs: 0 },
    })

    const moderatoChallenge = await challenge()
    const moderatoReplacement = await moderatoMethod.createCredential({
      challenge: moderatoChallenge as never,
      context: {},
    })
    moderatoHarness.setFee(5n)

    // Moderato challenge resolves moderatoMethod even though mainnetMethod is first in methods.
    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
    })
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Headers(init?.headers).has('Authorization')
          ? new Response('OK')
          : new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(moderatoChallenge) },
              status: 402,
            }),
      ) as never,
      methods: [mainnetMethod, moderatoMethod],
      onChallenge: async () => moderatoReplacement,
      polyfill: false,
    })
    const response = await mppx.fetch('https://example.com/resource')
    expect(response.status).toBe(200)
    expect(budget.spent().amount).toBe(1_000_020n)

    // Reusing the Moderato credential on a Mainnet challenge with the same zoneId fails closed.
    const mainnetServer = Mppx.create({
      realm: 'api.example.com',
      secretKey: 'test-secret-key-test-secret-key-32',
      methods: [
        tempo.charge({
          store: Store.memory(),
          account: merchant,
          currencies: [currency],
          getClient: () => mainnetHarness.l1,
          zones: [3],
        }),
      ],
    })
    const mainnetRes = await mainnetServer.charge({ amount: '1', decimals: 6 })(
      new Request('https://example.com'),
    )
    if (mainnetRes.status !== 402) throw new Error('Expected mainnet challenge')
    const mainnetChallenge = Challenge.fromResponse(mainnetRes.challenge)
    const crossChainReplacement = Credential.serialize({
      challenge: mainnetChallenge,
      payload: Credential.deserialize(moderatoReplacement).payload,
    })
    const mainnetBudget = Budget.create({
      total: { network: `eip155:${mainnetId}`, asset: currency, amount: 2_000_000n },
    })
    const mainnetMppx = Mppx_client.create({
      authorize: mainnetBudget,
      fetch: vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Headers(init?.headers).has('Authorization')
          ? new Response('OK')
          : new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(mainnetChallenge) },
              status: 402,
            }),
      ) as never,
      methods: [mainnetMethod, moderatoMethod],
      onChallenge: async () => crossChainReplacement,
      polyfill: false,
    })
    await expect(mainnetMppx.fetch('https://example.com/resource')).rejects.toThrow(
      'Cannot check spending limits: the Zone withdrawal fee paid by a replacement credential cannot be verified.',
    )
    expect(mainnetBudget.spent().amount).toBe(0n)
    expect(mainnetBudget.reserved().amount).toBe(0n)
  })

  test('includes the recorded Zone withdrawal fee for a replacement Zone credential after a used or resumed reservation', async () => {
    const c = await challenge()
    const otherOffer = await challenge({ amount: '0.5' })

    // Case 1: used reservation — createCredential commits the first withdrawal (pending, fee 5n),
    // then the handler catches and returns a previously settled replacement Zone credential (paid fee 20n).
    {
      const harness = settledZoneHarness({ initialFee: 20n })
      const method = tempo_client.charge({
        getClient: () => harness.l1,
        zone: { client: harness.zone, settlementTimeoutMs: 0 },
      })
      const settledOther = await method.createCredential({
        challenge: otherOffer as never,
        context: {},
      })
      const replacement = Credential.serialize({
        challenge: c,
        payload: Credential.deserialize(settledOther).payload,
      })
      harness.setFee(5n)
      harness.setSettled(false)

      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 3_000_000n },
      })
      const mppx = Mppx_client.create({
        authorize: budget,
        fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
          (input instanceof Request ? input.headers : new Headers(init?.headers)).has(
            'Authorization',
          )
            ? new Response('OK')
            : new Response(null, {
                headers: { 'WWW-Authenticate': Challenge.serialize(c) },
                status: 402,
              }),
        ) as never,
        methods: [method],
        async onChallenge(_challenge, { createCredential }) {
          try {
            await createCredential()
          } catch {
            // Return a replacement Zone credential after the own reservation was already used.
          }
          return replacement
        },
        polyfill: false,
      })
      const response = await mppx.fetch('https://example.com/resource')
      expect(response.status).toBe(200)
      expect(budget.spent().amount).toBe(2_000_025n)
      expect(budget.reserved().amount).toBe(0n)
    }

    // Case 2: resumed reservation — pending withdrawal exists so prepare skips reserving, then
    // the handler returns a previously settled replacement Zone credential without calling createCredential.
    {
      const harness = settledZoneHarness({ initialFee: 20n })
      const method = tempo_client.charge({
        getClient: () => harness.l1,
        zone: { client: harness.zone, settlementTimeoutMs: 0 },
      })
      const settledOther = await method.createCredential({
        challenge: otherOffer as never,
        context: {},
      })
      const replacement = Credential.serialize({
        challenge: c,
        payload: Credential.deserialize(settledOther).payload,
      })
      harness.setFee(5n)
      harness.setSettled(false)

      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_024n },
      })
      const mppx = Mppx_client.create({
        authorize: budget,
        fetch: vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
          new Headers(init?.headers).has('Authorization')
            ? new Response('OK')
            : new Response(null, {
                headers: { 'WWW-Authenticate': Challenge.serialize(c) },
                status: 402,
              }),
        ) as never,
        methods: [method],
        onChallenge: async () => replacement,
        polyfill: false,
      })
      // First attempt starts the Zone withdrawal and debits 1_000_005n, leaving 1_000_019n.
      await expect(
        mppx.createCredential(
          new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(c) },
            status: 402,
          }),
        ),
      ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
      expect(budget.spent().amount).toBe(1_000_005n)
      expect(budget.remaining().amount).toBe(1_000_019n)

      // Second attempt resumes the pending withdrawal, then onChallenge returns the settled replacement
      // credential requiring 1_000_020n (> 1_000_019n remaining): must be rejected by Budget.
      await expect(mppx.fetch('https://example.com/resource')).rejects.toMatchObject({
        limit: 'budget',
        name: 'PaymentLimitExceededError',
        reason: 'amount',
      })
      expect(budget.spent().amount).toBe(1_000_005n)
      expect(budget.reserved().amount).toBe(0n)
    }
  })

  test('keeps the reserved Zone withdrawal fee when a failed pull override falls back to a replacement Zone credential', async () => {
    const c = await challenge()
    const harness = settledZoneHarness({ initialFee: 5n })
    const method = tempo_client.charge({
      getClient: () => harness.l1,
      zone: { client: harness.zone, settlementTimeoutMs: 0 },
    })
    const replacement = await method.createCredential({
      challenge: c as never,
      context: {},
    })

    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
    })
    const authorize = vi.fn((plan) => budget(plan))
    const fund = vi.fn(async () => {})
    const mppx = Mppx_client.create({
      authorize,
      fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        (input instanceof Request ? input.headers : new Headers(init?.headers)).has('Authorization')
          ? new Response('OK')
          : new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(c) },
              status: 402,
            }),
      ) as never,
      funders: [{ fund }],
      methods: [method],
      async onChallenge(_challenge, { createCredential }) {
        await expect(createCredential({ mode: 'pull' })).rejects.toThrow('No `account` provided')
        return replacement
      },
      polyfill: false,
    })

    const response = await mppx.fetch('https://example.com/resource')
    expect(response.status).toBe(200)
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(fund).toHaveBeenCalledTimes(1)
    expect(budget.spent().amount).toBe(1_000_005n)
    expect(budget.remaining().amount).toBe(999_995n)
    expect(budget.reserved().amount).toBe(0n)
  })

  test('reuses spending preparation and refuses re-funding when a challenge.received handler overrides mode from pull to push', async () => {
    const minedReceipt = {
      blockHash: `0x${'11'.repeat(32)}`,
      blockNumber: '0x1',
      contractAddress: null,
      cumulativeGasUsed: '0x1',
      effectiveGasPrice: '0x1',
      from: payer.address,
      gasUsed: '0x1',
      logs: [],
      logsBloom: `0x${'00'.repeat(256)}`,
      status: '0x1',
      to: null,
      transactionHash: `0x${'77'.repeat(32)}`,
      transactionIndex: '0x0',
      type: '0x76',
    }
    const c = await challenge()
    const makeZone = () =>
      createClient({
        account: payer,
        chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
        transport: custom(
          {
            async request({ method, params }) {
              if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
              if (method === 'eth_call') {
                const blockTag = (params as [unknown, string | undefined])?.[1]
                if (blockTag === '0x0') return `0x${'00'.repeat(32)}`
                if (blockTag === '0x1') return `0x${'00'.repeat(31)}01`
                return `0x${fee.toString(16).padStart(64, '0')}`
              }
              if (method === 'eth_sendRawTransactionSync') return minedReceipt
              if (method === 'eth_getBlockByNumber')
                return { baseFeePerGas: '0x1', number: '0x1', timestamp: '0x1' }
              return '0x1'
            },
          },
          { retryCount: 0 },
        ),
      })
    const l1Settled = createClient({
      chain: tempoModerato,
      transport: custom(
        {
          async request({ method }) {
            if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
            if (method === 'eth_blockNumber') return '0x10'
            if (method === 'eth_getLogs') return []
            throw new Error(`unexpected l1 call: ${method}`)
          },
        },
        { retryCount: 0 },
      ),
    })

    // Case 1: enough budget and no funders — authorize runs once and reservation upgrades in place.
    {
      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
      })
      const authorize = vi.fn((plan) => budget(plan))
      const mppx = Mppx_client.create({
        authorize,
        fetch: vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
          new Headers(init?.headers).has('Authorization')
            ? new Response('OK')
            : new Response(null, {
                headers: { 'WWW-Authenticate': Challenge.serialize(c) },
                status: 402,
              }),
        ) as never,
        methods: [
          tempo_client.charge({
            account: payer,
            getClient: () => l1Settled,
            mode: 'pull',
            zone: { client: makeZone(), settlementTimeoutMs: 0 },
          }),
        ],
        polyfill: false,
      })
      mppx.on('challenge.received', async ({ createCredential }) => {
        await createCredential({ mode: 'push' })
      })

      const prepared = await mppx.prepareRequest('https://example.com/resource', undefined, {
        requirePayment: true,
      })
      await expect(prepared.payment.pay()).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
      expect(authorize).toHaveBeenCalledTimes(1)
      expect(budget.spent().amount).toBe(1_000_005n)
      expect(budget.reserved().amount).toBe(0n)
    }

    // Case 2: budget fits principal but not principal + fee — rejects before sending and releases.
    {
      const calls: string[] = []
      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 1_000_004n },
      })
      const authorize = vi.fn((plan) => budget(plan))
      const mppx = Mppx_client.create({
        authorize,
        fetch: vi.fn(
          async () =>
            new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(c) },
              status: 402,
            }),
        ) as never,
        methods: [
          tempo_client.charge({
            account: payer,
            getClient: () => l1Settled,
            mode: 'pull',
            zone: { client: feeZoneClient(calls) },
          }),
        ],
        polyfill: false,
      })
      mppx.on('challenge.received', async ({ createCredential }) => {
        await createCredential({ mode: 'push' })
      })

      const prepared = await mppx.prepareRequest('https://example.com/resource', undefined, {
        requirePayment: true,
      })
      await expect(prepared.payment.pay()).rejects.toMatchObject({
        limit: 'budget',
        name: 'PaymentLimitExceededError',
        reason: 'amount',
      })
      expect(authorize).toHaveBeenCalledTimes(1)
      expect(calls).not.toContain('eth_sendRawTransactionSync')
      expect(budget.spent().amount).toBe(0n)
      expect(budget.reserved().amount).toBe(0n)
    }

    // Case 3: when method preparation already ran funders for the lower fee — fails closed before
    // sending without calling funders again.
    {
      const calls: string[] = []
      const budget = Budget.create({
        total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
      })
      const authorize = vi.fn((plan) => budget(plan))
      const fundedAmounts: bigint[] = []
      const fund = vi.fn(async (requirement: { amount: bigint }) => {
        fundedAmounts.push(requirement.amount)
      })
      const methodWithPrep = MethodChallenge.register(
        tempo_client.charge({
          account: payer,
          getClient: () => l1Settled,
          mode: 'pull',
          zone: { client: feeZoneClient(calls) },
        }),
        async () => {},
      )
      const mppx = Mppx_client.create({
        authorize,
        fetch: vi.fn(
          async () =>
            new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(c) },
              status: 402,
            }),
        ) as never,
        funders: [{ fund }],
        methods: [methodWithPrep],
        polyfill: false,
      })
      mppx.on('challenge.received', async ({ createCredential }) => {
        await createCredential({ mode: 'push' })
      })

      const prepared = await mppx.prepareRequest('https://example.com/resource', undefined, {
        requirePayment: true,
      })
      await expect(prepared.payment.pay()).rejects.toThrow(
        'Cannot check spending limits: payment fee increased after funders ran.',
      )
      expect(authorize).toHaveBeenCalledTimes(1)
      expect(fundedAmounts).toEqual([1_000_000n])
      expect(calls).not.toContain('eth_sendRawTransactionSync')
      expect(budget.spent().amount).toBe(0n)
      expect(budget.reserved().amount).toBe(0n)
    }
  })

  test('ignores a WithdrawalRequested log from a non-outbox address when reconciling the Zone fee', async () => {
    const c = await challenge()
    const harness = settledZoneHarness({
      initialFee: 5n,
      receiptFee: 0n,
      receiptLogAddress: '0x9999999999999999999999999999999999999999',
    })
    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
    })
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: vi.fn() as never,
      methods: [
        tempo_client.charge({
          account: payer,
          getClient: () => harness.l1,
          zone: { client: harness.zone },
        }),
      ],
      polyfill: false,
    })

    await mppx.createCredential(
      new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(c) },
        status: 402,
      }),
    )
    expect(budget.spent().amount).toBe(1_000_005n)
    expect(budget.reserved().amount).toBe(0n)
  })

  test('keeps conservative Budget debit on redacted receipts and refuses reusing them as replacement credentials', async () => {
    const c = await challenge()
    const harness = settledZoneHarness({ initialFee: 5n, redacted: true })
    const chargeMethod = tempo_client.charge({
      account: payer,
      getClient: () => harness.l1,
      zone: { client: harness.zone },
    })
    const producerBudget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
    })
    const producer = Mppx_client.create({
      authorize: producerBudget,
      fetch: vi.fn() as never,
      methods: [chargeMethod],
      polyfill: false,
    })
    const redactedCredential = await producer.createCredential(
      new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(c) },
        status: 402,
      }),
    )
    expect(producerBudget.spent().amount).toBe(1_000_005n)
    expect(producerBudget.reserved().amount).toBe(0n)

    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
    })
    const consumer = Mppx_client.create({
      authorize: budget,
      fetch: vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
        new Headers(init?.headers).has('Authorization')
          ? new Response('OK')
          : new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(c) },
              status: 402,
            }),
      ) as never,
      methods: [chargeMethod],
      onChallenge: async () => redactedCredential,
      polyfill: false,
    })

    await expect(consumer.fetch('https://example.com/resource')).rejects.toThrow(
      'cannot be verified',
    )
    expect(budget.spent().amount).toBe(0n)
    expect(budget.reserved().amount).toBe(0n)
  })

  test('upgrades Budget for a higher verified replacement Zone fee without running funders again', async () => {
    const c = await challenge()
    const harness = settledZoneHarness({ initialFee: 20n })
    const chargeMethod = tempo_client.charge({
      getClient: () => harness.l1,
      zone: { client: harness.zone, settlementTimeoutMs: 0 },
    })
    const replacementCredential = await chargeMethod.createCredential({
      challenge: c as never,
      context: {},
    })

    harness.setFee(5n)
    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
    })
    const fundedAmounts: bigint[] = []
    const fund = vi.fn(async (requirement: { amount: bigint }) => {
      fundedAmounts.push(requirement.amount)
    })
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        (input instanceof Request ? input.headers : new Headers(init?.headers)).has('Authorization')
          ? new Response('OK')
          : new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(c) },
              status: 402,
            }),
      ) as never,
      funders: [{ fund }],
      methods: [chargeMethod],
      async onChallenge(_challenge, { createCredential }) {
        await expect(createCredential({ mode: 'pull' })).rejects.toThrow('No `account` provided')
        return replacementCredential
      },
      polyfill: false,
    })

    const response = await mppx.fetch('https://example.com/resource')
    expect(response.status).toBe(200)
    expect(fundedAmounts).toEqual([1_000_000n])
    expect(budget.spent().amount).toBe(1_000_020n)
    expect(budget.reserved().amount).toBe(0n)
  })

  test('releases the Budget reservation of a pull call refused by an in-flight Zone withdrawal that fails before sending', async () => {
    const c = await challenge()
    const otherPayer = privateKeyToAccount(
      '0x0000000000000000000000000000000000000000000000000000000000000002',
    )
    let feeCalls = 0
    let sendCalls = 0
    let pushInWithdrawal!: () => void
    const pushReady = new Promise<void>((resolve) => {
      pushInWithdrawal = resolve
    })
    let releasePush!: () => void
    const pushGate = new Promise<void>((resolve) => {
      releasePush = resolve
    })
    const zone = createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
      transport: custom(
        {
          async request({ method }) {
            if (method === 'eth_chainId') return `0x${(1_424_310_003).toString(16)}`
            if (method === 'eth_call') {
              feeCalls++
              // Call 1: SpendGate.prepare; Call 2: requestZoneWithdrawal before sending.
              if (feeCalls === 2) {
                pushInWithdrawal()
                await pushGate
                throw new Error('zone rpc failed before signing')
              }
              return `0x${fee.toString(16).padStart(64, '0')}`
            }
            if (method === 'eth_sendRawTransactionSync') {
              sendCalls++
              throw new Error('unexpected send')
            }
            return '0x1'
          },
        },
        { retryCount: 0 },
      ),
    })
    let pullPaused!: () => void
    const pullInFunder = new Promise<void>((resolve) => {
      pullPaused = resolve
    })
    let releasePull!: () => void
    const pullGate = new Promise<void>((resolve) => {
      releasePull = resolve
    })
    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 3_000_000n },
    })
    let fundCalls = 0
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: vi.fn() as never,
      funders: [
        {
          fund: async () => {
            fundCalls++
            if (fundCalls === 1) {
              pullPaused()
              await pullGate
            }
          },
        },
      ],
      methods: [
        tempo_client.charge({
          account: payer,
          getClient: () => l1,
          zone: { client: zone },
        }),
      ],
      polyfill: false,
    })
    const response = () =>
      new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(c) },
        status: 402,
      })

    // 1. Pull call reserves 1_000_000n in Budget and pauses in funder (nothing pending yet).
    const pullCall = mppx
      .createCredential(response(), { account: otherPayer, mode: 'pull' })
      .catch((error: unknown) => error)
    await pullInFunder
    expect(budget.reserved().amount).toBe(1_000_000n)

    // 2. Push call reserves 1_000_005n, inserts pending entry, and pauses before sending.
    const pushCall = mppx.createCredential(response()).catch((error: unknown) => error)
    await pushReady
    expect(budget.reserved().amount).toBe(2_000_005n)

    // 3. Pull call resumes, detects the pending entry, and is refused without sending:
    // its 1_000_000n reservation must be released, not committed.
    releasePull()
    const pullError = await pullCall
    expect(pullError).toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(FundsMoved.isNotMoved(pullError)).toBe(true)
    expect(budget.spent().amount).toBe(0n)
    expect(budget.reserved().amount).toBe(1_000_005n)

    // 4. Push call fails before sending: its 1_000_005n reservation is released too.
    releasePush()
    const pushError = await pushCall
    expect(pushError).toBeInstanceOf(Error)
    expect(sendCalls).toBe(0)
    expect(budget.spent().amount).toBe(0n)
    expect(budget.reserved().amount).toBe(0n)
    expect(budget.remaining().amount).toBe(3_000_000n)
  })

  test('releases a replacement Zone fee reauthorization if the request is canceled during authorize', async () => {
    const c = await challenge()
    const otherOffer = await challenge({ id: 'other-offer-id' })
    const harness = settledZoneHarness({ initialFee: 20n })
    const method = tempo_client.charge({
      getClient: () => harness.l1,
      zone: { client: harness.zone, settlementTimeoutMs: 0 },
    })
    const settledOther = await method.createCredential({
      challenge: otherOffer as never,
      context: {},
    })
    const replacement = Credential.serialize({
      challenge: c,
      payload: Credential.deserialize(settledOther).payload,
    })
    harness.setFee(5n)

    const controller = new AbortController()
    const abortReason = new DOMException('canceled during reauthorization', 'AbortError')
    const authorizations: Array<{ amount: bigint; committed: boolean; released: boolean }> = []
    const authorize = async (plan: { requirement: { amount: bigint } }) => {
      const entry = {
        amount: plan.requirement.amount,
        committed: false,
        released: false,
      }
      authorizations.push(entry)
      if (authorizations.length === 2) controller.abort(abortReason)
      return {
        commit() {
          entry.committed = true
        },
        release() {
          entry.released = true
        },
      }
    }

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).has('Authorization')
        ? new Response('OK')
        : new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(c) },
            status: 402,
          }),
    )
    const mppx = Mppx_client.create({
      authorize,
      fetch: fetchMock as never,
      methods: [method],
      async onChallenge(_challenge, { createCredential }) {
        await expect(createCredential({ mode: 'pull' })).rejects.toThrow('No `account` provided')
        return replacement
      },
      polyfill: false,
    })

    await expect(
      mppx.fetch('https://example.com/resource', { signal: controller.signal }),
    ).rejects.toBe(abortReason)

    expect(authorizations).toEqual([
      { amount: 1_000_000n, committed: false, released: true },
      { amount: 1_000_020n, committed: false, released: true },
    ])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('skips replacement Zone fee reauthorization if releasing the prior authorization cancels the request', async () => {
    const c = await challenge()
    const otherOffer = await challenge({ id: 'other-offer-id' })
    const harness = settledZoneHarness({ initialFee: 20n })
    const method = tempo_client.charge({
      getClient: () => harness.l1,
      zone: { client: harness.zone, settlementTimeoutMs: 0 },
    })
    const settledOther = await method.createCredential({
      challenge: otherOffer as never,
      context: {},
    })
    const replacement = Credential.serialize({
      challenge: c,
      payload: Credential.deserialize(settledOther).payload,
    })
    harness.setFee(5n)

    const controller = new AbortController()
    const abortReason = new DOMException('canceled during release', 'AbortError')
    const authorizations: Array<{ amount: bigint; committed: boolean; released: boolean }> = []
    const authorize = async (plan: { requirement: { amount: bigint } }) => {
      const entry = {
        amount: plan.requirement.amount,
        committed: false,
        released: false,
      }
      authorizations.push(entry)
      return {
        commit() {
          entry.committed = true
        },
        release() {
          entry.released = true
          controller.abort(abortReason)
        },
      }
    }

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).has('Authorization')
        ? new Response('OK')
        : new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(c) },
            status: 402,
          }),
    )
    const mppx = Mppx_client.create({
      authorize,
      fetch: fetchMock as never,
      methods: [method],
      async onChallenge(_challenge, { createCredential }) {
        await expect(createCredential({ mode: 'pull' })).rejects.toThrow('No `account` provided')
        return replacement
      },
      polyfill: false,
    })

    await expect(
      mppx.fetch('https://example.com/resource', { signal: controller.signal }),
    ).rejects.toBe(abortReason)

    expect(authorizations).toEqual([{ amount: 1_000_000n, committed: false, released: true }])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  test('accepts a settled replacement Zone credential when the live fee exceeds maxPayment', async () => {
    const c = await challenge()
    const otherOffer = await challenge({ id: 'other-offer-id' })
    const harness = settledZoneHarness({ initialFee: 5n })
    const method = tempo_client.charge({
      getClient: () => harness.l1,
      zone: { client: harness.zone, settlementTimeoutMs: 0 },
    })
    const settledOther = await method.createCredential({
      challenge: otherOffer as never,
      context: {},
    })
    const replacement = Credential.serialize({
      challenge: c,
      payload: Credential.deserialize(settledOther).payload,
    })
    // Live fee rises above maxPayment after the replacement credential already settled at 5n.
    harness.setFee(20n)

    const budget = Budget.create({
      total: { network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n },
    })
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      (input instanceof Request ? input.headers : new Headers(init?.headers)).has('Authorization')
        ? new Response('OK')
        : new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(c) },
            status: 402,
          }),
    )
    const mppx = Mppx_client.create({
      authorize: budget,
      fetch: fetchMock as never,
      maxPayment: [
        {
          amount: 1_000_010n,
          asset: currency,
          network: `eip155:${tempoModerato.id}`,
        },
      ],
      methods: [method],
      onChallenge: async () => replacement,
      polyfill: false,
    })

    const response = await mppx.fetch('https://example.com/resource')
    expect(response.status).toBe(200)
    expect(budget.spent().amount).toBe(1_000_005n)
    expect(budget.reserved().amount).toBe(0n)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('tempo.charge client zone selection of a sponsored offer', () => {
  async function sponsoredPushOnly() {
    const c = await challenge()
    return {
      ...c,
      request: {
        ...c.request,
        methodDetails: {
          ...(c.request.methodDetails as Record<string, unknown>),
          feePayer: true,
          supportedModes: ['push'],
        },
      },
    }
  }

  test('keeps a push-only sponsored offer it pays from its Zone', async () => {
    const offer = await sponsoredPushOnly()
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zoneClient(1_424_310_003) },
    })
    expect(method.canHandleChallenge!({ challenge: offer } as never)).toBe(true)
  })

  test('skips a push-only sponsored offer it cannot pay from its Zone', async () => {
    const offer = await sponsoredPushOnly()
    const otherZone = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zoneClient(1_424_310_004) },
    })
    expect(otherZone.canHandleChallenge!({ challenge: offer } as never)).toBe(false)
    const noZone = tempo_client.charge({ getClient: () => l1 })
    expect(noZone.canHandleChallenge!({ challenge: offer } as never)).toBe(false)
  })
})

describe('tempo.charge client Zone RPC errors', () => {
  // A Zone RPC URL may hold an API key in its path or query. Nothing listens on port 1.
  const zoneRpcUrl = 'http://user:basic-key@127.0.0.1:1/path-key?apikey=query-key'

  function httpZoneClient() {
    return createClient({
      account: payer,
      chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
      transport: http(zoneRpcUrl, { retryCount: 0 }),
    })
  }

  /** The text an error and its causes show: messages, stacks, details and URLs. */
  function errorText(error: unknown) {
    const text: unknown[] = []
    for (let e = error; e instanceof Error; e = (e as { cause?: unknown }).cause) {
      const { details, metaMessages, shortMessage, url } = e as unknown as Record<string, unknown>
      text.push(e.message, e.stack, details, metaMessages, shortMessage, url, String(e))
    }
    return JSON.stringify(text)
  }

  function expectNoRpcUrl(error: unknown) {
    const text = errorText(error)
    for (const secret of ['basic-key', 'path-key', 'query-key']) expect(text).not.toContain(secret)
    // viem's error types and causes are kept.
    expect(error).toBeInstanceOf(BaseError)
    const cause = (error as BaseError).walk((e) => e instanceof HttpRequestError)
    expect(cause).toBeInstanceOf(HttpRequestError)
    expect((cause as HttpRequestError).url).toBe('the Zone RPC')
  }

  test('leaves the Zone RPC URL out of a failed Zone payment', async () => {
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: httpZoneClient() },
    })
    const error = await method
      .createCredential({ challenge: (await challenge()) as never, context: {} })
      .catch((error: unknown) => error)
    expect(error).toBeInstanceOf(ContractFunctionExecutionError)
    expect((error as Error).message).toContain('URL: the Zone RPC')
    expectNoRpcUrl(error)
  })

  test('leaves the Zone RPC URL out of a failed Zone withdrawal fee quote', async () => {
    const c = await challenge()
    const mppx = Mppx_client.create({
      fetch: vi.fn(
        async () =>
          new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(c) },
            status: 402,
          }),
      ) as never,
      maxPayment: [{ network: `eip155:${tempoModerato.id}`, asset: currency, amount: 2_000_000n }],
      methods: [tempo_client.charge({ getClient: () => l1, zone: { client: httpZoneClient() } })],
      polyfill: false,
    })
    const error = await mppx.fetch('https://example.com/resource').catch((error: unknown) => error)
    expectNoRpcUrl(error)
  })
})
