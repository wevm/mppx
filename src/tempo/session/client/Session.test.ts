import {
  type Address,
  type Hex,
  createClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Account as TempoAccount, Secp256k1, Transaction } from 'viem/tempo'
import { defineToken } from 'viem/tokens'
import { describe, expect, test, vi } from 'vp/test'

import { serialize as serializeChallenge, type Challenge } from '../../../Challenge.js'
import * as Fetch from '../../../client/internal/Fetch.js'
import * as MethodChallenge from '../../../client/internal/MethodChallenge.js'
import * as MethodResponse from '../../../client/internal/MethodResponse.js'
import * as Mppx from '../../../client/Mppx.js'
import * as Constants from '../../../Constants.js'
import * as Credential from '../../../Credential.js'
import * as Errors from '../../../Errors.js'
import * as z from '../../../zod.js'
import { tempo } from '../../client/Methods.js'
import * as AutoSwap from '../../internal/auto-swap.js'
import * as Methods from '../../Methods.js'
import * as Channel from '../precompile/Channel.js'
import { escrowAbi } from '../precompile/escrow.abi.js'
import { tip20ChannelEscrow } from '../precompile/Protocol.js'
import * as Types from '../precompile/Protocol.js'
import * as Voucher from '../precompile/Voucher.js'
import { channelKey, createChannelStore, entryKey, persistChannel } from './ChannelStore.js'
import { session } from './Session.js'

const account = privateKeyToAccount(
  '0xac0974bec39a17e36ba6a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
)
const chainId = 42431
const client = createClient({
  account,
  chain: { id: chainId } as never,
  transport: custom(
    {
      async request(args) {
        if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
        if (args.method === 'eth_getTransactionCount') return '0x0'
        if (args.method === 'eth_estimateGas') return '0x5208'
        if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
        if (args.method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
        if (args.method === 'eth_call')
          return encodeFunctionResult({
            abi: escrowAbi,
            functionName: 'getChannelState',
            result: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
          })
        throw new Error(`unexpected rpc request: ${args.method}`)
      },
    },
    { retryCount: 0 },
  ),
})

const descriptor = {
  payer: account.address,
  payee: '0x0000000000000000000000000000000000000002' as Address,
  operator: '0x0000000000000000000000000000000000000000' as Address,
  token: '0x0000000000000000000000000000000000000003' as Address,
  salt: `0x${'11'.repeat(32)}` as `0x${string}`,
  authorizedSigner: account.address,
  expiringNonceHash: `0x${'22'.repeat(32)}` as `0x${string}`,
} satisfies Channel.ChannelDescriptor

async function signedHighestVoucher(channelId: Hex, cumulativeAmount: bigint) {
  const signature = await Voucher.signVoucher(
    client,
    account,
    { channelId, cumulativeAmount },
    tip20ChannelEscrow,
    chainId,
  )
  return { channelId, cumulativeAmount: cumulativeAmount.toString(), signature }
}

type SessionChallenge = Challenge<
  z.output<typeof Methods.session.schema.request>,
  typeof Methods.session.intent,
  typeof Methods.session.name
>

const defaultChannelKey = channelKey({
  chainId,
  escrow: tip20ChannelEscrow,
  payee: descriptor.payee,
  token: descriptor.token,
})

function makeChallenge(overrides: Partial<SessionChallenge['request']> = {}): SessionChallenge {
  const request: SessionChallenge['request'] = {
    amount: '100',
    currency: descriptor.token,
    recipient: descriptor.payee,
    unitType: 'request',
    methodDetails: { chainId, escrowContract: tip20ChannelEscrow },
  }

  return {
    id: 'test-id',
    realm: 'example.com',
    method: 'tempo',
    intent: 'session',
    request: Object.assign(request, overrides),
  }
}

function makeSessionChallenge(
  overrides: Partial<SessionChallenge['request']> = {},
): SessionChallenge {
  return makeChallenge({
    ...overrides,
    methodDetails: {
      chainId,
      escrowContract: tip20ChannelEscrow,
      sessionProtocol: Constants.SessionProtocols.v2,
      ...overrides.methodDetails,
    },
  })
}

function paymentRequired(challenge: SessionChallenge, headers?: HeadersInit): Response {
  const responseHeaders = new Headers(headers)
  responseHeaders.set(Constants.Headers.wwwAuthenticate, serializeChallenge(challenge))
  return new Response(null, {
    headers: responseHeaders,
    status: 402,
  })
}

function withSnapshot(
  payload: Types.SessionCredentialPayload,
  acceptedCumulative?: string,
): SessionChallenge {
  if (payload.action !== 'open') throw new Error('expected open credential')
  return {
    ...makeSessionChallenge({
      methodDetails: {
        chainId,
        escrowContract: tip20ChannelEscrow,
        sessionProtocol: Constants.SessionProtocols.v2,
        sessionSnapshot: {
          acceptedCumulative: acceptedCumulative ?? payload.cumulativeAmount,
          chainId,
          channelId: payload.channelId,
          deposit: '1000',
          descriptor: payload.descriptor,
          escrow: tip20ChannelEscrow,
          requiredCumulative: '200',
          settled: '0',
          spent: payload.cumulativeAmount,
        },
      },
    }),
    id: 'replacement-id',
  }
}

function makeSessionMethod(
  channelStore = createChannelStore(),
  parameters: Partial<session.Parameters> = {},
) {
  return session({
    account,
    channelStore,
    decimals: 0,
    getClient: () => client,
    maxDeposit: '1000',
    origin: 'https://example.com',
    ...parameters,
  })
}

function makeSessionFetch(
  fetch: typeof globalThis.fetch,
  channelStore = createChannelStore(),
  maxPaymentRetries?: number,
) {
  return Fetch.from({
    fetch,
    maxPaymentRetries,
    methods: [makeSessionMethod(channelStore)],
  })
}

function deserialize(credential: string) {
  return Credential.deserialize(credential).payload as Types.SessionCredentialPayload
}

function deserializeCredential(credential: string) {
  return Credential.deserialize<Types.SessionCredentialPayload>(credential)
}

function openArgs(payload: Types.SessionCredentialPayload) {
  if (payload.action !== 'open') throw new Error('expected open payload')
  const transaction = Transaction.deserialize(payload.transaction)
  if (!('calls' in transaction)) throw new Error('expected tempo calls')
  const calls = transaction.calls as readonly { to?: Address; data?: `0x${string}` }[]
  const call = calls[0]!
  const decoded = decodeFunctionData({ abi: escrowAbi, data: call.data! })
  if (decoded.functionName !== 'open') throw new Error('expected open call')
  return decoded.args
}

function openDeposit(payload: Types.SessionCredentialPayload): bigint {
  return openArgs(payload)[3]
}

function transactionCalls(payload: Types.SessionCredentialPayload) {
  if (payload.action !== 'open' && payload.action !== 'topUp')
    throw new Error('expected transaction payload')
  const transaction = Transaction.deserialize(payload.transaction)
  if (!('calls' in transaction)) throw new Error('expected tempo calls')
  return transaction.calls as readonly { to?: Address; data?: `0x${string}` }[]
}

function transactionFeeToken(transaction: `0x${string}`) {
  return (
    Transaction.deserialize(
      transaction as Transaction.TransactionSerializedTempo,
    ) as Transaction.TransactionSerializableTempo
  ).feeToken
}

describe('precompile client session', () => {
  test('handles only TIP-1034 session challenges', () => {
    const method = session({ account, getClient: () => client })

    expect(
      method.canHandleChallenge?.({
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionProtocol: Constants.SessionProtocols.v2,
          },
        }),
      }),
    ).toBe(true)
    expect(method.canHandleChallenge?.({ challenge: makeChallenge() })).toBe(false)
    expect(
      method.canHandleChallenge?.({
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionProtocol: Constants.SessionProtocols.v1,
          },
        }),
      }),
    ).toBe(false)
  })

  test('uses an advertised fee-token override for direct opens', async () => {
    const feeToken = '0x0000000000000000000000000000000000000005' as Address
    const payload = deserialize(
      await session({ account, decimals: 0, getClient: () => client }).createCredential({
        challenge: makeSessionChallenge({
          methodDetails: { chainId, escrowContract: tip20ChannelEscrow, feeToken },
        }),
        context: {},
      }),
    )
    if (payload.action !== 'open') throw new Error('expected open payload')

    expect(transactionFeeToken(payload.transaction)).toBe(feeToken.toLowerCase())
  })

  test('uses an advertised fee-token override for direct top-ups', async () => {
    const feeToken = '0x0000000000000000000000000000000000000005' as Address
    const payload = deserialize(
      await session({ account, decimals: 0, getClient: () => client }).createCredential({
        challenge: makeSessionChallenge({
          methodDetails: { chainId, escrowContract: tip20ChannelEscrow, feeToken },
        }),
        context: { action: 'topUp', additionalDepositRaw: '100', descriptor },
      }),
    )
    if (payload.action !== 'topUp') throw new Error('expected top-up payload')

    expect(transactionFeeToken(payload.transaction)).toBe(feeToken.toLowerCase())
  })

  test('drives paid SSE responses with a supplied credential', async () => {
    const challenge = makeChallenge({
      suggestedDeposit: '100',
      methodDetails: {
        chainId,
        escrowContract: tip20ChannelEscrow,
        sessionProtocol: Constants.SessionProtocols.v2,
      },
    })
    const channelStore = createChannelStore()
    const parameters = {
      account,
      channelStore,
      decimals: 0,
      getClient: () => client,
      maxDeposit: '300',
      origin: 'https://example.com',
    } as const
    // The response handler must follow the credential selected by `onChallenge`.
    const externalCredential = await session(parameters).createCredential({
      challenge,
      context: {},
    })
    let useExternalCredential = true
    const actions: Types.SessionCredentialPayload['action'][] = []
    const rawFetch: typeof globalThis.fetch = async (_input, init) => {
      const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
      if (!authorization)
        return new Response(null, {
          status: 402,
          headers: { [Constants.Headers.wwwAuthenticate]: serializeChallenge(challenge) },
        })

      const payload = deserialize(authorization)
      actions.push(payload.action)
      if (init?.method === 'POST' || payload.action === 'open')
        return new Response(null, { status: 204 })
      if (payload.action !== 'voucher') throw new Error('expected voucher')

      const receipt = Types.createSessionReceipt({
        acceptedCumulative: 200n,
        challengeId: challenge.id,
        channelId: payload.channelId,
        spent: 200n,
      })
      return new Response(
        [
          Types.formatMessageEvent('first'),
          Types.formatNeedVoucherEvent({
            acceptedCumulative: '100',
            channelId: payload.channelId,
            deposit: '100',
            requiredCumulative: '200',
          }),
          Types.formatMessageEvent('second'),
          Types.formatReceiptEvent(receipt),
        ].join(''),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }
    const fetch = Fetch.from({
      fetch: rawFetch,
      methods: [session(parameters)],
      async onChallenge() {
        if (!useExternalCredential) return undefined
        useExternalCredential = false
        return externalCredential
      },
    })

    const response = await fetch('https://example.com/stream', {
      headers: { accept: 'text/event-stream' },
    })

    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(await response.text()).toBe(
      `${Types.formatMessageEvent('first')}${Types.formatMessageEvent('second')}`,
    )
    expect(actions).toEqual(['open', 'topUp', 'voucher', 'voucher'])
  })

  test('tops up before signing plain HTTP vouchers through Fetch.from', async () => {
    const challenge = makeChallenge({
      suggestedDeposit: '100',
      methodDetails: {
        chainId,
        escrowContract: tip20ChannelEscrow,
        sessionProtocol: Constants.SessionProtocols.v2,
      },
    })
    const actions: Types.SessionCredentialPayload['action'][] = []
    const paidRequests: {
      body: BodyInit | null
      header: string | null
      method: string | undefined
    }[] = []
    const vouchers: string[] = []
    let opened: Extract<Types.SessionCredentialPayload, { action: 'open' }> | undefined
    const paymentRequired = () =>
      new Response(null, {
        status: 402,
        headers: { [Constants.Headers.wwwAuthenticate]: serializeChallenge(challenge) },
      })
    const rawFetch: typeof globalThis.fetch = async (_input, init) => {
      const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
      if (!authorization) return paymentRequired()

      const payload = deserialize(authorization)
      actions.push(payload.action)
      if (payload.action === 'open') {
        opened = payload
        return new Response('opened')
      }
      if (payload.action === 'topUp') return new Response(null, { status: 204 })
      if (payload.action !== 'voucher' || !opened) throw new Error('expected open voucher')
      vouchers.push(authorization)
      if (vouchers.length === 1) return paymentRequired()

      paidRequests.push({
        body: init?.body ?? null,
        header: new Headers(init?.headers).get('x-test'),
        method: init?.method,
      })
      return new Response('paid')
    }
    const fetch = Fetch.from({
      fetch: rawFetch,
      methods: [
        session({
          account,
          decimals: 0,
          getClient: () => client,
          maxDeposit: '300',
        }),
      ],
    })

    expect(await (await fetch('https://example.com/resource')).text()).toBe('opened')
    const response = await fetch('https://example.com/resource', {
      body: 'request-body',
      headers: { 'x-test': 'preserved' },
      method: 'POST',
    })

    expect(await response.text()).toBe('paid')
    expect(actions).toEqual(['open', 'topUp', 'voucher', 'voucher'])
    expect(new Set(vouchers).size).toBe(1)
    expect(paidRequests).toEqual([{ body: 'request-body', header: 'preserved', method: 'POST' }])
  })

  test('refuses session challenges while spending options are set', async () => {
    const challenge = makeSessionChallenge({ suggestedDeposit: '100' })
    const credentials: (string | null)[] = []
    const rawFetch: typeof globalThis.fetch = async (_input, init) => {
      const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
      credentials.push(authorization)
      return authorization ? new Response('opened') : paymentRequired(challenge)
    }
    const signTransaction = vi.spyOn(account, 'signTransaction')
    const signTypedData = vi.spyOn(account, 'signTypedData')
    const authorize = vi.fn()
    const fund = vi.fn(async () => {})
    const pay = (options: Pick<Fetch.from.Config, 'authorize' | 'funders' | 'maxPayment'>) =>
      Fetch.from({
        ...options,
        fetch: rawFetch,
        methods: [session({ account, decimals: 0, getClient: () => client, maxDeposit: '300' })],
      })('https://example.com/resource')
    try {
      for (const options of [
        { maxPayment: [{ network: `eip155:${chainId}`, asset: descriptor.token, amount: 1_000n }] },
        { authorize },
        { funders: [{ fund }] },
      ])
        await expect(pay(options)).rejects.toMatchObject({
          name: 'PaymentLimitExceededError',
          reason: 'intent',
        })
      // No channel was opened, signed or sent.
      expect(credentials).toEqual([null, null, null])
      expect(signTransaction).not.toHaveBeenCalled()
      expect(signTypedData).not.toHaveBeenCalled()
      expect(authorize).not.toHaveBeenCalled()
      expect(fund).not.toHaveBeenCalled()

      // Without spending options, the session opens as before.
      expect(await (await pay({})).text()).toBe('opened')
      expect(deserialize(credentials.at(-1)!).action).toBe('open')
      expect(signTransaction.mock.calls.length + signTypedData.mock.calls.length).toBeGreaterThan(0)
    } finally {
      signTransaction.mockRestore()
      signTypedData.mockRestore()
    }
  })

  test('does not open again when a replacement challenge leaves the open unacknowledged', async () => {
    const challenge = makeSessionChallenge({ suggestedDeposit: '1000' })
    const replacement = { ...challenge, id: 'replacement-id' }
    const channelStore = createChannelStore()
    const credentials: string[] = []
    const failed = vi.fn()
    const eventDispatcher = Fetch.createEventDispatcher()
    eventDispatcher.on('payment.failed', failed)
    const fetch = Fetch.from({
      eventDispatcher,
      fetch: async (_input, init) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization) return paymentRequired(challenge)
        credentials.push(authorization)
        return paymentRequired(replacement)
      },
      methods: [makeSessionMethod(channelStore)],
    })

    const error = await fetch('https://example.com/resource').catch((error) => error)
    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(error.challenge.id).toBe(challenge.id)
    expect(error.credential).toBe(credentials[0])
    expect(credentials.map((credential) => deserialize(credential).action)).toEqual(['open'])
    expect(failed).toHaveBeenCalledOnce()
    expect(await channelStore.get(defaultChannelKey)).toBeUndefined()
  })

  test.each([
    ['a Credential created with another context', 'context'],
    ['another Credential', 'credential'],
  ] as const)('does not drop an unacknowledged open for %s', async (_name, replacement) => {
    const challenge = makeSessionChallenge({ suggestedDeposit: '1000' })
    const channelStore = createChannelStore()
    const credentials: string[] = []
    let rounds = 0
    const fetch = Fetch.from({
      fetch: async (_input, init) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization) return paymentRequired(challenge)
        credentials.push(authorization)
        if (credentials.length === 1) return paymentRequired(challenge)
        return new Response('paid')
      },
      methods: [makeSessionMethod(channelStore)],
      onChallenge: async (_challenge, { createCredential }) => {
        if (++rounds === 1) return undefined
        if (replacement === 'context') return createCredential({ account } as never)
        return Credential.serialize(
          Credential.from({ challenge, payload: { action: 'voucher' } as never }),
        )
      },
    })

    const error = await fetch('https://example.com/resource').catch((error) => error)
    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(error.credential).toBe(credentials[0])
    expect(credentials.map((credential) => deserialize(credential).action)).toEqual(['open'])
    expect(await channelStore.get(defaultChannelKey)).toBeUndefined()
  })

  test('does not resend a dropped open after a listener catches the replacement error', async () => {
    const challenge = makeSessionChallenge({ suggestedDeposit: '1000' })
    const channelStore = createChannelStore()
    const credentials: string[] = []
    const eventDispatcher = Fetch.createEventDispatcher()
    eventDispatcher.on('challenge.received', async ({ createCredential }) => {
      if (credentials.length > 0) await createCredential({ account } as never).catch(() => {})
    })
    const fetch = Fetch.from({
      eventDispatcher,
      fetch: async (_input, init) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization) return paymentRequired(challenge)
        credentials.push(authorization)
        if (credentials.length === 1) return paymentRequired(challenge)
        return new Response('paid')
      },
      methods: [makeSessionMethod(channelStore)],
      onChallenge: async () => credentials[0],
    })

    const error = await fetch('https://example.com/resource').catch((error) => error)
    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(error.credential).toBe(credentials[0])
    expect(credentials).toHaveLength(1)
  })

  test('continues with a voucher when a replacement challenge acknowledges the open', async () => {
    const challenge = makeSessionChallenge({ suggestedDeposit: '1000' })
    const channelStore = createChannelStore()
    const actions: Types.SessionCredentialPayload['action'][] = []
    const fetch = makeSessionFetch(async (_input, init) => {
      const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
      if (!authorization) return paymentRequired(challenge)
      const payload = deserialize(authorization)
      actions.push(payload.action)
      if (payload.action === 'open') return paymentRequired(withSnapshot(payload))
      return new Response('paid')
    }, channelStore)

    expect(await (await fetch('https://example.com/resource')).text()).toBe('paid')
    expect(actions).toEqual(['open', 'voucher'])
    expect(await channelStore.get(defaultChannelKey)).toMatchObject({ opened: true })
  })

  test('retries an open after the paid request throws', async () => {
    const challenge = makeSessionChallenge({ suggestedDeposit: '1000' })
    const actions: Types.SessionCredentialPayload['action'][] = []
    const fetch = makeSessionFetch(async (_input, init) => {
      const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
      if (!authorization) return paymentRequired(challenge)
      actions.push(deserialize(authorization).action)
      throw new Error('paid request failed')
    })

    await expect(fetch('https://example.com/resource')).rejects.toThrow('paid request failed')
    await expect(fetch('https://example.com/resource')).rejects.toThrow('paid request failed')
    expect(actions).toEqual(['open', 'open'])
  })

  test('keeps an open acknowledged by a payment receipt', async () => {
    const challenge = makeSessionChallenge({ suggestedDeposit: '1000' })
    const channelStore = createChannelStore()
    const actions: Types.SessionCredentialPayload['action'][] = []
    const credentials: string[] = []
    let paidRequests = 0
    const fetch = makeSessionFetch(async (_input, init) => {
      const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
      if (!authorization) return paymentRequired(challenge)
      const payload = deserialize(authorization)
      actions.push(payload.action)
      credentials.push(authorization)
      if (++paidRequests === 1) return paymentRequired(challenge)
      if (paidRequests > 2) return new Response('rejected', { status: 500 })
      return paymentRequired(challenge, {
        [Constants.Headers.paymentReceipt]: Types.serializeSessionReceipt(
          Types.createSessionReceipt({
            acceptedCumulative: 100n,
            challengeId: challenge.id,
            channelId: payload.channelId,
            spent: 100n,
          }),
        ),
      })
    }, channelStore)

    expect((await fetch('https://example.com/resource')).status).toBe(500)
    expect(actions).toEqual(['open', 'open', 'voucher'])
    expect(credentials[0]).toBe(credentials[1])
    expect(await channelStore.get(defaultChannelKey)).toMatchObject({ opened: true })
  })

  test.each([
    [
      'keeps an open acknowledged by the final session snapshot',
      undefined,
      ['open', 'voucher'],
      true,
    ],
    [
      'fails closed on malformed acknowledgement snapshots without leaking the open lock',
      'not-a-number',
      ['open', 'open'],
      undefined,
    ],
  ])('%s', async (_name, acceptedCumulative, expectedActions, expectedOpened) => {
    const challenge = makeSessionChallenge({ suggestedDeposit: '1000' })
    const channelStore = createChannelStore()
    const actions: Types.SessionCredentialPayload['action'][] = []
    let paidRequests = 0
    const fetch = makeSessionFetch(
      async (_input, init) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization) return paymentRequired(challenge)
        const payload = deserialize(authorization)
        actions.push(payload.action)
        if (++paidRequests > 1) return new Response('rejected', { status: 500 })
        return paymentRequired(withSnapshot(payload, acceptedCumulative))
      },
      channelStore,
      1,
    )

    expect((await fetch('https://example.com/resource')).status).toBe(402)
    expect((await fetch('https://example.com/resource')).status).toBe(500)
    expect(actions).toEqual(expectedActions)
    expect((await channelStore.get(defaultChannelKey))?.opened).toBe(expectedOpened)
  })

  test('keeps an acknowledged open when challenge ordering throws', async () => {
    const challenge = makeSessionChallenge({ suggestedDeposit: '1000' })
    const channelStore = createChannelStore()
    const actions: Types.SessionCredentialPayload['action'][] = []
    let ordered = 0
    let paidRequests = 0
    const fetch = Fetch.from({
      fetch: async (_input, init) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization) return paymentRequired(challenge)
        const payload = deserialize(authorization)
        actions.push(payload.action)
        if (++paidRequests > 1) return new Response('paid')
        return paymentRequired(withSnapshot(payload))
      },
      methods: [makeSessionMethod(channelStore)],
      orderChallenges(candidates) {
        if (++ordered === 2) throw new Error('ordering failed')
        return candidates
      },
    })

    await expect(fetch('https://example.com/resource')).rejects.toThrow('ordering failed')
    expect(await (await fetch('https://example.com/resource')).text()).toBe('paid')
    expect(actions).toEqual(['open', 'voucher'])
    expect(await channelStore.get(defaultChannelKey)).toMatchObject({ opened: true })
  })

  test('serializes concurrent opens against the committed channel', async () => {
    const challenge = makeSessionChallenge()
    const backingStore = createChannelStore()
    const actions: Types.SessionCredentialPayload['action'][] = []
    const vouchers: bigint[] = []
    const firstGate = Promise.withResolvers<void>()
    const firstRequest = Promise.withResolvers<void>()
    const waitersReady = Promise.withResolvers<void>()
    let missingReads = 0
    const channelStore = {
      delete: (key: string) => backingStore.delete(key),
      async get(key: string) {
        const entry = await backingStore.get(key)
        if (!entry && ++missingReads === 4) waitersReady.resolve()
        return entry
      },
      set: (entry: Parameters<typeof backingStore.set>[0]) => backingStore.set(entry),
    }
    const fetch = Fetch.from({
      fetch: async (input, init) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization) return paymentRequired(challenge)
        const payload = deserialize(authorization)
        actions.push(payload.action)
        if (payload.action === 'topUp') return new Response(null, { status: 204 })
        if (payload.action === 'voucher') vouchers.push(BigInt(payload.cumulativeAmount))
        if (input.toString().endsWith('/first')) {
          firstRequest.resolve()
          await firstGate.promise
          return new Response('paid')
        }
        return new Response('rejected', { status: 500 })
      },
      methods: [makeSessionMethod(channelStore)],
    })

    const first = fetch('https://example.com/first')
    await firstRequest.promise
    const second = fetch('https://example.com/second')
    const third = fetch('https://example.com/third')
    await waitersReady.promise
    firstGate.resolve()

    expect((await first).status).toBe(200)
    expect((await second).status).toBe(500)
    expect((await third).status).toBe(500)
    expect(actions).toEqual(['open', 'topUp', 'voucher', 'topUp', 'voucher'])
    expect(vouchers).toEqual([200n, 300n])
    expect(await channelStore.get(defaultChannelKey)).toMatchObject({ opened: true })
  })

  test('serializes concurrent vouchers for an already-open channel', async () => {
    const channelStore = createChannelStore()
    await makeSessionMethod(channelStore).createCredential({
      challenge: makeChallenge(),
      context: {},
    })

    const firstPlan = Promise.withResolvers<void>()
    const releaseFirstPlan = Promise.withResolvers<void>()
    let plans = 0
    const method = makeSessionMethod(channelStore, {
      async resolveAccount() {
        plans++
        if (plans === 1) {
          firstPlan.resolve()
          await releaseFirstPlan.promise
        }
        return account
      },
    })

    const first = method.createCredential({ challenge: makeChallenge(), context: {} })
    await firstPlan.promise
    const second = method.createCredential({ challenge: makeChallenge(), context: {} })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(plans).toBe(1)
    releaseFirstPlan.resolve()

    const credentials = await Promise.all([first, second])
    expect(
      credentials.map((credential) => {
        const payload = deserialize(credential)
        if (payload.action !== 'voucher') throw new Error('expected voucher payload')
        return payload.cumulativeAmount
      }),
    ).toEqual(['200', '300'])
  })

  test('replaces a stored channel owned by another account', async () => {
    const channelStore = createChannelStore()
    const foreign = '0x0000000000000000000000000000000000000004' as Address
    await channelStore.set({
      chainId,
      channelId: `0x${'44'.repeat(32)}`,
      cumulativeAmount: 100n,
      deposit: 100n,
      descriptor: { ...descriptor, authorizedSigner: foreign, payer: foreign },
      escrow: tip20ChannelEscrow,
      opened: true,
      origin: 'https://example.com',
    })
    const actions: Types.SessionCredentialPayload['action'][] = []
    const challenge = makeSessionChallenge({ suggestedDeposit: '1000' })
    const fetch = makeSessionFetch(async (_input, init) => {
      const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
      if (!authorization) return paymentRequired(challenge)
      actions.push(deserialize(authorization).action)
      return new Response('paid')
    }, channelStore)

    expect(await (await fetch('https://example.com/resource')).text()).toBe('paid')
    expect(await (await fetch('https://example.com/resource')).text()).toBe('paid')
    expect(actions).toEqual(['open', 'voucher'])
    expect(await channelStore.get(defaultChannelKey)).toMatchObject({
      descriptor: { authorizedSigner: account.address, payer: account.address },
      opened: true,
      origin: 'https://example.com',
    })
  })

  test('confirms a higher server snapshot deposit on chain when checking headroom', async () => {
    const channelStore = createChannelStore()
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    await channelStore.set({
      chainId,
      channelId,
      cumulativeAmount: 100n,
      deposit: 100n,
      descriptor,
      escrow: tip20ChannelEscrow,
      opened: true,
      origin: 'https://example.com',
    })
    const challenge = makeChallenge({
      methodDetails: {
        chainId,
        escrowContract: tip20ChannelEscrow,
        sessionProtocol: Constants.SessionProtocols.v2,
        sessionSnapshot: {
          acceptedCumulative: '100',
          chainId,
          channelId,
          deposit: '200',
          descriptor,
          escrow: tip20ChannelEscrow,
          requiredCumulative: '200',
          settled: '0',
          spent: '100',
          units: 1,
        },
      },
    })
    let updatedDeposit = 0n
    const method = session({
      account,
      channelStore,
      decimals: 0,
      getClient: () => client,
      onChannelUpdate: (entry) => {
        updatedDeposit = entry.deposit
      },
    })

    await expect(
      MethodChallenge.handle(method, {
        challenge,
        context: {},
        fetch: async () => {
          throw new Error('unexpected top-up')
        },
        input: 'https://example.com/resource',
      }),
    ).resolves.toBeUndefined()
    // The server reports 200; the escrow holds 1_000.
    expect(updatedDeposit).toBe(1_000n)
  })

  test('does not read the chain for a higher snapshot deposit when the local deposit suffices', async () => {
    const channelStore = createChannelStore()
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    await channelStore.set({
      chainId,
      channelId,
      cumulativeAmount: 100n,
      deposit: 1_000n,
      descriptor,
      escrow: tip20ChannelEscrow,
      opened: true,
      origin: 'https://example.com',
    })
    const failingClient = createClient({
      account,
      chain: { id: chainId } as never,
      transport: custom(
        {
          async request() {
            throw new Error('rpc unavailable')
          },
        },
        { retryCount: 0 },
      ),
    })
    const method = session({
      account,
      channelStore,
      decimals: 0,
      getClient: () => failingClient,
    })

    await expect(
      MethodChallenge.handle(method, {
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionProtocol: Constants.SessionProtocols.v2,
            sessionSnapshot: {
              acceptedCumulative: '100',
              chainId,
              channelId,
              deposit: '2000',
              descriptor,
              escrow: tip20ChannelEscrow,
              requiredCumulative: '200',
              settled: '0',
              spent: '100',
              units: 1,
            },
          },
        }),
        context: {},
        fetch: async () => {
          throw new Error('unexpected top-up')
        },
        input: 'https://example.com/resource',
      }),
    ).resolves.toBeUndefined()
  })

  test('rechecks persisted uncertainty after loading a stale low-level channel', async () => {
    const backing = createChannelStore()
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const channel = {
      chainId,
      channelId,
      cumulativeAmount: 100n,
      deposit: 100n,
      descriptor,
      escrow: tip20ChannelEscrow,
      opened: true,
      origin: 'https://example.com',
    } as const
    await backing.set(channel)
    let firstRead = true
    const channelStore = {
      ...backing,
      get(key: string) {
        const entry = backing.get(key)
        if (firstRead) {
          firstRead = false
          void backing.set({ ...channel, uncertainTopUp: true })
        }
        return entry
      },
    }
    const method = session({
      account,
      channelStore,
      decimals: 0,
      getClient: () => client,
      topUpAmount: '100',
    })
    const fetch = vi.fn(async () => new Response(null, { status: 204 }))
    await expect(
      MethodChallenge.handle(method, {
        challenge: makeSessionChallenge(),
        context: {},
        fetch,
        input: 'https://example.com/resource',
      }),
    ).rejects.toThrow('reconcile the pending payment')
    expect(fetch).not.toHaveBeenCalled()
    expect(await backing.get(defaultChannelKey)).toMatchObject({ uncertainTopUp: true })
  })

  test('preserves newer channel state after an automatic top-up', async () => {
    const channelStore = createChannelStore()
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const channel = {
      chainId,
      channelId,
      cumulativeAmount: 100n,
      deposit: 100n,
      descriptor,
      escrow: tip20ChannelEscrow,
      opened: true,
      origin: 'https://example.com',
    } as const
    await channelStore.set(channel)
    const method = session({
      account,
      channelStore,
      decimals: 0,
      getClient: () => client,
      topUpAmount: '100',
    })

    await MethodChallenge.handle(method, {
      challenge: makeSessionChallenge(),
      context: {},
      fetch: async () => {
        await channelStore.set({ ...channel, cumulativeAmount: 150n })
        return new Response(null, { status: 204 })
      },
      input: 'https://example.com/resource',
    })

    expect(await channelStore.get(defaultChannelKey)).toMatchObject({
      cumulativeAmount: 150n,
      deposit: 200n,
    })
  })

  test('opens for the current amount without client deposit configuration', async () => {
    const method = session({ account, getClient: () => client })
    const payload = deserialize(
      await method.createCredential({ challenge: makeChallenge(), context: {} }),
    )

    expect(payload.action).toBe('open')
    expect(openDeposit(payload)).toBe(100n)
  })

  test('atomically auto-swaps before opening a session channel', async () => {
    const sourceToken = '0x0000000000000000000000000000000000000007' as Address
    const swapCalls = [
      { to: sourceToken, data: '0x1234' as const },
      { to: '0x0000000000000000000000000000000000000008' as Address, data: '0x5678' as const },
    ]
    const findCalls = vi.spyOn(AutoSwap, 'findCalls').mockResolvedValue(swapCalls)
    try {
      const method = session({
        account,
        autoSwap: { slippage: 2, tokenIn: [sourceToken] },
        getClient: () => client,
      })
      const payload = deserialize(
        await method.createCredential({ challenge: makeChallenge(), context: {} }),
      )

      expect(findCalls).toHaveBeenCalledWith(expect.any(Object), {
        account: account.address,
        amountOut: 100n,
        slippage: 2,
        tokenIn: expect.arrayContaining([sourceToken]),
        tokenOut: descriptor.token,
      })
      const calls = transactionCalls(payload)
      expect(calls.slice(0, 2)).toEqual(swapCalls)
      expect(calls[2]!.to?.toLowerCase()).toBe(tip20ChannelEscrow.toLowerCase())
      expect(decodeFunctionData({ abi: escrowAbi, data: calls[2]!.data! }).functionName).toBe(
        'open',
      )
    } finally {
      findCalls.mockRestore()
    }
  })

  test('atomically auto-swaps before topping up a session channel', async () => {
    const sourceToken = '0x0000000000000000000000000000000000000007' as Address
    const swapCalls = [{ to: sourceToken, data: '0x1234' as const }]
    const findCalls = vi.spyOn(AutoSwap, 'findCalls').mockResolvedValue(swapCalls)
    try {
      const method = session({ account, autoSwap: true, getClient: () => client })
      const payload = deserialize(
        await method.createCredential({
          challenge: makeChallenge(),
          context: { action: 'topUp', additionalDepositRaw: '250', descriptor },
        }),
      )

      expect(findCalls).toHaveBeenCalledWith(expect.any(Object), {
        account: account.address,
        amountOut: 250n,
        slippage: 1,
        tokenIn: AutoSwap.defaultCurrencies,
        tokenOut: descriptor.token,
      })
      const calls = transactionCalls(payload)
      expect(calls[0]).toEqual(swapCalls[0])
      expect(calls[1]!.to?.toLowerCase()).toBe(tip20ChannelEscrow.toLowerCase())
      expect(decodeFunctionData({ abi: escrowAbi, data: calls[1]!.data! }).functionName).toBe(
        'topUp',
      )
    } finally {
      findCalls.mockRestore()
    }
  })

  test('uses client chain ID when the challenge omits chain ID', async () => {
    const method = session({ account, getClient: () => client })
    const credential = deserializeCredential(
      await method.createCredential({
        challenge: makeChallenge({
          methodDetails: { escrowContract: tip20ChannelEscrow },
        }),
        context: {},
      }),
    )
    const payload = credential.payload

    if (payload.action !== 'open') throw new Error('expected open payload')
    expect(credential.source).toBe(`did:pkh:eip155:${chainId}:${account.address}`)
    expect(payload.channelId).toBe(
      Channel.computeId({ ...payload.descriptor, chainId, escrow: tip20ChannelEscrow }),
    )
  })

  test('uses explicit context depositRaw before server hints', async () => {
    const method = session({ account, getClient: () => client })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge(),
        context: { depositRaw: '500' },
      }),
    )

    expect(payload.action).toBe('open')
    expect(openDeposit(payload)).toBe(500n)
  })

  test('caps suggestedDeposit by maxDeposit', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '500', getClient: () => client })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({ suggestedDeposit: '1000' }),
        context: {},
      }),
    )

    expect(payload.action).toBe('open')
    expect(openDeposit(payload)).toBe(500n)
  })

  test.each([
    {
      name: 'an address next to an 18-decimal token on another chain',
      currencies: [
        descriptor.token,
        defineToken({
          addresses: { 1: '0x0000000000000000000000000000000000000009' },
          decimals: 18,
        }),
      ],
      maxDeposit: '0.0005',
    },
    {
      name: 'the matched token',
      currencies: [defineToken({ addresses: { 42431: descriptor.token }, decimals: 2 })],
      maxDeposit: '5',
    },
  ])('parses maxDeposit in the decimals of $name', async ({ currencies, maxDeposit }) => {
    const method = session({ account, currencies, maxDeposit, getClient: () => client })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({ suggestedDeposit: '1000' }),
        context: {},
      }),
    )

    expect(openDeposit(payload)).toBe(500n)
  })

  test('parses maxDeposit in the decimals of the signing chain for a string chainId', async () => {
    const method = session({
      account,
      currencies: [
        defineToken({ addresses: { 4217: descriptor.token }, decimals: 18 }),
        defineToken({ addresses: { 42431: descriptor.token }, decimals: 2 }),
      ],
      maxDeposit: '5',
      getClient: () => client,
    })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({
          suggestedDeposit: '1000',
          methodDetails: { chainId: '4217', escrowContract: tip20ChannelEscrow },
        } as never),
        context: {},
      }),
    )

    expect(openDeposit(payload)).toBe(500n)
  })

  test('rejects a chainless challenge whose token is not on the signing chain', async () => {
    const method = session({
      account,
      currencies: [defineToken({ addresses: { 4217: descriptor.token }, decimals: 6 })],
      getClient: () => client,
    })

    await expect(
      method.createCredential({
        challenge: makeChallenge({ methodDetails: { escrowContract: tip20ChannelEscrow } }),
        context: {},
      }),
    ).rejects.toThrow(`Tempo session currency is not allowed: ${descriptor.token}.`)
  })

  test.each([null, '4217'])(
    'rejects a challenge with chainId %j whose token is not on the signing chain',
    async (chainId) => {
      const method = session({
        account,
        currencies: [defineToken({ addresses: { 4217: descriptor.token }, decimals: 6 })],
        getClient: () => client,
      })

      await expect(
        method.createCredential({
          challenge: makeChallenge({
            methodDetails: { chainId, escrowContract: tip20ChannelEscrow },
          } as never),
          context: {},
        }),
      ).rejects.toThrow(`Tempo session currency is not allowed: ${descriptor.token}.`)
    },
  )

  test('uses suggestedDeposit when below maxDeposit', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({ suggestedDeposit: '700' }),
        context: {},
      }),
    )

    expect(payload.action).toBe('open')
    expect(openDeposit(payload)).toBe(700n)
  })

  test('uses current amount without suggestedDeposit even when maxDeposit is higher', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })
    const payload = deserialize(
      await method.createCredential({ challenge: makeChallenge(), context: {} }),
    )

    expect(payload.action).toBe('open')
    expect(openDeposit(payload)).toBe(100n)
  })

  test('rejects open above maxDeposit without leaking the Fetch lock', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '50', getClient: () => client })
    const fetch = Fetch.from({
      fetch: async () => paymentRequired(makeSessionChallenge()),
      methods: [method],
    })

    for (let attempt = 0; attempt < 2; attempt++)
      await expect(fetch('https://example.com/resource')).rejects.toThrow(
        'requested voucher amount 100 exceeds local maxDeposit 50',
      )
  })

  test('rejects explicit opening deposits below the request amount', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })

    await expect(
      method.createCredential({
        challenge: makeChallenge(),
        context: { depositRaw: '50' },
      }),
    ).rejects.toThrow('opening deposit 50 below request amount 100')
  })

  test('uses a server-configured custom escrow when allowed', async () => {
    const challengeEscrow = '0x0000000000000000000000000000000000000005' as Address
    const method = session({
      account,
      allowCustomEscrow: true,
      decimals: 0,
      getClient: () => client,
    })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({
          methodDetails: { chainId, escrowContract: challengeEscrow },
        }),
        context: {},
      }),
    )

    if (payload.action !== 'open') throw new Error('expected open payload')
    const transaction = Transaction.deserialize(payload.transaction)
    if (!('calls' in transaction)) throw new Error('expected tempo calls')
    const calls = transaction.calls as readonly { to?: Address; data?: `0x${string}` }[]
    expect(calls[0]!.to?.toLowerCase()).toBe(challengeEscrow.toLowerCase())
    expect(payload.channelId).toBe(
      Channel.computeId({ ...payload.descriptor, chainId, escrow: challengeEscrow }),
    )
  })

  test.each([
    ['omitted', {}],
    ['false', { allowCustomEscrow: false }],
  ] as const)('rejects a custom escrow when allowCustomEscrow is %s', async (_label, options) => {
    const method = session({ account, decimals: 0, getClient: () => client, ...options })

    await expect(
      method.createCredential({
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: '0x0000000000000000000000000000000000000005',
          },
        }),
        context: {},
      }),
    ).rejects.toThrow('does not match client escrow')
  })

  test('uses challenge-advertised operator for open transactions', async () => {
    const operator = '0x0000000000000000000000000000000000000006' as Address
    const method = session({ account, decimals: 0, getClient: () => client })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({
          methodDetails: { chainId, escrowContract: tip20ChannelEscrow, operator },
        }),
        context: {},
      }),
    )

    if (payload.action !== 'open') throw new Error('expected open payload')
    expect(openArgs(payload)[1].toLowerCase()).toBe(operator.toLowerCase())
    expect(payload.descriptor.operator.toLowerCase()).toBe(operator.toLowerCase())
  })

  test('tracks cumulative amount and calls onChannelUpdate in auto mode', async () => {
    const updates: bigint[] = []
    const method = session({
      account,
      decimals: 0,
      maxDeposit: '1000',
      getClient: () => client,
      onChannelUpdate: (entry) => updates.push(entry.cumulativeAmount),
    })
    const first = deserialize(
      await method.createCredential({ challenge: makeChallenge(), context: {} }),
    )
    const second = deserialize(
      await method.createCredential({ challenge: makeChallenge(), context: {} }),
    )

    expect(first.action).toBe('open')
    expect(second.action).toBe('voucher')
    if (second.action !== 'voucher') throw new Error('expected voucher')
    expect(second.channelId).toBe(first.channelId)
    expect(second.cumulativeAmount).toBe('200')
    expect(updates).toEqual([100n, 200n])
  })

  test('calls onChannelOpening with the signed open before returning it', async () => {
    const openings: session.ChannelOpening[] = []
    const method = session({
      account,
      decimals: 0,
      maxDeposit: '1000',
      getClient: () => client,
      onChannelOpening: (opening) => {
        openings.push(opening)
      },
    })
    const validBefore = Math.floor(Date.now() / 1_000) + 60
    const first = deserialize(
      await method.createCredential({ challenge: makeChallenge(), context: { validBefore } }),
    )
    await method.createCredential({ challenge: makeChallenge(), context: {} })

    if (first.action !== 'open') throw new Error('expected open payload')
    expect(openings).toHaveLength(1)
    expect(openings[0]!.transaction).toBe(first.transaction)
    expect(openings[0]!.entry.channelId).toBe(first.channelId)
    const signed = Transaction.deserialize(
      first.transaction as Transaction.TransactionSerializedTempo,
    ) as { validBefore?: number | undefined }
    expect(signed.validBefore).toBe(validBefore)
  })

  test('does not return, keep or report an open when onChannelOpening throws', async () => {
    const opened: Hex[] = []
    const updates: Hex[] = []
    const method = session({
      account,
      decimals: 0,
      maxDeposit: '1000',
      getClient: () => client,
      onChannelUpdate: (entry) => {
        updates.push(entry.channelId)
      },
      onChannelOpening: ({ entry }) => {
        opened.push(entry.channelId)
        throw new Error('could not persist channel')
      },
    })

    await expect(
      method.createCredential({ challenge: makeChallenge(), context: {} }),
    ).rejects.toThrow('could not persist channel')
    // The next attempt opens a new channel instead of reusing one that was never sent.
    await expect(
      method.createCredential({ challenge: makeChallenge(), context: {} }),
    ).rejects.toThrow('could not persist channel')
    expect(opened).toHaveLength(2)
    expect(updates).toEqual([])
  })

  test('undoes an open the onChannelOpening hook stored before throwing', async () => {
    const channelStore = createChannelStore()
    let key: string | undefined
    const method = session({
      account,
      channelStore,
      decimals: 0,
      maxDeposit: '1000',
      getClient: () => client,
      onChannelOpening: async ({ entry }) => {
        await persistChannel(channelStore, entry)
        key = entryKey(entry)
        throw new Error('could not persist channel')
      },
    })

    await expect(
      method.createCredential({ challenge: makeChallenge(), context: {} }),
    ).rejects.toThrow('could not persist channel')
    expect(key).toBeDefined()
    expect(await channelStore.get(key!)).toBeUndefined()
  })

  test('reports an open only after onChannelOpening accepts it', async () => {
    const events: string[] = []
    const method = session({
      account,
      decimals: 0,
      maxDeposit: '1000',
      getClient: () => client,
      onChannelUpdate: () => {
        events.push('update')
      },
      onChannelOpening: () => {
        events.push('opening')
      },
    })
    await method.createCredential({ challenge: makeChallenge(), context: {} })
    expect(events).toEqual(['opening', 'update'])
  })

  test('passes existing channel authority to resolveAccount before reusing session channel', async () => {
    const accessKey = TempoAccount.fromSecp256k1(Secp256k1.randomPrivateKey(), {
      access: account,
    })
    const calls: session.ResolveAccountInfo[] = []
    const method = session({
      account,
      decimals: 0,
      maxDeposit: '1000',
      getClient: () => client,
      resolveAccount(info) {
        calls.push(info)
        return accessKey
      },
    })
    const first = deserializeCredential(
      await method.createCredential({ challenge: makeChallenge(), context: {} }),
    )
    const second = deserializeCredential(
      await method.createCredential({ challenge: makeChallenge(), context: {} }),
    )

    expect(calls).toHaveLength(2)
    expect(calls[0]!.account.address).toBe(account.address)
    expect(calls[0]!.operation).toEqual({ kind: 'authorizePaymentChannel' })
    expect(calls[1]!.operation).toEqual({
      kind: 'authorizePaymentChannel',
      authority: accessKey.accessKeyAddress,
    })
    expect(first.source).toBe(`did:pkh:eip155:${chainId}:${account.address}`)
    expect(second.source).toBe(`did:pkh:eip155:${chainId}:${account.address}`)
    expect(first.payload.action).toBe('open')
    if (first.payload.action !== 'open' || second.payload.action !== 'voucher')
      throw new Error('expected open then voucher payloads')
    expect(first.payload.descriptor.payer).toBe(account.address)
    expect(first.payload.descriptor.authorizedSigner).toBe(accessKey.accessKeyAddress)
    expect(second.payload.channelId).toBe(first.payload.channelId)
    expect(second.payload.cumulativeAmount).toBe('200')
  })

  test('enforces maxDeposit when reusing a cached auto-mode channel', async () => {
    const updates: bigint[] = []
    const method = session({
      account,
      decimals: 0,
      maxDeposit: '150',
      getClient: () => client,
      onChannelUpdate: (entry) => updates.push(entry.cumulativeAmount),
    })

    await method.createCredential({ challenge: makeChallenge(), context: {} })

    await expect(
      method.createCredential({ challenge: makeChallenge(), context: {} }),
    ).rejects.toThrow('requested voucher amount 200 exceeds local maxDeposit 150')
    expect(updates).toEqual([100n])
  })

  test('recovers and reuses a descriptor supplied in context', async () => {
    const updates: bigint[] = []
    const method = session({
      account,
      decimals: 0,
      maxDeposit: '1000',
      getClient: () => client,
      onChannelUpdate: (entry) => updates.push(entry.cumulativeAmount),
    })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const recovered = deserialize(
      await method.createCredential({
        challenge: makeChallenge(),
        context: { channelId, descriptor },
      }),
    )
    const next = deserialize(
      await method.createCredential({ challenge: makeChallenge(), context: {} }),
    )

    expect(recovered.action).toBe('voucher')
    if (recovered.action !== 'voucher' || next.action !== 'voucher')
      throw new Error('expected voucher')
    expect(recovered.channelId).toBe(channelId)
    expect(recovered.cumulativeAmount).toBe('100')
    expect(next.channelId).toBe(channelId)
    expect(next.cumulativeAmount).toBe('200')
    expect(updates).toEqual([100n, 200n])
  })

  test('recovers from caller context when the server snapshot has no channel ID', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionSnapshot: { acceptedCumulative: '400' } as never,
          },
        }),
        context: { channelId, descriptor },
      }),
    )

    expect(payload.action).toBe('voucher')
    if (payload.action !== 'voucher') throw new Error('expected voucher')
    expect(payload.channelId).toBe(channelId)
    expect(payload.cumulativeAmount).toBe('100')
  })

  test('increments stored cumulative when recovering without a server snapshot', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge(),
        context: { channelId, cumulativeAmountRaw: '100', descriptor },
      }),
    )

    expect(payload.action).toBe('voucher')
    if (payload.action !== 'voucher') throw new Error('expected voucher')
    expect(payload.channelId).toBe(channelId)
    expect(payload.cumulativeAmount).toBe('200')
  })

  test.each([false, true])(
    'requires explicit origin trust for transport snapshot recovery (trusted=%s)',
    async (trusted) => {
      const channelStore = createChannelStore()
      const method = session({
        account,
        decimals: 0,
        maxDeposit: '1000',
        getClient: () => client,
        channelStore,
        ...(trusted ? { origin: 'https://example.com' } : {}),
      })
      const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
      const parameters = {
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionSnapshot: {
              acceptedCumulative: '400',
              chainId,
              channelId,
              deposit: '1000',
              descriptor,
              escrow: tip20ChannelEscrow,
              requiredCumulative: '400',
              settled: '0',
              spent: '300',
              units: 3,
            },
          },
        }),
        context: {},
      }
      MethodResponse.attachOrigin(parameters, 'https://example.com')
      if (trusted) {
        expect(deserialize(await method.createCredential(parameters)).action).toBe('voucher')
      } else {
        await expect(method.createCredential(parameters)).rejects.toThrow(
          'explicitly configured origin or descriptor',
        )
        expect(
          await channelStore.get(
            channelKey({
              chainId,
              escrow: tip20ChannelEscrow,
              payee: descriptor.payee,
              token: descriptor.token,
            }),
          ),
        ).toBeUndefined()
      }
    },
  )

  test.each(['null', 'app://merchant', 'ipfs://merchant'])(
    'rejects opaque origin %s before signing',
    async (origin) => {
      const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })
      const parameters = { challenge: makeChallenge(), context: {} }
      MethodResponse.attachOrigin(parameters, origin)
      await expect(method.createCredential(parameters)).rejects.toThrow('HTTP or HTTPS origin')
    },
  )

  test('ignores unsigned server snapshot amounts when recovering a channel', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionSnapshot: {
              acceptedCumulative: '400',
              chainId,
              channelId,
              deposit: '1000',
              descriptor,
              escrow: tip20ChannelEscrow,
              requiredCumulative: '400',
              settled: '0',
              spent: '300',
              units: 3,
            },
          },
        }),
        context: {},
      }),
    )

    expect(payload.action).toBe('voucher')
    if (payload.action !== 'voucher') throw new Error('expected voucher')
    expect(payload.channelId).toBe(channelId)
    expect(payload.descriptor).toEqual(descriptor)
    expect(payload.cumulativeAmount).toBe('100')
  })

  test('ignores a snapshot voucher signed by a signer the channel does not authorize', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const other = privateKeyToAccount(generatePrivateKey())
    const signature = await Voucher.signVoucher(
      client,
      other,
      { channelId, cumulativeAmount: 900n },
      tip20ChannelEscrow,
      chainId,
    )
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionSnapshot: {
              acceptedCumulative: '900',
              chainId,
              channelId,
              deposit: '1000',
              descriptor: { ...descriptor, authorizedSigner: other.address },
              escrow: tip20ChannelEscrow,
              highestVoucher: { channelId, cumulativeAmount: '900', signature },
              requiredCumulative: '900',
              settled: '0',
              spent: '900',
              units: 9,
            },
          },
        }),
        context: { channelId, descriptor },
      }),
    )

    expect(payload.action).toBe('voucher')
    if (payload.action !== 'voucher') throw new Error('expected voucher')
    expect(payload.channelId).toBe(channelId)
    expect(payload.descriptor).toEqual(descriptor)
    expect(payload.cumulativeAmount).toBe('100')
  })

  test('uses signed server snapshot cumulative when recovering a channel', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionSnapshot: {
              acceptedCumulative: '400',
              chainId,
              channelId,
              deposit: '1000',
              descriptor,
              escrow: tip20ChannelEscrow,
              highestVoucher: await signedHighestVoucher(channelId, 400n),
              requiredCumulative: '400',
              settled: '0',
              spent: '300',
              units: 3,
            },
          },
        }),
        context: {},
      }),
    )

    expect(payload.action).toBe('voucher')
    if (payload.action !== 'voucher') throw new Error('expected voucher')
    expect(payload.channelId).toBe(channelId)
    expect(payload.descriptor).toEqual(descriptor)
    expect(payload.cumulativeAmount).toBe('400')
  })

  test('caps recovered authorization above a signed snapshot voucher by the request amount', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionSnapshot: {
              acceptedCumulative: '100',
              chainId,
              channelId,
              deposit: '1000',
              descriptor,
              escrow: tip20ChannelEscrow,
              highestVoucher: await signedHighestVoucher(channelId, 100n),
              requiredCumulative: '900',
              settled: '0',
              spent: '100',
              units: 1,
            },
          },
        }),
        context: {},
      }),
    )

    expect(payload.action).toBe('voucher')
    if (payload.action !== 'voucher') throw new Error('expected voucher')
    expect(payload.channelId).toBe(channelId)
    expect(payload.descriptor).toEqual(descriptor)
    expect(payload.cumulativeAmount).toBe('200')
  })

  test('recovered authorization can advance by the server minimum voucher delta', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({
          amount: '1',
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            minVoucherDelta: '5',
            sessionSnapshot: {
              acceptedCumulative: '250',
              chainId,
              channelId,
              deposit: '1000',
              descriptor,
              escrow: tip20ChannelEscrow,
              highestVoucher: await signedHighestVoucher(channelId, 250n),
              requiredCumulative: '255',
              settled: '0',
              spent: '250',
              units: 250,
            },
          },
        }),
        context: {},
      }),
    )

    expect(payload.action).toBe('voucher')
    if (payload.action !== 'voucher') throw new Error('expected voucher')
    expect(payload.cumulativeAmount).toBe('255')
  })

  test('does not decrease recovered authorization below accepted snapshot headroom', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionSnapshot: {
              acceptedCumulative: '500',
              chainId,
              channelId,
              deposit: '1000',
              descriptor,
              escrow: tip20ChannelEscrow,
              highestVoucher: await signedHighestVoucher(channelId, 500n),
              requiredCumulative: '400',
              settled: '0',
              spent: '300',
              units: 3,
            },
          },
        }),
        context: {},
      }),
    )

    expect(payload.action).toBe('voucher')
    if (payload.action !== 'voucher') throw new Error('expected voucher')
    expect(payload.cumulativeAmount).toBe('500')
  })

  test('caps recovered voucher authorization by maxDeposit', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '300', getClient: () => client })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })

    await expect(
      method.createCredential({
        challenge: makeChallenge({
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionSnapshot: {
              acceptedCumulative: '300',
              chainId,
              channelId,
              deposit: '1000',
              descriptor,
              escrow: tip20ChannelEscrow,
              highestVoucher: await signedHighestVoucher(channelId, 300n),
              requiredCumulative: '300',
              settled: '0',
              spent: '200',
            },
          },
        }),
        context: {},
      }),
    ).resolves.toBeDefined()

    const overLimitMethod = session({
      account,
      decimals: 0,
      maxDeposit: '300',
      getClient: () => client,
    })
    await expect(
      overLimitMethod.createCredential({
        challenge: makeChallenge({
          amount: '400',
          methodDetails: {
            chainId,
            escrowContract: tip20ChannelEscrow,
            sessionSnapshot: {
              acceptedCumulative: '1000',
              chainId,
              channelId,
              deposit: '1000',
              descriptor,
              escrow: tip20ChannelEscrow,
              highestVoucher: await signedHighestVoucher(channelId, 1000n),
              requiredCumulative: '1000',
              settled: '0',
              spent: '300',
            },
          },
        }),
        context: {},
      }),
    ).rejects.toThrow('requested voucher amount 1000 exceeds local maxDeposit 300')
  })

  test('rejects descriptor recovery for closed or missing channels', async () => {
    const closedClient = createClient({
      account,
      chain: { id: chainId } as never,
      transport: custom(
        {
          async request(args) {
            if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
            if (args.method === 'eth_call')
              return encodeFunctionResult({
                abi: escrowAbi,
                functionName: 'getChannelState',
                result: { settled: 0n, deposit: 0n, closeRequestedAt: 0 },
              })
            throw new Error(`unexpected rpc request: ${args.method}`)
          },
        },
        { retryCount: 0 },
      ),
    })
    const method = session({
      account,
      decimals: 0,
      maxDeposit: '1000',
      getClient: () => closedClient,
    })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })

    await expect(
      method.createCredential({
        challenge: makeChallenge(),
        context: { channelId, descriptor },
      }),
    ).rejects.toThrow(/cannot be reused \(closed or not found on-chain\)/)
  })

  test('rejects channel recovery without descriptor', async () => {
    const method = session({ account, decimals: 0, maxDeposit: '1000', getClient: () => client })

    await expect(
      method.createCredential({
        challenge: makeChallenge(),
        context: { channelId: `0x${'33'.repeat(32)}` },
      }),
    ).rejects.toThrow('descriptor required to reuse TIP-1034 channel')
  })

  test('defaults precompile authorizedSigner to account access key address', async () => {
    const accessKeyAddress = '0x0000000000000000000000000000000000000009' as Address
    const accessKeyAccount = Object.assign({}, account, { accessKeyAddress })
    const method = session({
      account: accessKeyAccount,
      decimals: 0,
      maxDeposit: '1000',
      getClient: () => client,
    })
    const payload = deserialize(
      await method.createCredential({ challenge: makeChallenge(), context: {} }),
    )

    expect(payload.action).toBe('open')
    if (payload.action !== 'open') throw new Error('expected open payload')
    expect(payload.descriptor.authorizedSigner).toBe(accessKeyAddress)
  })

  test('manual open requires transaction', async () => {
    const method = session({ account, getClient: () => client })

    await expect(
      method.createCredential({
        challenge: makeChallenge(),
        context: { action: 'open', descriptor, cumulativeAmountRaw: '100' },
      }),
    ).rejects.toThrow('transaction required for open action')
  })

  test('manual open requires cumulativeAmount', async () => {
    const method = session({ account, getClient: () => client })

    await expect(
      method.createCredential({
        challenge: makeChallenge(),
        context: { action: 'open', descriptor, transaction: '0x1234' },
      }),
    ).rejects.toThrow('cumulativeAmount required for open action')
  })

  test('manual topUp requires additionalDeposit', async () => {
    const method = session({ account, getClient: () => client })

    await expect(
      method.createCredential({
        challenge: makeChallenge(),
        context: { action: 'topUp', descriptor, transaction: '0x1234' },
      }),
    ).rejects.toThrow('additionalDeposit required for topUp action')
  })

  test('manual voucher requires cumulativeAmount', async () => {
    const method = session({ account, getClient: () => client })

    await expect(
      method.createCredential({
        challenge: makeChallenge(),
        context: { action: 'voucher', descriptor },
      }),
    ).rejects.toThrow('cumulativeAmount required for voucher action')
  })

  test('manual close requires cumulativeAmount', async () => {
    const method = session({ account, getClient: () => client })

    await expect(
      method.createCredential({
        challenge: makeChallenge(),
        context: { action: 'close', descriptor },
      }),
    ).rejects.toThrow('cumulativeAmount required for close action')
  })

  test('manual actions require descriptors', async () => {
    const method = session({ account, getClient: () => client })

    await expect(
      method.createCredential({
        challenge: makeChallenge(),
        context: { action: 'voucher', cumulativeAmountRaw: '100' },
      }),
    ).rejects.toThrow('descriptor required for TIP-1034 session action')
  })

  test('creates manual voucher credentials with descriptor payloads', async () => {
    const method = session({ account, getClient: () => client })
    const credential = await method.createCredential({
      challenge: makeChallenge(),
      context: {
        action: 'voucher',
        descriptor,
        cumulativeAmountRaw: '250',
      },
    })

    const decoded = deserializeCredential(credential)
    const payload = decoded.payload as Types.SessionCredentialPayload
    const cumulativeAmount = Types.uint96(250n)
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })

    expect(decoded.challenge.id).toBe('test-id')
    expect(decoded.challenge.realm).toBe('example.com')
    expect(decoded.challenge.method).toBe('tempo')
    expect(decoded.challenge.intent).toBe('session')
    expect(payload.action).toBe('voucher')
    if (payload.action !== 'voucher') throw new Error('expected voucher payload')
    expect(payload.channelId).toBe(channelId)
    expect(payload.descriptor).toEqual(descriptor)
    expect(payload.cumulativeAmount).toBe('250')
    expect(decoded.source).toBe(`did:pkh:eip155:${chainId}:${account.address}`)
    expect(
      Voucher.verifyVoucher(
        tip20ChannelEscrow,
        chainId,
        { channelId, cumulativeAmount, signature: payload.signature },
        descriptor.authorizedSigner,
      ),
    ).toBe(true)
  })

  test('creates manual open credentials with descriptor payloads', async () => {
    const method = session({ account, getClient: () => client })
    const credential = await method.createCredential({
      challenge: makeChallenge(),
      context: {
        action: 'open',
        descriptor,
        cumulativeAmountRaw: '250',
        transaction: '0x1234',
      },
    })

    const decoded = deserializeCredential(credential)
    const payload = decoded.payload
    const cumulativeAmount = Types.uint96(250n)
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })

    expect(decoded.challenge.id).toBe('test-id')
    expect(payload.action).toBe('open')
    if (payload.action !== 'open') throw new Error('expected open payload')
    expect(payload.type).toBe('transaction')
    expect(payload.channelId).toBe(channelId)
    expect(payload.descriptor).toEqual(descriptor)
    expect(payload.transaction).toBe('0x1234')
    expect(payload.cumulativeAmount).toBe('250')
    expect(payload.authorizedSigner).toBe(descriptor.authorizedSigner)
    expect(decoded.source).toBe(`did:pkh:eip155:${chainId}:${account.address}`)
    expect(
      Voucher.verifyVoucher(
        tip20ChannelEscrow,
        chainId,
        { channelId, cumulativeAmount, signature: payload.signature },
        descriptor.authorizedSigner,
      ),
    ).toBe(true)
  })

  test('creates manual top-up credentials from provided transactions', async () => {
    const method = session({ account, getClient: () => client })
    const credential = await method.createCredential({
      challenge: makeChallenge(),
      context: {
        action: 'topUp',
        descriptor,
        additionalDepositRaw: '500',
        transaction: '0x1234',
      },
    })

    const decoded = deserializeCredential(credential)
    const payload = decoded.payload as Types.SessionCredentialPayload
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })

    expect(payload.action).toBe('topUp')
    if (payload.action !== 'topUp') throw new Error('expected topUp payload')
    expect(payload.channelId).toBe(channelId)
    expect(payload.descriptor).toEqual(descriptor)
    expect(payload.additionalDeposit).toBe('500')
    expect(payload.transaction).toBe('0x1234')
    expect(decoded.source).toBe(`did:pkh:eip155:${chainId}:${account.address}`)
  })

  test('creates manual close credentials with descriptor payloads', async () => {
    const method = session({ account, getClient: () => client })
    const credential = await method.createCredential({
      challenge: makeChallenge(),
      context: {
        action: 'close',
        descriptor,
        cumulativeAmountRaw: '250',
      },
    })

    const decoded = deserializeCredential(credential)
    const payload = decoded.payload
    const cumulativeAmount = Types.uint96(250n)
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })

    expect(payload.action).toBe('close')
    if (payload.action !== 'close') throw new Error('expected close payload')
    expect(payload.channelId).toBe(channelId)
    expect(payload.descriptor).toEqual(descriptor)
    expect(payload.cumulativeAmount).toBe('250')
    expect(decoded.source).toBe(`did:pkh:eip155:${chainId}:${account.address}`)
    expect(
      Voucher.verifyVoucher(
        tip20ChannelEscrow,
        chainId,
        { channelId, cumulativeAmount, signature: payload.signature },
        descriptor.authorizedSigner,
      ),
    ).toBe(true)
  })
})

describe('session chain policy', () => {
  test('applies the common client expectedChainId pin to sessions', async () => {
    const getClient = vi.fn(() => client)
    const [, method] = tempo({ account, expectedChainId: 4217, getClient })

    await expect(
      method.createCredential({
        challenge: makeSessionChallenge(),
        context: { action: 'voucher', descriptor, cumulativeAmountRaw: '100' },
      }),
    ).rejects.toThrow(`Chain ID not allowed: ${chainId}.`)
    expect(getClient).not.toHaveBeenCalled()
  })

  test('intersects the common expected chain pin with allowed chains', async () => {
    const getClient = vi.fn(() => client)
    const [, method] = tempo({
      account,
      allowedChainIds: [4217],
      expectedChainId: chainId,
      getClient,
    })

    await expect(
      method.createCredential({
        challenge: makeSessionChallenge(),
        context: { action: 'voucher', descriptor, cumulativeAmountRaw: '100' },
      }),
    ).rejects.toThrow(`Chain ID not allowed: ${chainId}.`)
    expect(getClient).not.toHaveBeenCalled()
  })

  test.each([chainId, undefined])(
    'accepts a chain-agnostic client with advertised chain %s',
    async (advertised) => {
      const getClient = vi.fn(() => ({ ...client, chain: undefined }))
      const method = session({ account, allowedChainIds: [chainId], getClient })
      const challenge = makeSessionChallenge()
      if (advertised === undefined) delete challenge.request.methodDetails!.chainId
      const credential = await method.createCredential({
        challenge,
        context: { action: 'voucher', descriptor, cumulativeAmountRaw: '100' },
      })
      expect(getClient).toHaveBeenCalledWith({ chainId })
      expect(Credential.deserialize(credential).source).toBe(
        `did:pkh:eip155:${chainId}:${account.address}`,
      )
    },
  )

  test.each(['automatic', 'open', 'topUp', 'voucher', 'close', 'recover'] as const)(
    'rejects a resolved client on another chain for %s',
    async (action) => {
      const getClient = vi.fn(() => client)
      const method = session({ account, allowedChainIds: [4217], getClient })
      const challenge = makeSessionChallenge()
      delete challenge.request.methodDetails!.chainId
      const context =
        action === 'automatic'
          ? {}
          : action === 'recover'
            ? { descriptor }
            : { action, descriptor, transaction: '0x1234' as const, cumulativeAmountRaw: '100' }
      await expect(method.createCredential({ challenge, context })).rejects.toThrow(
        `Chain ID mismatch: expected 4217, got ${chainId}.`,
      )
      expect(getClient).toHaveBeenCalledWith({ chainId: 4217 })
    },
  )

  test.each(['automatic', 'open', 'topUp', 'voucher', 'close', 'recover'] as const)(
    'rejects a foreign chain before resolving a client for %s',
    async (action) => {
      const getClient = vi.fn(() => client)
      const method = session({ account, allowedChainIds: [chainId], getClient })
      const context =
        action === 'automatic'
          ? {}
          : action === 'recover'
            ? { descriptor }
            : { action, descriptor, transaction: '0x1234' as const, cumulativeAmountRaw: '100' }
      await expect(
        method.createCredential({
          challenge: makeSessionChallenge({
            methodDetails: { chainId: 4217, escrowContract: tip20ChannelEscrow },
          }),
          context,
        }),
      ).rejects.toThrow(`Chain ID not allowed: 4217.`)
      expect(getClient).not.toHaveBeenCalled()
    },
  )

  test('rejects a foreign chain in the automatic top-up hook', async () => {
    const getClient = vi.fn(() => client)
    const fetch = vi.fn()
    const method = session({ account, allowedChainIds: [chainId], getClient })
    await expect(
      MethodChallenge.handle(method, {
        challenge: makeSessionChallenge({
          methodDetails: { chainId: 4217, escrowContract: tip20ChannelEscrow },
        }),
        context: {},
        fetch,
        input: 'https://example.com/paid',
      }),
    ).rejects.toThrow('Chain ID not allowed')
    expect(getClient).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  test.each([chainId, undefined])(
    'signs on the allowed chain with advertised chain %s',
    async (advertised) => {
      const getClient = vi.fn(() => client)
      const method = session({ account, allowedChainIds: [chainId], getClient })
      const challenge = makeSessionChallenge()
      if (advertised === undefined) delete challenge.request.methodDetails!.chainId
      const credential = await method.createCredential({
        challenge,
        context: { action: 'voucher', descriptor, cumulativeAmountRaw: '100' },
      })
      expect(getClient).toHaveBeenCalledWith({ chainId })
      expect(Credential.deserialize(credential).source).toBe(
        `did:pkh:eip155:${chainId}:${account.address}`,
      )
    },
  )
})

describe('session chain allowlists', () => {
  test.each([
    { allowed: [4217, chainId], advertised: chainId, resolved: chainId, accepted: true },
    { allowed: [4217, chainId], advertised: 4217, resolved: 4217, accepted: true },
    { allowed: [4217, chainId], advertised: undefined, resolved: chainId, accepted: true },
    { allowed: [4217, chainId], advertised: undefined, resolved: 1, accepted: false },
    { allowed: [], advertised: chainId, resolved: chainId, accepted: false },
    { allowed: [], advertised: undefined, resolved: chainId, accepted: false },
    { allowed: [4217, chainId], advertised: 1, resolved: 1, accepted: false },
  ])(
    'enforces $allowed for challenge $advertised and client $resolved',
    async ({ allowed, advertised, resolved, accepted }) => {
      const getClient = vi.fn(() => ({ ...client, chain: { id: resolved } as never }))
      const signTypedData = vi.spyOn(account, 'signTypedData')
      const method = session({ account, allowedChainIds: allowed, getClient })
      const challenge = makeSessionChallenge()
      if (advertised === undefined) delete challenge.request.methodDetails!.chainId
      else challenge.request.methodDetails!.chainId = advertised
      try {
        const result = method.createCredential({
          challenge,
          context: { action: 'voucher', descriptor, cumulativeAmountRaw: '100' },
        })
        if (accepted) {
          const credential = Credential.deserialize(await result)
          expect(credential.source).toBe(`did:pkh:eip155:${resolved}:${account.address}`)
          expect(getClient).toHaveBeenCalledWith({ chainId: advertised })
        } else {
          await expect(result).rejects.toThrow('Chain ID not allowed')
          expect(signTypedData).not.toHaveBeenCalled()
          if (advertised !== undefined || allowed.length === 0)
            expect(getClient).not.toHaveBeenCalled()
        }
      } finally {
        signTypedData.mockRestore()
      }
    },
  )
})

describe('session spending policy', () => {
  const otherCurrency = '0x0000000000000000000000000000000000000009' as Address
  const voucher = { action: 'voucher', descriptor, cumulativeAmountRaw: '100' } as const

  test.each([
    { name: 'allowed currency', options: { currencies: [descriptor.token] }, error: undefined },
    {
      name: 'allowed currency in another case',
      options: { currencies: [descriptor.token.toUpperCase().replace('0X', '0x') as Address] },
      error: undefined,
    },
    {
      name: 'disallowed currency',
      options: { currencies: [otherCurrency] },
      error: 'Tempo session currency is not allowed',
    },
    {
      name: 'token currency with its own decimals',
      options: {
        currencies: [defineToken({ addresses: { 42431: descriptor.token }, decimals: 2 })],
        maxAmount: '1',
      },
      error: undefined,
    },
    {
      name: 'token currency above its decimals cap',
      options: {
        currencies: [defineToken({ addresses: { 42431: descriptor.token }, decimals: 2 })],
        maxAmount: '0.99',
      },
      error: 'Tempo session amount exceeds maxAmount.',
    },
    {
      name: 'token currency without the challenge currency',
      options: { currencies: [defineToken({ addresses: { 42431: otherCurrency }, decimals: 2 })] },
      error: 'Tempo session currency is not allowed',
    },
    {
      name: 'empty currencies',
      options: { currencies: [] },
      error: 'Tempo session currency is not allowed',
    },
    {
      name: 'atomic equal to cap',
      options: { currencies: [descriptor.token], maxAtomicAmount: '100' },
      error: undefined,
    },
    {
      name: 'atomic above cap',
      options: { currencies: [descriptor.token], maxAtomicAmount: '99' },
      error: 'Tempo session amount exceeds maxAtomicAmount.',
    },
    {
      name: 'display equal to cap',
      options: { currencies: [descriptor.token], decimals: 2, maxAmount: '1' },
      error: undefined,
    },
    {
      name: 'display above cap',
      options: { currencies: [descriptor.token], decimals: 2, maxAmount: '0.99' },
      error: 'Tempo session amount exceeds maxAmount.',
    },
  ] as const)('tempo() applies $name to sessions', async ({ options, error }) => {
    const getClient = vi.fn(() => client)
    const [, method] = tempo({ account, getClient, ...options })
    const challenge = makeSessionChallenge()

    expect(method.canHandleChallenge?.({ challenge })).toBe(error === undefined)
    const credential = method.createCredential({ challenge, context: voucher })
    if (error) {
      await expect(credential).rejects.toThrow(error)
      expect(getClient).not.toHaveBeenCalled()
    } else await expect(credential).resolves.toBeTypeOf('string')
  })

  test.each(['automatic', 'open', 'topUp', 'voucher', 'recover'] as const)(
    'rejects an over-cap offer before signing for %s',
    async (action) => {
      const getClient = vi.fn(() => client)
      const signTypedData = vi.spyOn(account, 'signTypedData')
      const method = session({
        account,
        currencies: [descriptor.token],
        getClient,
        maxAtomicAmount: '99',
      })
      const context =
        action === 'automatic'
          ? {}
          : action === 'recover'
            ? { descriptor }
            : { action, descriptor, transaction: '0x1234' as const, cumulativeAmountRaw: '100' }
      try {
        await expect(
          method.createCredential({ challenge: makeSessionChallenge(), context }),
        ).rejects.toThrow('Tempo session amount exceeds maxAtomicAmount.')
        expect(getClient).not.toHaveBeenCalled()
        expect(signTypedData).not.toHaveBeenCalled()
      } finally {
        signTypedData.mockRestore()
      }
    },
  )

  test('rejects an over-cap offer in the automatic top-up hook', async () => {
    const getClient = vi.fn(() => client)
    const fetch = vi.fn()
    const method = session({
      account,
      currencies: [descriptor.token],
      getClient,
      maxAtomicAmount: '99',
    })
    await expect(
      MethodChallenge.handle(method, {
        challenge: makeSessionChallenge(),
        context: {},
        fetch,
        input: 'https://example.com/paid',
      }),
    ).rejects.toThrow('Tempo session amount exceeds maxAtomicAmount.')
    expect(getClient).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  test('does not pay an over-cap session offer through fetch', async () => {
    const challenge = makeSessionChallenge()
    const rawFetch = vi.fn(async () => paymentRequired(challenge))
    const [charge, sessionMethod] = tempo({
      account,
      currencies: [descriptor.token],
      getClient: () => client,
      maxAtomicAmount: '99',
    })
    const fetch = Fetch.from({ fetch: rawFetch, methods: [charge, sessionMethod] })

    await expect(fetch('https://example.com/paid')).rejects.toThrow()
    expect(rawFetch).toHaveBeenCalledTimes(1)
  })

  test('leaves explicit actions to createCredential in the top-up hook', async () => {
    const fetch = vi.fn()
    const method = session({ account, currencies: [otherCurrency], getClient: () => client })
    await expect(
      MethodChallenge.handle(method, {
        challenge: makeSessionChallenge(),
        context: { action: 'close', descriptor, cumulativeAmountRaw: '100' },
        fetch,
        input: 'https://example.com/paid',
      }),
    ).resolves.toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
  })

  test('still signs explicit closes for offers outside the policy', async () => {
    const method = session({ account, currencies: [otherCurrency], getClient: () => client })
    const payload = deserialize(
      await method.createCredential({
        challenge: makeSessionChallenge(),
        context: { action: 'close', descriptor, cumulativeAmountRaw: '100' },
      }),
    )
    expect(payload.action).toBe('close')
  })

  test.each([
    { name: 'allowed recipient', recipients: [descriptor.payee], recipient: descriptor.payee },
    {
      name: 'allowed recipient in another case',
      recipients: [descriptor.payee.toUpperCase().replace('0X', '0x') as Address],
      recipient: descriptor.payee,
    },
    {
      name: 'unexpected recipient',
      recipients: [otherCurrency],
      recipient: descriptor.payee,
      error: 'Unexpected session recipient',
    },
    {
      name: 'missing recipient',
      recipients: [descriptor.payee],
      recipient: undefined,
      error: 'Unexpected session recipient',
    },
    {
      name: 'empty recipients',
      recipients: [],
      recipient: descriptor.payee,
      error: 'Unexpected session recipient',
    },
  ] as const)('tempo() applies expectedRecipients to sessions: $name', async (row) => {
    const getClient = vi.fn(() => client)
    const signTypedData = vi.spyOn(account, 'signTypedData')
    const [, method] = tempo({ account, expectedRecipients: row.recipients, getClient })
    const challenge = makeSessionChallenge({ recipient: row.recipient })
    try {
      expect(method.canHandleChallenge?.({ challenge })).toBe(!('error' in row))
      const credential = method.createCredential({ challenge, context: voucher })
      if ('error' in row) {
        await expect(credential).rejects.toThrow(row.error)
        expect(getClient).not.toHaveBeenCalled()
        expect(signTypedData).not.toHaveBeenCalled()
      } else await expect(credential).resolves.toBeTypeOf('string')
    } finally {
      signTypedData.mockRestore()
    }
  })

  test('rejects an unexpected recipient in the automatic top-up hook', async () => {
    const getClient = vi.fn(() => client)
    const fetch = vi.fn()
    const method = session({ account, expectedRecipients: [otherCurrency], getClient })
    await expect(
      MethodChallenge.handle(method, {
        challenge: makeSessionChallenge(),
        context: {},
        fetch,
        input: 'https://example.com/paid',
      }),
    ).rejects.toThrow('Unexpected session recipient')
    expect(getClient).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  test('does not pay a session offer to an unexpected recipient through fetch', async () => {
    const challenge = makeSessionChallenge()
    const rawFetch = vi.fn(async () => paymentRequired(challenge))
    const [charge, sessionMethod] = tempo({
      account,
      expectedRecipients: [otherCurrency],
      getClient: () => client,
    })
    const fetch = Fetch.from({ fetch: rawFetch, methods: [charge, sessionMethod] })

    await expect(fetch('https://example.com/paid')).rejects.toThrow('No method found')
    expect(rawFetch).toHaveBeenCalledTimes(1)
  })

  const close = { action: 'close', descriptor, cumulativeAmountRaw: '100' } as const
  const outsidePolicy = [
    { name: 'currency', options: { currencies: [otherCurrency] } },
    { name: 'amount', options: { currencies: [descriptor.token], maxAtomicAmount: '99' } },
    { name: 'recipient', options: { expectedRecipients: [otherCurrency] } },
  ] as const

  test.each(outsidePolicy)(
    'Mppx.createCredential signs an explicit close for an offer outside the $name policy',
    async ({ options }) => {
      const method = session({ account, getClient: () => client, ...options })
      const mppx = Mppx.create({ methods: [method], polyfill: false })
      const challenge = makeSessionChallenge()

      const credential = await mppx.createCredential(paymentRequired(challenge), close)
      expect(deserialize(credential).action).toBe('close')
      await expect(mppx.createCredential(paymentRequired(challenge), voucher)).rejects.toThrow(
        'No method found',
      )
    },
  )

  test.each(outsidePolicy)(
    'preparePayment signs an explicit close for an offer outside the $name policy',
    async ({ options }) => {
      const method = session({ account, getClient: () => client, ...options })
      const mppx = Mppx.create({ methods: [method], polyfill: false })
      const challenge = makeSessionChallenge()

      const prepared = await mppx.preparePayment(paymentRequired(challenge))
      const credential = await prepared.createCredential(close)
      expect(deserialize(credential).action).toBe('close')

      const unpaid = await mppx.preparePayment(paymentRequired(challenge))
      await expect(unpaid.createCredential(voucher)).rejects.toThrow()
    },
  )

  test.each(outsidePolicy)(
    'fetch sends an explicit close for an offer outside the $name policy',
    async ({ options }) => {
      const challenge = makeSessionChallenge()
      const authorizations: (string | null)[] = []
      const rawFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get('Authorization')
        authorizations.push(authorization)
        return authorization ? new Response('closed') : paymentRequired(challenge)
      })
      const method = session({ account, getClient: () => client, ...options })
      const fetch = Fetch.from({ fetch: rawFetch, methods: [method] })

      const response = await fetch('https://example.com/paid', { context: close } as never)
      expect(response.status).toBe(200)
      expect(rawFetch).toHaveBeenCalledTimes(2)
      expect(deserialize(authorizations[1]!).action).toBe('close')
    },
  )

  test.each([
    {
      options: { maxAtomicAmount: '1' },
      error: 'Tempo session maxAmount and maxAtomicAmount require currencies.',
    },
    {
      options: { currencies: [descriptor.token], maxAmount: '1' },
      error: 'Tempo session maxAmount requires currency decimals.',
    },
    {
      options: { currencies: [descriptor.token], decimals: 2, maxAmount: '0.001' },
      error: 'has more fractional digits than 2 decimals allow',
    },
  ])('rejects invalid options $options', ({ options, error }) => {
    expect(() => session({ account, getClient: () => client, ...options })).toThrow(error)
  })
})

test.each([
  false,
  { tokenIn: ['0x0000000000000000000000000000000000000007'], fallback: false, maxAmountIn: 150n },
  undefined,
] as const)('automatic top-up preserves request autoSwap %s', async (autoSwap) => {
  const channelStore = createChannelStore()
  await channelStore.set({
    chainId,
    channelId: Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow }),
    cumulativeAmount: 100n,
    deposit: 100n,
    descriptor,
    escrow: tip20ChannelEscrow,
    opened: true,
    origin: 'https://example.com',
  })
  const findCalls = vi.spyOn(AutoSwap, 'findCalls').mockResolvedValue([])
  try {
    const method = session({
      account,
      autoSwap: true,
      channelStore,
      decimals: 0,
      getClient: () => client,
    })
    const fetch = vi.fn(async () => new Response(null, { status: 204 }))
    await MethodChallenge.handle(method, {
      challenge: makeSessionChallenge(),
      context: { autoSwap },
      fetch,
      input: 'https://example.com/resource',
    })
    expect(fetch).toHaveBeenCalledOnce()
    if (autoSwap === false) expect(findCalls).not.toHaveBeenCalled()
    else
      expect(findCalls).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining(
          autoSwap === undefined
            ? { tokenIn: AutoSwap.defaultCurrencies }
            : { tokenIn: autoSwap.tokenIn, maxAmountIn: autoSwap.maxAmountIn },
        ),
      )
  } finally {
    findCalls.mockRestore()
  }
})

test.each([undefined, 'https://other.example'])(
  'rejects shared-store channels with origin %s before signing',
  async (origin) => {
    const channelStore = createChannelStore()
    const original = makeSessionMethod(channelStore)
    await original.createCredential({ challenge: makeSessionChallenge(), context: {} })
    const entry = await channelStore.get(defaultChannelKey)
    if (!entry) throw new Error('Expected channel')
    await channelStore.set({ ...entry, origin })
    const before = await channelStore.get(defaultChannelKey)
    const resolveAccount = vi.fn()
    const method = makeSessionMethod(channelStore, { origin: undefined, resolveAccount })
    const fetch = Fetch.from({
      methods: [method],
      fetch: async () =>
        new Response(null, {
          status: 402,
          headers: { 'WWW-Authenticate': serializeChallenge(makeSessionChallenge()) },
        }),
    })
    await expect(fetch('https://example.com/data')).rejects.toThrow('origin mismatch')
    expect(resolveAccount).not.toHaveBeenCalled()
    expect(await channelStore.get(defaultChannelKey)).toEqual(before)
  },
)

test('reuses a channel for relative browser requests with synthetic responses', async () => {
  vi.stubGlobal('location', new URL('https://example.com/app'))
  try {
    const channelStore = createChannelStore()
    const method = makeSessionMethod(channelStore)
    await method.createCredential({ challenge: makeSessionChallenge(), context: {} })
    const createCredential = vi.spyOn(method, 'createCredential')
    const fetch = Fetch.from({
      methods: [method],
      fetch: async (_input, init) =>
        new Headers(init?.headers).has('Authorization')
          ? new Response('paid')
          : paymentRequired(makeSessionChallenge()),
    })
    expect(await (await fetch('/resource')).text()).toBe('paid')
    expect(createCredential).toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

test('direct credential APIs enforce and retain the response origin', async () => {
  const channelStore = createChannelStore()
  await makeSessionMethod(channelStore).createCredential({
    challenge: makeSessionChallenge(),
    context: {},
  })
  const resolveAccount = vi.fn()
  const method = makeSessionMethod(channelStore, { origin: undefined, resolveAccount })
  const mppx = Mppx.create({ methods: [method], polyfill: false })
  const response = (origin: string) => {
    const challenge = { ...makeSessionChallenge(), realm: new URL(origin).hostname }
    const result = paymentRequired(challenge)
    Object.defineProperty(result, 'url', { value: `${origin}/resource` })
    return result
  }
  await expect(mppx.createCredential(response('https://other.example'))).rejects.toThrow(
    'origin mismatch',
  )
  await expect(
    method.createCredential({ challenge: makeSessionChallenge(), context: {} }),
  ).rejects.toThrow('origin mismatch')
  expect(resolveAccount).not.toHaveBeenCalled()
  await expect(mppx.createCredential(response('https://example.com'))).resolves.toBeTypeOf('string')
  expect((await channelStore.get(defaultChannelKey))?.origin).toBe('https://example.com')
})

test('origin-bound voucher persistence shares the uncertain-funding write lock', async () => {
  const backing = createChannelStore()
  await makeSessionMethod(backing).createCredential({
    challenge: makeSessionChallenge(),
    context: {},
  })
  const entry = await backing.get(defaultChannelKey)
  if (!entry) throw new Error('Expected channel')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const signed = Promise.withResolvers<void>()
  const store = {
    ...backing,
    get: (key: string) => structuredClone(backing.get(key)),
    async set(next: typeof entry) {
      if (next.uncertainTopUp) {
        entered.resolve()
        await release.promise
      }
      backing.set(next)
    },
  }
  const method = makeSessionMethod(store, {
    account: {
      ...account,
      async sign(parameters) {
        const signature = await account.sign(parameters)
        signed.resolve()
        return signature
      },
    },
  })
  const funding = persistChannel(store, { ...entry, uncertainTopUp: true })
  await entered.promise
  const credential = method.createCredential({ challenge: makeSessionChallenge(), context: {} })
  let completed = false
  void credential.then(() => {
    completed = true
  })
  try {
    await signed.promise
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(completed).toBe(false)
  } finally {
    release.resolve()
  }
  await Promise.all([funding, credential])
  expect((await backing.get(defaultChannelKey))?.uncertainTopUp).toBe(true)
})

test('SSE top-ups retain the swap policy narrowed by the approval hook', async () => {
  const channelStore = createChannelStore()
  const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
  await channelStore.set({
    channelId,
    descriptor,
    chainId,
    escrow: tip20ChannelEscrow,
    cumulativeAmount: 0n,
    deposit: 100n,
    opened: true,
    origin: 'https://example.com',
  })
  const challenge = makeSessionChallenge({ suggestedDeposit: '100' })
  const actions: string[] = []
  const findCalls = vi.spyOn(AutoSwap, 'findCalls').mockResolvedValue([])
  try {
    const fetch = Fetch.from({
      methods: [makeSessionMethod(channelStore, { autoSwap: false, maxDeposit: '300' })],
      onChallenge: (_challenge, { createCredential }) => createCredential({ autoSwap: false }),
      fetch: async (_input, init) => {
        const authorization = new Headers(init?.headers).get('Authorization')
        if (!authorization) return paymentRequired(challenge)
        const payload = deserialize(authorization)
        actions.push(payload.action)
        if (init?.method === 'POST') return new Response(null, { status: 204 })
        return new Response(
          [
            Types.formatNeedVoucherEvent({
              channelId,
              acceptedCumulative: '100',
              deposit: '100',
              requiredCumulative: '200',
            }),
            Types.formatMessageEvent('paid'),
            Types.formatReceiptEvent(
              Types.createSessionReceipt({
                channelId,
                challengeId: challenge.id,
                acceptedCumulative: 200n,
                spent: 200n,
              }),
            ),
          ].join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    const response = await fetch('https://example.com/stream', {
      context: { autoSwap: true },
      headers: { accept: 'text/event-stream' },
    })
    expect(await response.text()).toContain('paid')
    expect(actions).toEqual(['voucher', 'topUp', 'voucher'])
    expect(findCalls).not.toHaveBeenCalled()
  } finally {
    findCalls.mockRestore()
  }
})
