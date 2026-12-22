import { Challenge, Credential, Errors } from 'mppx'
import { Mppx, stripe } from 'mppx/server'
import { describe, expect, test, vi } from 'vp/test'

import { sdkIdentifier } from '../../internal/version.js'
import * as Method from '../../Method.js'
import type { AnyServer } from '../../Method.js'
import * as Store from '../../Store.js'
import { tokens } from '../../tempo/internal/defaults.js'
import * as TempoCharge from '../../tempo/server/Charge.js'
import * as TempoSession from '../../tempo/session/server/Session.js'
import * as z from '../../zod.js'
import type { StripeClient } from '../internal/types.js'

function createMockStripeClient(): StripeClient {
  return {
    paymentIntents: {
      create: vi.fn(async () => ({ id: 'pi_mock', status: 'succeeded' })),
    },
    rawRequest: vi.fn(async (_method: string, path: string) => {
      if (path.includes('deposit_addresses')) {
        if (path.includes('limit=1')) return { data: [{ address: '0xabc' }] }
        return { address: '0xnew' }
      }
      return {}
    }),
  }
}

function createHostedFeePayerStripeClient(): StripeClient {
  return {
    ...createMockStripeClient(),
    _requestSender: { _request: vi.fn() },
  }
}

function createStripe(
  parameters: Omit<Parameters<typeof stripe>[0], 'store'> & {
    store?: Store.AtomicStore | undefined
  },
) {
  return stripe({ ...parameters, store: parameters.store ?? Store.memory() })
}

function findMethod(methods: readonly AnyServer[], name: string, intent: string) {
  return methods.find((m) => m.name === name && m.intent === intent)!
}

const mockResolver = async () => '0xabc'

describe('stripe base.charge() facilitator', () => {
  const recipient = '0x0000000000000000000000000000000000000001' as stripe.DepositAddress<'base'>
  const create = (livemode: boolean) =>
    createStripe({ client: createMockStripeClient(), networkId: 'test-profile', livemode })

  test('defaults to the testnet facilitator in test mode', () => {
    expect(create(false).base.charge({ recipient })).toBeDefined()
    const methods = createStripe({
      client: createMockStripeClient(),
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { base: recipient },
    })
      .defaultMethods({ exclude: ['tempo', 'spt'] })
      .additional({ base: {} })
    expect(findMethod(methods, 'evm', 'charge')).toBeDefined()
  })

  test('requires a facilitator in live mode', () => {
    expect(() => create(true).base.charge({ recipient })).toThrow(
      /needs `x402\.facilitator` in live mode/,
    )
    expect(
      create(true).base.charge({
        recipient,
        x402: { facilitator: 'https://facilitator.example' },
      }),
    ).toBeDefined()
  })

  test('does not default the facilitator when headers are set', () => {
    expect(() =>
      create(false).base.charge({ recipient, x402: { headers: { Authorization: 'key' } } }),
    ).toThrow(/needs `x402\.facilitator`/)
  })

  test('a custom settle needs no facilitator', () => {
    expect(
      create(true).base.charge({
        recipient,
        settle: async () => ({ reference: '0x' }) as never,
      }),
    ).toBeDefined()
  })
})

describe('stripe.create() defaultMethods', () => {
  test('rejects a store without atomic updates', () => {
    const parameters = {
      client: createMockStripeClient(),
      networkId: 'test-profile',
      livemode: false,
    }

    expect(() => stripe({ ...parameters, store: {} } as never)).toThrow(/shared atomic `store`/)
  })

  describe('without a store', () => {
    const tempoAddress = '0x0000000000000000000000000000000000000001'
    const parameters = () => ({
      client: createMockStripeClient(),
      networkId: 'test-profile',
      livemode: false,
    })

    test('SPT and Base rails need none, even in production', () => {
      vi.stubEnv('NODE_ENV', 'production')
      try {
        const mp = stripe(parameters())
        const methods = mp.defaultMethods({ exclude: ['tempo'] })
        expect(findMethod(methods, 'stripe', 'charge')).toBeDefined()
        expect(
          mp.base.charge({
            recipient: tempoAddress as stripe.DepositAddress<'base'>,
            x402: { facilitator: 'https://x402.org/facilitator' },
          }),
        ).toBeDefined()
      } finally {
        vi.unstubAllEnvs()
      }
    })

    test('a Tempo method throws in production', () => {
      vi.stubEnv('NODE_ENV', 'production')
      try {
        const mp = stripe({ ...parameters(), depositAddresses: { tempo: tempoAddress } })
        expect(() => mp.defaultMethods()).toThrow(/stripe\.create\(\) has no `store` configured/)
        expect(() =>
          mp.tempo.charge({ recipient: tempoAddress as stripe.DepositAddress<'tempo'> }),
        ).toThrow(/has no `store` configured/)
      } finally {
        vi.unstubAllEnvs()
      }
    })

    test('a Tempo method throws in live mode, even outside production', () => {
      vi.stubEnv('NODE_ENV', 'test')
      try {
        const mp = stripe({
          ...parameters(),
          livemode: true,
          depositAddresses: { tempo: tempoAddress },
        })
        expect(() => mp.defaultMethods()).toThrow(/needs a shared atomic `store`.*in live mode/)
        expect(() =>
          mp.tempo.charge({ recipient: tempoAddress as stripe.DepositAddress<'tempo'> }),
        ).toThrow(/in live mode/)
        expect(mp.defaultMethods({ exclude: ['tempo'] })).toHaveLength(1)
      } finally {
        vi.unstubAllEnvs()
      }
    })

    test('a test-mode Tempo method on another chain throws', () => {
      vi.stubEnv('NODE_ENV', 'test')
      try {
        const mp = stripe(parameters())
        const recipient = tempoAddress as stripe.DepositAddress<'tempo'>
        expect(() => mp.tempo.charge({ recipient, chainId: 4217 } as never)).toThrow(
          /needs a shared atomic `store`.*on chain 4217/,
        )
        expect(() => mp.tempo.charge({ recipient, testnet: false } as never)).toThrow(
          /needs a shared atomic `store`/,
        )
        expect(() => mp.tempo.session({ recipient, chainId: 4217 } as never)).toThrow(
          /on chain 4217/,
        )
      } finally {
        vi.unstubAllEnvs()
      }
    })

    test('a test-mode Tempo method on another chain throws after a testnet method', () => {
      vi.stubEnv('NODE_ENV', 'test')
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const mp = stripe(parameters())
        const recipient = tempoAddress as stripe.DepositAddress<'tempo'>
        expect(mp.tempo.charge({ recipient })).toBeDefined()
        expect(() => mp.tempo.charge({ recipient, chainId: 4217 } as never)).toThrow(
          /needs a shared atomic `store`.*on chain 4217/,
        )
        expect(() => mp.tempo.charge({ recipient, testnet: false } as never)).toThrow(
          /needs a shared atomic `store`/,
        )
        expect(() => mp.tempo.session({ recipient, chainId: 4217 } as never)).toThrow(
          /on chain 4217/,
        )
      } finally {
        warnSpy.mockRestore()
        vi.unstubAllEnvs()
      }
    })

    test('Tempo methods share one in-memory store outside production', () => {
      vi.stubEnv('NODE_ENV', 'test')
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const charge = vi.spyOn(TempoCharge, 'charge')
      const session = vi
        .spyOn(TempoSession, 'session')
        .mockImplementation(() => ({ name: 'tempo', intent: 'session' }) as never)
      try {
        const mp = stripe({ ...parameters(), depositAddresses: { tempo: tempoAddress } })
        const methods = mp.defaultMethods()
        expect(findMethod(methods, 'tempo', 'charge')).toBeDefined()
        mp.tempo.session({ recipient: tempoAddress as stripe.DepositAddress<'tempo'> } as never)
        mp.tempo.session({ recipient: tempoAddress as stripe.DepositAddress<'tempo'> } as never)
        const [first, second] = session.mock.calls.map((call) => call[0]!.store)
        expect(first).toBeDefined()
        expect(second).toBe(first)
        expect(charge.mock.calls[0]![0]!.store).toBe(first)
      } finally {
        charge.mockRestore()
        session.mockRestore()
        warnSpy.mockRestore()
        vi.unstubAllEnvs()
      }
    })
  })

  test.each([
    { livemode: true, fallback: tokens.usdc },
    { livemode: false, fallback: tokens.pathUsd },
  ])(
    'offers OUSD first for Tempo charges and sessions (livemode: $livemode)',
    async ({ livemode, fallback }) => {
      const mp = createStripe({
        client: createMockStripeClient(),
        networkId: 'test-profile',
        livemode,
        depositAddresses: async () => '0x1111111111111111111111111111111111111111',
      })
      const methods = await mp.defaultMethods().additional({ tempo: { session: {} } })

      expect(methods.map((m) => [m.name, m.intent, m.defaults?.currency])).toEqual([
        ['tempo', 'charge', tokens.ousd],
        ['tempo', 'charge', fallback],
        ['stripe', 'charge', 'usd'],
        ['tempo', 'session', tokens.ousd],
        ['tempo', 'session', fallback],
      ])
    },
  )

  test('forwards metadata to SPT method defaults', () => {
    const client = createMockStripeClient()
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr' },
      metadata: { agent_id: 'test-agent' },
    })
    const methods = mp.defaultMethods()
    const sptMethod = findMethod(methods, 'stripe', 'charge')

    expect((sptMethod as any).defaults?.metadata).toEqual({ agent_id: 'test-agent' })
  })

  test('forwards metadata to crypto PI recording', async () => {
    const client = createMockStripeClient()
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr' },
      metadata: { agent_id: 'test-agent' },
    })
    const methods = mp.defaultMethods()
    const tempoMethod = findMethod(methods, 'tempo', 'charge')

    await tempoMethod.onPaymentSuccess!({
      challenge: {
        id: 'challenge_123',
        intent: 'charge',
        realm: 'api.example.com',
      } as any,
      receipt: { reference: '0xtx123' },
      request: { amount: '500000' },
      requestInput: {
        paymentIntentOptions: {
          customer: 'cus_123',
          hooks: { inputs: { tax: { calculation: 'taxcalc_123' } } },
          metadata: { machine_payment: 'custom', request_id: 'req_123' },
          receipt_email: 'customer@example.com',
        },
      },
    })

    expect(client.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: 'cus_123',
        hooks: { inputs: { tax: { calculation: 'taxcalc_123' } } },
        metadata: {
          agent_id: 'test-agent',
          machine_payment: 'custom',
          mpp_challenge_id: 'challenge_123',
          mpp_intent: 'charge',
          mpp_sdk: sdkIdentifier,
          request_id: 'req_123',
        },
        receipt_email: 'customer@example.com',
      }),
      expect.anything(),
    )
  })

  test('uses Stripe feepayer when hostedFeePayer set', async () => {
    const client = createHostedFeePayerStripeClient()
    const methods = createStripe({
      client,
      networkId: 'test-profile',
      livemode: true,
      hostedFeePayer: true,
      depositAddresses: { tempo: '0xtempoaddr' },
    }).defaultMethods()

    const chargeRequest = await findMethod(methods, 'tempo', 'charge').request!({
      request: {
        amount: '10000',
        currency: 'test-currency',
        decimals: 6,
        recipient: 'test-recipient',
      },
    } as never)

    expect(chargeRequest.feePayer).toBe(true)
    expect(JSON.stringify(chargeRequest)).not.toContain('mpp.stripe.com')
  })

  test('does not use Stripe feepayer when hostedFeePayer unset', async () => {
    const client = createMockStripeClient()
    const methods = createStripe({
      client,
      networkId: 'test-profile',
      livemode: true,
      depositAddresses: { tempo: '0xtempoaddr' },
    }).defaultMethods()

    const request = await findMethod(methods, 'tempo', 'charge').request!({
      request: {
        amount: '10000',
        currency: 'test-currency',
        decimals: 6,
        recipient: 'test-recipient',
      },
    } as never)

    expect(request.feePayer).toBeUndefined()
  })

  test('ignores hostedFeePayer in test mode', async () => {
    const methods = createStripe({
      client: createMockStripeClient(),
      networkId: 'test-profile',
      livemode: false,
      hostedFeePayer: true,
      depositAddresses: { tempo: '0x1111111111111111111111111111111111111111' },
    })
      .defaultMethods()
      .additional({ tempo: { session: {} } })

    for (const intent of ['charge', 'session']) {
      const request = await findMethod(methods, 'tempo', intent).request!({
        request: {
          amount: '10000',
          currency: '0x1111111111111111111111111111111111111111',
          decimals: 6,
          recipient: '0x1111111111111111111111111111111111111111',
        },
      } as never)

      expect(request.chainId).toBe(42431)
      expect(request.feePayer).toBeUndefined()
    }
  })

  test('rejects Stripe feepayer with Connect', () => {
    const client = createHostedFeePayerStripeClient()

    expect(() =>
      createStripe({
        client,
        networkId: 'test-profile',
        livemode: true,
        hostedFeePayer: true,
        connect: { stripeAccount: 'acct_connected' },
      }),
    ).toThrow('does not support Connect account routing')
  })

  test('rejects Stripe feepayer without Stripe request transport', () => {
    expect(() =>
      createStripe({
        client: createMockStripeClient(),
        networkId: 'test-profile',
        livemode: true,
        hostedFeePayer: true,
      }),
    ).toThrow('requires a compatible Stripe Node SDK client')
  })

  test.each(['tempo', 'spt'] as const)('exclude removes %s', async (excluded) => {
    const client = createMockStripeClient()
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: mockResolver,
    })

    const methods = await mp.defaultMethods({ exclude: [excluded] })
    const expectedName = excluded === 'spt' ? 'stripe' : excluded

    expect(methods.find((m) => m.name === expectedName && m.intent === 'charge')).toBeUndefined()
    expect(methods.length).toBeGreaterThan(0)
  })
})

describe('stripe.create() PI recording', () => {
  test('onPaymentSuccess handler returns a Promise', async () => {
    const client = createMockStripeClient()
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: mockResolver,
    })

    const methods = await mp.defaultMethods()
    const tempoMethod = findMethod(methods, 'tempo', 'charge')
    expect(tempoMethod.onPaymentSuccess).toBeTypeOf('function')

    const result = tempoMethod.onPaymentSuccess!({
      receipt: { reference: '0xtx123' },
      request: { amount: '500000' },
    })

    expect(result).toBeInstanceOf(Promise)
    await result
    expect(client.paymentIntents.create).toHaveBeenCalledOnce()
  })

  test('does not execute an unresolved PaymentIntent options function after payment', async () => {
    const client = createMockStripeClient()
    const paymentIntentOptions = vi.fn(() => ({ customer: 'cus_123' }))
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: mockResolver,
    })
    const methods = await mp.defaultMethods()
    const tempoMethod = findMethod(methods, 'tempo', 'charge')

    await tempoMethod.onPaymentSuccess!({
      challenge: { id: 'challenge_123', intent: 'charge' } as never,
      receipt: { reference: '0xtx123' },
      request: { amount: '500000' },
      requestInput: { paymentIntentOptions },
    })

    expect(paymentIntentOptions).not.toHaveBeenCalled()
    expect(client.paymentIntents.create).toHaveBeenCalledWith(
      expect.not.objectContaining({ customer: 'cus_123' }),
      expect.anything(),
    )
  })

  test('onPaymentSuccess returns undefined when receipt has no reference', async () => {
    const client = createMockStripeClient()
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: mockResolver,
    })

    const methods = await mp.defaultMethods()
    const tempoMethod = findMethod(methods, 'tempo', 'charge')

    const result = tempoMethod.onPaymentSuccess!({
      receipt: {},
      request: { amount: '500000' },
    })

    expect(result).toBeUndefined()
    expect(client.paymentIntents.create).not.toHaveBeenCalled()
  })
})

describe('stripe.create() canOffer minimum amount', () => {
  test('tempo rejects amounts below 1 cent', () => {
    const client = createMockStripeClient()
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr' },
    })
    const methods = mp.defaultMethods()
    const tempoMethod = findMethod(methods, 'tempo', 'charge')

    expect(
      tempoMethod.canOffer!({ input: new Request('http://x'), request: { amount: '9999' } }),
    ).toBe(false)
    expect(
      tempoMethod.canOffer!({ input: new Request('http://x'), request: { amount: '10000' } }),
    ).toBe(true)
  })

  test.each(['0', '1', '9999', '10000', '20000'])(
    'session minimum cannot be overridden by an offer policy: %s',
    async (amount) => {
      const canOffer = vi.fn(async () => true)
      const mp = createStripe({
        client: createMockStripeClient(),
        networkId: 'test-profile',
        livemode: false,
      })
      const method = mp.tempo.session({
        recipient: '0x0000000000000000000000000000000000000001' as stripe.DepositAddress<'tempo'>,
        canOffer,
      })
      const context = { input: new Request('http://x'), request: { amount } }
      const allowed = BigInt(amount) >= 10000n
      expect(await method.canOffer!(context)).toBe(allowed)
      expect(canOffer).toHaveBeenCalledTimes(allowed ? 1 : 0)
    },
  )

  test('session minimum preserves application denials', async () => {
    const mp = createStripe({
      client: createMockStripeClient(),
      networkId: 'test-profile',
      livemode: false,
    })
    for (const canOffer of [undefined, async () => false]) {
      const method = mp.tempo.session({
        recipient: '0x0000000000000000000000000000000000000001' as stripe.DepositAddress<'tempo'>,
        canOffer,
      })
      expect(
        await method.canOffer!({ input: new Request('http://x'), request: { amount: '9999' } }),
      ).toBe(false)
      expect(
        await method.canOffer!({ input: new Request('http://x'), request: { amount: '10000' } }),
      ).toBe(canOffer === undefined)
    }
  })

  test('custom rail inherits minimum amount check', () => {
    const client = createMockStripeClient()
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr', solana: 'SOLaddr' },
    })
    const methods = mp.defaultMethods().additional({
      solana: (_address) => ({
        name: 'solana',
        intent: 'charge',
        schema: {
          request: { parse: (x: unknown) => x },
          response: { parse: (x: unknown) => x },
        } as AnyServer['schema'],
      }),
    })
    const solanaMethod = findMethod(methods, 'solana', 'charge')

    expect(
      solanaMethod.canOffer!({ input: new Request('http://x'), request: { amount: '5000' } }),
    ).toBe(false)
    expect(
      solanaMethod.canOffer!({ input: new Request('http://x'), request: { amount: '10000' } }),
    ).toBe(true)
  })
})

describe('stripe.create() custom hook composition', () => {
  test('propagates resolved options through a composed payment success', async () => {
    const client = createMockStripeClient()
    const calls: string[] = []
    const paymentIntentOptions = vi.fn(({ challenge, request }) => {
      calls.push('resolve')
      expect(request.amount).toBe('10000')
      return { hooks: { inputs: { tax: { calculation: `taxcalc_${challenge.id}` } } } }
    })
    const rail = Method.toServer(
      Method.from({
        name: 'solana',
        intent: 'charge',
        schema: {
          credential: { payload: z.object({ token: z.string() }) },
          request: z.pipe(
            z.object({ amount: z.string() }),
            z.transform(({ amount }) => ({ amount: String(Number(amount) * 100) })),
          ),
        },
      }),
      {
        async validate() {
          calls.push('validate')
          return {} as never
        },
        async broadcast() {
          calls.push('broadcast')
          return {
            method: 'solana',
            reference: '0xsolhash',
            status: 'success',
            timestamp: new Date().toISOString(),
          }
        },
      },
    )
    const machinePayments = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr', solana: 'SOLaddr' },
    })
    const methods = machinePayments.defaultMethods().additional({ solana: () => rail })
    const solanaMethod = findMethod(methods, 'solana', 'charge')
    const mppx = Mppx.create({
      methods: [solanaMethod],
      realm: 'api.example.com',
      secretKey: 'test-secret-key-test-secret-key-32',
    })
    const handle = mppx.compose([solanaMethod, { amount: '100', paymentIntentOptions }])

    const firstResult = await handle(new Request('https://api.example.com/paid'))
    expect(firstResult.status).toBe(402)
    if (firstResult.status !== 402) throw new Error()
    expect(paymentIntentOptions).not.toHaveBeenCalled()
    const challenge = Challenge.fromResponse(firstResult.challenge)
    expect(challenge.request.amount).toBe('10000')
    const credential = Credential.from({ challenge, payload: { token: 'valid' } })

    const paidResult = await handle(
      new Request('https://api.example.com/paid', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(paidResult.status).toBe(200)
    expect(calls).toEqual(['validate', 'resolve', 'broadcast'])
    expect(paymentIntentOptions).toHaveBeenCalledOnce()
    expect(client.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({
        hooks: { inputs: { tax: { calculation: `taxcalc_${challenge.id}` } } },
      }),
      expect.anything(),
    )
  })

  test('resolves PaymentIntent options after validation and before broadcast', async () => {
    const client = createMockStripeClient()
    const calls: string[] = []
    const validate = vi.fn(async () => {
      calls.push('validate')
      return {} as never
    })
    const broadcast = vi.fn(async () => {
      calls.push('broadcast')
      return {
        method: 'solana',
        reference: '0xsolhash',
        status: 'success' as const,
        timestamp: new Date().toISOString(),
      }
    })
    const paymentIntentOptions = vi.fn(async ({ challenge, credential, request }) => {
      calls.push('resolve')
      expect(credential.challenge).toBe(challenge)
      expect(request.amount).toBe('500000')
      return { hooks: { inputs: { tax: { calculation: `taxcalc_${challenge.id}` } } } }
    })
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr', solana: 'SOLaddr' },
    })
    const methods = mp.defaultMethods().additional({
      solana: (_address) =>
        ({
          name: 'solana',
          intent: 'charge',
          schema: {
            credential: { payload: { parse: (x: unknown) => x } },
            request: { parse: (x: unknown) => x },
          },
          broadcast,
          validate,
        }) as AnyServer,
    })
    const method = findMethod(methods, 'solana', 'charge')
    const request = await method.request!({ request: { amount: '10000', paymentIntentOptions } })
    const challenge = { id: 'challenge_123', intent: 'charge', request: { amount: '500000' } }
    const credential = { challenge, payload: {} }
    const context = { credential, envelope: { request: challenge.request }, request } as never

    await method.validate!(context)
    expect(calls).toEqual(['validate'])
    expect(paymentIntentOptions).not.toHaveBeenCalled()

    const receipt = await method.broadcast!(context)
    expect(calls).toEqual(['validate', 'resolve', 'broadcast'])
    expect(paymentIntentOptions).toHaveBeenCalledOnce()
    expect(request.paymentIntentOptions).toEqual({
      hooks: { inputs: { tax: { calculation: 'taxcalc_challenge_123' } } },
    })

    await method.onPaymentSuccess!({
      challenge: challenge as never,
      receipt,
      request: { amount: '10000' },
      requestInput: request,
    })
    expect(client.paymentIntents.create).toHaveBeenCalledWith(
      expect.objectContaining({
        hooks: { inputs: { tax: { calculation: 'taxcalc_challenge_123' } } },
      }),
      expect.anything(),
    )
  })

  test('does not broadcast when PaymentIntent option resolution fails', async () => {
    const client = createMockStripeClient()
    const broadcast = vi.fn()
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr', solana: 'SOLaddr' },
    })
    const methods = mp.defaultMethods().additional({
      solana: (_address) =>
        ({
          name: 'solana',
          intent: 'charge',
          schema: {
            credential: { payload: { parse: (x: unknown) => x } },
            request: { parse: (x: unknown) => x },
          },
          broadcast,
        }) as AnyServer,
    })
    const method = findMethod(methods, 'solana', 'charge')
    const error = new Error('Tax API unavailable')
    const request = await method.request!({
      request: {
        amount: '10000',
        paymentIntentOptions: async () => {
          throw error
        },
      },
    })

    await expect(
      method.broadcast!({
        credential: { challenge: { id: 'challenge_123' }, payload: {} },
        request,
      } as never),
    ).rejects.toBe(error)
    expect(broadcast).not.toHaveBeenCalled()
  })

  test('resolves PaymentIntent options before a legacy verify hook', async () => {
    const client = createMockStripeClient()
    const calls: string[] = []
    const verify = vi.fn(async () => {
      calls.push('verify')
      return {
        method: 'solana',
        reference: '0xsolhash',
        status: 'success' as const,
        timestamp: new Date().toISOString(),
      }
    })
    const paymentIntentOptions = vi.fn(({ request }) => {
      calls.push('resolve')
      expect(request.amount).toBe('500000')
      return { metadata: { order: 'order_123' } }
    })
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr', solana: 'SOLaddr' },
    })
    const methods = mp.defaultMethods().additional({
      solana: (_address) =>
        ({
          name: 'solana',
          intent: 'charge',
          schema: {
            credential: { payload: { parse: (x: unknown) => x } },
            request: { parse: (x: unknown) => x },
          },
          verify,
        }) as AnyServer,
    })
    const method = findMethod(methods, 'solana', 'charge')
    const request = await method.request!({ request: { amount: '10000', paymentIntentOptions } })

    await method.verify({
      credential: {
        challenge: { id: 'challenge_123', request: { amount: '500000' } },
        payload: {},
      },
      request,
    } as never)

    expect(calls).toEqual(['resolve', 'verify'])
    expect(request.paymentIntentOptions).toEqual({ metadata: { order: 'order_123' } })
  })

  test('keeps PaymentIntent options out of custom rail lifecycle hooks', async () => {
    const client = createMockStripeClient()
    const parseStrictRequest = (request: Record<string, unknown>) => {
      if ('paymentIntentOptions' in request) throw new Error('unknown PaymentIntent options')
      return request
    }
    const validate = vi.fn(async ({ request }: { request: Record<string, unknown> }) => {
      parseStrictRequest(request)
      return {} as never
    })
    const broadcast = vi.fn(async ({ request }: { request: Record<string, unknown> }) => {
      parseStrictRequest(request)
      return {
        method: 'solana',
        reference: '0xsolhash',
        status: 'success' as const,
        timestamp: new Date().toISOString(),
      }
    })
    const verify = vi.fn(async ({ request }: { request: Record<string, unknown> }) => {
      parseStrictRequest(request)
      return {
        method: 'solana',
        reference: '0xsolhash',
        status: 'success' as const,
        timestamp: new Date().toISOString(),
      }
    })
    const respond = vi.fn(({ request }: { request: Record<string, unknown> }) => {
      parseStrictRequest(request)
    })
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr', solana: 'SOLaddr' },
    })
    const methods = mp.defaultMethods().additional({
      solana: (_address) =>
        ({
          name: 'solana',
          intent: 'charge',
          schema: {
            credential: { payload: { parse: (x: unknown) => x } },
            request: { parse: (x: unknown) => x },
          },
          broadcast,
          respond,
          validate,
          verify,
        }) as AnyServer,
    })
    const method = findMethod(methods, 'solana', 'charge')
    const request = await method.request!({
      request: {
        amount: '10000',
        paymentIntentOptions: { metadata: { request_id: 'req_123' } },
      },
    })

    expect(request).toHaveProperty('paymentIntentOptions')
    const credential = { challenge: { request: { amount: '10000' } }, payload: {} }
    const context = { credential, request } as never
    await method.validate!(context)
    const receipt = await method.broadcast!(context)
    await method.verify(context)
    await method.respond!({ credential, receipt, request } as never)
    expect(validate).toHaveBeenCalledOnce()
    expect(broadcast).toHaveBeenCalledOnce()
    expect(verify).toHaveBeenCalledOnce()
    expect(respond).toHaveBeenCalledOnce()
  })

  test('composes user hook with PI recorder for custom rails', async () => {
    const client = createMockStripeClient()
    const userHookCalls: unknown[] = []

    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr', solana: 'SOLaddr' },
    })

    const methods = mp.defaultMethods().additional({
      solana: (_address) => ({
        name: 'solana',
        intent: 'charge',
        schema: {
          request: { parse: (x: unknown) => x },
          response: { parse: (x: unknown) => x },
        } as AnyServer['schema'],
        onPaymentSuccess: (params: unknown) => {
          userHookCalls.push(params)
        },
      }),
    })

    const solanaMethod = findMethod(methods, 'solana', 'charge')

    const params = { receipt: { reference: '0xsolhash' }, request: { amount: '10000' } }
    const result = solanaMethod.onPaymentSuccess!(params)
    expect(result).toBeInstanceOf(Promise)
    await result

    expect(userHookCalls).toHaveLength(1)
    expect(userHookCalls[0]).toBe(params)
    expect(client.paymentIntents.create).toHaveBeenCalledOnce()
  })

  test('uses recorder alone when custom rail has no user hook', async () => {
    const client = createMockStripeClient()

    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr', solana: 'SOLaddr' },
    })

    const methods = mp.defaultMethods().additional({
      solana: (_address) => ({
        name: 'solana',
        intent: 'charge',
        schema: {
          request: { parse: (x: unknown) => x },
          response: { parse: (x: unknown) => x },
        } as AnyServer['schema'],
      }),
    })

    const solanaMethod = findMethod(methods, 'solana', 'charge')

    await solanaMethod.onPaymentSuccess!({
      receipt: { reference: '0xsolhash' },
      request: { amount: '10000' },
    })

    expect(client.paymentIntents.create).toHaveBeenCalledOnce()
  })
})

describe('stripe.create() deposit address cache isolation', () => {
  test('different clients do not share cached addresses', async () => {
    const client1 = createMockStripeClient()
    const client2: StripeClient = {
      paymentIntents: { create: vi.fn(async () => ({ id: 'pi_2', status: 'succeeded' })) },
      rawRequest: vi.fn(async () => ({ data: [{ address: '0xdifferent' }] })),
    }

    const mp1 = createStripe({ client: client1, networkId: 'profile1', livemode: false })
    const mp2 = createStripe({ client: client2, networkId: 'profile2', livemode: true })

    const addr1 = await mp1.findOrCreateDepositAddress('tempo')
    const addr2 = await mp2.findOrCreateDepositAddress('tempo')

    expect(addr1).toBe('0xabc')
    expect(addr2).toBe('0xdifferent')
    expect(client1.rawRequest).toHaveBeenCalledOnce()
    expect(client2.rawRequest).toHaveBeenCalledOnce()
  })

  test('same client reuses cached address', async () => {
    const client = createMockStripeClient()
    const mp = createStripe({ client, networkId: 'profile', livemode: false })

    const addr1 = await mp.findOrCreateDepositAddress('tempo')
    const addr2 = await mp.findOrCreateDepositAddress('tempo')

    expect(addr1).toBe(addr2)
    expect(client.rawRequest).toHaveBeenCalledOnce()
  })
})

describe('stripe methods composed with non-stripe methods', () => {
  function makeIndependentMethod(): AnyServer {
    return {
      name: 'solana',
      intent: 'charge',
      schema: {
        request: { parse: (x: unknown) => x },
        response: { parse: (x: unknown) => x },
      } as AnyServer['schema'],
      onPaymentSuccess: vi.fn(),
    } as unknown as AnyServer
  }

  test('independent methods are not modified by stripe factory', () => {
    const client = createMockStripeClient()
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr' },
    })
    const stripeMethods = mp.defaultMethods()
    const independent = makeIndependentMethod()
    const originalHook = independent.onPaymentSuccess

    const allMethods = [...stripeMethods, independent]
    const solana = allMethods.find((m) => m.name === 'solana')!

    expect(solana.onPaymentSuccess).toBe(originalHook)
    expect(solana.canOffer).toBeUndefined()
  })

  test('stripe PI recording does not fire for independent methods', async () => {
    const client = createMockStripeClient()
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr' },
    })
    const stripeMethods = mp.defaultMethods()
    const independent = makeIndependentMethod()

    // Stripe tempo's hook records a PI
    const tempoMethod = findMethod(stripeMethods, 'tempo', 'charge')
    await tempoMethod.onPaymentSuccess!({
      receipt: { reference: '0xtx1' },
      request: { amount: '500000' },
    })
    expect(client.paymentIntents.create).toHaveBeenCalledOnce()

    // Independent method's hook does NOT touch stripe
    independent.onPaymentSuccess!({
      receipt: { reference: '0xtx2' },
      request: { amount: '500000' },
    })
    expect(client.paymentIntents.create).toHaveBeenCalledOnce()
    expect(independent.onPaymentSuccess).toHaveBeenCalledOnce()
  })
})

describe('stripe.create() canOffer composition with user hook', () => {
  test('user canOffer is checked after minimum amount passes', () => {
    const client = createMockStripeClient()
    const userCanOffer = vi.fn(() => false)

    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr', solana: 'SOLaddr' },
    })
    const methods = mp.defaultMethods().additional({
      solana: (_address) => ({
        name: 'solana',
        intent: 'charge',
        schema: {
          request: { parse: (x: unknown) => x },
          response: { parse: (x: unknown) => x },
        } as AnyServer['schema'],
        canOffer: userCanOffer,
      }),
    })
    const solanaMethod = findMethod(methods, 'solana', 'charge')

    // Amount passes minimum but user rejects
    expect(
      solanaMethod.canOffer!({ input: new Request('http://x'), request: { amount: '50000' } }),
    ).toBe(false)
    expect(userCanOffer).toHaveBeenCalledOnce()
  })

  test('user canOffer is not called when amount is below minimum', () => {
    const client = createMockStripeClient()
    const userCanOffer = vi.fn(() => true)

    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: '0xtempoaddr', solana: 'SOLaddr' },
    })
    const methods = mp.defaultMethods().additional({
      solana: (_address) => ({
        name: 'solana',
        intent: 'charge',
        schema: {
          request: { parse: (x: unknown) => x },
          response: { parse: (x: unknown) => x },
        } as AnyServer['schema'],
        canOffer: userCanOffer,
      }),
    })
    const solanaMethod = findMethod(methods, 'solana', 'charge')

    // Amount below minimum - short-circuits, user hook never called
    expect(
      solanaMethod.canOffer!({ input: new Request('http://x'), request: { amount: '5000' } }),
    ).toBe(false)
    expect(userCanOffer).not.toHaveBeenCalled()
  })
})

describe('stripe.create() graceful degradation', () => {
  test('partial resolver failure returns successful methods and warns', async () => {
    const client = createMockStripeClient()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: async (network) => {
        if (network === 'tempo') throw new Error('API unavailable')
        return '0x1234567890abcdef1234567890abcdef12345678'
      },
    })

    const methods = await mp.defaultMethods().additional({
      base: {
        x402: { facilitator: { verify: async () => ({}), settle: async () => ({}) } } as any,
      },
    })

    expect(methods.find((m) => m.name === 'tempo')).toBeUndefined()
    expect(findMethod(methods, 'evm', 'charge')).toBeDefined()
    expect(findMethod(methods, 'stripe', 'charge')).toBeDefined()
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('tempo method excluded'))

    warnSpy.mockRestore()
  })

  test('no depositAddresses returns sync SPT-only with .additional()', () => {
    const client = createMockStripeClient()
    const mp = createStripe({ client, networkId: 'test-profile', livemode: false })

    const methods = mp.defaultMethods()
    expect(methods.additional).toBeTypeOf('function')

    const withAdditional = methods.additional({})
    expect(findMethod(withAdditional, 'stripe', 'charge')).toBeDefined()
  })
})

describe('Stripe session settlement recording', () => {
  const recipient = '0x1111111111111111111111111111111111111111' as stripe.DepositAddress<'tempo'>
  const event = {
    txHash: `0x${'ab'.repeat(32)}` as const,
    channelId: `0x${'cd'.repeat(32)}` as const,
    trigger: 'scheduled' as const,
    amount: 50_000n,
    delta: 10_000n,
  }

  test('records automatically through tempo.session()', async () => {
    const client = createMockStripeClient()
    const store = Store.memory()
    const mp = createStripe({ client, networkId: 'test-profile', livemode: true, store })
    const session = vi.spyOn(TempoSession, 'session')
    try {
      mp.tempo.session({ recipient })
      expect(session.mock.calls.at(-1)![0]!.store).toBe(store)
      await session.mock.calls.at(-1)![0]!.onSessionSettlement!(event)
      expect(client.paymentIntents.create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          amount: 1,
          metadata: expect.objectContaining({ mpp_intent: 'session' }),
          payment_method_options: {
            crypto: {
              mode: 'transaction_verification',
              transaction_verification_options: {
                network: 'tempo',
                transaction_hash: event.txHash,
              },
            },
          },
        }),
        expect.objectContaining({ idempotencyKey: event.txHash }),
      )
    } finally {
      session.mockRestore()
    }
  })

  test('rejects a conflicting per-session store', () => {
    const store = Store.memory()
    const mp = createStripe({
      client: createMockStripeClient(),
      networkId: 'test-profile',
      livemode: false,
      store,
    })

    expect(() =>
      mp.tempo.session({
        recipient: '0x1111111111111111111111111111111111111111',
        store: Store.memory(),
      } as never),
    ).toThrow(/factory-level shared atomic `store`/)
  })

  test('rejects a conflicting per-charge store', () => {
    const store = Store.memory()
    const mp = createStripe({
      client: createMockStripeClient(),
      networkId: 'test-profile',
      livemode: false,
      store,
    })

    expect(() =>
      mp.tempo.charge({
        recipient: '0x1111111111111111111111111111111111111111',
        store: Store.memory(),
      } as never),
    ).toThrow(/factory-level shared atomic `store`/)
  })

  test('rejects a per-charge store namespace', () => {
    const mp = createStripe({
      client: createMockStripeClient(),
      networkId: 'test-profile',
      livemode: false,
      store: Store.memory(),
    })

    expect(() =>
      mp.tempo.charge({
        recipient: '0x1111111111111111111111111111111111111111',
        storeKeyPrefix: 'isolated:',
      } as never),
    ).toThrow(/cannot override the shared store namespace/)
  })

  test('records automatically through defaultMethods().additional()', async () => {
    const client = createMockStripeClient()
    const mp = createStripe({
      client,
      networkId: 'test-profile',
      livemode: true,
      depositAddresses: { tempo: recipient },
    })
    const session = vi.spyOn(TempoSession, 'session')
    try {
      mp.defaultMethods().additional({ tempo: { session: {} } })
      await session.mock.calls.at(-1)![0]!.onSessionSettlement!(event)
      expect(client.paymentIntents.create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          amount: 1,
          metadata: expect.objectContaining({ mpp_intent: 'session' }),
          payment_method_options: {
            crypto: {
              mode: 'transaction_verification',
              transaction_verification_options: {
                network: 'tempo',
                transaction_hash: event.txHash,
              },
            },
          },
        }),
        expect.objectContaining({ idempotencyKey: event.txHash }),
      )
    } finally {
      session.mockRestore()
    }
  })
})

describe('stripe.create() minimum amount', () => {
  // canOffer only runs in compose(), so a route with one method needs its own check.
  const depositAddress = '0x1111111111111111111111111111111111111111'

  function createBase() {
    const mp = createStripe({
      client: createMockStripeClient(),
      networkId: 'test-profile',
      livemode: false,
    })
    return mp.base.charge({
      recipient: depositAddress as stripe.DepositAddress<'base'>,
      x402: {
        facilitator: {
          verify: async () => ({ isValid: true }),
          settle: async () => ({}),
        } as any,
      },
    })
  }

  function createRoute(amount: string) {
    const mppx = Mppx.create({
      methods: [createBase()],
      secretKey: 'test-secret-key-test-secret-key-32',
    })
    return { byIntent: mppx.charge({ amount }), byMethod: mppx.evm.charge({ amount }) }
  }

  test('refuses an amount under 1 cent on a route with one method', async () => {
    const { byIntent, byMethod } = createRoute('0.001')
    await expect(byIntent(new Request('https://example.com/paid'))).rejects.toThrow(
      "Stripe can't record a crypto charge under 0.01",
    )
    await expect(byMethod(new Request('https://example.com/paid'))).rejects.toThrow(
      Errors.OfferUnavailableError,
    )
  })

  test('still offers 1 cent', async () => {
    const { byIntent, byMethod } = createRoute('0.01')
    expect((await byIntent(new Request('https://example.com/paid'))).status).toBe(402)
    expect((await byMethod(new Request('https://example.com/paid'))).status).toBe(402)
  })

  test('still offers a zero-amount proof', async () => {
    const { byMethod } = createRoute('0')
    expect((await byMethod(new Request('https://example.com/paid'))).status).toBe(402)
  })

  test('a composed route drops only the sub-cent Stripe offer', async () => {
    const base = createBase()
    const rail = createOtherRail()
    const mppx = Mppx.create({
      methods: [base, rail],
      secretKey: 'test-secret-key-test-secret-key-32',
    })
    const handle = mppx.compose([base, { amount: '0.001' }], [rail, { amount: '1' }])
    const result = await handle(new Request('https://example.com/paid'))
    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    const challenges = Challenge.fromResponseList(result.challenge)
    expect(challenges.map((challenge) => challenge.method)).toEqual(['solana'])
  })

  test('a composed route drops only a Stripe offer whose quote is under 1 cent', async () => {
    const base = createBase()
    // A request hook that quotes under 0.01 after canOffer approved the configured amount.
    const quoted = {
      ...base,
      request: (context: any) =>
        base.request!({ ...context, request: { ...context.request, amount: '0.005' } }),
    } as typeof base
    const rail = createOtherRail()
    const mppx = Mppx.create({
      methods: [quoted, rail],
      secretKey: 'test-secret-key-test-secret-key-32',
    })
    const handle = mppx.compose([quoted, { amount: '1' }], [rail, { amount: '1' }])
    const result = await handle(new Request('https://example.com/paid'))
    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    const challenges = Challenge.fromResponseList(result.challenge)
    expect(challenges.map((challenge) => challenge.method)).toEqual(['solana'])

    // With no other offer left, the route fails as a route with one method does.
    const alone = mppx.compose([quoted, { amount: '1' }])
    await expect(alone(new Request('https://example.com/paid'))).rejects.toThrow(
      Errors.OfferUnavailableError,
    )
  })

  function createOtherRail() {
    return Method.toServer(
      Method.from({
        name: 'solana',
        intent: 'charge',
        schema: {
          credential: { payload: z.object({ token: z.string() }) },
          request: z.object({ amount: z.string() }),
        },
      }),
      {
        async verify() {
          return {
            method: 'solana',
            reference: 'ref',
            status: 'success',
            timestamp: new Date().toISOString(),
          }
        },
      },
    )
  }
})

describe('stripe.create() default Tempo offers in Mppx', () => {
  const recipient = '0x1111111111111111111111111111111111111111'
  const config = { realm: 'example.test', secretKey: 'test-secret-key-test-secret-key-32' }
  const createDefaults = () =>
    createStripe({
      client: createMockStripeClient(),
      networkId: 'test-profile',
      livemode: false,
      depositAddresses: { tempo: recipient },
    })

  test('keeps session helpers on the session shorthand', () => {
    const methods = createDefaults()
      .defaultMethods()
      .additional({ tempo: { session: {} } })
    const mppx = Mppx.create({ ...config, methods }) as any

    expect(mppx.session.serveWebSocket).toBeTypeOf('function')
    expect(mppx.session.settleScheduled).toBeTypeOf('function')
    expect(mppx.tempo.session.serveWebSocket).toBeTypeOf('function')
    expect(mppx.tempo.session.settleScheduled).toBeTypeOf('function')
  })

  test.each(['validateCredential', 'broadcastCredential'] as const)(
    '%s selects the offer for a pinned fallback currency',
    async (operation) => {
      const receipt = {
        method: 'tempo',
        status: 'success',
        reference: '0x01',
        timestamp: '2026-12-01T00:00:00Z',
      } as const
      const calls: string[] = []
      const methods = createDefaults()
        .defaultMethods()
        .map((method) => {
          if (method.name !== 'tempo') return method
          const currency = method.defaults!.currency as string
          return {
            ...method,
            validate: vi.fn(async () => {
              calls.push(currency)
              return {}
            }),
            broadcast: vi.fn(async () => receipt),
          } as AnyServer
        })
      const mppx = Mppx.create({ ...config, methods }) as any
      const offered = await mppx['tempo/charge']({ amount: '1' })(
        new Request('https://example.test'),
      )
      expect(offered.status).toBe(402)
      const challenge = Challenge.fromResponseList(offered.challenge).find(
        (c) => c.request.currency === tokens.pathUsd,
      )!
      const credential = Credential.from({
        challenge,
        payload: { type: 'hash', hash: `0x${'1'.repeat(64)}` },
      })

      await mppx[operation](credential, { request: { amount: '1', currency: tokens.pathUsd } })
      expect(calls).toEqual([tokens.pathUsd])
    },
  )
})
