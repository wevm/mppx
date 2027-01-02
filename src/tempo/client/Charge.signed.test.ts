import { Challenge, Credential } from 'mppx'
import { Mppx } from 'mppx/client'
import { Charge, Methods } from 'mppx/tempo'
import { TxEnvelopeTempo } from 'ox/tempo'
import { type Address, createClient, custom } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { tempo as tempo_chain } from 'viem/chains'
import { Account } from 'viem/tempo'
import { describe, expect, test, vi } from 'vp/test'

import { charge } from './Charge.js'

const privateKey = `0x${'11'.repeat(32)}` as const
const account = privateKeyToAccount(privateKey)
const currency = '0x20c0000000000000000000000000000000000000'
const recipient = '0x2222222222222222222222222222222222222222'
const splitRecipient = '0x3333333333333333333333333333333333333333'
const other = '0x4444444444444444444444444444444444444444'

// 100_000 gas plus mppx's 5_000, at this price plus viem's 20%: 2_520 base units, 0.00252 of a
// stablecoin.
const maxFeePerGas = 20_000_000_000n

/** A Tempo client whose RPC fills in the fee, and whatever `fill` changes. */
function createRpcClient(fill: Record<string, unknown> = {}) {
  return createClient({
    chain: tempo_chain,
    transport: custom(
      {
        async request({ method, params }) {
          if (method === 'eth_chainId') return '0x1079'
          if (method === 'eth_fillTransaction')
            return {
              raw: '0x',
              tx: {
                ...params[0],
                chainId: '0x1079',
                gas: '0x186a0',
                maxFeePerGas: `0x${maxFeePerGas.toString(16)}`,
                maxPriorityFeePerGas: '0x1',
                nonce: '0x0',
                ...fill,
              },
            }
          throw new Error(`unexpected rpc request: ${method}`)
        },
      },
      { retryCount: 0 },
    ),
  })
}

function paymentRequired(methodDetails: Record<string, unknown> = {}) {
  const challenge = Challenge.from({
    expires: new Date(Date.now() + 60_000).toISOString(),
    id: 'test',
    intent: 'charge',
    method: 'tempo',
    realm: 'api.example.com',
    request: {
      amount: '1000',
      currency,
      methodDetails: { chainId: tempo_chain.id, ...methodDetails },
      recipient,
    },
  })
  return new Response(null, {
    headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
    status: 402,
  })
}

function pay(
  options: Partial<charge.Parameters> = {},
  methodDetails: Record<string, unknown> = {},
  client = createRpcClient(),
) {
  const mppx = Mppx.create({
    methods: [charge({ account, feeToken: currency, getClient: () => client, ...options })],
    polyfill: false,
  })
  return mppx.createCredential(paymentRequired(methodDetails))
}

/** An account whose wallet service signs `change(transaction)` instead of what it was asked to sign. */
function tamperingAccount(change: (transaction: any) => object) {
  return {
    ...account,
    signTransaction: vi.fn((transaction: any, options: any) =>
      account.signTransaction({ ...transaction, ...change(transaction) }, options),
    ),
  } as unknown as typeof account
}

describe('Charge.inspect', () => {
  test('default: reads what the transaction does', async () => {
    const before = Math.floor(Date.now() / 1000)
    const signed = Charge.inspect(
      await pay({}, { splits: [{ amount: '300', recipient: splitRecipient }] }),
    )
    expect(signed).toMatchObject({
      chainId: tempo_chain.id,
      feePayer: false,
      feeToken: currency,
      maxFee: 2_520n,
      transfers: [
        {
          amount: 700n,
          memo: expect.stringMatching(/^0x[0-9a-f]{64}$/),
          to: recipient,
          token: currency,
        },
        { amount: 300n, to: splitRecipient, token: currency },
      ],
    })
    expect(signed.payer?.toLowerCase()).toBe(account.address.toLowerCase())
    expect(signed.calls).toHaveLength(2)
    expect(signed.validBefore).toBeGreaterThan(before)
  })

  test('behavior: the payer has no fee when the server pays it', async () => {
    const signed = Charge.inspect(await pay({}, { feePayer: true }))
    expect(signed).toMatchObject({ feePayer: true, maxFee: undefined })
    expect(signed.payer?.toLowerCase()).toBe(account.address.toLowerCase())
    expect(signed.transfers).toMatchObject([{ amount: 1_000n, to: recipient }])
  })

  test('behavior: lists calls that are not transfers', () => {
    const call = { data: '0x12345678', to: other } as const
    const challenge = Challenge.fromResponse(paymentRequired(), { methods: [Methods.charge] })
    const signature = TxEnvelopeTempo.serialize(
      TxEnvelopeTempo.from({ calls: [call], chainId: tempo_chain.id }),
    )
    const signed = Charge.inspect(
      Credential.from({ challenge, payload: { signature, type: 'transaction' } }),
    )
    expect(signed.calls).toEqual([{ ...call, value: 0n }])
    expect(signed.transfers).toEqual([])
  })

  test('error: other Credentials and unreadable transactions', () => {
    const challenge = Challenge.fromResponse(paymentRequired())
    const inspect = (payload: object, overrides: object = {}) =>
      Charge.inspect(
        Credential.from({ challenge: { ...challenge, ...overrides } as never, payload }),
      )
    expect(() => inspect({ hash: '0x', type: 'hash' })).toThrow('not `hash`')
    expect(() => inspect({ signature: '0x', type: 'proof' })).toThrow('not `proof`')
    expect(() => inspect({ spt: 'spt' }, { method: 'stripe' })).toThrow('not stripe/charge')
    expect(() => inspect({ signature: '0xdeadbeef', type: 'transaction' })).toThrow(
      'Cannot read the signed transaction',
    )
  })
})

describe('signed transaction check', () => {
  test('behavior: accepts a remote signer and an access key', async () => {
    const remote = Account.fromSecp256k1(privateKey)
    const accessKey = Account.fromSecp256k1(`0x${'22'.repeat(32)}`, { access: remote })
    for (const signer of [remote, accessKey]) {
      const signed = Charge.inspect(await pay({ account: signer }))
      expect(signed.payer?.toLowerCase()).toBe(account.address.toLowerCase())
    }
  })

  const redirect = (transaction: { calls: readonly { data: string; to: Address }[] }) => ({
    calls: transaction.calls.map((call) => ({
      ...call,
      data: call.data.replace(recipient.slice(2), other.slice(2)),
    })),
  })
  test.each([
    ['another recipient', redirect, 'calls'],
    [
      'an extra call',
      ({ calls }: any) => ({ calls: [...calls, { data: '0x', to: other }] }),
      'calls',
    ],
    ['native value', ({ calls }: any) => ({ calls: [{ ...calls[0], value: 1n }] }), 'calls'],
    ['another chain', () => ({ chainId: 1 }), 'chain ID'],
    ['no expiry', () => ({ validBefore: undefined }), 'expiry'],
    ['a later expiry', ({ validBefore }: any) => ({ validBefore: validBefore + 60 }), 'expiry'],
  ])('error: refuses a transaction signed with %s', async (_name, change, mismatch) => {
    await expect(pay({ account: tamperingAccount(change) })).rejects.toThrow(
      `The signed transaction's ${mismatch} doesn't match the Tempo charge`,
    )
  })

  test('error: refuses a transaction another account signed', async () => {
    const signer = privateKeyToAccount(`0x${'33'.repeat(32)}`)
    const swapped = { ...account, signTransaction: signer.signTransaction } as typeof account
    await expect(pay({ account: swapped })).rejects.toThrow("payer doesn't match")
  })
})

describe('maxFee', () => {
  test('behavior: bounds the network fee before signing', async () => {
    const signer = tamperingAccount(() => ({}))
    await expect(pay({ account: signer, maxFee: '0.002519' })).rejects.toThrow(
      'network fee of up to 0.00252 exceeds maxFee',
    )
    expect(signer.signTransaction).not.toHaveBeenCalled()
    expect(Charge.inspect(await pay({ maxFee: '0.00252' })).maxFee).toBe(2_520n)
  })

  test('error: refuses a fee the signer raised', async () => {
    const signer = tamperingAccount(() => ({ maxFeePerGas: maxFeePerGas * 2n }))
    await expect(pay({ account: signer, maxFee: '0.00252' })).rejects.toThrow(
      "network fee doesn't match",
    )
  })

  test('error: refuses a fee payer the signer added', async () => {
    const signer = tamperingAccount(() => ({ feePayer: true, maxFeePerGas: maxFeePerGas * 2n }))
    await expect(pay({ account: signer, maxFee: '0.00252' })).rejects.toThrow(
      "network fee doesn't match",
    )
  })

  test('error: refuses a fee the signer moved from the fee payer to the account', async () => {
    const signer = tamperingAccount(() => ({
      feePayer: undefined,
      feeToken: currency,
      maxFeePerGas: maxFeePerGas * 2n,
    }))
    await expect(pay({ account: signer, maxFee: '0.00252' }, { feePayer: true })).rejects.toThrow(
      "network fee doesn't match",
    )
  })

  test('behavior: ignores the fee of a sponsored charge', async () => {
    const signed = Charge.inspect(await pay({ maxFee: '0' }, { feePayer: true }))
    expect(signed.feePayer).toBe(true)
  })

  test('behavior: skips a push-only offer for one it can bound', async () => {
    const mppx = Mppx.create({
      methods: [
        charge({ account, feeToken: currency, getClient: () => createRpcClient(), maxFee: '0.01' }),
      ],
      polyfill: false,
    })
    const challenges = [['push'], ['pull', 'push']].map((supportedModes) =>
      paymentRequired({ supportedModes }).headers.get('WWW-Authenticate'),
    )
    const response = new Response(null, {
      headers: { 'WWW-Authenticate': challenges.join(', ') },
      status: 402,
    })
    expect(Charge.inspect(await mppx.createCredential(response)).maxFee).toBe(2_520n)
  })

  test('error: refuses payments it cannot bound', async () => {
    expect(() => charge({ maxFee: '0.01', mode: 'push' })).toThrow("maxFee requires `mode: 'pull'`")
    await expect(pay({ maxFee: '0.01' }, { supportedModes: ['push'] })).rejects.toThrow(
      'maxFee requires pull mode',
    )
    expect(() => charge({ maxFee: '0.0000001' })).toThrow()
    expect(() => charge({ maxFee: '-1' })).toThrow()
  })
})
