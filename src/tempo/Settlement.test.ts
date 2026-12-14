import { Settlement } from 'mppx/tempo'
import { createClient, custom, keccak256 } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Transaction } from 'viem/tempo'
import { expect, test, vi } from 'vp/test'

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
const signed = await account.signTransaction(transaction, { serializer: Transaction.serialize })
const hash = keccak256(signed)
const other = keccak256('0x5678')
const prepare = async () => signed

function setup(status: string, transactionHash = hash, recover = false) {
  const request = vi.fn(async ({ method }) => {
    if (method === 'eth_sendRawTransactionSync' && recover) throw new Error('Disconnected')
    if (method === 'eth_blockNumber') return '0x1'
    return { status, transactionHash, logs: [], blockNumber: '0x1' }
  })
  const client = createClient({ transport: custom({ request }, { retryCount: 0 }) })
  return { client, request }
}

test('preparation failure does not submit', async () => {
  const { client, request } = setup('0x1')
  const cause = new Error('Unable to sign')
  expect(
    await Settlement.broadcast(client, {
      prepare: async () => {
        throw cause
      },
    }),
  ).toEqual({
    status: 'notSubmitted',
    cause,
  })
  expect(request).not.toHaveBeenCalled()
})

for (const recover of [false, true]) {
  test.each([
    ['0x1', hash, 'success'],
    ['0x0', hash, 'reverted'],
    ['0x1', other, 'unknown'],
    ['0x0', other, 'unknown'],
  ] as const)('receipt %s %s with recovery ' + recover, async (status, tx, expected) => {
    const { client, request } = setup(status, tx, recover)
    expect(
      await Settlement.broadcast(client, { prepare, confirmationTimeoutMs: 500 }),
    ).toMatchObject({
      status: expected,
      hash,
    })
    const calls = request.mock.calls.map(([call]) => call)
    expect(calls.filter((c) => c.method === 'eth_sendRawTransactionSync')).toHaveLength(1)
    if (recover)
      expect(calls).toContainEqual({ method: 'eth_getTransactionReceipt', params: [hash] })
  })
}

test('a missing receipt leaves the hash pending without resubmission', async () => {
  const request = vi.fn(async ({ method }) => {
    if (method === 'eth_sendRawTransactionSync') throw new Error('Disconnected')
    if (method === 'eth_blockNumber') return '0x1'
    return null
  })
  const client = createClient({ transport: custom({ request }, { retryCount: 0 }) })
  expect(await Settlement.broadcast(client, { prepare, confirmationTimeoutMs: 50 })).toEqual({
    status: 'unknown',
    hash,
  })
  expect(
    request.mock.calls.filter(([c]) => c.method === 'eth_sendRawTransactionSync'),
  ).toHaveLength(1)
})

test('recovers by the canonical hash when the signer returns a parity byte', async () => {
  expect(signed.slice(-2)).toMatch(/^1[bc]$/)
  const alternate = `${signed.slice(0, -2)}${signed.endsWith('1b') ? '00' : '01'}` as const
  const { client, request } = setup('0x1', hash, true)
  const result = await Settlement.broadcast(client, {
    prepare: async () => alternate as `0x${string}`,
    confirmationTimeoutMs: 500,
  })
  expect(result).toMatchObject({ status: 'success', hash })
  expect(request.mock.calls[0]?.[0].params[0]).toBe(signed)
  expect(request.mock.calls.map(([call]) => call)).toContainEqual({
    method: 'eth_getTransactionReceipt',
    params: [hash],
  })
})

test('invalid envelopes are rejected before submission', async () => {
  const { client, request } = setup('0x1')
  const result = await Settlement.broadcast(client, { prepare: async () => '0x1234' })
  expect(result.status).toBe('notSubmitted')
  expect(request).not.toHaveBeenCalled()
})

test('does not submit until the fee payer has signed', async () => {
  const pending = await account.signTransaction(
    { ...transaction, feePayer: true },
    { serializer: Transaction.serialize },
  )
  const { client, request } = setup('0x1')
  expect((await Settlement.broadcast(client, { prepare: async () => pending })).status).toBe(
    'notSubmitted',
  )
  expect(request).not.toHaveBeenCalled()
})

test('tracks the final fee payer signature', async () => {
  const sponsor = privateKeyToAccount(generatePrivateKey())
  const complete = await account.signTransaction(
    { ...transaction, feePayer: sponsor },
    { serializer: Transaction.serialize },
  )
  const finalHash = keccak256(complete)
  const { client, request } = setup('0x1', finalHash, true)
  expect(
    await Settlement.broadcast(client, {
      prepare: async () => complete,
      confirmationTimeoutMs: 500,
    }),
  ).toMatchObject({ status: 'success', hash: finalHash })
  expect(request.mock.calls.map(([call]) => call)).toContainEqual({
    method: 'eth_getTransactionReceipt',
    params: [finalHash],
  })
})
