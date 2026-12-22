import { Challenge, Credential, Store } from 'mppx'
import { Mppx, tempo } from 'mppx/server'
import { createClient, custom, encodeAbiParameters, encodeEventTopics, type Hex } from 'viem'
import { tempoModerato } from 'viem/chains'
import { Abis } from 'viem/tempo'
import { describe, expect, test } from 'vp/test'
import { validateAndBroadcast } from '~test/Method.js'

import * as Attribution from '../Attribution.js'

// Count how often verification hashes a challenge's realm and ID into an attribution memo.
vi.mock('../Attribution.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../Attribution.js')>()
  return {
    ...original,
    encode: vi.fn(original.encode),
    verifyChallengeBinding: vi.fn(original.verifyChallengeBinding),
    verifyServer: vi.fn(original.verifyServer),
  }
})

const realm = 'api.example.com'
const merchant = '0x2222222222222222222222222222222222222222'
const payer = '0x5555555555555555555555555555555555555555'
const currency = '0x20c0000000000000000000000000000000000001'
const hash = `0x${'cd'.repeat(32)}` as const

/** A server whose RPC returns one successful transaction paying `merchant` once per memo. */
function setup(getMemos: () => readonly Hex[]) {
  const client = createClient({
    chain: tempoModerato,
    transport: custom({
      async request({ method }) {
        if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
        if (method === 'eth_getTransactionReceipt')
          return {
            blockHash: hash,
            blockNumber: '0x10',
            transactionHash: hash,
            transactionIndex: '0x0',
            from: payer,
            to: currency,
            status: '0x1',
            type: '0x76',
            gasUsed: '0x1',
            cumulativeGasUsed: '0x1',
            effectiveGasPrice: '0x1',
            contractAddress: null,
            logsBloom: `0x${'00'.repeat(256)}`,
            logs: getMemos().map((memo, index) => ({
              address: currency,
              blockHash: hash,
              blockNumber: '0x10',
              transactionHash: hash,
              transactionIndex: '0x0',
              logIndex: `0x${index.toString(16)}`,
              removed: false,
              topics: encodeEventTopics({
                abi: Abis.tip20,
                eventName: 'TransferWithMemo',
                args: { from: payer, to: merchant, memo },
              }),
              data: encodeAbiParameters([{ type: 'uint256' }], [1_000_000n]),
            })),
          }
        throw new Error(`unexpected ${method}`)
      },
    }),
  })
  const server = Mppx.create({
    realm,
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
  async function challenge() {
    const result = await server.charge({ amount: '1', decimals: 6 })(
      new Request('https://example.com'),
    )
    if (result.status !== 402) throw new Error('Expected challenge')
    return Challenge.fromResponse(result.challenge)
  }
  return { challenge, server }
}

function hashCredential(challenge: Challenge.Challenge) {
  return Credential.serialize(Credential.from({ challenge, payload: { hash, type: 'hash' } }))
}

/** Same-realm attribution memos for other challenges. */
function decoys(count: number) {
  return Array.from({ length: count }, (_, index) =>
    Attribution.encode({ challengeId: `decoy-${index}`, serverId: realm }),
  )
}

/**
 * Verifies a hash credential for a transaction that pays the merchant once per memo, and returns
 * its result and how often verification hashed a challenge's realm and ID.
 */
async function verify(getMemos: (challenge: Challenge.Challenge) => Hex[]) {
  let memos: Hex[] = []
  const { challenge, server } = setup(() => memos)
  const c = await challenge()
  memos = getMemos(c)
  vi.mocked(Attribution.encode).mockClear()
  vi.mocked(Attribution.verifyChallengeBinding).mockClear()
  vi.mocked(Attribution.verifyServer).mockClear()
  const result = await server.broadcastCredential(hashCredential(c)).catch((error: Error) => error)
  // Matched memos are compared with the binding hashed up front, not hashed again.
  expect(Attribution.verifyChallengeBinding).not.toHaveBeenCalled()
  expect(Attribution.verifyServer).not.toHaveBeenCalled()
  return { hashes: vi.mocked(Attribution.encode).mock.calls.length, result }
}

function bound(challenge: Challenge.Challenge) {
  return Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })
}

describe('tempo.charge hash credential binding', () => {
  test('hashes the challenge binding once per verification, whatever the transfer count', async () => {
    const one = await verify((c) => [bound(c)])
    const many = await verify((c) => [...decoys(64), bound(c)])
    expect(one.result).toMatchObject({ reference: hash, status: 'success' })
    expect(many.result).toMatchObject({ reference: hash, status: 'success' })
    expect(one.hashes).toBeGreaterThan(0)
    expect(many.hashes).toBe(one.hashes)
  })

  test('hashes the challenge binding once to refuse transfers for other challenges', async () => {
    const one = await verify(() => decoys(1))
    const many = await verify(() => decoys(64))
    expect(String(one.result)).toContain('memo is not bound to this challenge')
    expect(String(many.result)).toContain('memo is not bound to this challenge')
    expect(one.hashes).toBeGreaterThan(0)
    expect(many.hashes).toBe(one.hashes)
  })
})

describe('tempo.charge credential request bounds', () => {
  /** Verifies a hash credential for a challenge with these method details, against a node with no receipt. */
  async function verify(methodDetails: Record<string, unknown>) {
    const rpcCalls: string[] = []
    const client = createClient({
      chain: tempoModerato,
      transport: custom({
        async request({ method }) {
          if (method === 'eth_chainId') return `0x${tempoModerato.id.toString(16)}`
          rpcCalls.push(method)
          throw new Error(`unexpected ${method}`)
        },
      }),
    })
    const [method] = tempo.charge({
      account: merchant,
      currencies: [currency],
      getClient: () => client,
      store: Store.memory(),
      testnet: true,
    })
    const request = {
      amount: '1000',
      currency,
      methodDetails: { chainId: tempoModerato.id, ...methodDetails },
      recipient: merchant,
    }
    const challenge = Challenge.from({
      expires: new Date(Date.now() + 60_000).toISOString(),
      id: 'challenge-123',
      intent: 'charge',
      method: 'tempo',
      // Carries a per-issuance nonce, which hash credentials need.
      opaque: 'eyJfbXBwX25vbmNlIjoiQVFJREJBVUdCd2dKQ2dzTURRNFBFQSJ9',
      realm,
      request,
    })
    const credential = Credential.from({ challenge, payload: { hash, type: 'hash' } })
    const result = await validateAndBroadcast(method, { credential, request } as never).catch(
      (error: Error) => error,
    )
    return { result, rpcCalls }
  }

  const splits = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      amount: '10',
      recipient: `0x${(0x1001 + index).toString(16).padStart(40, '0')}`,
    }))

  test('refuses a hash credential for a challenge with a fee payer (req-tempo-charge-031)', async () => {
    const { result, rpcCalls } = await verify({ feePayer: true })
    expect((result as Error).message).toContain(
      'Hash credentials are not supported for a challenge with a fee payer.',
    )
    expect(rpcCalls).toEqual([])
  })

  test.each([0, 11])(
    'refuses a challenge with %i splits (req-tempo-charge-010, req-tempo-charge-042)',
    async (count) => {
      const { result, rpcCalls } = await verify({ splits: splits(count) })
      expect((result as Error).message).toContain(
        `Challenges with splits must have 1 to 10 splits, not ${count}.`,
      )
      expect(rpcCalls).toEqual([])
    },
  )

  test.each([1, 10])('checks the transfers of a challenge with %i splits', async (count) => {
    const { result, rpcCalls } = await verify({ splits: splits(count) })
    expect((result as Error).message).not.toContain('Challenges with splits must have')
    expect(rpcCalls).toContain('eth_getTransactionReceipt')
  })
})
