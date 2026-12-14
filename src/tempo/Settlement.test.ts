import { Settlement } from 'mppx/tempo'
import { createClient, custom, keccak256 } from 'viem'
import { expect, test, vi } from 'vp/test'

const signed = '0x1234'
const hash = keccak256(signed)
const other = keccak256('0x5678')
const prepare = async () => signed as typeof signed

function setup(status: string, transactionHash = hash, recover = false) {
  const request = vi.fn(async ({ method, params }) => {
    if (method === 'eth_sendRawTransactionSync' && recover) throw new Error('Disconnected')
    if (method === 'eth_getTransactionReceipt' && params[0] !== hash) throw new Error('Wrong hash')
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
