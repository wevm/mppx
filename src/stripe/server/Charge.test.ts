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
      const stripeCharge = stripe.charge({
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
    const stripeCharge = stripe.charge({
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
    const stripeCharge = stripe.charge({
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
        stripe.charge({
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
        stripe.charge({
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
        stripe.charge({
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
      methods: [stripe.charge({ client, networkId: 'internal', paymentMethodTypes: ['card'] })],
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
        stripe.charge({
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
        stripe.charge({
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
        stripe.charge({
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
        stripe.charge({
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
        stripe.charge({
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
        stripe.charge({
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
          stripe.charge({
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
        stripe.charge({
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
        stripe.charge({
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
    ['fetch', 409, { code: 'idempotency_key_in_use' }],
    ['fetch', 402, {}],
    ['fetch', 400, { type: 'idempotency_error' }],
    ['fetch', 400, { code: 'idempotency_key_in_use' }],
  ] as const)(
    'returns invalid-challenge for a Stripe idempotency conflict via %s (%i, %j)',
    async (mode, status, error) => {
      const { client, create } = createMockStripeClient()
      const cancel = vi.fn()
      if (mode === 'client') create.mockRejectedValueOnce({ statusCode: status, ...error })
      else if (status === 409 || status === 402) {
        const response = new Response(new ReadableStream({ cancel }), {
          status,
          headers: status === 402 ? { 'idempotent-replayed': 'true' } : {},
        })
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(response)
      } else
        vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ error }, { status }))
      const server = Mppx.create({
        methods: [
          stripe.charge({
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
        detail: expect.stringContaining(
          mode === 'fetch' && status === 402 ? 'already been processed' : 'already being processed',
        ),
        type: 'https://paymentauth.org/problems/invalid-challenge',
      })
    },
  )

  test('behavior: rejects replayed credential', async () => {
    const { client } = createMockStripeClient()

    const server = Mppx.create({
      methods: [
        stripe.charge({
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
        stripe.charge({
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
    expect(create).toHaveBeenCalledTimes(2)
  })

  test('behavior: receipt contains mock reference', async () => {
    const { client } = createMockStripeClient({ id: 'pi_custom_ref' })

    const server = Mppx.create({
      methods: [
        stripe.charge({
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
        stripe.charge({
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
    function mockStripeError(status: number, error: Record<string, string>) {
      const { client, create } = createMockStripeClient()
      if (mode === 'client')
        create.mockRejectedValueOnce(
          Object.assign(new Error(error.message), {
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
  async function setup(parameters: { client?: StripeClient; store?: Store.AtomicStore } = {}) {
    const route = (client = parameters.client) =>
      Mppx.create({
        methods: [
          stripe.charge({
            networkId: 'internal',
            paymentMethodTypes: ['card'],
            ...(client ? { client } : { secretKey }),
            ...(parameters.store ? { store: parameters.store } : {}),
          }),
        ],
        realm,
        secretKey,
      }).charge({ amount: '1', currency: 'usd', decimals: 2 })
    const handle = route()
    const first = await handle(new Request('https://example.com'))
    if (first.status !== 402) throw new Error()
    const credential = Credential.from({
      challenge: Challenge.fromResponse(first.challenge),
      payload: { spt: 'spt_test_token' },
    })
    const send = (to = handle) =>
      to(
        new Request('https://example.com', {
          headers: { Authorization: Credential.serialize(credential) },
        }),
      )
    return { credential, route, send }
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
    const { client, create } = createMockStripeClient()
    create
      .mockResolvedValueOnce({ id: 'pi_slow', status: 'processing' })
      .mockResolvedValueOnce({ ...replayedSuccess('pi_slow'), status: 'processing' })
      .mockResolvedValueOnce(replayedSuccess('pi_slow'))
    const { send } = await setup({ client })

    for (const _ of [1, 2]) {
      const pending = await send()
      if (pending.status !== 402) throw new Error()
      expect(pending.challenge.status).toBe(500)
      expect(pending.challenge.headers.get('Retry-After')).toBe('2')
    }
    expect((await send()).status).toBe(200)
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
})

describe('stripe.charge challenge binding', () => {
  async function present(options: {
    issue: { metadata?: Record<string, string> | undefined; networkId: string }
    route: { metadata?: Record<string, string> | undefined; networkId: string }
  }) {
    const { client, create } = createMockStripeClient()
    const handler = (networkId: string) =>
      Mppx.create({
        methods: [stripe.charge({ client, networkId, paymentMethodTypes: ['card'] })],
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
    const stripeCharge = stripe.charge({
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
