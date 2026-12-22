import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, test, vi } from 'vp/test'

import * as Challenge from '../Challenge.js'
import * as Assets from '../evm/Assets.js'
import { charge } from '../evm/client/Charge.js'
import { assertSamePaymentRequest, resolvePlugin, selectChallenge } from './internal.js'
import { evm } from './plugins/evm.js'

const account = privateKeyToAccount(
  '0x0000000000000000000000000000000000000000000000000000000000000001',
)
const challenge = Challenge.from({
  id: 'payment-policy',
  realm: 'example.com',
  method: 'evm',
  intent: 'charge',
  request: {
    amount: '2000000',
    currency: Assets.baseSepolia.USDC.address,
    recipient: '0x2222222222222222222222222222222222222222',
    methodDetails: { chainId: 84532, credentialTypes: ['authorization'] },
  },
})

describe('configured payment policies', () => {
  test.each([{ maxAmount: '1' }, { maxAtomicAmount: '1000000' }])(
    'preserves the configured cap %j through challenge selection',
    async (limits) => {
      const signTypedData = vi.fn(async () => '0x1234' as const)
      const method = charge({
        account: { ...account, signTypedData },
        currencies: [Assets.baseSepolia.USDC],
        ...limits,
      })
      const selected = selectChallenge([challenge], { methods: [[method]] })
      expect(selected?.method).toBe(method)
      expect(selected?.plugin).toBeUndefined()
      await expect(selected!.method!.createCredential({ challenge, context: {} })).rejects.toThrow(
        /amount exceeds max/,
      )
      expect(signTypedData).not.toHaveBeenCalled()
    },
  )

  test('retains explicit plugin precedence', () => {
    const method = charge({ account, maxAmount: '1' })
    const plugin = evm()
    expect(resolvePlugin(challenge, { methods: [method], plugins: [plugin] })).toEqual({ plugin })
  })

  test('falls back to the built-in plugin without a matching configured method', () => {
    expect(resolvePlugin(challenge).plugin?.method).toBe('evm')
    expect(resolvePlugin({ ...challenge, method: 'unknown' })).toEqual({})
  })
})

test('preserves the configured method selected by challenge filtering', () => {
  const first = { ...charge({ account }), canHandleChallenge: () => false }
  const second = { ...charge({ account }), canHandleChallenge: () => true }
  const config = { methods: [first, second] }
  expect(selectChallenge([challenge], config)?.method).toBe(second)
  expect(resolvePlugin(challenge, config).method).toBe(second)
  expect(resolvePlugin(challenge, { methods: [first] })).toEqual({})
  expect(selectChallenge([challenge], { methods: [first] })).toBeUndefined()
})

describe('Stripe challenge mode', () => {
  function stripeChallenge(id: string, livemode: boolean) {
    return Challenge.from({
      id,
      realm: 'example.com',
      method: 'stripe',
      intent: 'charge',
      request: {
        amount: '100',
        currency: 'usd',
        decimals: 2,
        methodDetails: { networkId: 'internal', paymentMethodTypes: ['card'], livemode },
      },
    })
  }
  const live = stripeChallenge('live', true)
  const testMode = stripeChallenge('test', false)

  test('selects the challenge for the secret key mode over an earlier one for the other mode', () => {
    expect(
      selectChallenge([live, testMode], undefined, { secretKey: 'sk_test_example' })?.challenge,
    ).toBe(testMode)
    expect(
      selectChallenge([testMode, live], undefined, { secretKey: 'sk_live_example' })?.challenge,
    ).toBe(live)
  })

  test('reads the secret key from MPPX_STRIPE_SECRET_KEY', () => {
    vi.stubEnv('MPPX_STRIPE_SECRET_KEY', 'rk_test_example')
    try {
      expect(selectChallenge([live, testMode])?.challenge).toBe(testMode)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  test('keeps the first challenge when none matches the secret key mode', () => {
    expect(selectChallenge([live], undefined, { secretKey: 'sk_test_example' })?.challenge).toBe(
      live,
    )
  })
})

describe('retry approval', () => {
  test('allows a refreshed ID and expiry for the same payment', () => {
    expect(() =>
      assertSamePaymentRequest(challenge, {
        ...challenge,
        id: 'retry',
        expires: '2099-01-01T00:00:00Z',
      }),
    ).not.toThrow()
  })
  test('allows fresh issuance nonces in opaque for the same payment', () => {
    const withMeta = (meta: Record<string, string>) => Challenge.from({ ...challenge, meta })
    expect(() =>
      assertSamePaymentRequest(
        withMeta({ checkout: 'a', _mpp_nonce: '1', _mppx_identity: '1' }),
        withMeta({ checkout: 'a', _mppx_nonce: '2', _mppx_identity: '2' }),
      ),
    ).not.toThrow()
    // Retries are parsed from the header, so they carry only the serialized opaque.
    const parsed = Challenge.deserialize(
      Challenge.serialize(withMeta({ checkout: 'a', _mpp_nonce: '3' })),
    )
    expect(() => assertSamePaymentRequest(withMeta({ checkout: 'a' }), parsed)).not.toThrow()
    expect(() =>
      assertSamePaymentRequest(
        withMeta({ checkout: 'a', _mppx_nonce: '1' }),
        withMeta({ checkout: 'b', _mppx_nonce: '1' }),
      ),
    ).toThrow('Payment request changed on retry')
    expect(() =>
      assertSamePaymentRequest(
        { ...challenge, opaque: 'not-json' },
        { ...challenge, opaque: 'other' },
      ),
    ).toThrow('Payment request changed on retry')
    // Scalar JSON (1 and 2) is correlation data, not metadata, so it must still match.
    expect(() =>
      assertSamePaymentRequest({ ...challenge, opaque: 'MQ' }, { ...challenge, opaque: 'Mg' }),
    ).toThrow('Payment request changed on retry')
  })
  test.each([
    { realm: 'another.example' },
    { request: { ...challenge.request, amount: '9000000' } },
    { request: { ...challenge.request, recipient: account.address } },
    { request: { ...challenge.request, methodDetails: { chainId: 1 } } },
  ])('rejects changed payment fields %j', (changes) => {
    expect(() => assertSamePaymentRequest(challenge, { ...challenge, ...changes })).toThrow(
      'Payment request changed on retry',
    )
  })
})

test.each([false, true])('session snapshots cannot hide changed payment terms: %s', (changed) => {
  const approved = { ...challenge, method: 'tempo', intent: 'session' }
  const retry = {
    ...approved,
    request: {
      ...approved.request,
      ...(changed ? { amount: '9000000' } : {}),
      methodDetails: {
        ...approved.request.methodDetails,
        sessionSnapshot: { acceptedCumulative: '100' },
      },
    },
  }
  const check = () => assertSamePaymentRequest(approved, retry)
  if (changed) expect(check).toThrow('Payment request changed on retry')
  else expect(check).not.toThrow()
})

describe('Tempo charge currency', () => {
  function tempoCharge(id: string, currency: string, amount = '1000') {
    return Challenge.from({
      id,
      realm: 'example.com',
      method: 'tempo',
      intent: 'charge',
      request: { amount, currency, recipient: '0x2222222222222222222222222222222222222222' },
    })
  }
  const nonTip20 = '0x1111111111111111111111111111111111111111'
  const tip20 = '0x20c0000000000000000000000000000000000001'

  test('skips a paid offer that is not in a TIP-20 currency for a later one', () => {
    const selected = selectChallenge([tempoCharge('other', nonTip20), tempoCharge('tip20', tip20)])
    expect(selected?.challenge.id).toBe('tip20')
    expect(selected?.plugin?.method).toBe('tempo')
  })

  test('selects the first offer when none is in a TIP-20 currency, so its error is shown', () => {
    expect(
      selectChallenge([tempoCharge('a', nonTip20), tempoCharge('b', nonTip20)])?.challenge.id,
    ).toBe('a')
  })

  test('refuses to set up a paid offer that is not in a TIP-20 currency', async () => {
    const plugin = selectChallenge([tempoCharge('other', nonTip20)])!.plugin!
    await expect(
      plugin.setup({
        challenge: tempoCharge('other', nonTip20),
        methodOpts: {},
        options: {},
      } as never),
    ).rejects.toThrow('Tempo charge currency is not a TIP-20 token address.')
  })

  test('keeps a zero-amount proof in any currency', () => {
    expect(
      selectChallenge([tempoCharge('proof', nonTip20, '0'), tempoCharge('tip20', tip20)])?.challenge
        .id,
    ).toBe('proof')
  })
})
