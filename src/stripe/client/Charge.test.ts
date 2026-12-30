import { Challenge, Credential } from 'mppx'
import { Mppx, stripe } from 'mppx/client'
import { Mppx as Mppx_server, stripe as stripe_server } from 'mppx/server'
import { describe, expect, test, vi } from 'vp/test'

import * as Store from '../../Store.js'
import type { StripeJs } from '../internal/types.js'
import { charge as clientCharge_ } from './Charge.js'

const realm = 'api.example.com'
const secretKey = 'test-secret-key-test-secret-key-32'

const dummyClientCharge = clientCharge_({
  createToken: async () => 'spt_test',
  paymentMethod: 'pm_test',
})

async function createChallenge(request: { externalId?: string } = {}) {
  const server = Mppx_server.create({
    methods: [
      stripe_server.spt({
        store: Store.memory(),
        networkId: 'internal',
        paymentMethodTypes: ['card'],
        secretKey: 'sk_test',
      }),
    ],
    realm,
    secretKey,
  })

  const handle = server.charge({ amount: '100', currency: 'usd', decimals: 2, ...request })
  const result = await handle(new Request('https://example.com'))
  if (result.status !== 402) throw new Error('Expected 402')
  return Challenge.fromResponse(result.challenge, { methods: [dummyClientCharge] })
}

function createMockStripeJs(): StripeJs {
  return {
    createPaymentMethod: vi.fn(async () => ({
      error: null,
      paymentMethod: { id: 'pm_mock_123' },
    })),
    elements: vi.fn(() => ({})),
  }
}

describe('stripe.charge client param', () => {
  test('default: forwards client to createToken callback', async () => {
    const mockClient = createMockStripeJs()
    let receivedClient: StripeJs | undefined

    const charge = stripe.charge({
      client: mockClient,
      createToken: async (params) => {
        receivedClient = params.client
        return 'spt_test_123'
      },
      paymentMethod: 'pm_card_visa',
    })

    const challenge = await createChallenge()
    await charge.createCredential({ challenge, context: {} })

    expect(receivedClient).toBe(mockClient)
  })

  test('behavior: client is undefined when not provided', async () => {
    let receivedClient: StripeJs | undefined = createMockStripeJs()

    const charge = stripe.charge({
      createToken: async (params) => {
        receivedClient = params.client
        return 'spt_test_123'
      },
      paymentMethod: 'pm_card_visa',
    })

    const challenge = await createChallenge()
    await charge.createCredential({ challenge, context: {} })

    expect(receivedClient).toBeUndefined()
  })

  test('behavior: createToken receives all expected params', async () => {
    const mockClient = createMockStripeJs()
    let receivedParams: Record<string, unknown> | undefined

    const charge = stripe.charge({
      client: mockClient,
      createToken: async (params) => {
        receivedParams = params as unknown as Record<string, unknown>
        return 'spt_test_123'
      },
      paymentMethod: 'pm_card_visa',
    })

    const challenge = await createChallenge()
    await charge.createCredential({ challenge, context: {} })

    expect(receivedParams).toBeDefined()
    expect(receivedParams!.amount).toBe('10000')
    expect(receivedParams!.currency).toBe('usd')
    expect(receivedParams!.networkId).toBe('internal')
    expect(receivedParams!.paymentMethod).toBe('pm_card_visa')
    expect(receivedParams!.client).toBe(mockClient)
    expect(receivedParams!.challenge).toBeDefined()
    expect(typeof receivedParams!.expiresAt).toBe('number')
  })

  test('behavior: produces valid credential string', async () => {
    const charge = stripe.charge({
      createToken: async () => 'spt_test_123',
      paymentMethod: 'pm_card_visa',
    })

    const challenge = await createChallenge()
    const credential = await charge.createCredential({ challenge, context: {} })

    expect(credential).toMatch(/^Payment /)

    const parsed = Credential.deserialize(credential)
    expect(parsed.payload).toMatchObject({ spt: 'spt_test_123' })
  })

  test('behavior: echoes request-bound externalId in credential payload', async () => {
    const charge = stripe.charge({
      createToken: async () => 'spt_test_123',
      paymentMethod: 'pm_card_visa',
    })

    const challenge = await createChallenge({ externalId: 'order_456' })
    const credential = await charge.createCredential({ challenge, context: {} })
    const parsed = Credential.deserialize(credential)
    expect(parsed.payload).toMatchObject({
      externalId: 'order_456',
      spt: 'spt_test_123',
    })
  })

  test('behavior: request-bound externalId overrides local externalId', async () => {
    const charge = stripe.charge({
      createToken: async () => 'spt_test_123',
      externalId: 'client_order_999',
      paymentMethod: 'pm_card_visa',
    })

    const challenge = await createChallenge({ externalId: 'server_order_456' })
    const credential = await charge.createCredential({ challenge, context: {} })
    const parsed = Credential.deserialize(credential)
    expect(parsed.payload).toMatchObject({
      externalId: 'server_order_456',
      spt: 'spt_test_123',
    })
  })

  test('behavior: context paymentMethod overrides default', async () => {
    let receivedPaymentMethod: string | undefined

    const charge = stripe.charge({
      createToken: async (params) => {
        receivedPaymentMethod = params.paymentMethod
        return 'spt_test_123'
      },
      paymentMethod: 'pm_default',
    })

    const challenge = await createChallenge()
    await charge.createCredential({
      challenge,
      context: { paymentMethod: 'pm_override' },
    })

    expect(receivedPaymentMethod).toBe('pm_override')
  })

  test('behavior: Mppx.create with client forwards through createCredential', async () => {
    const mockClient = createMockStripeJs()
    let receivedClient: StripeJs | undefined

    const mppx = Mppx.create({
      methods: [
        stripe.charge({
          client: mockClient,
          createToken: async (params) => {
            receivedClient = params.client
            return 'spt_test_123'
          },
          paymentMethod: 'pm_card_visa',
        }),
      ],
      polyfill: false,
    })

    const challenge = await createChallenge()
    const response = new Response(null, {
      status: 402,
      headers: {
        'WWW-Authenticate': Challenge.serialize(challenge),
      },
    })

    await mppx.createCredential(response)

    expect(receivedClient).toBe(mockClient)
  })
})

describe('stripe.charge spt param', () => {
  test('default: pays with a held SPT string', async () => {
    const charge = stripe.charge({ spt: 'spt_held_123' })

    const challenge = await createChallenge({ externalId: 'order_456' })
    const credential = await charge.createCredential({ challenge, context: {} })

    expect(Credential.deserialize(credential).payload).toEqual({
      externalId: 'order_456',
      spt: 'spt_held_123',
    })
  })

  test('behavior: spt callback receives the challenge terms', async () => {
    let received: Record<string, unknown> | undefined
    const charge = stripe.charge({
      spt: async (terms) => {
        received = terms as unknown as Record<string, unknown>
        return 'spt_held_123'
      },
    })

    const challenge = await createChallenge()
    const credential = await charge.createCredential({ challenge, context: {} })

    expect(Credential.deserialize(credential).payload).toEqual({ spt: 'spt_held_123' })
    expect(received!.amount).toBe('10000')
    expect(received!.currency).toBe('usd')
    expect(received!.networkId).toBe('internal')
    expect(received!.challenge).toBe(challenge)
    expect(typeof received!.expiresAt).toBe('number')
    expect(received).not.toHaveProperty('paymentMethod')
  })

  test('behavior: needs no paymentMethod', async () => {
    const mppx = Mppx.create({
      methods: [stripe.charge({ spt: () => 'spt_held_123' })],
      polyfill: false,
    })

    const challenge = await createChallenge()
    const credential = await mppx.createCredential(
      new Response(null, {
        status: 402,
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
      }),
    )

    expect(Credential.deserialize(credential).payload).toEqual({ spt: 'spt_held_123' })
  })

  test('error: rejects an empty SPT', async () => {
    const charge = stripe.charge({ spt: async () => '' })
    const challenge = await createChallenge()
    await expect(charge.createCredential({ challenge, context: {} })).rejects.toThrow(
      'An SPT is required to pay',
    )
  })

  test('error: requires createToken or spt', () => {
    expect(() => stripe.charge({} as never)).toThrow('requires either `createToken` or `spt`')
  })
})

describe('stripe.charge livemode', () => {
  function challengeFor(livemode: boolean | undefined) {
    return Challenge.from({
      id: 'ch_livemode',
      intent: 'charge',
      method: 'stripe',
      realm,
      request: {
        amount: '100',
        currency: 'usd',
        methodDetails: {
          networkId: 'profile_123',
          paymentMethodTypes: ['card'],
          ...(livemode !== undefined && { livemode }),
        },
      },
    }) as never
  }

  test('server: puts livemode in the challenge', async () => {
    const server = Mppx_server.create({
      methods: [
        stripe_server.spt({
          store: Store.memory(),
          livemode: false,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
          secretKey: 'sk_test',
        }),
      ],
      realm,
      secretKey,
    })
    const result = await server.charge({ amount: '1', currency: 'usd', decimals: 2 })(
      new Request('https://example.com'),
    )
    if (result.status !== 402) throw new Error('Expected 402')
    const challenge = Challenge.fromResponse(result.challenge, { methods: [dummyClientCharge] })
    expect(challenge.request.methodDetails).toMatchObject({ livemode: false })
  })

  test('behavior: gives the challenge livemode to spt', async () => {
    const spt = vi.fn(() => 'spt_test_123')
    await stripe.charge({ spt }).createCredential({ challenge: challengeFor(false), context: {} })
    expect(spt).toHaveBeenCalledWith(expect.objectContaining({ livemode: false }))
  })

  test('behavior: pays a challenge in the same mode or without one', async () => {
    const charge = stripe.charge({ livemode: false, spt: 'spt_test_123' })
    await expect(
      charge.createCredential({ challenge: challengeFor(false), context: {} }),
    ).resolves.toMatch(/^Payment /)
    await expect(
      charge.createCredential({ challenge: challengeFor(undefined), context: {} }),
    ).resolves.toMatch(/^Payment /)
  })

  test('error: refuses a challenge for the other mode before creating an SPT', async () => {
    const spt = vi.fn(() => 'spt_123')
    await expect(
      stripe
        .charge({ livemode: true, spt })
        .createCredential({ challenge: challengeFor(false), context: {} }),
    ).rejects.toThrow('This client pays in live mode, but the challenge is for test mode.')
    expect(spt).not.toHaveBeenCalled()
  })
})
