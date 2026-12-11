import {
  createClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  fallback,
  getAbiItem,
  http,
  HttpRequestError,
  numberToHex,
  padHex,
} from 'viem'
import { Abis } from 'viem/tempo'
import { describe, expect, test } from 'vp/test'

import * as Zone from './zone.js'

describe('Zone', () => {
  test('idFromChainId', () => {
    expect(Zone.idFromChainId(421_700_003)).toBe(3)
    expect(Zone.idFromChainId(1_424_310_003)).toBe(3)
    expect(Zone.idFromChainId(1337 * 2 ** 32 + 1)).toBe(1)
    expect(() => Zone.idFromChainId(42_431)).toThrow('Cannot derive a Zone ID')
  })

  test('parentChainIdFromChainId', () => {
    expect(Zone.parentChainIdFromChainId(421_700_003)).toBe(4_217)
    expect(Zone.parentChainIdFromChainId(1_424_310_003)).toBe(42_431)
    expect(Zone.parentChainIdFromChainId(1337 * 2 ** 32 + 1)).toBe(1337)
    expect(Zone.parentChainIdFromChainId(42_431)).toBeUndefined()
  })

  test('isId', () => {
    expect(Zone.isId(3)).toBe(true)
    expect(Zone.isId(421_699_999)).toBe(true)
    // viem would read this as Zone 5's chain ID and return Zone 5's portal.
    expect(Zone.isId(421_700_005)).toBe(false)
    expect(Zone.isId(0)).toBe(false)
  })

  test('isPortalAddress', () => {
    expect(Zone.isPortalAddress(Zone.portalAddress(3))).toBe(true)
    expect(Zone.isPortalAddress(`0x${Zone.portalAddress(3).slice(2).toUpperCase()}`)).toBe(true)
    expect(Zone.isPortalAddress(Zone.portalAddress(6))).toBe(true)
    expect(Zone.isPortalAddress(Zone.portalAddress(7))).toBe(true)
    expect(Zone.isPortalAddress('0x5AD1000000000000000000000000000000000000')).toBe(false)
    expect(Zone.isPortalAddress('0x2222222222222222222222222222222222222222')).toBe(false)
  })

  test('portalAddress', () => {
    expect(Zone.portalAddress(3)).toBe('0x5ad0000000000000000000000000000000000003')
  })

  describe('senderTagCandidates', () => {
    const sender = '0x0000000000000000000000000000000000000001'
    const transactionHash = `0x${'ab'.repeat(32)}` as const
    /** A Zone client whose outbox reports `before` at block 9 and `after` at block 10. */
    function clientWith(before: bigint, after: bigint) {
      return createClient({
        transport: custom({
          async request({ method, params }) {
            if (method !== 'eth_call') throw new Error(`unexpected ${method}`)
            const [, block] = params as [unknown, string]
            return padHex(numberToHex(BigInt(block) === 9n ? before : after), { size: 32 })
          },
        }),
      })
    }

    test('derives one tag per nonce the block added', async () => {
      const tags = await Zone.senderTagCandidates(clientWith(4n, 6n), {
        blockNumber: 10n,
        sender,
        transactionHash,
      })
      expect(tags).toEqual([
        Zone.senderTag({ fallbackNonce: 5n, sender, transactionHash }),
        Zone.senderTag({ fallbackNonce: 6n, sender, transactionHash }),
      ])
    })

    test('rejects a block that added no withdrawal', async () => {
      await expect(
        Zone.senderTagCandidates(clientWith(4n, 4n), { blockNumber: 10n, sender, transactionHash }),
      ).rejects.toThrow('did not request a withdrawal')
    })

    test('rejects a nonce range no block could hold', async () => {
      await expect(
        Zone.senderTagCandidates(clientWith(0n, 2n ** 63n), {
          blockNumber: 10n,
          sender,
          transactionHash,
        }),
      ).rejects.toThrow('more than 64')
    })
  })

  describe('waitForSettledWithdrawal', () => {
    const portal = Zone.portalAddress(3)
    const to = '0x2222222222222222222222222222222222222222'
    const senderTag = `0x${'cd'.repeat(32)}` as const
    const event = getAbiItem({ abi: Abis.zonePortal, name: 'WithdrawalProcessed' })

    /** A Tempo client at block `latest` that settles the withdrawal in block `settledIn`. */
    function tempoWith(parameters: {
      callbackSuccess?: boolean
      latest: () => bigint
      ranges: [bigint, bigint][]
      settledIn?: bigint | undefined
      /** Timestamp (seconds) of a block; blocks read are recorded in `blocks`. */
      timestamp?: (block: bigint) => bigint
      blocks?: bigint[]
      /** Whether the RPC refuses to read a range. */
      refuses?: (range: [bigint, bigint]) => boolean
    }) {
      return createClient({
        transport: custom({
          async request({ method, params }) {
            if (method === 'eth_blockNumber') return numberToHex(parameters.latest())
            if (method === 'eth_getBlockByNumber' && parameters.timestamp) {
              const number = BigInt((params as [string])[0])
              parameters.blocks?.push(number)
              return {
                baseFeePerGas: '0x0',
                difficulty: '0x0',
                extraData: '0x',
                gasLimit: '0x0',
                gasUsed: '0x0',
                hash: `0x${'33'.repeat(32)}`,
                logsBloom: `0x${'00'.repeat(256)}`,
                miner: to,
                mixHash: `0x${'00'.repeat(32)}`,
                nonce: '0x0',
                number: numberToHex(number),
                parentHash: `0x${'00'.repeat(32)}`,
                receiptsRoot: `0x${'00'.repeat(32)}`,
                sha3Uncles: `0x${'00'.repeat(32)}`,
                size: '0x0',
                stateRoot: `0x${'00'.repeat(32)}`,
                timestamp: numberToHex(parameters.timestamp(number)),
                totalDifficulty: '0x0',
                transactions: [],
                transactionsRoot: `0x${'00'.repeat(32)}`,
                uncles: [],
              }
            }
            if (method !== 'eth_getLogs') throw new Error(`unexpected ${method}`)
            const [filter] = params as [{ fromBlock: string; toBlock: string }]
            const range: [bigint, bigint] = [BigInt(filter.fromBlock), BigInt(filter.toBlock)]
            parameters.ranges.push(range)
            if (parameters.refuses?.(range)) throw new Error('range not available')
            const { settledIn } = parameters
            if (settledIn === undefined || settledIn < range[0] || settledIn > range[1]) return []
            return [
              {
                address: portal,
                blockHash: `0x${'11'.repeat(32)}`,
                blockNumber: numberToHex(settledIn),
                data: encodeAbiParameters(
                  [{ type: 'address' }, { type: 'uint128' }, { type: 'bool' }],
                  [to, 1n, parameters.callbackSuccess ?? true],
                ),
                logIndex: '0x0',
                removed: false,
                topics: encodeEventTopics({ abi: [event], args: { senderTag, to } }),
                transactionHash: `0x${'22'.repeat(32)}`,
                transactionIndex: '0x0',
              },
            ]
          },
        }),
      })
    }

    test.each([
      [true, false],
      [false, true],
    ])(
      'reports whether the payout bounced (callbackSuccess %s)',
      async (callbackSuccess, bounced) => {
        const settled = await Zone.waitForSettledWithdrawal(
          tempoWith({ callbackSuccess, latest: () => 100n, ranges: [], settledIn: 90n }),
          { portal, senderTags: [senderTag], timeoutMs: 0, to },
        )
        expect(settled).toEqual({ bounced, hash: `0x${'22'.repeat(32)}`, senderTag })
      },
    )

    test('resumes a search where an earlier one began, a lookback window at a time', async () => {
      let latest = 10_000n
      const ranges: [bigint, bigint][] = []
      const search: Zone.SettlementSearch = {}
      const client = tempoWith({ latest: () => latest, ranges })
      // The first search looks back from the latest block and records where it began.
      await expect(
        Zone.waitForSettledWithdrawal(client, {
          portal,
          search,
          senderTags: [senderTag],
          timeoutMs: 0,
        }),
      ).rejects.toThrow('did not settle')
      expect(ranges).toEqual([[2_800n, 10_000n]])
      // The latest blocks are left to be read again, in case a node had not indexed them yet.
      expect(search.fromBlock).toBe(9_873n)

      // Much later, a search reads only the blocks added since, in lookback-sized requests.
      latest = 25_000n
      ranges.length = 0
      await expect(
        Zone.waitForSettledWithdrawal(client, {
          portal,
          search,
          senderTags: [senderTag],
          timeoutMs: 0,
        }),
      ).rejects.toThrow('did not settle')
      expect(ranges).toEqual([
        [9_873n, 17_073n],
        [17_074n, 24_274n],
        [24_275n, 25_000n],
      ])
      expect(search.fromBlock).toBe(24_873n)
    })

    test('a first search made long after the withdrawal reads back to a block from before it', async () => {
      // One block a second, the latest at now. The withdrawal was requested 5 hours ago.
      const now = 1_800_000_000n
      const latest = 100_000n
      const since = Number(now - 5n * 3_600n) * 1000
      const blocks: bigint[] = []
      const ranges: [bigint, bigint][] = []
      const search: Zone.SettlementSearch = { since }
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(Number(now) * 1000)
      try {
        // It settled 4 hours ago, well before the latest lookback window.
        const settled = await Zone.waitForSettledWithdrawal(
          tempoWith({
            blocks,
            latest: () => latest,
            ranges,
            settledIn: latest - 4n * 3_600n,
            timestamp: (block) => now - (latest - block),
          }),
          { portal, search, senderTags: [senderTag], timeoutMs: 0 },
        )
        expect(settled.senderTag).toBe(senderTag)
        // Stepped back a lookback window at a time to a block older than the request.
        expect(blocks).toEqual([92_800n, 85_600n, 78_400n])
        expect(ranges[0]).toEqual([78_400n, 85_600n])
      } finally {
        vi.useRealTimers()
      }
    })

    test('a first search soon after the withdrawal looks back one window, reading no blocks', async () => {
      const blocks: bigint[] = []
      const ranges: [bigint, bigint][] = []
      await expect(
        Zone.waitForSettledWithdrawal(
          tempoWith({ blocks, latest: () => 10_000n, ranges, timestamp: () => 0n }),
          { portal, search: { since: Date.now() }, senderTags: [senderTag], timeoutMs: 0 },
        ),
      ).rejects.toThrow('did not settle')
      expect(blocks).toEqual([])
      expect(ranges).toEqual([[2_800n, 10_000n]])
    })

    test('a later search reads the latest blocks again, for a log a lagging node had not indexed', async () => {
      const search: Zone.SettlementSearch = {}
      let latest = 10_000n
      const tempo = {
        latest: () => latest,
        ranges: [] as [bigint, bigint][],
        settledIn: undefined as bigint | undefined,
      }
      const client = tempoWith(tempo)
      await expect(
        Zone.waitForSettledWithdrawal(client, {
          portal,
          search,
          senderTags: [senderTag],
          timeoutMs: 0,
        }),
      ).rejects.toThrow('did not settle')
      // The node now has the log of a block the first search read.
      tempo.settledIn = 9_990n
      latest = 10_050n
      const settled = await Zone.waitForSettledWithdrawal(client, {
        portal,
        search,
        senderTags: [senderTag],
        timeoutMs: 0,
      })
      expect(settled.senderTag).toBe(senderTag)
    })

    test('reads past a range the RPC refuses, without counting it as searched', async () => {
      const search: Zone.SettlementSearch = { fromBlock: 1_000n }
      const tempo = {
        latest: () => 50_000n,
        ranges: [] as [bigint, bigint][],
        refuses: ([from]: [bigint, bigint]) => from < 10_000n,
        settledIn: undefined as bigint | undefined,
      }
      await expect(
        Zone.waitForSettledWithdrawal(tempoWith(tempo), {
          portal,
          search,
          senderTags: [senderTag],
          timeoutMs: 0,
        }),
      ).rejects.toThrow('range not available')
      // Every later range was still read.
      expect(tempo.ranges.at(-1)).toEqual([44_206n, 50_000n])
      expect(search.fromBlock).toBe(1_000n)

      // A settlement after the refused range is still found.
      tempo.settledIn = 40_000n
      const settled = await Zone.waitForSettledWithdrawal(tempoWith(tempo), {
        portal,
        search,
        senderTags: [senderTag],
        timeoutMs: 0,
      })
      expect(settled.senderTag).toBe(senderTag)
    })

    test('finds a settlement from before the lookback window of a search resumed later', async () => {
      const search: Zone.SettlementSearch = { fromBlock: 1_000n }
      const settled = await Zone.waitForSettledWithdrawal(
        tempoWith({ latest: () => 50_000n, ranges: [], settledIn: 1_500n }),
        { portal, search, senderTags: [senderTag], timeoutMs: 0 },
      )
      expect(settled.senderTag).toBe(senderTag)
    })
  })

  describe('redactRpcUrl', () => {
    test('takes the RPC URLs of a fallback transport out of an error and its causes', () => {
      const urls = [
        'https://a.example/path-key-a?apikey=query-key-a',
        'https://b.example/path-key-b',
      ]
      const client = createClient({
        transport: fallback(urls.map((url) => http(url))),
      })
      const cause = new HttpRequestError({ url: urls[1]!, details: 'fetch failed' })
      const error = new Error(`request to ${urls[0]} failed`, { cause })

      expect(Zone.redactRpcUrl(error, client)).toBe(error)
      expect(error.message).toBe('request to the Zone RPC failed')
      expect(error.stack).not.toContain('key')
      expect(error.cause).toBe(cause)
      expect(cause.url).toBe('the Zone RPC')
      expect(cause.message).not.toContain('key')
      expect(cause.metaMessages).toContain('URL: the Zone RPC')
    })

    test('takes the RPC URL of a nested fallback out of runtime fetch error fields', () => {
      const url = 'https://a.example/path-key'
      const client = createClient({ transport: fallback([fallback([http(url)])]) })
      const cause = Object.assign(new TypeError('fetch failed'), { input: url, path: url })
      const error = new Error('request failed', { cause })

      Zone.redactRpcUrl(error, client)
      expect(cause.input).toBe('the Zone RPC')
      expect(cause.path).toBe('the Zone RPC')
    })

    test('keeps an error whose causes have read-only fields', () => {
      const url = 'https://a.example/path-key'
      const client = createClient({ transport: http(url) })
      const cause = new DOMException('This operation was aborted', 'AbortError')
      const error = new Error(`request to ${url} failed`, { cause })

      expect(Zone.redactRpcUrl(error, client)).toBe(error)
      expect(error.message).toBe('request to the Zone RPC failed')
      expect(error.cause).toBe(cause)
    })

    test('ignores transport metadata that is not a list', () => {
      const url = 'https://a.example/path-key'
      const client = {
        ...createClient({ transport: http(url) }),
        transport: { transports: { length: 1 }, url },
      } as unknown as Parameters<typeof Zone.redactRpcUrl>[1]
      const error = new Error(`request to ${url} failed`)

      expect(Zone.redactRpcUrl(error, client).message).toBe('request to the Zone RPC failed')
    })

    test('leaves errors from a client without a URL as they are', () => {
      const client = createClient({ transport: custom({ async request() {} }) })
      const error = new Error('request to https://a.example/key failed')
      expect(Zone.redactRpcUrl(error, client).message).toBe(
        'request to https://a.example/key failed',
      )
    })
  })
})
