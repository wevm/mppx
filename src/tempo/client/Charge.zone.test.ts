import { Challenge } from 'mppx'
import { Budget, Mppx as Mppx_client, tempo as tempo_client } from 'mppx/client'
import { Mppx, tempo } from 'mppx/server'
import { createClient, custom, defineChain } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { tempoModerato } from 'viem/chains'
import { describe, expect, test, vi } from 'vp/test'

import * as FundsMoved from '../../client/internal/FundsMoved.js'
import * as MethodResponse from '../../client/internal/MethodResponse.js'
import * as Errors from '../../Errors.js'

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

async function challenge(request: Record<string, unknown> = {}, zones: number[] | true = [3]) {
  const server = Mppx.create({
    realm: 'api.example.com',
    secretKey: 'test-secret-key-test-secret-key-32',
    methods: [
      tempo.charge({ account: merchant, currency, getClient: () => l1, testnet: true, zones }),
    ],
  })
  const result = await server.charge({ amount: '1', decimals: 6, ...request })(
    new Request('https://example.com'),
  )
  if (result.status !== 402) throw new Error('Expected challenge')
  return Challenge.fromResponse(result.challenge)
}

describe('tempo.charge client zone selection', () => {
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
    async function outstanding(origin?: string) {
      const calls: string[] = []
      const method = tempo_client.charge({
        getClient: () => l1,
        zone: { client: failingZoneClient(calls, 'send') },
      })
      const first = await challenge()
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
      const { calls, first, method, sent } = await outstanding('https://example.com')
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

    test('withdraws again after the first challenge can no longer be redeemed', async () => {
      const { calls, first, method, sent } = await outstanding('https://example.com')
      vi.useFakeTimers({
        now: new Date(first.expires!).getTime() + 5 * 60_000 + 1,
        toFake: ['Date'],
      })
      try {
        const error = await method
          .createCredential(parameters(await challenge(), 'https://example.com'))
          .catch((error: Error) => error)
        expect(error).not.toBeInstanceOf(Errors.ZoneSettlementPendingError)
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

    test('withdraws for a challenge with other terms', async () => {
      const { calls, method, sent } = await outstanding('https://example.com')
      await method
        .createCredential(parameters(await challenge({ amount: '2' }), 'https://example.com'))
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
