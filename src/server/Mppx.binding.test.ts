import { Challenge, Credential, Method, Store, z } from 'mppx'
import { evm, Mppx, stripe, tempo } from 'mppx/server'
import { createClient, custom } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { tempo as tempoChain } from 'viem/chains'
import { describe, expect, test, vi } from 'vp/test'

const realm = 'api.example.com'
const secretKey = 'test-secret-key-test-secret-key-32'
const recipient = '0x1234567890123456789012345678901234567890'
const otherRecipient = '0x0000000000000000000000000000000000000002'
const account = privateKeyToAccount(('0x' + '01'.repeat(32)) as `0x${string}`)
const client = createClient({
  chain: { ...tempoChain, id: 42431 },
  transport: custom({
    request: () => {
      throw new Error('Unexpected RPC call')
    },
  }),
})
const subscriptionExpires = new Date(
  Math.floor(Date.now() / 1000) * 1000 + 86400_000 * 30,
).toISOString()

/** Wraps a method so a test can show none of its verification hooks ran. */
function spyOnVerification(
  method: Method.AnyServer,
  calls: (name: string, ...args: unknown[]) => void,
) {
  return {
    ...method,
    ...(method.validate && {
      validate: (async (...args: unknown[]) => calls('validate', ...args)) as never,
    }),
    broadcast: (async (...args: unknown[]) => calls('broadcast', ...args)) as never,
  } as Method.AnyServer
}

type Case = {
  /** Route options that differ from `route` in one term a Credential binds, by term. */
  changes: Record<string, Record<string, unknown>>
  make: () => Method.AnyServer
  /** The method and intent the route is mounted at. */
  name: [string, string]
  payload: Record<string, unknown>
  /** The route a Credential is issued for. */
  route: Record<string, unknown>
}

const cases: Record<string, Case> = {
  'tempo/charge': {
    changes: {
      amount: { amount: '2' },
      currency: { currency: '0x20c0000000000000000000000000000000000002' },
      externalId: { externalId: 'order-2' },
      recipient: { recipient: otherRecipient },
    },
    make: () =>
      tempo.charge({
        chainId: 42431,
        getClient: () => client,
        recipient,
        store: Store.memory(),
      })[0]!,
    name: ['tempo', 'charge'],
    payload: { signature: '0x76aa', type: 'transaction' },
    route: {
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      externalId: 'order-1',
    },
  },
  'tempo/session': {
    changes: {
      amount: { amount: '2' },
      currency: { currency: '0x20c0000000000000000000000000000000000002' },
      recipient: { recipient: otherRecipient },
      unitType: { unitType: 'token' },
    },
    make: () =>
      tempo.session({
        account,
        chainId: 42431,
        getClient: () => client,
        recipient,
        store: Store.memory(),
      })[0]!,
    name: ['tempo', 'session'],
    payload: { action: 'voucher', channelId: '0x' + '33'.repeat(32), signature: '0x00' },
    route: {
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      unitType: 'request',
    },
  },
  'tempo/subscription': {
    changes: {
      amount: { amount: '2' },
      externalId: { externalId: 'order-2' },
      periodCount: { periodCount: 2 },
      recipient: { recipient: otherRecipient },
    },
    make: () =>
      tempo.subscription({
        account,
        chainId: 42431,
        getClient: () => client,
        recipient,
        resolve: async () => ({
          accessKey: { accessKeyAddress: recipient, keyType: 'secp256k1' },
          key: 'user:plan',
        }),
        store: Store.memory(),
      })[0]!,
    name: ['tempo', 'subscription'],
    payload: { signature: '0x00', type: 'keyAuthorization' },
    route: {
      amount: '1',
      externalId: 'order-1',
      periodCount: 1,
      periodUnit: 'day',
      subscriptionExpires,
    },
  },
  'stripe/charge': {
    changes: {
      amount: { amount: '2' },
      currency: { currency: 'eur' },
      externalId: { externalId: 'order-2' },
    },
    make: () =>
      stripe.spt({
        client: { paymentIntents: { create: vi.fn() } } as never,
        networkId: 'internal',
        paymentMethodTypes: ['card'],
        store: Store.memory(),
      }),
    name: ['stripe', 'charge'],
    payload: { externalId: 'order-1', spt: 'spt_123' },
    route: { amount: '1', currency: 'usd', decimals: 2, externalId: 'order-1' },
  },
  'evm/charge': {
    changes: {
      amount: { amount: '2' },
      externalId: { externalId: 'order-2' },
      recipient: { recipient: otherRecipient },
    },
    make: () =>
      evm.charge({
        authorization: { name: 'USD Coin', version: '2' },
        chainId: 84532,
        currency: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
        decimals: 6,
        recipient,
        settle: async () => ({ reference: '0x01' }),
      }),
    name: ['evm', 'charge'],
    payload: {
      from: recipient,
      nonce: '0x' + '44'.repeat(32),
      signature: '0x00',
      to: recipient,
      type: 'authorization',
      validAfter: '0',
      validBefore: '9999999999',
      value: '1',
    },
    route: { amount: '1', externalId: 'order-1' },
  },
}

/** Issues a Challenge at the case's route and returns a way to present its Credential to a route. */
async function issue(testCase: Case) {
  const calls = vi.fn<(name: string, ...args: unknown[]) => void>()
  const mppx = Mppx.create({
    methods: [spyOnVerification(testCase.make(), calls)],
    realm,
    secretKey,
  }) as any
  const [name, intent] = testCase.name
  const route = (options: Record<string, unknown>) => mppx[name][intent](options)

  const issued = await route(testCase.route)(new Request('https://api.example.com/paid'))
  expect(issued.status).toBe(402)
  const authorization = Credential.serialize(
    Credential.from({
      challenge: Challenge.fromResponse(issued.challenge),
      payload: testCase.payload as never,
    }),
  )
  return {
    calls,
    present: async (options: Record<string, unknown>) => {
      const result = await route(options)(
        new Request('https://api.example.com/paid', { headers: { Authorization: authorization } }),
      )
      if (result.status !== 402) return { detail: '' }
      const response = result.challenge as Response
      return { detail: ((await response.json()) as { detail?: string }).detail ?? '' }
    },
  }
}

describe.each(Object.entries(cases))('credential-to-route binding: %s', (_, testCase) => {
  test.each(Object.entries(testCase.changes))(
    'rejects a Credential issued for a route with a different %s',
    async (field, change) => {
      const { calls, present } = await issue(testCase)

      const { detail } = await present({ ...testCase.route, ...change })

      expect(detail).toContain('credential ' + field + " does not match this route's requirements")
      // The method never saw the Credential.
      expect(calls).not.toHaveBeenCalled()
    },
  )

  test('does not reject the route the Credential was issued for', async () => {
    const { present } = await issue(testCase)

    // The placeholder payload fails the method's own checks, but not the binding.
    const { detail } = await present(testCase.route)

    expect(detail).not.toContain("does not match this route's requirements")
  })
})

describe('credential-to-route binding: composed dispatch', () => {
  test('dispatches a Credential whose externalId was added by the request hook', async () => {
    const charge = Method.from({
      name: 'alpha',
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({
          amount: z.string(),
          externalId: z.optional(z.string()),
        }),
      },
    })
    const method = Method.toServer(charge, {
      request({ request }) {
        return { ...request, externalId: `order-${request.amount}` }
      },
      async broadcast() {
        return {
          method: 'alpha',
          reference: 'tx-alpha',
          status: 'success' as const,
          timestamp: new Date().toISOString(),
        }
      },
    })
    const mppx = Mppx.create({ methods: [method], realm, secretKey })
    const handle = mppx.compose([method, { amount: '100' }], [method, { amount: '999' }])

    const issued = await handle(new Request('https://api.example.com/paid'))
    if (issued.status !== 402) throw new Error('Expected a Challenge')
    const challenges = Challenge.fromResponseList(issued.challenge)
    expect(challenges.map((challenge) => challenge.request.externalId)).toEqual([
      'order-100',
      'order-999',
    ])

    const result = await handle(
      new Request('https://api.example.com/paid', {
        headers: {
          Authorization: Credential.serialize(
            Credential.from({ challenge: challenges[1]!, payload: { token: 'valid' } }),
          ),
        },
      }),
    )

    expect(result.status).toBe(200)
  })
})

describe('credential-to-route binding: realm', () => {
  test('rejects a Credential issued by a server with another realm', async () => {
    const store = Store.memory()
    const make = () =>
      tempo.charge({ chainId: 42431, getClient: () => client, recipient, store })[0]!
    const issuer = Mppx.create({ methods: [make()], realm: 'a.example.com', secretKey })
    const verifier = Mppx.create({ methods: [make()], realm: 'b.example.com', secretKey })

    const issued = await issuer.tempo.charge({ amount: '1' })(new Request('https://a.example.com/'))
    if (issued.status !== 402) throw new Error('Expected a Challenge')
    const authorization = Credential.serialize(
      Credential.from({
        challenge: Challenge.fromResponse(issued.challenge),
        payload: { signature: '0x76aa', type: 'transaction' },
      }),
    )
    const result = await verifier.tempo.charge({ amount: '1' })(
      new Request('https://b.example.com/', { headers: { Authorization: authorization } }),
    )

    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    const { detail } = (await (result.challenge as Response).json()) as { detail: string }
    expect(detail).toContain("credential realm does not match this route's requirements")
  })
})
