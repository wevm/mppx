import {
  createClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  numberToHex,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, describe, expect, test, vi } from 'vp/test'

import { settle as settleQueue } from '../../../cloudflare/Channels.js'
import { VerificationFailedError } from '../../../Errors.js'
import * as Store from '../../../Store.js'
import * as defaults from '../../internal/defaults.js'
import {
  accessKeyFeeTokens,
  defaultFeeTokens,
  paysWithAccessKey,
  settlementFeeTokens,
} from '../../internal/fee-token.js'
import * as Chain from '../precompile/Chain.js'
import { escrowAbi } from '../precompile/escrow.abi.js'
import { tip20ChannelEscrow } from '../precompile/Protocol.js'
import * as ChannelStore from './ChannelStore.js'
import { superviseCloses } from './CloseSupervisor.js'
import {
  claimScheduledSettlement,
  maybeSettleScheduled,
  settle as settleChannel,
} from './Settlement.js'
import * as Sse from './Sse.js'

const account = privateKeyToAccount(
  '0x59c6995e998f97a5a0044976f5d56aabe9517a7f3146b789fe719a97d0a9b49f',
)
const token = '0x20c0000000000000000000000000000000000001' as Address
const feeToken = '0x20c000000000000000000000b9537d11c60e8b50' as Address
const channelId = `0x${'01'.repeat(32)}` as Hex
const txHash = `0x${'aa'.repeat(32)}` as Hex
const descriptor = {
  authorizedSigner: '0x0000000000000000000000000000000000000004',
  expiringNonceHash: `0x${'22'.repeat(32)}`,
  operator: '0x0000000000000000000000000000000000000000',
  payee: account.address,
  payer: '0x0000000000000000000000000000000000000001',
  salt: `0x${'11'.repeat(32)}`,
  token,
} as const

afterEach(() => {
  vi.restoreAllMocks()
})

function channel(overrides: Partial<ChannelStore.State> = {}): ChannelStore.State {
  return {
    authorizedSigner: descriptor.authorizedSigner,
    backend: 'precompile',
    chainId: 4217,
    channelId,
    closeRequestedAt: 0n,
    createdAt: new Date(0).toISOString(),
    deposit: 1_000n,
    descriptor,
    escrowContract: tip20ChannelEscrow,
    expiringNonceHash: descriptor.expiringNonceHash,
    finalized: false,
    highestVoucher: { channelId, cumulativeAmount: 500n, signature: '0x1234' },
    highestVoucherAmount: 500n,
    operator: descriptor.operator,
    payee: descriptor.payee,
    payer: descriptor.payer,
    salt: descriptor.salt,
    settledOnChain: 100n,
    spent: 350n,
    token,
    units: 3,
    ...overrides,
  } as ChannelStore.State
}

async function seed(overrides: Partial<ChannelStore.State> = {}, id: Hex = channelId) {
  const store = ChannelStore.fromStore(Store.memory())
  await store.updateChannel(id, () => channel({ ...overrides, channelId: id }))
  return store
}

function closedLog(id: Hex, settledToPayee: bigint, refundedToPayer: bigint) {
  return {
    address: tip20ChannelEscrow,
    data: encodeAbiParameters(
      [{ type: 'uint96' }, { type: 'uint96' }],
      [settledToPayee, refundedToPayer],
    ),
    topics: encodeEventTopics({
      abi: escrowAbi,
      eventName: 'ChannelClosed',
      args: { channelId: id, payer: descriptor.payer, payee: descriptor.payee },
    }),
  }
}

function settledLog(id: Hex, newSettled: bigint, deltaPaid: bigint) {
  return {
    address: tip20ChannelEscrow,
    data: encodeAbiParameters(
      [{ type: 'uint96' }, { type: 'uint96' }, { type: 'uint96' }],
      [newSettled, deltaPaid, newSettled],
    ),
    topics: encodeEventTopics({
      abi: escrowAbi,
      eventName: 'Settled',
      args: { channelId: id, payer: descriptor.payer, payee: descriptor.payee },
    }),
  }
}

function rpcLog(log: ReturnType<typeof closedLog>, blockNumber: bigint) {
  return {
    ...log,
    blockHash: `0x${'02'.repeat(32)}`,
    blockNumber: numberToHex(blockNumber),
    logIndex: '0x0',
    removed: false,
    transactionHash: txHash,
    transactionIndex: '0x0',
  }
}

function createSupervisorClient(
  options: {
    block?: { number: bigint; timestamp: bigint } | undefined
    logs?: ((range: { fromBlock: bigint; toBlock: bigint }) => unknown[]) | undefined
    requests?: { method: string; params: unknown }[] | undefined
  } = {},
) {
  const block = options.block ?? { number: 1_000n, timestamp: 2_000_000n }
  return createClient({
    account,
    transport: custom(
      {
        async request(args) {
          options.requests?.push({ method: args.method, params: args.params })
          if (args.method === 'eth_getBlockByNumber')
            return {
              baseFeePerGas: '0x1',
              hash: `0x${'03'.repeat(32)}`,
              number: numberToHex(block.number),
              timestamp: numberToHex(block.timestamp),
              transactions: [],
            }
          if (
            args.method === 'eth_sendRawTransaction' ||
            args.method === 'eth_sendRawTransactionSync'
          )
            return txHash
          if (args.method === 'eth_getLogs') {
            const [filter] = args.params as [{ fromBlock: Hex; toBlock: Hex }]
            return (
              options.logs?.({
                fromBlock: BigInt(filter.fromBlock),
                toBlock: BigInt(filter.toBlock),
              }) ?? []
            )
          }
          throw new Error(`unexpected rpc request: ${args.method}`)
        },
      },
      { retryCount: 0 },
    ),
  })
}

function mockStates(...states: Chain.ChannelState[]) {
  return vi.spyOn(Chain, 'getChannelStatesBatch').mockResolvedValue(states)
}

describe('settlementFeeTokens', () => {
  const mach = defaults.machineToken[4217].token

  test('pays in the channel token', () => {
    expect(settlementFeeTokens({ chainId: 4217, token })).toEqual([token])
    expect(settlementFeeTokens({ chainId: 4217, token: defaults.tokens.ousd })).toEqual([
      defaults.tokens.ousd,
    ])
  })

  test('pays a machine-token channel in the default fee stablecoins', () => {
    expect(settlementFeeTokens({ chainId: 4217, token: mach })).toEqual(defaultFeeTokens(4217))
    expect(settlementFeeTokens({ chainId: 42431, token: mach })).toEqual(defaultFeeTokens(42431))
    expect(defaultFeeTokens(4217)).not.toContainEqual(mach)
  })

  test('pays a machine-token channel paid by an access key in the fee tokens its limits cover', () => {
    expect(settlementFeeTokens({ accessKey: true, chainId: 4217, token: mach })).toEqual(
      accessKeyFeeTokens(4217),
    )
    expect(accessKeyFeeTokens(4217)).not.toContainEqual(defaults.tokens.ousd)
    expect(settlementFeeTokens({ accessKey: true, chainId: 4217, token })).toEqual([token])
  })

  test('paysWithAccessKey reads the account that pays the fee', () => {
    const key = { accessKeyAddress: '0x0000000000000000000000000000000000000009', address: token }
    expect(paysWithAccessKey(key, undefined)).toBe(true)
    expect(paysWithAccessKey(account, key)).toBe(true)
    expect(paysWithAccessKey(key, account)).toBe(false)
    expect(paysWithAccessKey(key, true)).toBe(false)
    expect(paysWithAccessKey(undefined, undefined)).toBe(false)
  })

  test('treats the machine-token address as an ordinary token on a chain without MACH', () => {
    expect(settlementFeeTokens({ chainId: 1337, token: mach })).toEqual([mach])
  })
})

describe('superviseCloses: machine-token channels', () => {
  const mach = defaults.machineToken[4217].token
  const machChannel = { descriptor: { ...descriptor, token: mach }, token: mach } as const

  test('settles a MACH channel paying fees in the default fee stablecoins', async () => {
    const store = await seed({
      ...machChannel,
      retainedVouchers: [{ cumulativeAmount: 300n, signature: '0xabcd' }],
    })
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    const settleOnChain = vi.spyOn(Chain, 'settleOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      blockNumber: 1_001n,
      logs: [settledLog(channelId, 300n, 200n)],
    } as never)
    vi.spyOn(Chain, 'getChannelState').mockResolvedValue({
      closeRequestedAt: 0,
      deposit: 1_000n,
      settled: 300n,
    })

    await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      settlementSchedule: { units: 1 },
      store,
    })

    expect(settleOnChain).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ token: mach }),
      300n,
      '0xabcd',
      tip20ChannelEscrow,
      expect.objectContaining({ account, candidateFeeTokens: defaultFeeTokens(4217) }),
    )
  })

  test('closes a MACH channel paying fees in the default fee stablecoins', async () => {
    const store = await seed(machChannel)
    mockStates({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 100n })
    const closeOnChain = vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      logs: [closedLog(channelId, 350n, 650n)],
    } as never)

    await superviseCloses({ channelIds: [channelId], client: createSupervisorClient(), store })

    expect(closeOnChain).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ token: mach }),
      500n,
      350n,
      '0x1234',
      tip20ChannelEscrow,
      expect.objectContaining({ account, candidateFeeTokens: defaultFeeTokens(4217) }),
    )
  })

  test('keeps configured candidate fee tokens for a MACH channel', async () => {
    const store = await seed(machChannel)
    mockStates({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 100n })
    const closeOnChain = vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      logs: [closedLog(channelId, 350n, 650n)],
    } as never)

    await superviseCloses({
      candidateFeeTokens: [feeToken],
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
    })

    expect(closeOnChain).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      500n,
      350n,
      '0x1234',
      tip20ChannelEscrow,
      expect.objectContaining({ candidateFeeTokens: [feeToken] }),
    )
  })

  test('keeps configured candidate fee tokens for a scheduled MACH settle', async () => {
    const store = await seed({
      ...machChannel,
      retainedVouchers: [{ cumulativeAmount: 300n, signature: '0xabcd' }],
    })
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    const settleOnChain = vi.spyOn(Chain, 'settleOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      blockNumber: 1_001n,
      logs: [settledLog(channelId, 300n, 200n)],
    } as never)
    vi.spyOn(Chain, 'getChannelState').mockResolvedValue({
      closeRequestedAt: 0,
      deposit: 1_000n,
      settled: 300n,
    })

    await superviseCloses({
      candidateFeeTokens: [feeToken],
      channelIds: [channelId],
      client: createSupervisorClient(),
      settlementSchedule: { units: 1 },
      store,
    })

    expect(settleOnChain).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      300n,
      '0xabcd',
      tip20ChannelEscrow,
      expect.objectContaining({ candidateFeeTokens: [feeToken] }),
    )
  })
})

describe('superviseCloses', () => {
  test('settles an open channel within spend when its spend crossed the schedule', async () => {
    // A credit left the highest voucher above spent; an earlier retained voucher is within it.
    const store = await seed({
      retainedVouchers: [{ cumulativeAmount: 300n, signature: '0xabcd' }],
    })
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    const settleOnChain = vi.spyOn(Chain, 'settleOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      blockNumber: 1_001n,
      logs: [settledLog(channelId, 300n, 200n)],
    } as never)
    vi.spyOn(Chain, 'getChannelState').mockResolvedValue({
      closeRequestedAt: 0,
      deposit: 1_000n,
      settled: 300n,
    })

    const supervision = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      feeToken,
      settlementSchedule: { units: 1 },
      store,
    })

    expect(settleOnChain).toHaveBeenCalledWith(
      expect.anything(),
      descriptor,
      300n,
      '0xabcd',
      tip20ChannelEscrow,
      expect.objectContaining({ account, feeToken }),
    )
    expect(supervision).toMatchObject({
      complete: true,
      settled: 1,
      channels: [{ channelId, outcome: 'settled', txHash }],
    })
    expect(await store.getChannel(channelId)).toMatchObject({
      finalized: false,
      settledOnChain: 300n,
    })
  })

  test.each(['lease', 'pending', 'progress'] as const)(
    'defers a bounded close during settlement %s',
    async (kind) => {
      const store = await seed({
        ...(kind === 'lease'
          ? { scheduledSettlementLease: { owner: 'other', expiresAt: Date.now() + 60_000 } }
          : {}),
        ...(kind === 'pending'
          ? { pendingSettlement: { amount: 300n, expiresAt: Date.now() + 60_000 } }
          : {}),
        ...(kind === 'progress' ? { settledOnChain: 300n } : {}),
      })
      mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
      const close = vi.spyOn(Chain, 'closeOnChain')
      const result = await superviseCloses({
        channelIds: [channelId],
        client: createSupervisorClient(),
        store,
        closeUnsettled: true,
      })
      expect(result.channels[0]?.outcome).toBe('open')
      expect(close).not.toHaveBeenCalled()
      expect((await store.getChannel(channelId))?.closeRequestedAt).toBe(0n)
    },
  )

  test('blocks settlement claims after a bounded close freezes the channel', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    const settle = vi.spyOn(Chain, 'settleOnChain')
    vi.spyOn(Chain, 'closeOnChain').mockImplementation(async () => {
      // Even if a retained voucher becomes available, no new transaction may race the close.
      await store.updateChannel(
        channelId,
        (current) =>
          current && {
            ...current,
            retainedVouchers: [{ cumulativeAmount: 300n, signature: '0xabcd' }],
          },
      )
      expect(
        await claimScheduledSettlement({ channelId, schedule: { units: 1 }, store }),
      ).toBeUndefined()
      await expect(settleChannel(store, createSupervisorClient(), channelId)).rejects.toThrow(
        /nothing to settle/,
      )
      return txHash
    })
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      logs: [closedLog(channelId, 350n, 650n)],
    } as never)
    expect(
      (
        await superviseCloses({
          channelIds: [channelId],
          client: createSupervisorClient(),
          store,
          closeUnsettled: true,
        })
      ).closed,
    ).toBe(1)
    expect(settle).not.toHaveBeenCalled()
  })

  test('accepts a top-up refund after the bounded close state read', async () => {
    const store = await seed({
      scheduledSettlementLease: { owner: 'queue', expiresAt: Date.now() + 60_000 },
    })
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      logs: [closedLog(channelId, 350n, 1_650n)],
    } as never)
    const onSessionSettlement = vi.fn()
    const result = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
      closeUnsettled: true,
      settlementLeaseOwner: 'queue',
      onSessionSettlement,
    })
    expect(result.closed).toBe(1)
    expect(onSessionSettlement).toHaveBeenCalledExactlyOnceWith({
      amount: 350n,
      delta: 250n,
      trigger: 'close',
      txHash,
      channelId,
    })
    expect((await store.getChannel(channelId))?.finalized).toBe(true)
  })

  test('resumes historical close searches after a failed RPC range', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 0, deposit: 0n, settled: 350n })
    const ranges: bigint[] = []
    const parameters = {
      channelIds: [channelId],
      store,
      previousBlock: 0n,
      closeSearchMarginBlocks: 0n,
      logBlockRange: 100n,
    }
    const first = await superviseCloses({
      ...parameters,
      client: createSupervisorClient({
        logs: ({ fromBlock }) => {
          if (fromBlock >= 100n) throw new Error('rpc unavailable')
          return []
        },
      }),
    })
    expect(first.failed).toBe(1)
    expect((await store.getChannel(channelId))?.closeSearchFromBlock).toBe(100n)
    expect((await store.getChannel(channelId))?.closeSupervisedFromBlock).toBeUndefined()
    const second = await superviseCloses({
      ...parameters,
      client: createSupervisorClient({
        logs: ({ fromBlock }) => {
          ranges.push(fromBlock)
          return [rpcLog(closedLog(channelId, 350n, 650n), 150n)]
        },
      }),
    })
    expect(second.closed).toBe(1)
    expect(ranges).toEqual([100n])
  })

  test('retries empty log ranges without moving the verified-open anchor', async () => {
    const store = await seed({ closeSupervisedFromBlock: 10n })
    mockStates({ closeRequestedAt: 0, deposit: 0n, settled: 350n })
    const parameters = { channelIds: [channelId], store, logBlockRange: 100n }
    expect(
      (await superviseCloses({ ...parameters, client: createSupervisorClient() })).failed,
    ).toBe(1)
    expect((await store.getChannel(channelId))?.closeSupervisedFromBlock).toBe(10n)
    expect((await store.getChannel(channelId))?.closeSearchFromBlock).toBeUndefined()
    const ranges: bigint[] = []
    const second = await superviseCloses({
      ...parameters,
      client: createSupervisorClient({
        logs: ({ fromBlock }) => {
          ranges.push(fromBlock)
          return [rpcLog(closedLog(channelId, 350n, 650n), 20n)]
        },
      }),
    })
    expect(second.closed).toBe(1)
    expect(ranges).toEqual([10n])
  })

  test('settles normally after a server close marker expires', async () => {
    const store = await seed({ pendingCloseAt: 1n, closeRequestedAt: 1n, spent: 500n })
    vi.spyOn(Chain, 'getChannelState').mockResolvedValue({
      closeRequestedAt: 0,
      deposit: 1_000n,
      settled: 500n,
    })
    const owner = await claimScheduledSettlement({ channelId, store, schedule: { units: 1 } })
    expect(owner).toBeDefined()
    vi.spyOn(Chain, 'settleOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      logs: [settledLog(channelId, 500n, 400n)],
    } as never)
    await settleChannel(store, createSupervisorClient(), channelId)
    expect((await store.getChannel(channelId))?.settledOnChain).toBe(500n)
  })

  test('retains a payer close observed during a rejected server close', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    vi.spyOn(Chain, 'closeOnChain').mockImplementation(async () => {
      await store.updateChannel(
        channelId,
        (current) => current && { ...current, onChainCloseRequestedAt: 100n },
      )
      throw new Error('fee policy rejected')
    })
    expect(
      (
        await superviseCloses({
          channelIds: [channelId],
          client: createSupervisorClient(),
          store,
          closeUnsettled: true,
        })
      ).failed,
    ).toBe(1)
    expect(await store.getChannel(channelId)).toMatchObject({
      closeRequestedAt: 100n,
      onChainCloseRequestedAt: 100n,
    })
    expect((await store.getChannel(channelId))?.pendingCloseAt).toBeUndefined()
    expect((await ChannelStore.deductFromChannel(store, channelId, 1n)).ok).toBe(false)
  })

  test('queue finds a close older than the default supervision margin', async () => {
    const state = channel()
    const store = Store.memory()
    await store.put(channelId, state)
    mockStates({ closeRequestedAt: 0, deposit: 0n, settled: 350n })
    const ack = vi.fn()
    const retry = vi.fn()
    const ranges: { fromBlock: bigint; toBlock: bigint }[] = []
    await settleQueue(
      { messages: [{ body: { channelId }, attempts: 1, ack, retry }] },
      {
        store,
        getClient: () =>
          createSupervisorClient({
            block: { number: 10_000n, timestamp: 2_000_000n },
            logs: (range) => {
              ranges.push(range)
              return range.fromBlock <= 100n && range.toBlock >= 100n
                ? [rpcLog(closedLog(channelId, 350n, 650n), 100n)]
                : []
            },
          }),
      },
    )
    expect(ranges[0]?.fromBlock).toBe(0n)
    expect(ack).toHaveBeenCalledOnce()
    expect(retry).not.toHaveBeenCalled()
    expect(await store.get(channelId)).toMatchObject({ finalized: true })
  })

  test('only reads open channels without a settlement schedule', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    const settleOnChain = vi.spyOn(Chain, 'settleOnChain')

    const supervision = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
    })

    expect(settleOnChain).not.toHaveBeenCalled()
    expect(supervision.channels).toEqual([{ channelId, outcome: 'open' }])
  })

  test.each(['voucher', 'charge'] as const)(
    'waits for prepaid delivery reserved by %s before closing',
    async (mode) => {
      const store = await seed()
      const key = 'stream:reserved-at-charge'
      if (mode === 'voucher') {
        await store.updateChannel(
          channelId,
          (current) =>
            ChannelStore.planVoucherAcceptance({
              accepted: current!,
              chargeAmount: 100n,
              prepaidRefundKey: key,
            }).channel,
        )
      } else {
        await ChannelStore.deductFromChannel(store, channelId, 100n, { prepaidRefundKey: key })
      }
      expect((await store.getChannel(channelId))?.prepaidRefunds?.[key]).toMatchObject({
        amount: '100',
        status: 'pending',
      })
      mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
      const close = vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
      vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
        logs: [closedLog(channelId, 450n, 550n)],
      } as never)
      const parameters = {
        channelIds: [channelId],
        store,
        client: createSupervisorClient(),
        closeUnsettled: true,
      }
      await superviseCloses(parameters)
      expect(close).not.toHaveBeenCalled()
      const body = await new Response(
        Sse.serve({
          store,
          channelId,
          challengeId: 'challenge',
          tickCost: 100n,
          prepaidUnits: 1,
          refundIdempotencyKey: key,
          generate: async function* (stream) {
            await stream.charge()
            yield 'delivered'
          },
          beforeCharge: async () => {
            expect((await store.getChannel(channelId))?.closeRequestedAt).toBe(0n)
          },
        }),
      ).text()
      expect(body).toContain('delivered')
      expect((await store.getChannel(channelId))?.prepaidRefunds).toEqual({})
      expect((await superviseCloses(parameters)).closed).toBe(1)
      expect(close).toHaveBeenCalledOnce()
    },
  )

  test('credits a failed prepaid delivery before automatic closure can capture it', async () => {
    const store = await seed()
    const key = 'stream:failed-delivery'
    await ChannelStore.deductFromChannel(store, channelId, 100n, { prepaidRefundKey: key })
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    const close = vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      logs: [closedLog(channelId, 350n, 650n)],
    } as never)
    const parameters = {
      channelIds: [channelId],
      store,
      client: createSupervisorClient(),
      closeUnsettled: true,
    }
    await expect(
      new Response(
        Sse.serve({
          store,
          channelId,
          challengeId: 'challenge',
          tickCost: 100n,
          prepaidUnits: 1,
          refundIdempotencyKey: key,
          autoCreditPrepaid: true,
          generate: async function* () {
            await superviseCloses(parameters)
            expect(close).not.toHaveBeenCalled()
            yield await Promise.reject(new Error('generation failed'))
          },
        }),
      ).text(),
    ).rejects.toThrow('generation failed')
    expect((await store.getChannel(channelId))?.spent).toBe(350n)
    expect((await store.getChannel(channelId))?.prepaidRefunds).toEqual({})
    expect((await superviseCloses(parameters)).closed).toBe(1)
  })

  test('closes unpaid open channels at recorded spend and freezes concurrent updates', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    const closeOnChain = vi.spyOn(Chain, 'closeOnChain').mockImplementation(async (...args) => {
      const current = await store.getChannel(channelId)
      expect(current?.pendingCloseAt).toBeGreaterThan(0n)
      expect(current?.closeRequestedAt).toBe(current?.pendingCloseAt)
      expect(args[6]).toMatchObject({
        validBefore: Number(current!.pendingCloseAt) + ChannelStore.pendingCloseValiditySeconds,
      })
      return txHash
    })
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      logs: [closedLog(channelId, 350n, 650n)],
    } as never)
    const result = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
      closeUnsettled: true,
    })
    expect(closeOnChain.mock.calls[0]?.slice(1, 4)).toEqual([descriptor, 500n, 350n])
    expect(result.closed).toBe(1)
    expect(await store.getChannel(channelId)).toMatchObject({
      finalized: true,
      settledOnChain: 350n,
    })
  })

  test('keeps a channel open when a retained voucher can still settle', async () => {
    const store = await seed({
      retainedVouchers: [{ cumulativeAmount: 300n, signature: '0xabcd' }],
    })
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    const close = vi.spyOn(Chain, 'closeOnChain')
    const result = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
      closeUnsettled: true,
    })
    expect(result.channels).toEqual([{ channelId, outcome: 'open' }])
    expect(close).not.toHaveBeenCalled()
    expect((await store.getChannel(channelId))?.closeRequestedAt).toBe(0n)
  })

  test('reconciles already-settled spend without closing or allowing credits below it', async () => {
    const store = await seed({
      pendingSettlement: { amount: 350n, expiresAt: 1 },
      retainedVouchers: [{ cumulativeAmount: 300n, signature: '0xabcd' }],
    })
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 350n })
    const close = vi.spyOn(Chain, 'closeOnChain')
    const result = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
      closeUnsettled: true,
    })
    expect(result.channels).toEqual([{ channelId, outcome: 'settled' }])
    expect(close).not.toHaveBeenCalled()
    const current = await store.getChannel(channelId)
    expect(current).toMatchObject({
      settledOnChain: 350n,
      retainedVouchers: [],
      closeRequestedAt: 0n,
    })
    expect(current?.pendingSettlement).toBeUndefined()
    expect(
      await ChannelStore.creditChannel(store, channelId, 1n, { idempotencyKey: 'refund' }),
    ).toMatchObject({ status: 'declined' })
  })

  test.each(['preparation', 'receipt', 'synchronous'] as const)(
    'clears a definitively failed close (%s)',
    async (phase) => {
      const store = await seed()
      mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
      vi.spyOn(Chain, 'closeOnChain').mockImplementation(async (client) => {
        if (phase === 'preparation') throw new Error('fee policy rejected')
        await client.request({
          method: phase === 'synchronous' ? 'eth_sendRawTransactionSync' : 'eth_sendRawTransaction',
          params: ['0x1234'],
        })
        if (phase === 'synchronous')
          throw new VerificationFailedError({ reason: 'close precompile transaction reverted' })
        return txHash
      })
      vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockRejectedValue(
        new VerificationFailedError({ reason: 'transaction reverted' }),
      )
      const result = await superviseCloses({
        channelIds: [channelId],
        client: createSupervisorClient(),
        store,
        closeUnsettled: true,
      })
      expect(result.failed).toBe(1)
      expect(await store.getChannel(channelId)).toMatchObject({
        closeRequestedAt: 0n,
        finalized: false,
      })
    },
  )

  test('keeps ambiguous close attempts frozen until their transaction expiry', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    const close = vi.spyOn(Chain, 'closeOnChain').mockImplementation(async (client) => {
      await client.request({ method: 'eth_sendRawTransaction', params: ['0x1234'] })
      throw new Error('RPC disconnected')
    })
    const parameters = {
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
      closeUnsettled: true,
    }
    expect((await superviseCloses(parameters)).failed).toBe(1)
    expect((await store.getChannel(channelId))?.pendingCloseAt).toBeGreaterThan(0n)
    await superviseCloses(parameters)
    expect(close).toHaveBeenCalledTimes(1)
  })

  test('answers a payer close after an earlier server close expired', async () => {
    const store = await seed({ closeRequestedAt: 1n, pendingCloseAt: 1n })
    mockStates({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 100n })
    const closeOnChain = vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      logs: [closedLog(channelId, 350n, 650n)],
    } as never)
    const result = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
      closeUnsettled: true,
    })
    expect(result.closed).toBe(1)
    // A fresh expiry, not the expired one of the earlier server close.
    expect(
      (closeOnChain.mock.calls[0]?.[6] as { validBefore?: number } | undefined)?.validBefore,
    ).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000))
    expect(closeOnChain.mock.calls[0]?.slice(1, 4)).toEqual([descriptor, 500n, 350n])
  })

  test('keeps refusing charges after a payer withdraws a close request its payee close answered', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 100n })
    const close = vi.spyOn(Chain, 'closeOnChain').mockImplementation(async (client) => {
      await client.request({ method: 'eth_sendRawTransaction', params: ['0x1234'] })
      throw new Error('RPC disconnected')
    })
    const now = Math.floor(Date.now() / 1000)
    expect(
      (await superviseCloses({ channelIds: [channelId], client: createSupervisorClient(), store }))
        .failed,
    ).toBe(1)
    const marked = (await store.getChannel(channelId))!
    expect(marked.pendingCloseAt).toBeGreaterThanOrEqual(BigInt(now))
    expect(marked.closeRequestedAt).toBe(marked.pendingCloseAt)
    expect(close.mock.calls[0]?.[6]).toMatchObject({
      validBefore: Number(marked.pendingCloseAt) + ChannelStore.pendingCloseValiditySeconds,
    })

    // The payer withdraws the request while the payee close may still land.
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })
    const pending = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient({ block: { number: 1_001n, timestamp: BigInt(now) } }),
      store,
    })
    expect(pending.channels).toEqual([{ channelId, outcome: 'open' }])
    expect((await ChannelStore.deductFromChannel(store, channelId, 10n)).ok).toBe(false)

    // Once that close can no longer land, charges reopen.
    const cancelled = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient({ block: { number: 1_002n, timestamp: BigInt(now + 120) } }),
      store,
    })
    expect(cancelled.channels).toEqual([{ channelId, outcome: 'cancelled' }])
    expect((await ChannelStore.deductFromChannel(store, channelId, 10n)).ok).toBe(true)
  })

  test('does not replace a payee close that may still land with a second attempt', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 100n })
    const close = vi.spyOn(Chain, 'closeOnChain').mockImplementation(async (client) => {
      await client.request({ method: 'eth_sendRawTransaction', params: ['0x1234'] })
      throw new Error('RPC disconnected')
    })
    const parameters = { channelIds: [channelId], client: createSupervisorClient(), store }
    expect((await superviseCloses(parameters)).failed).toBe(1)
    const marked = (await store.getChannel(channelId))!

    // A retry while the first close may still land sends nothing and keeps its marker.
    close.mockRejectedValue(new Error('not sent'))
    const retry = await superviseCloses(parameters)
    expect(retry.channels).toEqual([{ channelId, outcome: 'closing' }])
    expect(close).toHaveBeenCalledTimes(1)
    expect(await store.getChannel(channelId)).toMatchObject({
      closeRequestedAt: marked.pendingCloseAt,
      pendingCloseAt: marked.pendingCloseAt,
    })
    expect((await ChannelStore.deductFromChannel(store, channelId, 10n)).ok).toBe(false)
  })

  test('reports a payee close that paid less than the spend as unrecovered', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 100n })
    vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      logs: [closedLog(channelId, 300n, 700n)],
    } as never)

    const supervision = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
    })

    expect(supervision).toMatchObject({
      closed: 0,
      unrecovered: 1,
      channels: [{ channelId, outcome: 'unrecovered', txHash }],
    })
  })

  test('reports an underpaid close as unrecovered when the channel row is gone', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 100n })
    vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockImplementation(async () => {
      // The row is removed while the close confirms, so the finalization write has nothing to update.
      await store.updateChannel(channelId, () => null)
      return { logs: [closedLog(channelId, 300n, 700n)] } as never
    })

    const supervision = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
    })

    expect(supervision).toMatchObject({
      closed: 0,
      unrecovered: 1,
      channels: [{ channelId, outcome: 'unrecovered', txHash }],
    })
  })

  test('answers a close request with a payee close capturing spent', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 100n })
    const closeOnChain = vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      logs: [closedLog(channelId, 350n, 650n)],
    } as never)
    const settlements: { amount: bigint; delta: bigint; trigger: string }[] = []

    const supervision = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      feeToken,
      onSessionSettlement: ({ amount, delta, trigger }) =>
        void settlements.push({ amount, delta, trigger }),
      store,
    })

    expect(closeOnChain).toHaveBeenCalledWith(
      expect.anything(),
      descriptor,
      500n,
      350n,
      '0x1234',
      tip20ChannelEscrow,
      expect.objectContaining({ account, candidateFeeTokens: [token], feeToken }),
    )
    expect(supervision).toMatchObject({
      block: 1_000n,
      timestamp: 2_000_000,
      closed: 1,
      complete: true,
      failed: 0,
      supervised: 1,
      channels: [{ channelId, outcome: 'closed', txHash }],
    })
    expect(settlements).toEqual([{ amount: 350n, delta: 250n, trigger: 'close' }])
    expect(await store.getChannel(channelId)).toMatchObject({
      closeRequestedAt: 0n,
      closeSupervisedFromBlock: 1_000n,
      deposit: 0n,
      finalized: true,
      settledOnChain: 350n,
    })
  })

  test.each([0, 1_700])(
    'notifies a confirmed close despite checkpoint failure (request %s)',
    async (closeRequestedAt) => {
      const store = await seed()
      mockStates({ closeRequestedAt, deposit: 1_000n, settled: 100n })
      const close = vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
      vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
        logs: [closedLog(channelId, 350n, 650n)],
      } as never)
      const update = store.updateChannel.bind(store)
      const write = vi.spyOn(store, 'updateChannel').mockImplementation((id, transform) =>
        update(id, (current) => {
          const next = transform(current)
          if (next?.finalized) throw new Error('checkpoint unavailable')
          return next
        }),
      )
      const onSessionSettlement = vi.fn()
      const parameters = {
        channelIds: [channelId],
        client: createSupervisorClient({
          logs: () => [rpcLog(closedLog(channelId, 350n, 650n), 1_000n)],
        }),
        store,
        closeUnsettled: true,
        onSessionSettlement,
      }
      expect((await superviseCloses(parameters)).failed).toBe(1)
      expect(onSessionSettlement).toHaveBeenCalledExactlyOnceWith({
        amount: 350n,
        channelId,
        delta: 250n,
        trigger: 'close',
        txHash,
      })
      write.mockRestore()
      mockStates({ closeRequestedAt: 0, deposit: 0n, settled: 350n })
      expect((await superviseCloses(parameters)).closed).toBe(1)
      expect(close).toHaveBeenCalledTimes(1)
      expect(onSessionSettlement).toHaveBeenCalledTimes(1)
    },
  )

  test('marks a close request without sending a close when nothing is left to capture', async () => {
    const store = await seed({ settledOnChain: 350n })
    mockStates({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 350n })
    const closeOnChain = vi.spyOn(Chain, 'closeOnChain')

    const supervision = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
    })

    expect(closeOnChain).not.toHaveBeenCalled()
    expect(supervision.channels).toEqual([{ channelId, outcome: 'closing' }])
    expect(await store.getChannel(channelId)).toMatchObject({ closeRequestedAt: 1_700n })
  })

  const voucher = { channelId, cumulativeAmount: 500n, signature: '0x1234' } as const
  test.each([
    { name: 'spent settled', settled: 350n, spent: 350n, voucher },
    {
      name: 'a voucher at the settled amount',
      settled: 350n,
      spent: 350n,
      voucher: { ...voucher, cumulativeAmount: 350n },
    },
    { name: 'less spent than settled', settled: 500n, spent: 350n, voucher },
    { name: 'no voucher and nothing spent', settled: 0n, spent: 0n, voucher: null },
  ])(
    'closeSettled closes a channel with nothing left to capture: $name',
    async ({ settled, spent, voucher }) => {
      const store = await seed({
        highestVoucher: voucher,
        highestVoucherAmount: voucher?.cumulativeAmount ?? 0n,
        settledOnChain: settled,
        spent,
      })
      mockStates({ closeRequestedAt: 1_700, deposit: 1_000n, settled })
      const closeOnChain = vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
      vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
        logs: [closedLog(channelId, settled, 1_000n - settled)],
      } as never)

      const supervision = await superviseCloses({
        channelIds: [channelId],
        client: createSupervisorClient(),
        closeSettled: true,
        feeToken,
        store,
      })

      expect(closeOnChain).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        descriptor,
        settled,
        settled,
        '0x',
        tip20ChannelEscrow,
        expect.objectContaining({ account, feeToken }),
      )
      expect(supervision).toMatchObject({
        closed: 1,
        complete: true,
        channels: [{ channelId, outcome: 'closed', txHash }],
      })
      expect(await store.getChannel(channelId)).toMatchObject({
        closeRequestedAt: 0n,
        deposit: 0n,
        finalized: true,
        highestVoucher: voucher,
        settledOnChain: settled,
        spent,
      })
    },
  )

  test('closeSettled still captures spend above the settled amount with the voucher', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 100n })
    const closeOnChain = vi.spyOn(Chain, 'closeOnChain').mockResolvedValue(txHash)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt').mockResolvedValue({
      logs: [closedLog(channelId, 350n, 650n)],
    } as never)

    await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      closeSettled: true,
      store,
    })

    expect(closeOnChain.mock.calls[0]!.slice(2, 5)).toEqual([500n, 350n, '0x1234'])
  })

  test('closeSettled leaves a channel without a close request open', async () => {
    const store = await seed({ settledOnChain: 350n })
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 350n })
    const closeOnChain = vi.spyOn(Chain, 'closeOnChain')

    const supervision = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      closeSettled: true,
      store,
    })

    expect(supervision.channels).toEqual([{ channelId, outcome: 'open' }])
    expect(closeOnChain).not.toHaveBeenCalled()
  })

  test.each([
    ['closed', 350n],
    ['unrecovered', 100n],
  ] as const)(
    'finalizes a %s channel from the close event of its withdrawn deposit',
    async (outcome, paid) => {
      const store = await seed({ closeSupervisedFromBlock: 200n })
      mockStates({ closeRequestedAt: 0, deposit: 0n, settled: 100n })
      const ranges: { fromBlock: bigint; toBlock: bigint }[] = []

      const supervision = await superviseCloses({
        channelIds: [channelId],
        client: createSupervisorClient({
          logs: (range) => {
            ranges.push(range)
            return range.toBlock >= 900n
              ? [rpcLog(closedLog(channelId, paid, 1_000n - paid), 900n)]
              : []
          },
        }),
        logBlockRange: 300n,
        store,
      })

      expect(ranges).toEqual([
        { fromBlock: 200n, toBlock: 499n },
        { fromBlock: 500n, toBlock: 799n },
        { fromBlock: 800n, toBlock: 1_000n },
      ])
      expect(supervision.channels).toEqual([{ channelId, outcome }])
      expect(supervision[outcome]).toBe(1)
      expect(await store.getChannel(channelId)).toMatchObject({
        deposit: 0n,
        finalized: true,
        settledOnChain: paid > 100n ? paid : 100n,
        spent: 350n,
      })
    },
  )

  test('starts the close-event search at the previous complete supervision', async () => {
    const store = await seed({ closeSupervisedFromBlock: 200n })
    mockStates({ closeRequestedAt: 0, deposit: 0n, settled: 100n })
    const ranges: { fromBlock: bigint; toBlock: bigint }[] = []

    await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient({
        logs: (range) => {
          ranges.push(range)
          return [rpcLog(closedLog(channelId, 350n, 650n), 950n)]
        },
      }),
      previousBlock: 900n,
      store,
    })

    expect(ranges).toEqual([{ fromBlock: 900n, toBlock: 1_000n }])
  })

  test('waits for a channel that no supervision has read open and that reads as unfunded', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 0, deposit: 0n, settled: 0n })

    const supervision = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
    })

    expect(supervision).toMatchObject({ complete: true, channels: [{ outcome: 'open' }] })
    expect(await store.getChannel(channelId)).toMatchObject({ finalized: false })
  })

  test('fails a supervised channel that left the escrow without a close event', async () => {
    const store = await seed({ closeSupervisedFromBlock: 900n })
    mockStates({ closeRequestedAt: 0, deposit: 0n, settled: 100n })

    const supervision = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
    })

    expect(supervision).toMatchObject({ complete: false, failed: 1 })
    expect(await store.getChannel(channelId)).toMatchObject({ finalized: false })
  })

  test.each([
    ['reopens a channel whose close request was cancelled', 1_000n, 'cancelled', 0n],
    ['keeps a server close that may still land', 1_999_990n, 'open', 1_999_990n],
  ] as const)('%s', async (_label, closeRequestedAt, outcome, expected) => {
    const store = await seed({ closeRequestedAt })
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })

    const supervision = await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient(),
      store,
    })

    expect(supervision.channels).toEqual([{ channelId, outcome }])
    expect((await store.getChannel(channelId))!.closeRequestedAt).toBe(expected)
  })

  test('records the first block that read a channel open', async () => {
    const store = await seed()
    mockStates({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })

    await superviseCloses({ channelIds: [channelId], client: createSupervisorClient(), store })
    await superviseCloses({
      channelIds: [channelId],
      client: createSupervisorClient({ block: { number: 2_000n, timestamp: 2_000_500n } }),
      store,
    })

    expect((await store.getChannel(channelId))!.closeSupervisedFromBlock).toBe(1_000n)
  })

  test('reads every channel at the pinned block in batches', async () => {
    const ids = [1, 2, 3].map((index) => `0x${index.toString(16).padStart(64, '0')}` as Hex)
    const store = ChannelStore.fromStore(Store.memory())
    for (const id of ids) await store.updateChannel(id, () => channel({ channelId: id }))
    const states = vi
      .spyOn(Chain, 'getChannelStatesBatch')
      .mockImplementation(async (_client, channelIds) =>
        channelIds.map(() => ({ closeRequestedAt: 0, deposit: 1_000n, settled: 100n })),
      )

    const supervision = await superviseCloses({
      batchSize: 2,
      channelIds: (async function* () {
        yield* ids
      })(),
      client: createSupervisorClient(),
      store,
    })

    expect(
      states.mock.calls.map(([, channelIds, , blockNumber]) => [channelIds, blockNumber]),
    ).toEqual([
      [ids.slice(0, 2), 1_000n],
      [ids.slice(2), 1_000n],
    ])
    expect(supervision).toMatchObject({ complete: true, supervised: 3 })
  })

  test('reports finalized and missing channels and fails a batch whose state read fails', async () => {
    const finalizedId = `0x${'0f'.repeat(32)}` as Hex
    const missingId = `0x${'0e'.repeat(32)}` as Hex
    const store = await seed()
    await store.updateChannel(finalizedId, () =>
      channel({ channelId: finalizedId, finalized: true }),
    )
    vi.spyOn(Chain, 'getChannelStatesBatch').mockRejectedValue(new Error('rpc unavailable'))

    const supervision = await superviseCloses({
      channelIds: [finalizedId, missingId, channelId],
      client: createSupervisorClient(),
      store,
    })

    expect(supervision).toMatchObject({ complete: false, failed: 1, supervised: 3 })
    expect(supervision.channels.map(({ outcome }) => outcome)).toEqual([
      'finalized',
      'missing',
      'failed',
    ])
  })
})

describe('maybeSettleScheduled', () => {
  test('settles charges a close made due while the previous settlement was in flight', async () => {
    const store = await seed({
      highestVoucher: { channelId, cumulativeAmount: 300n, signature: '0x1234' },
      highestVoucherAmount: 300n,
      spent: 300n,
    })
    const settleOnChain = vi
      .spyOn(Chain, 'settleOnChain')
      .mockImplementationOnce(async () => {
        // A newer charge lands, then the payer requests a close, which blocks further charges.
        await store.updateChannel(channelId, (current) =>
          current
            ? {
                ...current,
                closeRequestedAt: 1_700n,
                highestVoucher: { channelId, cumulativeAmount: 450n, signature: '0x5678' },
                highestVoucherAmount: 450n,
                spent: 450n,
                units: 4,
              }
            : current,
        )
        return txHash
      })
      .mockResolvedValueOnce(`0x${'bb'.repeat(32)}`)
    vi.spyOn(Chain, 'waitForSuccessfulReceipt')
      .mockResolvedValueOnce({
        blockNumber: 1_001n,
        logs: [settledLog(channelId, 300n, 200n)],
      } as never)
      .mockResolvedValueOnce({
        blockNumber: 1_002n,
        logs: [settledLog(channelId, 450n, 150n)],
      } as never)
    vi.spyOn(Chain, 'getChannelState')
      .mockResolvedValueOnce({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 300n })
      .mockResolvedValueOnce({ closeRequestedAt: 1_700, deposit: 1_000n, settled: 450n })

    const result = await maybeSettleScheduled({
      channel: (await store.getChannel(channelId))!,
      client: createSupervisorClient(),
      schedule: { units: 1 },
      store,
    })

    expect(settleOnChain).toHaveBeenCalledTimes(2)
    expect(settleOnChain.mock.calls[1]?.slice(1, 4)).toEqual([descriptor, 450n, '0x5678'])
    expect(result).toBe(`0x${'bb'.repeat(32)}`)
    expect(await store.getChannel(channelId)).toMatchObject({ settledOnChain: 450n })
  })
})
