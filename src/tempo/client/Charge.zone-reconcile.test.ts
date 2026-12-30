import { Challenge, Errors } from 'mppx'
import { tempo as tempo_client } from 'mppx/client'
import { Mppx, tempo } from 'mppx/server'
import { createClient, custom, defineChain } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { tempoModerato } from 'viem/chains'
import { afterEach, describe, expect, test } from 'vp/test'

import * as FundsMoved from '../../client/internal/FundsMoved.js'
import * as MethodResponse from '../../client/internal/MethodResponse.js'
import * as PendingSettlement from '../../client/internal/PendingSettlement.js'
import * as Store from '../../Store.js'

const mocks = vi.hoisted(() => ({
  /** What a search for a settlement finds: nothing yet, a settlement, or a bounced payout. */
  outcome: 'none' as 'none' | 'settled' | 'bounced',
  /** Whether a send's response is lost, and what the Zone later reports for its receipt. */
  lost: false,
  receipt: undefined as 'success' | 'reverted' | 'requested' | undefined,
  /** The calls of the last prepared transaction. */
  calls: [] as { data: `0x${string}`; to: `0x${string}` }[],
  searches: [] as { search: object; senderTags: string[]; timeoutMs: number }[],
  sent: [] as string[],
}))

vi.mock('viem/actions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('viem/actions')>()),
  prepareTransactionRequest: vi.fn(async (_: unknown, { calls }: { calls: never[] }) => {
    mocks.calls = calls
    return {}
  }),
  sendRawTransactionSync: vi.fn(async () => {
    const transactionHash = `0x${(mocks.sent.length + 1).toString(16).padStart(64, '0')}`
    mocks.sent.push(transactionHash)
    if (mocks.lost) throw new Error('connection reset')
    return { blockNumber: 1n, logs: [], status: 'success', transactionHash }
  }),
  waitForTransactionReceipt: vi.fn(async () => {
    throw new Error('timed out')
  }),
  getTransactionReceipt: vi.fn(async (_: unknown, { hash }: { hash: string }) => {
    if (!mocks.receipt) throw new Error('not found')
    if (mocks.receipt !== 'requested')
      return { blockNumber: 1n, logs: [], status: mocks.receipt, transactionHash: hash }
    // The outbox's event for the withdrawal the transaction requested.
    const { Abis, Addresses } = await import('viem/tempo')
    const { decodeFunctionData, encodeAbiParameters, encodeEventTopics } = await import('viem')
    const call = mocks.calls.find(
      (call) => call.to.toLowerCase() === Addresses.zoneOutbox.toLowerCase(),
    )!
    const { args } = decodeFunctionData({ abi: Abis.zoneOutbox, data: call.data }) as unknown as {
      args: readonly [string, string, bigint, string, bigint, string, string, string]
    }
    const [token, to, amount, memo, gasLimit, , data, revealTo] = args
    const log = {
      address: Addresses.zoneOutbox,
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
        [token, to, amount, 0n, memo, gasLimit, 7n, data, revealTo] as never,
      ),
      topics: encodeEventTopics({
        abi: Abis.zoneOutbox,
        args: { sender: payer.address, withdrawalIndex: 1n },
        eventName: 'WithdrawalRequested',
      }),
      transactionHash: hash,
    }
    return { blockNumber: 1n, logs: [log], status: 'success', transactionHash: hash }
  }),
  signTransaction: vi.fn(async () => `0x76${'00'.repeat(32)}${mocks.sent.length}`),
}))

vi.mock('viem/tempo', async (importOriginal) => {
  const original = await importOriginal<typeof import('viem/tempo')>()
  return {
    ...original,
    Actions: {
      ...original.Actions,
      zone: { ...original.Actions.zone, getWithdrawalFee: vi.fn(async () => 0n) },
    },
  }
})

vi.mock('../internal/zone.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../internal/zone.js')>()),
  senderTagCandidates: vi.fn(
    async (_: unknown, { transactionHash }: { transactionHash: string }) => [transactionHash],
  ),
  waitForSettledWithdrawal: vi.fn(
    async (
      _: unknown,
      {
        search,
        senderTags,
        timeoutMs,
      }: { search: object; senderTags: string[]; timeoutMs: number },
    ) => {
      mocks.searches.push({ search, senderTags, timeoutMs })
      if (mocks.outcome === 'none')
        throw new Error(`Zone withdrawal ${senderTags.join(' or ')} did not settle`)
      return { bounced: mocks.outcome === 'bounced', hash: senderTags[0], senderTag: senderTags[0] }
    },
  ),
}))

const merchant = '0x2222222222222222222222222222222222222222'
const currency = '0x20c0000000000000000000000000000000000001'
const origin = 'https://example.com'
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

const zone = createClient({
  account: payer,
  chain: defineChain({ ...tempoModerato, id: 1_424_310_003, name: 'Zone' }),
  transport: custom({
    async request({ method }) {
      throw new Error(`zone: ${method}`)
    },
  }),
})

/** A challenge from a server that accepts Zone credentials for a while after they expire, or not. */
async function challenge(request: Record<string, unknown> = {}, grace = true) {
  const server = Mppx.create({
    realm: 'api.example.com',
    secretKey: 'test-secret-key-test-secret-key-32',
    methods: [
      tempo.charge({
        store: Store.memory(),
        account: merchant,
        credentialGraceMs: grace ? 5 * 60_000 : 0,
        currencies: [currency],
        getClient: () => l1,
        testnet: true,
        zones: [3],
      }),
    ],
  })
  const result = await server.charge({ amount: '1', decimals: 6, ...request })(new Request(origin))
  if (result.status !== 402) throw new Error('Expected challenge')
  return Challenge.fromResponse(result.challenge)
}

function parameters(c: Challenge.Challenge, from: string | undefined = origin) {
  const parameters = { challenge: c as never, context: {} }
  if (from) MethodResponse.attachOrigin(parameters, from)
  return parameters
}

/** Sends a withdrawal for a first challenge that has not settled when the client stops waiting. */
async function unsettled(from: string = origin, grace = true) {
  vi.useFakeTimers({ toFake: ['Date'] })
  const method = tempo_client.charge({
    getClient: () => l1,
    zone: { client: zone, settlementTimeoutMs: 1_000 },
  })
  const first = await challenge({}, grace)
  const error = await method
    .createCredential(parameters(first, from))
    .catch((error: Error) => error)
  expect(error).toBeInstanceOf(Errors.ZoneSettlementPendingError)
  expect(mocks.sent).toHaveLength(1)
  return { first, method, window: new Date(first.expires!).getTime() + 5 * 60_000 }
}

afterEach(() => {
  mocks.lost = false
  mocks.receipt = undefined
  mocks.outcome = 'none'
  mocks.searches.length = 0
  mocks.calls = []
  mocks.sent.length = 0
  vi.useRealTimers()
})

describe.each([
  ['the same terms', {}],
  ['other terms', { amount: '2' }],
])(
  'tempo.charge client: a new challenge with %s after an earlier withdrawal can no longer be redeemed',
  (_, request) => {
    const sameTerms = Object.keys(request).length === 0

    test('reports the earlier withdrawal once when it settled, then pays', async () => {
      const { first, method, window } = await unsettled()
      vi.setSystemTime(window + 1)
      mocks.outcome = 'settled'
      const error = await method
        .createCredential(parameters(await challenge(request)))
        .catch((error: Error) => error)
      expect(error).toBeInstanceOf(Errors.ZoneSettlementPendingError)
      const report = error as Errors.ZoneSettlementPendingError
      expect(report.settled).toBe(true)
      expect(report.challengeId).toBe(first.id)
      expect(report.senderTag).toBe(mocks.sent[0])
      expect(report.message).toContain('settled on Tempo after that challenge could no longer')
      expect(FundsMoved.isNotMoved(error)).toBe(true)
      expect(mocks.sent).toHaveLength(1)

      // Reported once: a new challenge after that is a new payment.
      await method.createCredential(parameters(await challenge(request))).catch(() => {})
      expect(mocks.sent).toHaveLength(2)
    })

    test.runIf(sameTerms)('reports no sender tag to an unknown origin', async () => {
      const { first, method, window } = await unsettled()
      vi.setSystemTime(window + 1)
      mocks.outcome = 'settled'
      const error = await method
        .createCredential(parameters(await challenge(request), ''))
        .catch((error: Error) => error)
      expect((error as Errors.ZoneSettlementPendingError).settled).toBe(true)
      expect((error as Errors.ZoneSettlementPendingError).challengeId).toBe(first.id)
      expect((error as Errors.ZoneSettlementPendingError).senderTags).toEqual([])
      expect(mocks.sent).toHaveLength(1)
    })

    test.runIf(sameTerms)(
      'names no sender tag to an unknown origin while the earlier withdrawal is unsettled',
      async () => {
        const { first, method, window } = await unsettled()
        vi.setSystemTime(window + 1)
        const error = await method
          .createCredential(parameters(await challenge(request), ''))
          .then(() => new Error('paid'))
          .catch((error: Error) => error)
        expect(error).toBeInstanceOf(Errors.ZoneSettlementPendingError)
        expect((error as Errors.ZoneSettlementPendingError).settled).toBe(false)
        expect((error as Errors.ZoneSettlementPendingError).challengeId).toBe(first.id)
        expect((error as Errors.ZoneSettlementPendingError).senderTags).toEqual([])
        expect(error.cause).toBeUndefined()
        expect(error.message).not.toContain(mocks.sent[0])

        // Its own origin sees why.
        const own = await method
          .createCredential(parameters(await challenge(request)))
          .then(() => new Error('paid'))
          .catch((error: Error) => error)
        expect(String((own.cause as Error).message)).toContain(mocks.sent[0])
        expect(mocks.sent).toHaveLength(1)
      },
    )

    test('pays when the earlier withdrawal bounced', async () => {
      const { method, window } = await unsettled()
      vi.setSystemTime(window + 1)
      mocks.outcome = 'bounced'
      await method.createCredential(parameters(await challenge(request))).catch(() => {})
      expect(mocks.sent).toHaveLength(2)
    })

    test('fails closed while the earlier withdrawal has not settled, searching on from the first search', async () => {
      const { first, method, window } = await unsettled()
      vi.setSystemTime(window + 1)
      for (let i = 0; i < 2; i++) {
        const error = await method
          .createCredential(parameters(await challenge(request)))
          .catch((error: Error) => error)
        expect(error).toBeInstanceOf(Errors.ZoneSettlementPendingError)
        expect((error as Errors.ZoneSettlementPendingError).settled).toBe(false)
        expect((error as Errors.ZoneSettlementPendingError).challengeId).toBe(first.id)
      }
      expect(mocks.sent).toHaveLength(1)
      // Every search for the withdrawal resumes the one its payment started, and looks once.
      expect(mocks.searches).toHaveLength(3)
      expect(new Set(mocks.searches.map(({ search }) => search)).size).toBe(1)
      expect(mocks.searches.slice(1).map(({ timeoutMs }) => timeoutMs)).toEqual([0, 0])
    })

    test('shares one search between concurrent challenges and reports a settlement once', async () => {
      const { method, window } = await unsettled()
      vi.setSystemTime(window + 1)
      mocks.outcome = 'settled'
      const results = await Promise.allSettled([
        method.createCredential(parameters(await challenge(request))),
        method.createCredential(parameters(await challenge(request))),
      ])
      const reports = results.filter(
        (result) =>
          result.status === 'rejected' &&
          (result.reason as Errors.ZoneSettlementPendingError).settled,
      )
      expect(reports).toHaveLength(1)
      // The settlement search for the earlier withdrawal ran once, then the other paid afresh.
      expect(mocks.searches.filter(({ timeoutMs }) => timeoutMs === 0)).toHaveLength(1)
      expect(mocks.sent).toHaveLength(2)
    })
  },
)

describe('tempo.charge client: other terms after an earlier withdrawal can no longer be redeemed', () => {
  // Without a verified origin, as for MCP, a server can't be told from another naming its realm.
  test.each([
    ['after one from a verified origin', origin],
    ['after one from an unknown origin', ''],
  ])('pay from an unknown origin %s, while the earlier one is unresolved', async (_, from) => {
    const { method } = await unsettled(from)
    await method.createCredential(parameters(await challenge({ amount: '2' }), '')).catch(() => {})
    expect(mocks.sent).toHaveLength(2)
  })

  test('pay again after the redemption grace, while its own terms keep failing closed', async () => {
    const { method, window } = await unsettled()
    vi.setSystemTime(window + 1)
    await expect(
      method.createCredential(parameters(await challenge({ amount: '2' }))),
    ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(mocks.sent).toHaveLength(1)

    vi.setSystemTime(window + 5 * 60_000 + 2)
    await expect(method.createCredential(parameters(await challenge()))).rejects.toBeInstanceOf(
      Errors.ZoneSettlementPendingError,
    )
    expect(mocks.sent).toHaveLength(1)
    await method.createCredential(parameters(await challenge({ amount: '2' }))).catch(() => {})
    expect(mocks.sent).toHaveLength(2)
  })
})

describe('tempo.charge client: other terms once an earlier challenge expires on a server that grants no grace', () => {
  test('look up its withdrawal at once, and pay when it bounced', async () => {
    const { first, method } = await unsettled(origin, false)
    vi.setSystemTime(new Date(first.expires!).getTime() + 1)
    mocks.outcome = 'bounced'
    await method
      .createCredential(parameters(await challenge({ amount: '2' }, false)))
      .catch(() => {})
    expect(mocks.sent).toHaveLength(2)
  })
})

describe('tempo.charge client: after a late retry finds its withdrawal bounced', () => {
  test('pays new challenges with the same or other terms', async () => {
    const { first, method } = await unsettled()
    vi.setSystemTime(new Date(first.expires!).getTime() + 1)
    mocks.outcome = 'bounced'
    await method.createCredential(parameters(first))
    expect(mocks.sent).toHaveLength(1)

    await method.createCredential(parameters(await challenge({ amount: '2' })))
    expect(mocks.sent).toHaveLength(2)
    await method.createCredential(parameters(await challenge()))
    expect(mocks.sent).toHaveLength(3)
  })
})

describe('tempo.charge client: other terms while an earlier withdrawal is unresolved, from another request URL', () => {
  /** Credential parameters for a challenge from `path` on the origin. */
  function from(c: Challenge.Challenge, path: string) {
    const result = parameters(c)
    MethodResponse.attachResource(result, MethodResponse.resourceOf(new URL(path, origin)))
    return result
  }

  test('fail closed on the same path, and pay on another path', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zone, settlementTimeoutMs: 1_000 },
    })
    await expect(method.createCredential(from(await challenge(), '/a'))).rejects.toBeInstanceOf(
      Errors.ZoneSettlementPendingError,
    )
    expect(mocks.sent).toHaveLength(1)

    await expect(
      method.createCredential(from(await challenge({ amount: '2' }), '/a')),
    ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(mocks.sent).toHaveLength(1)

    await method.createCredential(from(await challenge({ amount: '2' }), '/b')).catch(() => {})
    expect(mocks.sent).toHaveLength(2)
  })

  test('pay for another query of the same path', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zone, settlementTimeoutMs: 1_000 },
    })
    await expect(
      method.createCredential(from(await challenge(), '/buy?order=a')),
    ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(mocks.sent).toHaveLength(1)

    await expect(
      method.createCredential(from(await challenge({ amount: '2' }), '/buy?order=a')),
    ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(mocks.sent).toHaveLength(1)

    await method
      .createCredential(from(await challenge({ amount: '2' }), '/buy?order=b'))
      .catch(() => {})
    expect(mocks.sent).toHaveLength(2)
  })

  test('pay for another item of a route the server names', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zone, settlementTimeoutMs: 1_000 },
    })
    const routed = (request: Record<string, unknown> = {}) =>
      challenge({ scope: 'GET /items/:id', ...request })
    await expect(method.createCredential(from(await routed(), '/items/1'))).rejects.toBeInstanceOf(
      Errors.ZoneSettlementPendingError,
    )
    expect(mocks.sent).toHaveLength(1)

    await expect(
      method.createCredential(from(await routed({ amount: '2' }), '/items/1')),
    ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(mocks.sent).toHaveLength(1)

    await method.createCredential(from(await routed({ amount: '2' }), '/items/2')).catch(() => {})
    expect(mocks.sent).toHaveLength(2)
  })
})

describe('tempo.charge client: a new challenge after a withdrawal whose send outcome was unknown', () => {
  /** Sends a withdrawal whose response is lost, and moves past its redemption window. */
  async function lost() {
    vi.useFakeTimers({ toFake: ['Date'] })
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zone, settlementTimeoutMs: 1_000 },
    })
    mocks.lost = true
    const first = await challenge()
    await expect(method.createCredential(parameters(first))).rejects.toThrow('outcome is unknown')
    mocks.lost = false
    expect(mocks.sent).toHaveLength(1)
    vi.setSystemTime(new Date(first.expires!).getTime() + 5 * 60_000 + 1)
    return { first, method }
  }

  test('reads its receipt again, and reports it once when it settled', async () => {
    const { first, method } = await lost()
    mocks.receipt = 'success'
    mocks.outcome = 'settled'
    const error = await method
      .createCredential(parameters(await challenge()))
      .then(() => new Error('paid'))
      .catch((error: Error) => error)
    expect((error as Errors.ZoneSettlementPendingError).settled).toBe(true)
    expect((error as Errors.ZoneSettlementPendingError).challengeId).toBe(first.id)
    expect(mocks.sent).toHaveLength(1)
  })

  test('reads its sender tag from the outbox event of its receipt', async () => {
    const { first, method } = await lost()
    mocks.receipt = 'requested'
    mocks.outcome = 'settled'
    const { senderTag, senderTagCandidates } = await import('../internal/zone.js')
    const { getTransactionReceipt } = await import('viem/actions')
    vi.mocked(senderTagCandidates).mockClear()
    const error = await method
      .createCredential(parameters(await challenge()))
      .then(() => new Error('paid'))
      .catch((error: Error) => error)
    expect((error as Errors.ZoneSettlementPendingError).settled).toBe(true)
    expect((error as Errors.ZoneSettlementPendingError).challengeId).toBe(first.id)
    expect(senderTagCandidates).not.toHaveBeenCalled()
    expect(mocks.searches.at(-1)!.senderTags).toEqual([
      senderTag({
        fallbackNonce: 7n,
        sender: payer.address,
        transactionHash: vi.mocked(getTransactionReceipt).mock.calls.at(-1)![1].hash,
      }),
    ])
    expect(mocks.sent).toHaveLength(1)
  })

  test('pays when its receipt shows it reverted', async () => {
    const { method } = await lost()
    mocks.receipt = 'reverted'
    await method.createCredential(parameters(await challenge())).catch(() => {})
    expect(mocks.sent).toHaveLength(2)
  })

  test('fails closed while its receipt is not found', async () => {
    const { first, method } = await lost()
    const error = await method
      .createCredential(parameters(await challenge()))
      .then(() => new Error('paid'))
      .catch((error: Error) => error)
    expect(error).toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect((error as Errors.ZoneSettlementPendingError).challengeId).toBe(first.id)
    expect(mocks.sent).toHaveLength(1)
  })
})

describe('tempo.charge client: other terms while an earlier withdrawal is unresolved, on a route that binds the request body', () => {
  const digest = (fill: string) => `sha-256=:${btoa(fill.repeat(32))}:`

  test('fail closed for the same body, and pay for another body', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zone, settlementTimeoutMs: 1_000 },
    })
    const withBody = async (body: string, request: Record<string, unknown> = {}) => ({
      ...(await challenge(request)),
      digest: digest(body),
    })
    await expect(method.createCredential(parameters(await withBody('a')))).rejects.toBeInstanceOf(
      Errors.ZoneSettlementPendingError,
    )
    expect(mocks.sent).toHaveLength(1)

    await expect(
      method.createCredential(parameters(await withBody('a', { amount: '2' }))),
    ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(mocks.sent).toHaveLength(1)

    await method.createCredential(parameters(await withBody('b', { amount: '2' }))).catch(() => {})
    expect(mocks.sent).toHaveLength(2)
  })
})

describe('tempo.charge client: other terms while an earlier withdrawal is unresolved, for another order', () => {
  test('fail closed for the same order, and pay for another order', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zone, settlementTimeoutMs: 1_000 },
    })
    await expect(
      method.createCredential(parameters(await challenge({ externalId: 'order-1' }))),
    ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(mocks.sent).toHaveLength(1)

    await expect(
      method.createCredential(parameters(await challenge({ amount: '2', externalId: 'order-1' }))),
    ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(mocks.sent).toHaveLength(1)

    await method
      .createCredential(parameters(await challenge({ amount: '2', externalId: 'order-2' })))
      .catch(() => {})
    expect(mocks.sent).toHaveLength(2)
  })
})

describe('tempo.charge client: other terms while an earlier withdrawal is unresolved, for another order in its metadata', () => {
  test('fail closed for the same metadata, and pay for other metadata', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zone, settlementTimeoutMs: 1_000 },
    })
    await expect(
      method.createCredential(parameters(await challenge({ meta: { order: 'a' } }))),
    ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(mocks.sent).toHaveLength(1)

    await expect(
      method.createCredential(parameters(await challenge({ amount: '2', meta: { order: 'a' } }))),
    ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(mocks.sent).toHaveLength(1)

    await method
      .createCredential(parameters(await challenge({ amount: '2', meta: { order: 'b' } })))
      .catch(() => {})
    expect(mocks.sent).toHaveLength(2)
  })
})

describe('tempo.charge client: other terms while an earlier withdrawal of a challenge that never expires is unresolved', () => {
  test('fail closed for the redemption grace, then pay, while its own challenge keeps its withdrawal', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const method = tempo_client.charge({
      getClient: () => l1,
      zone: { client: zone, settlementTimeoutMs: 1_000 },
    })
    const first = { ...(await challenge()), expires: undefined }
    await expect(method.createCredential(parameters(first))).rejects.toBeInstanceOf(
      Errors.ZoneSettlementPendingError,
    )
    expect(mocks.sent).toHaveLength(1)

    const start = Date.now()
    await expect(
      method.createCredential(parameters(await challenge({ amount: '2' }))),
    ).rejects.toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(mocks.sent).toHaveLength(1)

    vi.setSystemTime(start + 5 * 60_000 + 1)
    await method.createCredential(parameters(await challenge({ amount: '2' }))).catch(() => {})
    expect(mocks.sent).toHaveLength(2)
    // Retrying its own challenge does not withdraw again.
    await method.createCredential(parameters(first)).catch(() => {})
    expect(mocks.sent).toHaveLength(2)
  })
})

describe('PendingSettlement.resume after a settled withdrawal is reported', () => {
  test('does not create the credential again, which would pay anew', async () => {
    const { method, window } = await unsettled()
    vi.setSystemTime(window + 1)
    mocks.outcome = 'settled'
    const next = await challenge()
    const error = await PendingSettlement.resume(() => method.createCredential(parameters(next)), {
      attempts: 3,
    }).catch((error: Error) => error)
    expect((error as Errors.ZoneSettlementPendingError).settled).toBe(true)
    expect(mocks.sent).toHaveLength(1)
  })
})
