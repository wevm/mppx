import { Settlement } from 'mppx/tempo'
import { createClient, custom, keccak256 } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Transaction } from 'viem/tempo'
import { describe, expect, test, vi } from 'vp/test'

const account = privateKeyToAccount(generatePrivateKey())
const transaction = {
  type: 'tempo',
  chainId: 42431,
  calls: [{ to: account.address }],
  nonce: 0,
  gas: 100_000n,
  maxFeePerGas: 1_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
} as const
const serializedTransaction = await account.signTransaction(transaction, {
  serializer: Transaction.serialize,
})
const hash = keccak256(serializedTransaction)

const receipt = (status: string, transactionHash = hash) => ({
  blockNumber: '0x1',
  logs: [],
  status,
  transactionHash,
})

function setup(handlers: { send: () => unknown; lookup?: () => unknown }) {
  const request = vi.fn(async ({ method }: { method: string }) => {
    if (method === 'eth_sendRawTransactionSync') return handlers.send()
    if (method === 'eth_getTransactionReceipt') return handlers.lookup?.() ?? null
    if (method === 'eth_blockNumber') return '0x1'
    throw new Error(`unexpected ${method}`)
  })
  const client = createClient({
    pollingInterval: 10,
    transport: custom({ request }, { retryCount: 0 }),
  })
  const sends = () =>
    request.mock.calls.filter(([call]) => call.method === 'eth_sendRawTransactionSync').length
  return { client, request, sends }
}

describe('broadcast', () => {
  test.each([
    ['0x1', 'success'],
    ['0x0', 'reverted'],
  ] as const)('reports the send receipt (%s)', async (status, expected) => {
    const { client } = setup({ send: () => receipt(status) })
    expect(await Settlement.broadcast(client, { serializedTransaction })).toMatchObject({
      status: expected,
      hash,
    })
  })

  test('recovers the receipt by hash after a send error, without sending again', async () => {
    const { client, sends } = setup({
      send: () => {
        throw new Error('Disconnected')
      },
      lookup: () => receipt('0x1'),
    })
    expect(
      await Settlement.broadcast(client, { serializedTransaction, timeout: 500 }),
    ).toMatchObject({ status: 'success', hash })
    expect(sends()).toBe(1)
  })

  test('ignores a receipt for another transaction', async () => {
    const { client } = setup({ send: () => receipt('0x1', keccak256('0x1234')) })
    expect(
      await Settlement.broadcast(client, { serializedTransaction, timeout: 100 }),
    ).toMatchObject({ status: 'unknown', hash })
  })

  test('returns unknown when no receipt arrives in time', async () => {
    const { client, sends } = setup({ send: () => new Promise(() => {}) })
    expect(await Settlement.broadcast(client, { serializedTransaction, timeout: 100 })).toEqual({
      status: 'unknown',
      hash,
    })
    expect(sends()).toBe(1)
  })

  test.each([Number.NaN, 0, -1, 1.5, Number.POSITIVE_INFINITY])(
    'refuses an invalid timeout before sending (%s)',
    async (timeout) => {
      const { client, request } = setup({ send: () => receipt('0x1') })
      await expect(
        Settlement.broadcast(client, { serializedTransaction, timeout }),
      ).rejects.toThrow(RangeError)
      expect(request).not.toHaveBeenCalled()
    },
  )

  test.each([
    ['no transaction hash', { blockNumber: '0x1', logs: [], status: '0x1' }],
    ['no status', { blockNumber: '0x1', logs: [], transactionHash: hash }],
  ])('treats a receipt with %s as unknown', async (_, malformed) => {
    const { client } = setup({ send: () => malformed, lookup: () => malformed })
    expect(await Settlement.broadcast(client, { serializedTransaction, timeout: 100 })).toEqual({
      status: 'unknown',
      hash,
    })
  })

  test('sends and tracks the canonical encoding', async () => {
    expect(serializedTransaction.slice(-2)).toMatch(/^1[bc]$/)
    const parity =
      `${serializedTransaction.slice(0, -2)}${serializedTransaction.endsWith('1b') ? '00' : '01'}` as `0x${string}`
    const { client, request } = setup({ send: () => receipt('0x1') })
    expect(await Settlement.broadcast(client, { serializedTransaction: parity })).toMatchObject({
      status: 'success',
      hash,
    })
    expect(request.mock.calls[0]?.[0]).toMatchObject({ params: [serializedTransaction] })
  })

  test('refuses a transaction still waiting for its fee payer signature', async () => {
    const unsigned = await account.signTransaction(
      { ...transaction, feePayer: true },
      { serializer: Transaction.serialize },
    )
    const { client, request } = setup({ send: () => receipt('0x1') })
    await expect(Settlement.broadcast(client, { serializedTransaction: unsigned })).rejects.toThrow(
      'fully signed',
    )
    expect(request).not.toHaveBeenCalled()
  })
})
