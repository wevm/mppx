import { describe, expect, test, vi } from 'vp/test'

import type * as Store from '../Store.js'

const recipient = '0x1234567890123456789012345678901234567890'
const subscriptionParameters = {
  amount: '10',
  chainId: 4217,
  currency: '0x20c0000000000000000000000000000000000001',
  periodCount: '1',
  periodUnit: 'day',
  recipient,
  resolve: async () => ({ key: 'user-1:plan:pro' }),
  subscriptionExpires: new Date(Date.now() + 365 * 24 * 60 * 60 * 1_000).toISOString(),
} as const

const stripeParameters = {
  currency: 'usd',
  decimals: 2,
  networkId: 'internal',
  paymentMethodTypes: ['card'] as string[],
  secretKey: 'sk_test_123',
} as const

/** Loads fresh module instances. */
async function load() {
  vi.resetModules()
  const [{ tempo }, { session }, { subscription }, { charge: stripeCharge }, { memory }] =
    await Promise.all([
      import('../tempo/server/Methods.js'),
      import('../tempo/session/server/Session.js'),
      import('../tempo/server/Subscription.js'),
      import('../stripe/server/Charge.js'),
      import('../Store.js'),
    ])
  return { memory, session, stripeCharge, subscription, tempo }
}

type Create = (
  modules: Awaited<ReturnType<typeof load>>,
  store: Store.AtomicStore | undefined,
) => unknown

const cases: readonly { name: string; method: string; create: Create }[] = [
  {
    name: 'tempo.charge',
    method: 'tempo.charge',
    create: ({ tempo }, store) => tempo.charge({ recipient, store }),
  },
  {
    name: 'stripe.charge',
    method: 'stripe.charge',
    create: ({ stripeCharge }, store) => stripeCharge({ ...stripeParameters, store }),
  },
  {
    name: 'tempo.session',
    method: 'tempo.session',
    create: ({ tempo }, store) => tempo.session({ recipient, store }),
  },
  {
    name: 'session',
    method: 'tempo.session',
    create: ({ session }, store) => session({ recipient, store }),
  },
  {
    name: 'tempo.subscription',
    method: 'tempo.subscription',
    create: ({ tempo }, store) => {
      const { currency, ...parameters } = subscriptionParameters
      return tempo.subscription({ ...parameters, currencies: [currency], store })
    },
  },
  {
    name: 'subscription',
    method: 'tempo.subscription',
    create: ({ subscription }, store) => subscription({ ...subscriptionParameters, store }),
  },
]

describe('requireStore', () => {
  test.each(cases)('$name throws when store is omitted', async ({ create, method }) => {
    const modules = await load()

    expect(() => create(modules, undefined)).toThrow(`${method}() has no \`store\` configured`)
  })

  test.each(cases)('$name accepts an explicit memory store', async ({ create }) => {
    const modules = await load()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    expect(() => create(modules, modules.memory())).not.toThrow()
    const storeWarnings = warn.mock.calls.filter((args) => /store/i.test(String(args[0])))
    expect(storeWarnings).toEqual([])
    warn.mockRestore()
  })

  test('tempo.charge sponsorBudget does not replace the replay store', async () => {
    const modules = await load()

    expect(() =>
      modules.tempo.charge({ recipient, sponsorBudget: { store: modules.memory() } }),
    ).toThrow('tempo.charge() has no `store` configured')
    expect(() => modules.tempo.charge({ recipient, store: modules.memory() })).not.toThrow()
  })

  test('error names the fix', async () => {
    const modules = await load()

    expect(() => modules.tempo.charge({ recipient })).toThrowErrorMatchingInlineSnapshot(
      `[Error: tempo.charge() has no \`store\` configured. Replay protection and payment state need a store, and an in-memory store would let a credential accepted by one instance be accepted again by another. Pass a shared atomic store, such as \`Store.postgres()\`, \`Store.sql()\`, \`Store.d1()\` or \`Store.durableObject()\`, or pass \`store: Store.memory()\` to accept replay protection scoped to this instance, as in tests and local development. See https://mpp.dev/sdk/typescript/server/Method.tempo.charge#store-optional]`,
    )
  })

  test('suggested stores exist', async () => {
    const { durableObject, postgres, sql, d1 } = await import('../Store.js')

    for (const store of [durableObject, postgres, sql, d1]) expect(store).toBeTypeOf('function')
  })

  test('tempo.charge with a relay needs no store', async () => {
    const { tempo } = await load()

    expect(() => tempo.charge({ recipient, relay: { apiKey: 'key' } })).not.toThrow()
  })
})
