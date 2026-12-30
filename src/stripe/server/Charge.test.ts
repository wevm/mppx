import { Challenge, Credential, Errors, Receipt, Store } from 'mppx'
import { Mppx as Mppx_client, stripe as stripe_client } from 'mppx/client'
import { Mppx, stripe } from 'mppx/server'
import { afterEach, describe, expect, test, vi } from 'vp/test'
import * as Http from '~test/Http.js'

import { sdkIdentifier } from '../../internal/version.js'
import type { StripeClient } from '../internal/types.js'
import type { charge as StripeCharge } from './Charge.js'

const realm = 'api.example.com'
const secretKey = 'test-secret-key-test-secret-key-32'

let httpServer: Awaited<ReturnType<typeof Http.createServer>> | undefined

afterEach(() => {
  httpServer?.close()
  httpServer = undefined
  vi.restoreAllMocks()
})

/** A card decline as the Stripe SDK throws it (`StripeCardError`). */
function stripeCardError() {
  return Object.assign(new Error('Your card was declined.'), {
    code: 'card_declined',
    decline_code: 'stolen_card',
    rawType: 'card_error',
    requestId: 'req_decline',
    statusCode: 402,
    type: 'StripeCardError',
  })
}

function createMockStripeClient(
  overrides?: Partial<{ status: string; id: string; throws: boolean }>,
): { client: StripeClient; create: ReturnType<typeof vi.fn> } {
  const { status = 'succeeded', id = 'pi_mock_123', throws = false } = overrides ?? {}
  let callCount = 0
  const create = vi.fn(async () => {
    if (throws) throw stripeCardError()
    callCount++
    return {
      id,
      status,
      ...(callCount > 1 ? { lastResponse: { headers: { 'idempotent-replayed': 'true' } } } : {}),
    }
  })
  return {
    client: { paymentIntents: { create } },
    create,
  }
}

describe('stripe.charge offer availability', () => {
  test.each([
    { atMinimum: '0.50', belowMinimum: '0.49', currency: 'usd', decimals: 2, normalized: '50' },
    { atMinimum: '0.30', belowMinimum: '0.29', currency: 'gbp', decimals: 2, normalized: '30' },
    { atMinimum: '50', belowMinimum: '49', currency: 'jpy', decimals: 0, normalized: '50' },
    { atMinimum: '10', belowMinimum: '9.99', currency: 'mxn', decimals: 2, normalized: '1000' },
  ])(
    'filters $currency offers below the Stripe currency minimum',
    async ({ atMinimum, belowMinimum, currency, decimals, normalized }) => {
      const { client } = createMockStripeClient()
      const stripeCharge = stripe.spt({
        store: Store.memory(),
        client,
        networkId: 'internal',
        paymentMethodTypes: ['card'],
      })
      const server = Mppx.create({ methods: [stripeCharge], realm, secretKey })

      const result = await server.compose(
        [stripeCharge, { amount: belowMinimum, currency, decimals }],
        [stripeCharge, { amount: atMinimum, currency, decimals }],
      )(new Request('https://example.com/resource'))

      expect(result.status).toBe(402)
      if (result.status !== 402) throw new Error()
      const challenges = Challenge.fromResponseList(result.challenge)
      expect(challenges).toHaveLength(1)
      expect(challenges[0]?.request).toMatchObject({ amount: normalized, currency })
    },
  )

  test('composes constructor canOffer after the Stripe currency minimum', async () => {
    const { client } = createMockStripeClient()
    const offeredAmounts: string[] = []
    const stripeCharge = stripe.spt({
      store: Store.memory(),
      client,
      canOffer({ request }) {
        offeredAmounts.push(request.amount)
        return BigInt(request.amount) >= 100n
      },
      networkId: 'internal',
      paymentMethodTypes: ['card'],
    })
    const server = Mppx.create({ methods: [stripeCharge], realm, secretKey })

    const result = await server.compose(
      [stripeCharge, { amount: '0.49', currency: 'usd', decimals: 2 }],
      [stripeCharge, { amount: '0.50', currency: 'usd', decimals: 2 }],
      [stripeCharge, { amount: '1', currency: 'usd', decimals: 2 }],
    )(new Request('https://example.com/resource'))

    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    expect(offeredAmounts).toEqual(['50', '100'])
    expect(
      Challenge.fromResponseList(result.challenge).map(({ request }) => request.amount),
    ).toEqual(['100'])
  })

  test('lets constructor canOffer decide availability for an unknown currency', async () => {
    const { client } = createMockStripeClient()
    const canOffer = vi.fn(() => true)
    const stripeCharge = stripe.spt({
      store: Store.memory(),
      client,
      canOffer,
      networkId: 'internal',
      paymentMethodTypes: ['card'],
    })
    const server = Mppx.create({ methods: [stripeCharge], realm, secretKey })

    const result = await server.compose([
      stripeCharge,
      { amount: '0.01', currency: 'unknown', decimals: 2 },
    ])(new Request('https://example.com/resource'))

    expect(result.status).toBe(402)
    expect(canOffer).toHaveBeenCalledOnce()
  })
})

describe('stripe.charge with client', () => {
  test('default: verifies payment via client.paymentIntents.create', async () => {
    const { client, create } = createMockStripeClient()

    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })

    httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx.toNodeListener(
        server.charge({ amount: '1', currency: 'usd', decimals: 2 }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url)
    expect(response.status).toBe(402)

    const challenge = Challenge.fromResponse(response)
    const credential = Credential.from({
      challenge,
      payload: { spt: 'spt_test_token' },
    })

    const paidResponse = await fetch(httpServer.url, {
      headers: { Authorization: Credential.serialize(credential) },
    })
    expect(paidResponse.status).toBe(200)
    expect(create).toHaveBeenCalledOnce()

    const [params, options] = create.mock.calls[0]!
    expect(params).toMatchObject({
      amount: 100,
      confirm: true,
      currency: 'usd',
      metadata: {
        machine_payment: 'true',
        mpp_challenge_id: challenge.id,
        mpp_intent: 'charge',
        mpp_sdk: sdkIdentifier,
      },
      shared_payment_granted_token: 'spt_test_token',
    })
    expect(params.payment_method).toBeUndefined()
    expect(params.automatic_payment_methods).toMatchObject({
      allow_redirects: 'never',
      enabled: true,
    })
    expect(options.idempotencyKey).toBe(`mpp_${challenge.id}_spt_test_token`)
  })

  test('behavior: includes metadata in client call', async () => {
    const { client, create } = createMockStripeClient()

    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          metadata: { plan: 'pro' },
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })

    httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx.toNodeListener(
        server.charge({
          amount: '1',
          currency: 'usd',
          decimals: 2,
          paymentIntentOptions: {
            amount: 999,
            confirm: false,
            customer: 'cus_123',
            currency: 'eur',
            hooks: { inputs: { tax: { calculation: 'taxcalc_123' } } },
            metadata: {
              machine_payment: 'custom',
              mpp_challenge_id: 'custom',
              plan: 'enterprise',
              request_id: 'req_123',
            },
            receipt_email: 'customer@example.com',
          } as any,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url)
    const challenge = Challenge.fromResponse(response)
    expect(challenge.request).not.toHaveProperty('paymentIntentOptions')
    const credential = Credential.from({
      challenge,
      payload: { spt: 'spt_test_token' },
    })

    await fetch(httpServer.url, {
      headers: { Authorization: Credential.serialize(credential) },
    })

    const [params] = create.mock.calls[0]!
    expect(params.amount).toBe(100)
    expect(params.confirm).toBe(true)
    expect(params.customer).toBe('cus_123')
    expect(params.currency).toBe('usd')
    expect(params.hooks).toEqual({ inputs: { tax: { calculation: 'taxcalc_123' } } })
    expect(params.metadata).toMatchObject({
      machine_payment: 'custom',
      mpp_challenge_id: 'custom',
      plan: 'enterprise',
      request_id: 'req_123',
    })
    expect(params.metadata).not.toHaveProperty('mpp_is_mpp')
    expect(params.metadata).not.toHaveProperty('mpp_version')
    expect(params.receipt_email).toBe('customer@example.com')
  })

  test('behavior: resolves PaymentIntent options after challenge validation', async () => {
    const { client, create } = createMockStripeClient()
    const calls: string[] = []
    const connect = vi.fn(() => {
      calls.push('connect')
      return { stripeAccount: 'acct_123' }
    })
    const paymentIntentOptions = vi.fn(
      async ({
        challenge,
        credential,
        envelope,
        request,
      }: StripeCharge.ResolvePaymentIntentOptionsContext) => {
        calls.push('resolve')
        expect(credential.challenge).toEqual(challenge)
        expect(envelope?.credential).toEqual(credential)
        expect(request.amount).toBe('100')
        return {
          hooks: { inputs: { tax: { calculation: `taxcalc_${challenge.id}` } } },
          metadata: { order: 'order_123' },
        }
      },
    )
    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          connect,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })
    const handle = server.charge({
      amount: '1',
      currency: 'usd',
      decimals: 2,
      paymentIntentOptions,
    })

    const firstResult = await handle(new Request('https://example.com'))
    expect(firstResult.status).toBe(402)
    expect(paymentIntentOptions).not.toHaveBeenCalled()
    if (firstResult.status !== 402) throw new Error()

    const challenge = Challenge.fromResponse(firstResult.challenge)
    expect(challenge.request).not.toHaveProperty('paymentIntentOptions')
    const forgedCredential = Credential.from({
      challenge: { ...challenge, id: 'forged' },
      payload: { spt: 'spt_test_token' },
    })
    const rejected = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(forgedCredential) },
      }),
    )
    expect(rejected.status).toBe(402)
    expect(paymentIntentOptions).not.toHaveBeenCalled()

    const credential = Credential.from({ challenge, payload: { spt: 'spt_test_token' } })
    const result = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(result.status).toBe(200)
    expect(calls).toEqual(['connect', 'resolve'])
    expect(paymentIntentOptions).toHaveBeenCalledOnce()
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        hooks: { inputs: { tax: { calculation: `taxcalc_${challenge.id}` } } },
        metadata: expect.objectContaining({ order: 'order_123' }),
      }),
      expect.anything(),
    )
  })

  test('error: returns a resolver BadRequestError without creating a PaymentIntent', async () => {
    const { client, create } = createMockStripeClient()
    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })
    const handle = server.charge({
      amount: '1',
      currency: 'usd',
      decimals: 2,
      paymentIntentOptions: async () => {
        throw new Errors.BadRequestError({ reason: 'invalid tax location' })
      },
    })
    const firstResult = await handle(new Request('https://example.com'))
    if (firstResult.status !== 402) throw new Error()
    const challenge = Challenge.fromResponse(firstResult.challenge)
    const credential = Credential.from({ challenge, payload: { spt: 'spt_test_token' } })

    const result = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    expect(result.challenge.status).toBe(400)
    await expect(result.challenge.json()).resolves.toMatchObject({
      detail: 'Bad request: invalid tax location.',
      status: 400,
    })
    expect(create).not.toHaveBeenCalled()
  })

  test('behavior: applies Connect settlement parameters in client call', async () => {
    const { client, create } = createMockStripeClient()

    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          connect({ request }) {
            expect(request.amount).toBe('100')
            return {
              applicationFeeAmount: 12,
              onBehalfOf: 'acct_merchant',
              stripeAccount: 'acct_connected',
              transferData: { amount: 88, destination: 'acct_destination' },
              transferGroup: 'order_123',
            }
          },
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })

    const handle = server.charge({ amount: '1', currency: 'usd', decimals: 2 })
    const firstResult = await handle(new Request('https://example.com'))
    expect(firstResult.status).toBe(402)
    if (firstResult.status !== 402) throw new Error()

    const challenge = Challenge.fromResponse(firstResult.challenge)
    expect(challenge.request).not.toHaveProperty('connect')
    expect(challenge.request.methodDetails).not.toHaveProperty('applicationFeeAmount')
    expect(challenge.request.methodDetails).not.toHaveProperty('stripeAccount')

    const credential = Credential.from({
      challenge,
      payload: { spt: 'spt_test_token' },
    })

    const result = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(result.status).toBe(200)
    const [params, options] = create.mock.calls[0]!
    expect(params).toMatchObject({
      application_fee_amount: 12,
      on_behalf_of: 'acct_merchant',
      transfer_data: { amount: 88, destination: 'acct_destination' },
      transfer_group: 'order_123',
    })
    expect(options).toMatchObject({ stripeAccount: 'acct_connected' })
  })

  test('behavior: applies Connect settlement parameters in secretKey call', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ id: 'pi_fetch_123', status: 'succeeded' }), {
        status: 200,
      }),
    )

    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          connect: {
            applicationFeeAmount: 12,
            onBehalfOf: 'acct_merchant',
            stripeAccount: 'acct_connected',
            transferData: { amount: 88, destination: 'acct_destination' },
            transferGroup: 'order_123',
          },
          networkId: 'internal',
          paymentMethodTypes: ['card'],
          secretKey,
        }),
      ],
      realm,
      secretKey,
    })

    const handle = server.charge({
      amount: '1',
      currency: 'usd',
      decimals: 2,
      paymentIntentOptions: {
        customer: 'cus_123',
        hooks: { inputs: { tax: { calculation: 'taxcalc_123' } } },
        receipt_email: 'customer@example.com',
      },
    })
    const firstResult = await handle(new Request('https://example.com'))
    expect(firstResult.status).toBe(402)
    if (firstResult.status !== 402) throw new Error()

    const credential = Credential.from({
      challenge: Challenge.fromResponse(firstResult.challenge),
      payload: { spt: 'spt_test_token' },
    })
    const result = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(result.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledOnce()
    const [input, init] = fetchMock.mock.calls[0]!
    expect(input).toBe('https://api.stripe.com/v1/payment_intents')
    const headers = new Headers(init?.headers)
    expect(headers.get('Idempotency-Key')).toBe(`mpp_${credential.challenge.id}_spt_test_token`)
    expect(headers.get('Stripe-Account')).toBe('acct_connected')
    const body = init?.body as URLSearchParams
    expect(body.get('application_fee_amount')).toBe('12')
    expect(body.get('on_behalf_of')).toBe('acct_merchant')
    expect(body.get('transfer_data[amount]')).toBe('88')
    expect(body.get('transfer_data[destination]')).toBe('acct_destination')
    expect(body.get('transfer_group')).toBe('order_123')
    expect(body.get('customer')).toBe('cus_123')
    expect(body.get('hooks[inputs][tax][calculation]')).toBe('taxcalc_123')
    expect(body.get('receipt_email')).toBe('customer@example.com')
  })

  test('security: attributes receipt externalId from the server-bound request', async () => {
    const { client } = createMockStripeClient()
    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })

    const handle = server.charge({
      amount: '1',
      currency: 'usd',
      decimals: 2,
      externalId: 'server-order-123',
    })
    const firstResult = await handle(new Request('https://example.com'))
    expect(firstResult.status).toBe(402)
    if (firstResult.status !== 402) throw new Error()

    const credential = Credential.from({
      challenge: Challenge.fromResponse(firstResult.challenge),
      payload: { spt: 'spt_test_token', externalId: 'server-order-123' },
    })
    const result = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(result.status).toBe(200)
    if (result.status !== 200) throw new Error()
    const receipt = Receipt.fromResponse(result.withReceipt(new Response('OK')))
    expect(receipt.externalId).toBe('server-order-123')
  })

  test('security: rejects forged Stripe credential externalId', async () => {
    const { client, create } = createMockStripeClient()
    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })

    const handle = server.charge({
      amount: '1',
      currency: 'usd',
      decimals: 2,
      externalId: 'server-order-123',
    })
    const firstResult = await handle(new Request('https://example.com'))
    expect(firstResult.status).toBe(402)
    if (firstResult.status !== 402) throw new Error()

    const credential = Credential.from({
      challenge: Challenge.fromResponse(firstResult.challenge),
      payload: { spt: 'spt_test_token', externalId: 'attacker-order-999' },
    })
    const result = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(result.status).toBe(402)
    expect(create).not.toHaveBeenCalled()
  })

  test('security: ignores payload-only Stripe credential externalId', async () => {
    const { client } = createMockStripeClient()
    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })

    const handle = server.charge({ amount: '1', currency: 'usd', decimals: 2 })
    const firstResult = await handle(new Request('https://example.com'))
    expect(firstResult.status).toBe(402)
    if (firstResult.status !== 402) throw new Error()

    const credential = Credential.from({
      challenge: Challenge.fromResponse(firstResult.challenge),
      payload: { spt: 'spt_test_token', externalId: 'attacker-order-999' },
    })
    const result = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )

    expect(result.status).toBe(200)
    if (result.status !== 200) throw new Error()
    const receipt = Receipt.fromResponse(result.withReceipt(new Response('OK')))
    expect(receipt.externalId).toBeUndefined()
  })

  test('error: surfaces Connect PaymentIntent creation failures', async () => {
    const { client } = createMockStripeClient({ throws: true })

    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          connect: { stripeAccount: 'acct_connected' },
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })

    httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx.toNodeListener(
        server.charge({ amount: '1', currency: 'usd', decimals: 2 }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url)
    const challenge = Challenge.fromResponse(response)
    const credential = Credential.from({
      challenge,
      payload: { spt: 'spt_test_token' },
    })

    const paidResponse = await fetch(httpServer.url, {
      headers: { Authorization: Credential.serialize(credential) },
    })
    expect(paidResponse.status).toBe(402)
    const body = (await paidResponse.json()) as { code: string; detail: string }
    expect(body.code).toBe('stripe.card_declined')
    expect(body.detail).toBe('Payment verification failed: Stripe declined the payment method.')
  })

  const invalidConnectCases: readonly {
    name: string
    connect: StripeCharge.ConnectSettlement
  }[] = [
    { name: 'empty stripeAccount', connect: { stripeAccount: '' } },
    {
      name: 'non-string stripeAccount',
      connect: { stripeAccount: 123 } as unknown as StripeCharge.ConnectSettlement,
    },
    {
      name: 'non-string onBehalfOf',
      connect: { onBehalfOf: 123 } as unknown as StripeCharge.ConnectSettlement,
    },
    {
      name: 'non-string transfer destination',
      connect: { transferData: { destination: 123 } } as unknown as StripeCharge.ConnectSettlement,
    },
    { name: 'fee exceeds amount', connect: { applicationFeeAmount: 101 } },
    { name: 'negative fee', connect: { applicationFeeAmount: -1 } },
    {
      name: 'empty transfer destination',
      connect: { transferData: { destination: '' } },
    },
    {
      name: 'missing transfer destination',
      connect: { transferData: {} } as StripeCharge.ConnectSettlement,
    },
    {
      name: 'transfer amount exceeds amount',
      connect: { transferData: { amount: 101, destination: 'acct_destination' } },
    },
  ]

  for (const { connect, name } of invalidConnectCases) {
    test(`error: rejects invalid Connect settlement parameters (${name})`, async () => {
      const { client, create } = createMockStripeClient()

      const server = Mppx.create({
        methods: [
          stripe.spt({
            store: Store.memory(),
            client,
            connect,
            networkId: 'internal',
            paymentMethodTypes: ['card'],
          }),
        ],
        realm,
        secretKey,
      })

      const handle = server.charge({ amount: '1', currency: 'usd', decimals: 2 })
      const firstResult = await handle(new Request('https://example.com'))
      expect(firstResult.status).toBe(402)
      if (firstResult.status !== 402) throw new Error()

      const credential = Credential.from({
        challenge: Challenge.fromResponse(firstResult.challenge),
        payload: { spt: 'spt_test_token' },
      })
      const result = await handle(
        new Request('https://example.com', {
          headers: { Authorization: Credential.serialize(credential) },
        }),
      )

      expect(result.status).toBe(402)
      expect(create).not.toHaveBeenCalled()
    })
  }

  test('behavior: rejects when client throws', async () => {
    const { client } = createMockStripeClient({ throws: true })

    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })

    httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx.toNodeListener(
        server.charge({ amount: '1', currency: 'usd', decimals: 2 }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url)
    const challenge = Challenge.fromResponse(response)
    const credential = Credential.from({
      challenge,
      payload: { spt: 'spt_test_token' },
    })

    const paidResponse = await fetch(httpServer.url, {
      headers: { Authorization: Credential.serialize(credential) },
    })
    expect(paidResponse.status).toBe(402)
    const body = (await paidResponse.json()) as { code: string; detail: string }
    expect(body.code).toBe('stripe.card_declined')
    expect(body.detail).toBe('Payment verification failed: Stripe declined the payment method.')
  })

  test('behavior: rejects requires_action status', async () => {
    const { client } = createMockStripeClient({ status: 'requires_action' })

    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })

    httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx.toNodeListener(
        server.charge({ amount: '1', currency: 'usd', decimals: 2 }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url)
    const challenge = Challenge.fromResponse(response)
    const credential = Credential.from({
      challenge,
      payload: { spt: 'spt_test_token' },
    })

    const paidResponse = await fetch(httpServer.url, {
      headers: { Authorization: Credential.serialize(credential) },
    })
    expect(paidResponse.status).toBe(402)
    const body = (await paidResponse.json()) as { detail: string }
    expect(body.detail).toContain('requires action')
  })

  test.each([
    ['client', 409, { code: 'idempotency_key_in_use' }],
    ['client', 400, { type: 'StripeIdempotencyError' }],
    ['client', 400, { type: 'StripeInvalidRequestError', rawType: 'idempotency_error' }],
    ['client', 400, { raw: { type: 'idempotency_error' } }],
    ['client', 400, { code: 'idempotency_key_in_use', raw: { message: 'In use' } }],
    ['fetch', 409, { code: 'idempotency_key_in_use' }],
    ['fetch', 400, { type: 'idempotency_error' }],
    ['fetch', 400, { code: 'idempotency_key_in_use' }],
  ] as const)(
    'returns invalid-challenge for a Stripe idempotency conflict via %s (%i, %j)',
    async (mode, status, error) => {
      const { client, create } = createMockStripeClient()
      const cancel = vi.fn()
      if (mode === 'client') create.mockRejectedValueOnce({ statusCode: status, ...error })
      else if (status === 409) {
        const response = new Response(new ReadableStream({ cancel }), { status })
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)
      } else
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ error }, { status }))
      const server = Mppx.create({
        methods: [
          stripe.spt({
            store: Store.memory(),
            networkId: 'internal',
            paymentMethodTypes: ['card'],
            ...(mode === 'client' ? { client } : { secretKey }),
          }),
        ],
        realm,
        secretKey,
      })
      const handle = server.charge({ amount: '1', currency: 'usd', decimals: 2 })
      const first = await handle(new Request('https://example.com'))
      if (first.status !== 402) throw new Error()
      const credential = Credential.from({
        challenge: Challenge.fromResponse(first.challenge),
        payload: { spt: 'spt_test_token' },
      })
      const result = await handle(
        new Request('https://example.com', {
          headers: { Authorization: Credential.serialize(credential) },
        }),
      )
      if (mode === 'fetch' && status !== 400) expect(cancel).toHaveBeenCalledOnce()
      expect(result.status).toBe(402)
      if (result.status !== 402) throw new Error()
      expect(await result.challenge.json()).toMatchObject({
        detail: expect.stringContaining('already being processed'),
        type: 'https://paymentauth.org/problems/invalid-challenge',
      })
    },
  )

  test.each(['client', 'fetch'] as const)(
    'returns invalid-challenge for a refusal Stripe replays for an earlier request via %s',
    async (mode) => {
      const { client, create } = createMockStripeClient()
      const decline = { code: 'card_declined', message: 'Declined', type: 'card_error' }
      if (mode === 'client')
        create.mockRejectedValueOnce({
          headers: { 'idempotent-replayed': 'true' },
          raw: decline,
          rawType: 'card_error',
          statusCode: 402,
        })
      else
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          Response.json(
            { error: decline },
            { headers: { 'idempotent-replayed': 'true' }, status: 402 },
          ),
        )
      const handle = Mppx.create({
        methods: [
          stripe.spt({
            store: Store.memory(),
            networkId: 'internal',
            paymentMethodTypes: ['card'],
            ...(mode === 'client' ? { client } : { secretKey }),
          }),
        ],
        realm,
        secretKey,
      }).charge({ amount: '1', currency: 'usd', decimals: 2 })
      const first = await handle(new Request('https://example.com'))
      if (first.status !== 402) throw new Error()
      const credential = Credential.from({
        challenge: Challenge.fromResponse(first.challenge),
        payload: { spt: 'spt_test_token' },
      })
      const result = await handle(
        new Request('https://example.com', {
          headers: { Authorization: Credential.serialize(credential) },
        }),
      )
      if (result.status !== 402) throw new Error()
      expect(await result.challenge.json()).toMatchObject({
        detail: expect.stringContaining('already been processed'),
        type: 'https://paymentauth.org/problems/invalid-challenge',
      })
    },
  )

  test('behavior: rejects replayed credential', async () => {
    const { client } = createMockStripeClient()

    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })

    const handle = server.charge({ amount: '1', currency: 'usd', decimals: 2 })

    // First request: get challenge
    const firstResult = await handle(new Request('https://example.com'))
    expect(firstResult.status).toBe(402)
    if (firstResult.status !== 402) throw new Error()

    const challenge = Challenge.fromResponse(firstResult.challenge)
    const credential = Credential.from({
      challenge,
      payload: { spt: 'spt_test_token' },
    })

    // First payment: should succeed
    const result1 = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )
    expect(result1.status).toBe(200)

    // Replay same credential: should be rejected
    const result2 = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )
    expect(result2.status).toBe(402)
    if (result2.status !== 402) throw new Error()
    expect(await result2.challenge.clone().json()).toMatchObject({
      type: 'https://paymentauth.org/problems/invalid-challenge',
    })
  })

  test('behavior: client does not pay a replacement challenge when a settled credential is resubmitted', async () => {
    const { client, create } = createMockStripeClient()
    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })
    const handle = server.charge({ amount: '1', currency: 'usd', decimals: 2 })
    const serverFetch: typeof globalThis.fetch = async (input, init) => {
      const result = await handle(new Request(input, init))
      if (result.status === 402) return result.challenge
      return result.withReceipt(Response.json({ ok: true }))
    }

    // Settle the initial credential once.
    const initial402 = await serverFetch('https://example.com/resource')
    const settledCredential = Credential.serialize(
      Credential.from({
        challenge: Challenge.fromResponse(initial402),
        payload: { spt: 'spt_settled_once' },
      }),
    )
    const firstPaid = await serverFetch('https://example.com/resource', {
      headers: { Authorization: settledCredential },
    })
    expect(firstPaid.status).toBe(200)

    // Resubmitting the settled credential through a payment-aware client must not trigger a second charge.
    const createToken = vi.fn(async () => 'spt_second_charge')
    const clientMppx = Mppx_client.create({
      fetch: serverFetch,
      methods: [stripe_client.charge({ createToken, paymentMethod: 'pm_card_visa' })],
      polyfill: false,
    })
    const replayResponse = await clientMppx.fetch('https://example.com/resource', {
      headers: { Authorization: settledCredential },
    })

    expect(replayResponse.status).toBe(402)
    expect(createToken).not.toHaveBeenCalled()
    // The Credential's served record answers the copy before Stripe sees it.
    expect(create).toHaveBeenCalledTimes(1)
  })

  test('behavior: receipt contains mock reference', async () => {
    const { client } = createMockStripeClient({ id: 'pi_custom_ref' })

    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    })

    const handle = server.charge({ amount: '1', currency: 'usd', decimals: 2 })

    const firstResult = await handle(new Request('https://example.com'))
    expect(firstResult.status).toBe(402)
    if (firstResult.status !== 402) throw new Error()

    const challenge = Challenge.fromResponse(firstResult.challenge)
    const credential = Credential.from({
      challenge,
      payload: { spt: 'spt_test_token' },
    })

    const result = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )
    expect(result.status).toBe(200)
    if (result.status !== 200) throw new Error()

    const wrapped = result.withReceipt(Response.json({ ok: true }))
    const receiptHeader = wrapped.headers.get('Payment-Receipt')
    expect(receiptHeader).toBeTruthy()

    const decoded = JSON.parse(
      Buffer.from(receiptHeader!.replace('Payment ', ''), 'base64url').toString(),
    ) as { reference: string }
    expect(decoded.reference).toBe('pi_custom_ref')
  })
})

describe('stripe.charge failures', () => {
  /** Pays one Credential against a fresh route and returns the response and the server's error. */
  async function pay(mode: 'client' | 'fetch', client?: StripeClient) {
    const server = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          networkId: 'internal',
          paymentMethodTypes: ['card'],
          ...(mode === 'client' ? { client: client! } : { secretKey }),
        }),
      ],
      realm,
      secretKey,
    })
    let failed: Errors.PaymentError | undefined
    server.on('payment.failed', ({ error }) => {
      failed = error
    })
    const handle = server.charge({ amount: '1', currency: 'usd', decimals: 2 })
    const first = await handle(new Request('https://example.com'))
    if (first.status !== 402) throw new Error()
    const credential = Credential.from({
      challenge: Challenge.fromResponse(first.challenge),
      payload: { spt: 'spt_test_token' },
    })
    const result = await handle(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )
    if (result.status === 200) throw new Error('expected a failure')
    const body = (await result.challenge.json()) as Record<string, unknown>
    return { body, failed, status: result.challenge.status }
  }

  /** Stripe error bodies, each with the code and outcome mppx reports. */
  const stripeErrors = [
    {
      name: 'card decline',
      status: 402,
      error: {
        code: 'card_declined',
        decline_code: 'stolen_card',
        message: 'Your card was declined.',
        type: 'card_error',
      },
      code: 'stripe.card_declined',
    },
    {
      name: 'amount below the minimum',
      status: 400,
      error: {
        code: 'amount_too_small',
        message: 'Amount must be at least $0.50 usd',
        param: 'amount',
        type: 'invalid_request_error',
      },
      code: 'stripe.amount_too_small',
    },
    {
      name: 'unusable shared payment token',
      status: 400,
      error: {
        code: 'resource_missing',
        message: "No such shared_payment_granted_token: 'spt_test_token'",
        param: 'shared_payment_granted_token',
        type: 'invalid_request_error',
      },
      code: 'stripe.token_rejected',
    },
    {
      name: 'other invalid request',
      status: 400,
      error: { message: 'Invalid currency: zzz', param: 'currency', type: 'invalid_request_error' },
      code: 'stripe.request_rejected',
    },
    {
      name: 'rate limit',
      status: 429,
      error: { message: 'Too many requests', type: 'rate_limit_error' },
      code: 'stripe.request_rejected',
    },
  ] as const

  describe.each(['client', 'fetch'] as const)('via %s', (mode) => {
    function mockStripeError(status: number, error: Record<string, unknown>) {
      const { client, create } = createMockStripeClient()
      if (mode === 'client')
        create.mockRejectedValueOnce(
          Object.assign(new Error(String(error.message)), {
            ...error,
            rawType: error.type,
            requestId: 'req_123',
            statusCode: status,
            type: 'StripeError',
          }),
        )
      else
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
          Response.json({ error }, { status, headers: { 'request-id': 'req_123' } }),
        )
      return client
    }

    test.each(stripeErrors)('reports a $name as $code, not charged', async (example) => {
      const { body, failed, status } = await pay(
        mode,
        mockStripeError(example.status, example.error),
      )

      expect(status).toBe(402)
      expect(body).toMatchObject({
        code: example.code,
        type: 'https://paymentauth.org/problems/verification-failed',
      })
      // Stripe's message and decline code stay on the server.
      expect(JSON.stringify(body)).not.toContain(example.error.message)
      expect(JSON.stringify(body)).not.toContain('stolen_card')
      const error = Errors.find(failed, Errors.StripeChargeError)
      expect(error).toMatchObject({
        code: example.code,
        outcome: 'not_charged',
        stripe: {
          ...('code' in example.error && { code: example.error.code }),
          requestId: 'req_123',
          statusCode: example.status,
          type: example.error.type,
        },
      })
      if (example.code === 'stripe.card_declined')
        expect(error?.stripe.declineCode).toBe('stolen_card')
    })

    test.each(['processing', 'requires_capture', 'succeeded'])(
      'reports a 4xx carrying a %s PaymentIntent as an unknown outcome behind a 500',
      async (piStatus) => {
        const { body, failed, status } = await pay(
          mode,
          mockStripeError(402, {
            code: 'card_declined',
            message: 'Your card was declined.',
            payment_intent: { id: 'pi_123', status: piStatus },
            type: 'card_error',
          }),
        )

        expect(status).toBe(500)
        expect(body).toMatchObject({ code: 'internal_payment_error' })
        expect(Errors.find(failed, Errors.StripeChargeError)).toMatchObject({
          code: 'stripe.outcome_unknown',
          outcome: 'unknown',
          stripe: { paymentIntent: 'pi_123', status: piStatus, statusCode: 402 },
        })
      },
    )

    test('reports a 4xx carrying a requires_payment_method PaymentIntent as not charged', async () => {
      const { status, failed } = await pay(
        mode,
        mockStripeError(402, {
          code: 'card_declined',
          message: 'Your card was declined.',
          payment_intent: { id: 'pi_123', status: 'requires_payment_method' },
          type: 'card_error',
        }),
      )

      expect(status).toBe(402)
      expect(Errors.find(failed, Errors.StripeChargeError)).toMatchObject({
        code: 'stripe.card_declined',
        outcome: 'not_charged',
        stripe: { paymentIntent: 'pi_123', status: 'requires_payment_method' },
      })
    })

    test('reports a 4xx without a readable error as an unknown outcome behind a 500', async () => {
      if (mode === 'client') return
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response('<html>Bad Request</html>', {
          headers: { 'request-id': 'req_123' },
          status: 400,
        }),
      )
      const { body, failed, status } = await pay(mode, undefined)

      expect(status).toBe(500)
      expect(body).toMatchObject({ code: 'internal_payment_error' })
      expect(Errors.find(failed, Errors.StripeChargeError)).toMatchObject({
        code: 'stripe.outcome_unknown',
        outcome: 'unknown',
        stripe: { requestId: 'req_123', statusCode: 400 },
      })
    })

    test('reports a Stripe 5xx as an unknown outcome behind a 500', async () => {
      const { body, failed, status } = await pay(
        mode,
        mockStripeError(500, { message: 'An unknown error occurred', type: 'api_error' }),
      )

      expect(status).toBe(500)
      expect(body).toMatchObject({ code: 'internal_payment_error' })
      expect(Errors.find(failed, Errors.StripeChargeError)).toMatchObject({
        code: 'stripe.outcome_unknown',
        outcome: 'unknown',
        stripe: { statusCode: 500 },
      })
    })

    // A Response can't carry status 0, so only the SDK path sees it.
    test.each(mode === 'client' ? [200, 302, 0] : [200, 302])(
      'reports a Stripe error with HTTP status %i as an unknown outcome',
      async (statusCode) => {
        const { body, failed, status } = await pay(
          mode,
          mockStripeError(statusCode, { message: 'odd', type: 'invalid_request_error' }),
        )

        expect(status).toBe(500)
        expect(body).toMatchObject({ code: 'internal_payment_error' })
        expect(Errors.find(failed, Errors.StripeChargeError)?.outcome).toBe('unknown')
      },
    )

    test('reports a request without a response as an unknown outcome', async () => {
      const { client, create } = createMockStripeClient()
      const connection = Object.assign(new Error('socket hang up'), {
        type: 'StripeConnectionError',
      })
      if (mode === 'client') create.mockRejectedValueOnce(connection)
      else vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(connection)

      const { body, failed, status } = await pay(mode, client)

      expect(status).toBe(500)
      expect(body).toMatchObject({ code: 'internal_payment_error' })
      const error = Errors.find(failed, Errors.StripeChargeError)
      expect(error).toMatchObject({
        code: 'stripe.outcome_unknown',
        outcome: 'unknown',
        stripe: {},
      })
      expect(error?.cause).toBe(connection)
    })
  })

  test.each([
    ['processing', 500, 'stripe.outcome_unknown', 'unknown'],
    ['requires_capture', 500, 'stripe.outcome_unknown', 'unknown'],
    ['requires_payment_method', 402, 'stripe.payment_failed', 'not_charged'],
    ['canceled', 402, 'stripe.payment_failed', 'not_charged'],
    ['requires_confirmation', 402, 'stripe.payment_failed', 'not_charged'],
    // A status this code doesn't know may still charge.
    ['some_future_status', 500, 'stripe.outcome_unknown', 'unknown'],
  ] as const)(
    'reports a PaymentIntent left %s as %s',
    async (piStatus, httpStatus, code, outcome) => {
      const { client } = createMockStripeClient({ id: 'pi_status', status: piStatus })

      const { failed, status } = await pay('client', client)

      expect(status).toBe(httpStatus)
      expect(Errors.find(failed, Errors.StripeChargeError)).toMatchObject({
        code,
        outcome,
        stripe: { paymentIntent: 'pi_status', status: piStatus },
      })
    },
  )
})

describe('stripe.charge unknown outcomes', () => {
  const replayedSuccess = (id = 'pi_retry') => ({
    id,
    lastResponse: { headers: { 'idempotent-replayed': 'true' } },
    status: 'succeeded',
  })
  const connectionError = () =>
    Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' })

  /** A charge route and one Credential for it, which `send` presents (again). */
  async function setup(
    parameters: {
      client?: StripeClient
      paymentIntentOptions?: { metadata: Record<string, string> }
      store?: Store.AtomicStore
    } = {},
  ) {
    const route = (client = parameters.client) =>
      Mppx.create({
        methods: [
          stripe.spt({
            networkId: 'internal',
            paymentMethodTypes: ['card'],
            ...(client ? { client } : { secretKey }),
            store: parameters.store ?? Store.memory(),
          }),
        ],
        realm,
        secretKey,
      }).charge({
        amount: '1',
        currency: 'usd',
        decimals: 2,
        ...(parameters.paymentIntentOptions && {
          paymentIntentOptions: parameters.paymentIntentOptions,
        }),
      })
    const handle = route()
    const first = await handle(new Request('https://example.com'))
    if (first.status !== 402) throw new Error()
    const credential = Credential.from({
      challenge: Challenge.fromResponse(first.challenge),
      payload: { spt: 'spt_test_token' },
    })
    const send = (to = handle, spt = 'spt_test_token') =>
      to(
        new Request('https://example.com', {
          headers: {
            Authorization: Credential.serialize(
              Credential.from({ challenge: credential.challenge, payload: { spt } }),
            ),
          },
        }),
      )
    return { credential, handle, route, send }
  }

  async function code(result: Awaited<ReturnType<Awaited<ReturnType<typeof setup>>['send']>>) {
    if (result.status === 200) return 'ok'
    return ((await result.challenge.json()) as { code: string }).code
  }

  test('answers no response with a 500 and Retry-After, then the same Credential recovers the charge', async () => {
    const { client, create } = createMockStripeClient()
    create.mockRejectedValueOnce(connectionError()).mockResolvedValueOnce(replayedSuccess())
    const { credential, send } = await setup({ client })

    const unknown = await send()
    expect(unknown.status).toBe(402)
    if (unknown.status !== 402) throw new Error()
    expect(unknown.challenge.status).toBe(500)
    expect(unknown.challenge.headers.get('Retry-After')).toBe('2')
    expect(await unknown.challenge.json()).toMatchObject({ code: 'internal_payment_error' })

    const recovered = await send()
    expect(recovered.status).toBe(200)
    if (recovered.status !== 200) throw new Error()
    expect(Receipt.fromResponse(recovered.withReceipt(new Response('OK')))).toMatchObject({
      method: 'stripe',
      reference: 'pi_retry',
      status: 'success',
    })
    // Both attempts sent the same idempotency key, so Stripe replayed the first request's result.
    const keys = create.mock.calls.map((call) => (call as unknown[])[1])
    expect(keys).toEqual([
      expect.objectContaining({ idempotencyKey: `mpp_${credential.challenge.id}_spt_test_token` }),
      expect.objectContaining({ idempotencyKey: `mpp_${credential.challenge.id}_spt_test_token` }),
    ])
  })

  test('recovers a charge once: a later copy of the Credential is a replay', async () => {
    const { client, create } = createMockStripeClient()
    create
      .mockRejectedValueOnce(connectionError())
      .mockResolvedValueOnce(replayedSuccess())
      .mockResolvedValueOnce(replayedSuccess())
    const { send } = await setup({ client })

    await send()
    expect((await send()).status).toBe(200)
    const copy = await send()

    expect(copy.status).toBe(402)
    if (copy.status !== 402) throw new Error()
    expect(await copy.challenge.json()).toMatchObject({ code: 'credential_replayed' })
  })

  test('keeps a PaymentIntent that is still processing unknown until it succeeds', async () => {
    const { create } = createMockStripeClient()
    create.mockResolvedValueOnce({ id: 'pi_slow', status: 'processing' })
    const retrieve = vi
      .fn()
      .mockResolvedValueOnce({ id: 'pi_slow', status: 'processing' })
      .mockResolvedValueOnce({ id: 'pi_slow', status: 'succeeded' })
    const { send } = await setup({
      client: { paymentIntents: { create, retrieve } } as unknown as StripeClient,
    })

    for (const _ of [1, 2]) {
      const pending = await send()
      if (pending.status !== 402) throw new Error()
      expect(pending.challenge.status).toBe(500)
      expect(pending.challenge.headers.get('Retry-After')).toBe('2')
    }
    expect((await send()).status).toBe(200)
    // The pending PaymentIntent is read directly: Stripe sees one create.
    expect(create).toHaveBeenCalledTimes(1)
    expect(retrieve).toHaveBeenCalledTimes(2)
  })

  test('keeps a charge pending when its PaymentIntent cannot be read', async () => {
    const { create } = createMockStripeClient()
    create.mockResolvedValueOnce({ id: 'pi_slow', status: 'processing' })
    const retrieve = vi
      .fn()
      .mockRejectedValueOnce(connectionError())
      .mockResolvedValueOnce({ id: 'pi_slow', status: 'succeeded' })
    const { send } = await setup({
      client: { paymentIntents: { create, retrieve } } as unknown as StripeClient,
    })

    expect(await code(await send())).toBe('internal_payment_error')
    const unread = await send()
    if (unread.status !== 402) throw new Error()
    expect(unread.challenge.status).toBe(500)
    expect(unread.challenge.headers.get('Retry-After')).toBe('2')
    expect(await code(await send())).toBe('ok')
    expect(create).toHaveBeenCalledTimes(1)
  })

  test('recovers through the secretKey fetch path', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(
        Response.json(
          { id: 'pi_fetch_retry', status: 'succeeded' },
          { headers: { 'idempotent-replayed': 'true' } },
        ),
      )
    const { send } = await setup()

    const unknown = await send()
    if (unknown.status !== 402) throw new Error()
    expect(unknown.challenge.status).toBe(500)
    const recovered = await send()
    expect(recovered.status).toBe(200)
  })

  test('answers a replayed Stripe 5xx as unknown without Retry-After', async () => {
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ error: { type: 'api_error' } }, { status: 500 }))
      .mockResolvedValueOnce(
        new Response(null, {
          headers: { 'idempotent-replayed': 'true', 'request-id': 'req_500' },
          status: 500,
        }),
      )
    const { send } = await setup()

    const first = await send()
    if (first.status !== 402) throw new Error()
    expect(first.challenge.headers.get('Retry-After')).toBe('2')
    const again = await send()
    if (again.status !== 402) throw new Error()
    expect(again.challenge.status).toBe(500)
    expect(again.challenge.headers.get('Retry-After')).toBeNull()
    expect(await again.challenge.json()).toMatchObject({ code: 'internal_payment_error' })
  })

  test('recovers on another instance that shares the store', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    first.create.mockRejectedValueOnce(connectionError())
    const second = createMockStripeClient()
    second.create.mockResolvedValueOnce(replayedSuccess())
    const { route, send } = await setup({ client: first.client, store })

    await send()
    expect((await send(route(second.client))).status).toBe(200)
  })

  test('recovers a charge left pending by another SDK version with its first metadata', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    first.create.mockRejectedValueOnce(connectionError())
    const second = createMockStripeClient()
    second.create.mockResolvedValueOnce(replayedSuccess())
    const update = vi.spyOn(store, 'update')
    const { route, send } = await setup({ client: first.client, store })

    await send()
    // The pending record was written by a build of another version.
    const key = update.mock.calls[0]![0] as never
    const record = (await store.get(key)) as Record<string, unknown>
    expect(record).toMatchObject({ sdk: sdkIdentifier, type: 'mppx:stripe:pending' })
    await store.put(key, { ...record, sdk: 'mppx/0.0.1' } as never)

    expect((await send(route(second.client))).status).toBe(200)
    // Stripe replays a result only for the same parameters, so the retry sends the first metadata.
    const [params] = second.create.mock.calls[0] as unknown as [
      { metadata: Record<string, string> },
    ]
    expect(params.metadata.mpp_sdk).toBe('mppx/0.0.1')
  })

  test('keeps the first SDK identifier when the lost record of a recovered charge is rebuilt', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    first.create.mockRejectedValueOnce(connectionError())
    const update = vi.spyOn(store, 'update')
    const { route, send } = await setup({ client: first.client, store })

    await send()
    const key = update.mock.calls[0]![0] as never
    const record = (await store.get(key)) as Record<string, unknown>
    await store.put(key, { ...record, sdk: 'mppx/0.0.1' } as never)
    // The retry's outcome is unknown too, and the store loses the record while it is in flight.
    const second = createMockStripeClient()
    second.create.mockImplementationOnce(async () => {
      await store.delete(key)
      throw connectionError()
    })

    expect(await code(await send(route(second.client)))).toBe('internal_payment_error')
    expect(await store.get(key)).toMatchObject({ sdk: 'mppx/0.0.1', type: 'mppx:stripe:pending' })
  })

  test('records the SDK identifier the options set for a charge whose outcome is unknown', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    first.create.mockRejectedValueOnce(connectionError())
    const update = vi.spyOn(store, 'update')
    const { send } = await setup({
      client: first.client,
      paymentIntentOptions: { metadata: { mpp_sdk: 'custom/1.0.0' } },
      store,
    })

    await send()
    const [params] = first.create.mock.calls[0] as unknown as [{ metadata: Record<string, string> }]
    expect(params.metadata.mpp_sdk).toBe('custom/1.0.0')
    const key = update.mock.calls[0]![0] as never
    expect(await store.get(key)).toMatchObject({
      sdk: 'custom/1.0.0',
      type: 'mppx:stripe:pending',
    })
  })

  test('keeps an empty SDK identifier the options set when a charge is recovered', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    first.create.mockRejectedValueOnce(connectionError())
    const second = createMockStripeClient()
    second.create.mockResolvedValueOnce(replayedSuccess())
    const update = vi.spyOn(store, 'update')
    const options = { metadata: { mpp_sdk: '' } }
    const { route, send } = await setup({
      client: first.client,
      paymentIntentOptions: options,
      store,
    })

    await send()
    const key = update.mock.calls[0]![0] as never
    expect(await store.get(key)).toMatchObject({ sdk: '', type: 'mppx:stripe:pending' })
    // The options now set another identifier: the retry still sends the empty one.
    options.metadata.mpp_sdk = 'custom/2.0.0'
    expect((await send(route(second.client))).status).toBe(200)
    const [params] = second.create.mock.calls[0] as unknown as [
      { metadata: Record<string, string> },
    ]
    expect(params.metadata.mpp_sdk).toBe('')
  })

  test('keeps an empty SDK identifier when an expired reservation becomes pending', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    first.create.mockRejectedValueOnce(connectionError())
    first.create.mockRejectedValueOnce(connectionError())
    const update = vi.spyOn(store, 'update')
    const { send } = await setup({ client: first.client, store })

    await send()
    // A request reserved the charge with an empty identifier and stopped before its create.
    const key = update.mock.calls[0]![0] as never
    const record = (await store.get(key)) as Record<string, unknown>
    await store.put(key, {
      expires: record.expires,
      lease: 0,
      owner: 'stopped',
      sdk: '',
      type: 'mppx:stripe:reserved',
    } as never)

    await send()
    const [, [params]] = first.create.mock.calls as unknown as [
      unknown,
      [{ metadata: Record<string, string> }],
    ]
    expect(params.metadata.mpp_sdk).toBe('')
    expect(await store.get(key)).toMatchObject({ sdk: '', type: 'mppx:stripe:pending' })
  })

  test('records the SDK identifier the options set before the create is sent', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    const update = vi.spyOn(store, 'update')
    let recorded: unknown
    first.create.mockImplementationOnce(async () => {
      recorded = await store.get(update.mock.calls[0]![0] as never)
      throw connectionError()
    })
    const { send } = await setup({
      client: first.client,
      paymentIntentOptions: { metadata: { mpp_sdk: 'custom/1.0.0' } },
      store,
    })

    await send()
    expect(recorded).toMatchObject({ sdk: 'custom/1.0.0', type: 'mppx:stripe:reserved' })
  })

  test('sends no charge when the reservation is lost before the create', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    const { send } = await setup({
      client: first.client,
      paymentIntentOptions: { metadata: { mpp_sdk: 'custom/1.0.0' } },
      store,
    })
    const update = store.update.bind(store)
    let calls = 0
    vi.spyOn(store, 'update').mockImplementation(async (key, fn) => {
      calls++
      // The second update records the SDK identifier: the reservation is gone by then.
      if (calls === 2) await store.delete(key)
      return update(key, fn as never) as never
    })

    expect(await code(await send())).toBe('internal_payment_error')
    expect(first.create).not.toHaveBeenCalled()
  })

  test('recovers a charge with its recorded SDK identifier even when the options set another', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    first.create.mockRejectedValueOnce(connectionError())
    const second = createMockStripeClient()
    second.create.mockResolvedValueOnce(replayedSuccess())
    const update = vi.spyOn(store, 'update')
    const { route, send } = await setup({
      client: first.client,
      paymentIntentOptions: { metadata: { mpp_sdk: 'custom/1.0.0' } },
      store,
    })

    await send()
    const key = update.mock.calls[0]![0] as never
    const record = (await store.get(key)) as Record<string, unknown>
    await store.put(key, { ...record, sdk: 'mppx/0.0.1' } as never)

    expect((await send(route(second.client))).status).toBe(200)
    const [params] = second.create.mock.calls[0] as unknown as [
      { metadata: Record<string, string> },
    ]
    expect(params.metadata.mpp_sdk).toBe('mppx/0.0.1')
  })

  test('recovers a pending charge whose recorded SDK identifier is malformed', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    first.create.mockRejectedValueOnce(connectionError())
    const second = createMockStripeClient()
    second.create.mockResolvedValueOnce(replayedSuccess())
    const update = vi.spyOn(store, 'update')
    const { route, send } = await setup({ client: first.client, store })

    await send()
    const key = update.mock.calls[0]![0] as never
    const record = (await store.get(key)) as Record<string, unknown>
    await store.put(key, { ...record, sdk: 7 } as never)

    expect((await send(route(second.client))).status).toBe(200)
    const [params] = second.create.mock.calls[0] as unknown as [
      { metadata: Record<string, string> },
    ]
    expect(params.metadata.mpp_sdk).toBe(sdkIdentifier)
  })

  test('keeps a pending charge whose recorded account is not a string', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    first.create.mockRejectedValueOnce(connectionError())
    const second = createMockStripeClient()
    second.create.mockResolvedValueOnce(replayedSuccess())
    const update = vi.spyOn(store, 'update')
    const { route, send } = await setup({ client: first.client, store })

    await send()
    const key = update.mock.calls[0]![0] as never
    const record = {
      ...((await store.get(key)) as Record<string, unknown>),
      paymentIntent: 'pi_legacy',
      stripeAccount: ['acct_connected'],
    }
    await store.put(key, record as never)
    const retrieve = vi.fn(async () => ({ id: 'pi_legacy', status: 'succeeded' }))
    Object.assign(second.client.paymentIntents, { retrieve })

    expect(await code(await send(route(second.client)))).toBe('internal_payment_error')
    expect(second.create).not.toHaveBeenCalled()
    expect(retrieve).not.toHaveBeenCalled()
    expect(await store.get(key)).toEqual(record)
  })

  test('records no SDK identifier for a pending charge whose record holds none', async () => {
    const store = Store.memory()
    const first = createMockStripeClient()
    first.create.mockRejectedValueOnce(connectionError())
    const second = createMockStripeClient()
    second.create.mockRejectedValueOnce(connectionError())
    const update = vi.spyOn(store, 'update')
    const { route, send } = await setup({ client: first.client, store })

    await send()
    const key = update.mock.calls[0]![0] as never
    const { sdk: _, ...record } = (await store.get(key)) as Record<string, unknown>
    await store.put(key, record as never)

    expect(await code(await send(route(second.client)))).toBe('internal_payment_error')
    expect(await store.get(key)).not.toHaveProperty('sdk')
  })

  test('rejects a replay as before when this server never answered it as unknown', async () => {
    const first = createMockStripeClient()
    first.create.mockRejectedValueOnce(connectionError())
    const other = createMockStripeClient()
    other.create.mockResolvedValueOnce(replayedSuccess())
    const { route, send } = await setup({ client: first.client })

    await send()
    // A separate in-memory store never recorded the unknown outcome.
    const replay = await send(route(other.client))
    expect(replay.status).toBe(402)
    if (replay.status !== 402) throw new Error()
    expect(await replay.challenge.json()).toMatchObject({ code: 'credential_replayed' })
  })

  test('reads a replayed processing PaymentIntent again from Stripe', async () => {
    const { create } = createMockStripeClient()
    create
      .mockResolvedValueOnce({ id: 'pi_slow', status: 'processing' })
      .mockResolvedValue({ ...replayedSuccess('pi_slow'), status: 'processing' })
    const retrieve = vi
      .fn()
      .mockResolvedValueOnce({ id: 'pi_slow', status: 'processing' })
      .mockResolvedValueOnce({ id: 'pi_slow', status: 'succeeded' })
    const { send } = await setup({
      client: { paymentIntents: { create, retrieve } } as unknown as StripeClient,
    })

    expect(await code(await send())).toBe('internal_payment_error')
    expect(await code(await send())).toBe('internal_payment_error')
    expect(await code(await send())).toBe('ok')
    expect(retrieve).toHaveBeenCalledTimes(2)
    expect(retrieve).toHaveBeenLastCalledWith(
      'pi_slow',
      undefined,
      expect.objectContaining({ apiVersion: expect.any(String) }),
    )
    // Served once: Stripe's replay is now a used Credential.
    expect(await code(await send())).toBe('credential_replayed')
  })

  test('reads a replayed processing PaymentIntent again through the fetch path', async () => {
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json({ id: 'pi_slow', status: 'processing' }))
      .mockResolvedValueOnce(Response.json({ id: 'pi_slow', status: 'succeeded' }))
    const { send } = await setup()

    expect(await code(await send())).toBe('internal_payment_error')
    expect(await code(await send())).toBe('ok')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(String(fetch.mock.calls[1]![0])).toBe(
      'https://api.stripe.com/v1/payment_intents/pi_slow',
    )
  })

  test('a fresh success after an unknown outcome is served once', async () => {
    // The first request never reached Stripe, so the retry creates the PaymentIntent.
    const { client, create } = createMockStripeClient()
    create
      .mockRejectedValueOnce(connectionError())
      .mockResolvedValueOnce({ id: 'pi_fresh', status: 'succeeded' })
      .mockResolvedValueOnce(replayedSuccess('pi_fresh'))
    const { send } = await setup({ client })

    expect(await code(await send())).toBe('internal_payment_error')
    expect(await code(await send())).toBe('ok')
    expect(await code(await send())).toBe('credential_replayed')
  })

  test('a fresh success that arrives after a replayed success took the record is a replay', async () => {
    // Two retries overlap after an unknown outcome: Stripe creates the PaymentIntent for one and
    // replays it to the other, whose response is handled first.
    const { client, create } = createMockStripeClient()
    create
      .mockRejectedValueOnce(connectionError())
      .mockResolvedValueOnce(replayedSuccess('pi_race'))
      .mockResolvedValueOnce({ id: 'pi_race', status: 'succeeded' })
    const { send } = await setup({ client })

    expect(await code(await send())).toBe('internal_payment_error')
    expect(await code(await send())).toBe('ok')
    expect(await code(await send())).toBe('credential_replayed')
  })

  test('answers a fresh success whose record cannot be written as unknown, and recovers it once', async () => {
    const store = Store.memory()
    const { client, create } = createMockStripeClient()
    create
      .mockRejectedValueOnce(connectionError())
      .mockResolvedValueOnce({ id: 'pi_fresh', status: 'succeeded' })
      .mockResolvedValueOnce(replayedSuccess('pi_fresh'))
      .mockResolvedValueOnce(replayedSuccess('pi_fresh'))
    const { send } = await setup({ client, store })

    expect(await code(await send())).toBe('internal_payment_error')
    // The retry finds its pending record; marking the fresh success served fails.
    const update = store.update.bind(store)
    vi.spyOn(store, 'update')
      .mockImplementationOnce(update)
      .mockRejectedValueOnce(new Error('store down'))
    const failed = await send()
    if (failed.status !== 402) throw new Error()
    expect(failed.challenge.status).toBe(500)
    // The success paid for no request, so the pending record recovers it, once.
    expect(await code(await send())).toBe('ok')
    expect(await code(await send())).toBe('credential_replayed')
  })

  test('recovers a first success whose served record cannot be written', async () => {
    const store = Store.memory()
    const { client, create } = createMockStripeClient()
    create
      .mockResolvedValueOnce({ id: 'pi_first', status: 'succeeded' })
      .mockResolvedValueOnce(replayedSuccess('pi_first'))
      .mockResolvedValueOnce(replayedSuccess('pi_first'))
    const { send } = await setup({ client, store })

    // The record taken before the charge is written; marking the success served fails.
    const update = store.update.bind(store)
    vi.spyOn(store, 'update')
      .mockImplementationOnce(update)
      .mockRejectedValueOnce(new Error('store down'))
    const failed = await send()
    if (failed.status !== 402) throw new Error()
    expect(failed.challenge.status).toBe(500)
    // Its reservation stands until the lease runs out, which Retry-After points to.
    expect(Number(failed.challenge.headers.get('Retry-After'))).toBeGreaterThan(80)
    expect(await code(await send())).toBe('credential_replayed')
    expect(create).toHaveBeenCalledTimes(1)

    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 91_000)
    expect(await code(await send())).toBe('ok')
    expect(await code(await send())).toBe('credential_replayed')
  })

  test('refuses a copy of the Credential while its charge is in flight, without calling Stripe', async () => {
    const { client, create } = createMockStripeClient()
    let settle!: (value: unknown) => void
    create.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)))
    const { send } = await setup({ client })

    const first = send()
    await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
    expect(await code(await send())).toBe('credential_replayed')
    expect(create).toHaveBeenCalledTimes(1)
    settle({ id: 'pi_first', status: 'succeeded' })
    expect(await code(await first)).toBe('ok')
  })

  test('keeps a pending charge when a retry is refused for its own reasons', async () => {
    const { client, create } = createMockStripeClient()
    create
      .mockRejectedValueOnce(connectionError())
      .mockRejectedValueOnce(
        Object.assign(new Error('Too many requests'), {
          rawType: 'rate_limit_error',
          statusCode: 429,
          type: 'StripeRateLimitError',
        }),
      )
      .mockResolvedValueOnce(replayedSuccess())
    const { send } = await setup({ client })

    expect(await code(await send())).toBe('internal_payment_error')
    // The 429 says nothing about the earlier charge: the retry is told to come back.
    const limited = await send()
    if (limited.status !== 402) throw new Error()
    expect(limited.challenge.status).toBe(500)
    expect(limited.challenge.headers.get('Retry-After')).toBe('2')
    expect(await limited.challenge.json()).toMatchObject({ code: 'internal_payment_error' })
    expect(await code(await send())).toBe('ok')
  })

  test.each([
    { mode: 'client', replayed: true },
    { mode: 'fetch', replayed: true },
    { mode: 'client', replayed: false },
  ] as const)(
    'answers a refusal that settles a pending charge and releases it ($mode, replayed: $replayed)',
    async ({ mode, replayed }) => {
      const decline = { code: 'card_declined', message: 'Declined', type: 'card_error' }
      const headers = replayed ? { 'idempotent-replayed': 'true' } : {}
      const { client, create } = createMockStripeClient()
      if (mode === 'client')
        create
          .mockRejectedValueOnce(connectionError())
          .mockRejectedValueOnce({ headers, raw: decline, rawType: 'card_error', statusCode: 402 })
          .mockResolvedValueOnce({ id: 'pi_new', status: 'succeeded' })
      else
        vi.spyOn(globalThis, 'fetch')
          .mockRejectedValueOnce(new TypeError('fetch failed'))
          .mockResolvedValueOnce(Response.json({ error: decline }, { headers, status: 402 }))
          .mockResolvedValueOnce(Response.json({ id: 'pi_new', status: 'succeeded' }))
      const { send } = await setup(mode === 'client' ? { client } : {})

      expect(await code(await send())).toBe('internal_payment_error')
      // The decline is the earlier request's answer: the payer learns it at once.
      const declined = await send()
      if (declined.status !== 402) throw new Error()
      expect(declined.challenge.status).toBe(402)
      expect(declined.challenge.headers.get('Retry-After')).toBeNull()
      expect(await declined.challenge.json()).toMatchObject({ code: 'stripe.card_declined' })
      // The pending record is gone, so the Credential is no longer recovered.
      expect(await code(await send())).toBe('ok')
    },
  )

  test('reads a pending PaymentIntent on the Connect account it was created on', async () => {
    const { create } = createMockStripeClient()
    create.mockResolvedValueOnce({ id: 'pi_slow', status: 'processing' })
    const retrieve = vi.fn().mockResolvedValueOnce({ id: 'pi_slow', status: 'succeeded' })
    let account = 'acct_first'
    const route = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client: { paymentIntents: { create, retrieve } } as unknown as StripeClient,
          connect: () => ({ stripeAccount: account }),
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    }).charge({ amount: '1', currency: 'usd', decimals: 2 })
    const first = await route(new Request('https://example.com'))
    if (first.status !== 402) throw new Error()
    const credential = Credential.from({
      challenge: Challenge.fromResponse(first.challenge),
      payload: { spt: 'spt_test_token' },
    })
    const send = () =>
      route(
        new Request('https://example.com', {
          headers: { Authorization: Credential.serialize(credential) },
        }),
      )

    expect((await send()).status).toBe(402)
    account = 'acct_second'
    expect((await send()).status).toBe(200)
    expect(retrieve).toHaveBeenCalledWith(
      'pi_slow',
      undefined,
      expect.objectContaining({ stripeAccount: 'acct_first' }),
    )
  })

  /** A route whose Connect account and PaymentIntent options the test changes between requests. */
  async function routed(paymentIntents: Record<string, unknown>) {
    const state: { account: string | undefined; options: () => unknown } = {
      account: undefined,
      options: () => ({}),
    }
    const route = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client: { paymentIntents } as unknown as StripeClient,
          connect: () => (state.account ? { stripeAccount: state.account } : undefined),
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    }).charge({
      amount: '1',
      currency: 'usd',
      decimals: 2,
      paymentIntentOptions: () => state.options() as never,
    })
    const first = await route(new Request('https://example.com'))
    if (first.status !== 402) throw new Error()
    const credential = Credential.from({
      challenge: Challenge.fromResponse(first.challenge),
      payload: { spt: 'spt_test_token' },
    })
    const send = () =>
      route(
        new Request('https://example.com', {
          headers: { Authorization: Credential.serialize(credential) },
        }),
      )
    return { send, state }
  }

  test('reads a pending platform PaymentIntent on the platform after routing moves to Connect', async () => {
    const create = vi.fn().mockResolvedValueOnce({ id: 'pi_slow', status: 'processing' })
    const retrieve = vi.fn().mockResolvedValueOnce({ id: 'pi_slow', status: 'succeeded' })
    const { send, state } = await routed({ create, retrieve })

    expect((await send()).status).toBe(402)
    state.account = 'acct_connect'
    expect((await send()).status).toBe(200)
    expect(retrieve.mock.calls[0]![2]).not.toHaveProperty('stripeAccount')
  })

  test('keeps a charge pending while its Credential is routed to another Connect account', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(connectionError())
      .mockResolvedValueOnce(replayedSuccess())
    const { send, state } = await routed({ create })
    state.account = 'acct_first'

    expect(await code(await send())).toBe('internal_payment_error')
    // The second account never saw the idempotency key: nothing is sent to it.
    state.account = 'acct_second'
    const moved = await send()
    if (moved.status !== 402) throw new Error()
    expect(moved.challenge.status).toBe(500)
    expect(moved.challenge.headers.get('Retry-After')).toBe('2')
    expect(create).toHaveBeenCalledTimes(1)
    state.account = 'acct_first'
    expect(await code(await send())).toBe('ok')
    expect(create).toHaveBeenCalledTimes(2)
  })

  test('does not send a pending charge to another Connect account, even when it would succeed there', async () => {
    const create = vi
      .fn()
      .mockRejectedValueOnce(connectionError())
      .mockResolvedValue({ id: 'pi_other', status: 'succeeded' })
    const { send, state } = await routed({ create })
    state.account = 'acct_first'

    expect(await code(await send())).toBe('internal_payment_error')
    state.account = 'acct_second'
    expect(await code(await send())).toBe('internal_payment_error')
    expect(await code(await send())).toBe('internal_payment_error')
    expect(create).toHaveBeenCalledTimes(1)
  })

  test('recovers a known pending PaymentIntent without resolving PaymentIntent options', async () => {
    const create = vi.fn().mockResolvedValueOnce({ id: 'pi_slow', status: 'processing' })
    const retrieve = vi.fn().mockResolvedValueOnce({ id: 'pi_slow', status: 'succeeded' })
    const { send, state } = await routed({ create, retrieve })

    expect((await send()).status).toBe(402)
    state.options = () => {
      throw new Error('options unavailable')
    }
    expect((await send()).status).toBe(200)
  })

  test('drops its own record when Stripe replays a 5xx for a Credential it never left pending', async () => {
    const store = Store.memory()
    const { client, create } = createMockStripeClient()
    create.mockRejectedValueOnce(
      Object.assign(new Error('Internal error'), {
        headers: { 'idempotent-replayed': 'true' },
        rawType: 'api_error',
        statusCode: 500,
        type: 'StripeAPIError',
      }),
    )
    const update = vi.spyOn(store, 'update')
    const { send } = await setup({ client, store })

    const failed = await send()
    if (failed.status !== 402) throw new Error()
    expect(failed.challenge.status).toBe(500)
    expect(failed.challenge.headers.get('Retry-After')).toBeNull()
    const key = update.mock.calls[0]![0] as string
    expect(await store.get(key as never)).toBeNull()
  })

  test('omits Retry-After once Stripe may have dropped the idempotency key', async () => {
    const { client, create } = createMockStripeClient()
    create.mockRejectedValueOnce(connectionError()).mockRejectedValueOnce(connectionError())
    const route = Mppx.create({
      methods: [
        stripe.spt({
          store: Store.memory(),
          client,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm,
      secretKey,
    }).charge({
      amount: '1',
      currency: 'usd',
      decimals: 2,
      expires: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    })
    const first = await route(new Request('https://example.com'))
    if (first.status !== 402) throw new Error()
    const credential = Credential.from({
      challenge: Challenge.fromResponse(first.challenge),
      payload: { spt: 'spt_test_token' },
    })
    const send = () =>
      route(
        new Request('https://example.com', {
          headers: { Authorization: Credential.serialize(credential) },
        }),
      )

    const fresh = await send()
    if (fresh.status !== 402) throw new Error()
    expect(fresh.challenge.headers.get('Retry-After')).toBe('2')
    // Within a week-long Challenge, but past the 24 hours Stripe keeps the idempotency key.
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + 24 * 60 * 60 * 1000 - 1_000)
    const late = await send()
    if (late.status !== 402) throw new Error()
    expect(late.challenge.status).toBe(500)
    expect(late.challenge.headers.get('Retry-After')).toBeNull()
  })

  test('omits Retry-After when the Challenge expires before the retry can land', async () => {
    const { client, create } = createMockStripeClient()
    create.mockRejectedValueOnce(connectionError())
    const { credential, send } = await setup({ client })

    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(credential.challenge.expires!) - 1_000)
    const failed = await send()
    if (failed.status !== 402) throw new Error()
    expect(failed.challenge.status).toBe(500)
    expect(failed.challenge.headers.get('Retry-After')).toBeNull()
  })

  test.each([
    { code: 'payment_action_required', status: 'requires_action' },
    { code: 'stripe.payment_failed', status: 'requires_payment_method' },
    { code: 'stripe.payment_failed', status: 'canceled' },
  ])('recovers a pending charge Stripe stored as $status as $code', async (example) => {
    const { create } = createMockStripeClient()
    create
      .mockRejectedValueOnce(connectionError())
      .mockResolvedValue({ ...replayedSuccess('pi_stored'), status: example.status })
    const retrieve = vi.fn().mockResolvedValue({ id: 'pi_stored', status: example.status })
    const { send } = await setup({
      client: { paymentIntents: { create, retrieve } } as unknown as StripeClient,
    })

    expect(await code(await send())).toBe('internal_payment_error')
    expect(await code(await send())).toBe(example.code)
    // The charge is settled as not paid: the Credential is now a replay.
    expect(await code(await send())).toBe('credential_replayed')
  })

  test('stripe.create() SPT charges keep their records in the factory store', async () => {
    const store = Store.memory()
    const update = vi.spyOn(store, 'update')
    const { client, create } = createMockStripeClient()
    create.mockRejectedValueOnce(connectionError()).mockResolvedValueOnce(replayedSuccess())
    const handle = Mppx.create({
      methods: [
        stripe
          .create({
            client: { ...client, rawRequest: vi.fn() },
            livemode: false,
            networkId: 'internal',
            store,
          })
          .spt.charge({ paymentMethodTypes: ['card'] }),
      ],
      realm,
      secretKey,
    }).charge({ amount: '1' })
    const first = await handle(new Request('https://example.com'))
    if (first.status !== 402) throw new Error()
    const authorization = Credential.serialize(
      Credential.from({
        challenge: Challenge.fromResponse(first.challenge),
        payload: { spt: 'spt_test_token' },
      }),
    )
    const send = () =>
      handle(new Request('https://example.com', { headers: { Authorization: authorization } }))

    expect(await code(await send())).toBe('internal_payment_error')
    expect(update.mock.calls[0]![0]).toMatch(/^mppx:stripe:charge:/)
    expect(await code(await send())).toBe('ok')
  })

  test('does not charge when the record cannot be written before the charge', async () => {
    const store = Store.memory()
    vi.spyOn(store, 'update').mockRejectedValueOnce(new Error('store down'))
    const { client, create } = createMockStripeClient()
    const { send } = await setup({ client, store })

    expect(await code(await send())).toBe('internal_payment_error')
    expect(create).not.toHaveBeenCalled()
  })

  test('a replayed success on an instance with its own store is a replay', async () => {
    // Another instance with a separate store served the Credential; Stripe replays its success.
    const { client, create } = createMockStripeClient()
    create
      .mockResolvedValueOnce(replayedSuccess('pi_elsewhere'))
      .mockResolvedValueOnce(replayedSuccess('pi_elsewhere'))
    const { send } = await setup({ client })

    expect(await code(await send())).toBe('credential_replayed')
    // Nor does that copy leave a record a later copy could recover.
    expect(await code(await send())).toBe('credential_replayed')
  })

  test('drops the record of a charge Stripe refused', async () => {
    const store = Store.memory()
    const update = vi.spyOn(store, 'update')
    const { client, create } = createMockStripeClient()
    create.mockRejectedValueOnce(
      Object.assign(new Error('Your card was declined.'), {
        code: 'card_declined',
        rawType: 'card_error',
        statusCode: 402,
        type: 'StripeCardError',
      }),
    )
    const { send } = await setup({ client, store })

    expect(await code(await send())).toBe('stripe.card_declined')
    const key = update.mock.calls[0]![0] as string
    expect(key).toMatch(/^mppx:stripe:charge:/)
    expect(await store.get(key as never)).toBeNull()
  })

  test('gives a served record an expiry the store can reclaim', async () => {
    const store = Store.memory()
    const put = vi.spyOn(store, 'put')
    const { client, create } = createMockStripeClient()
    create.mockResolvedValueOnce({ id: 'pi_done', status: 'succeeded' })
    const { send } = await setup({ client, store })

    expect(await code(await send())).toBe('ok')
    expect(put).toHaveBeenCalledWith(
      expect.stringMatching(/^mppx:stripe:charge:/),
      expect.objectContaining({ type: 'mppx:stripe:served' }),
      expect.objectContaining({ ttlMs: expect.any(Number) }),
    )
  })

  test('keeps each Credential on a Challenge to its own record', async () => {
    const { client, create } = createMockStripeClient()
    create
      // Credential A pays and is served.
      .mockResolvedValueOnce({ id: 'pi_a', status: 'succeeded' })
      // Credential B, another SPT on the same Challenge, gets no response.
      .mockRejectedValueOnce(connectionError())
      // A again: Stripe replays its success. B's pending record must not serve it.
      .mockResolvedValueOnce(replayedSuccess('pi_a'))
      // B again: Stripe replays B's success, which B's record recovers.
      .mockResolvedValueOnce(replayedSuccess('pi_b'))
    const { handle, send } = await setup({ client })

    expect(await code(await send(handle, 'spt_a'))).toBe('ok')
    expect(await code(await send(handle, 'spt_b'))).toBe('internal_payment_error')
    expect(await code(await send(handle, 'spt_a'))).toBe('credential_replayed')
    expect(await code(await send(handle, 'spt_b'))).toBe('ok')
  })

  test('does not re-arm recovery for a Credential already served', async () => {
    const { client, create } = createMockStripeClient()
    create
      .mockResolvedValueOnce({ id: 'pi_done', status: 'succeeded' })
      .mockRejectedValueOnce(connectionError())
      .mockResolvedValueOnce(replayedSuccess('pi_done'))
    const { send } = await setup({ client })

    expect(await code(await send())).toBe('ok')
    const unknown = await send()
    if (unknown.status !== 402) throw new Error()
    expect(unknown.challenge.headers.get('Retry-After')).toBeNull()
    expect(await code(await send())).toBe('credential_replayed')
  })

  test('without a writable store, answers an unknown outcome without Retry-After', async () => {
    const store = Store.memory()
    vi.spyOn(store, 'update').mockRejectedValue(new Error('store down'))
    const { client, create } = createMockStripeClient()
    create.mockRejectedValueOnce(connectionError())
    const { send } = await setup({ client, store })

    const unknown = await send()
    if (unknown.status !== 402) throw new Error()
    expect(unknown.challenge.status).toBe(500)
    expect(unknown.challenge.headers.get('Retry-After')).toBeNull()
  })

  test('answers a store failure while recovering as unknown, not as a replay', async () => {
    const store = Store.memory()
    const { client, create } = createMockStripeClient()
    create.mockRejectedValueOnce(connectionError()).mockResolvedValueOnce(replayedSuccess())
    const { send } = await setup({ client, store })

    expect(await code(await send())).toBe('internal_payment_error')
    vi.spyOn(store, 'update').mockRejectedValue(new Error('store down'))
    expect(await code(await send())).toBe('internal_payment_error')
  })
})

describe('stripe.charge challenge binding', () => {
  async function present(options: {
    issue: { metadata?: Record<string, string> | undefined; networkId: string }
    route: { metadata?: Record<string, string> | undefined; networkId: string }
  }) {
    const { client, create } = createMockStripeClient()
    const handler = (networkId: string) =>
      Mppx.create({
        methods: [
          stripe.spt({ store: Store.memory(), client, networkId, paymentMethodTypes: ['card'] }),
        ],
        realm,
        secretKey,
      })
    const request = (metadata: Record<string, string> | undefined) => ({
      amount: '1',
      currency: 'usd',
      decimals: 2,
      ...(metadata !== undefined && { metadata }),
    })

    const issued = await handler(options.issue.networkId).charge(request(options.issue.metadata))(
      new Request('https://example.com'),
    )
    if (issued.status !== 402) throw new Error()
    const credential = Credential.from({
      challenge: Challenge.fromResponse(issued.challenge),
      payload: { spt: 'spt_test_token' },
    })

    const result = await handler(options.route.networkId).charge(request(options.route.metadata))(
      new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      }),
    )
    return { create, result }
  }

  test('rejects a Credential for a Challenge issued with another networkId', async () => {
    const { create, result } = await present({
      issue: { networkId: 'profile_other' },
      route: { networkId: 'internal' },
    })

    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    const body = (await result.challenge.json()) as { detail: string }
    expect(body.detail).toContain("credential networkId does not match this route's requirements")
    expect(create).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'changed value', issue: { plan: 'free' }, route: { plan: 'pro' } },
    { name: 'missing from the Challenge', issue: undefined, route: { plan: 'pro' } },
    { name: 'missing from the route', issue: { plan: 'pro' }, route: undefined },
  ])('rejects a Credential for a Challenge issued with other metadata ($name)', async (cases) => {
    const { create, result } = await present({
      issue: { metadata: cases.issue, networkId: 'internal' },
      route: { metadata: cases.route, networkId: 'internal' },
    })

    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    const body = (await result.challenge.json()) as { detail: string }
    expect(body.detail).toContain("credential metadata does not match this route's requirements")
    expect(create).not.toHaveBeenCalled()
  })

  test.each([
    { name: 'without metadata first', offers: [undefined, { plan: 'pro' }] },
    { name: 'with metadata first', offers: [{ plan: 'pro' }, undefined] },
  ])('settles each composed twin offer that differs only in metadata ($name)', async (cases) => {
    const create = vi.fn(async () => ({ id: 'pi_mock_123', status: 'succeeded' }))
    const stripeCharge = stripe.spt({
      store: Store.memory(),
      client: { paymentIntents: { create } },
      networkId: 'internal',
      paymentMethodTypes: ['card'],
    })
    const server = Mppx.create({ methods: [stripeCharge], realm, secretKey })
    const handler = server.compose(
      ...cases.offers.map(
        (metadata) =>
          [
            stripeCharge,
            { amount: '1', currency: 'usd', decimals: 2, ...(metadata && { metadata }) },
          ] as const,
      ),
    )

    const issued = await handler(new Request('https://example.com/resource'))
    if (issued.status !== 402) throw new Error()
    const challenges = Challenge.fromResponseList(issued.challenge)
    expect(
      challenges.map(
        ({ request }) =>
          (request.methodDetails as { metadata?: Record<string, string> } | undefined)?.metadata,
      ),
    ).toEqual(cases.offers)

    for (const challenge of challenges) {
      const credential = Credential.from({ challenge, payload: { spt: `spt_${challenge.id}` } })
      const result = await handler(
        new Request('https://example.com/resource', {
          headers: { Authorization: Credential.serialize(credential) },
        }),
      )
      expect(result.status).toBe(200)
    }
    expect(create).toHaveBeenCalledTimes(2)
  })

  test('accepts a Credential whose Challenge metadata lists the same entries in another order', async () => {
    const { create, result } = await present({
      issue: { metadata: { order: 'order_123', plan: 'pro' }, networkId: 'internal' },
      route: { metadata: { plan: 'pro', order: 'order_123' }, networkId: 'internal' },
    })

    expect(result.status).toBe(200)
    expect(create).toHaveBeenCalledOnce()
  })
})
