import { Challenge, Credential, Errors, Method, Receipt, z } from 'mppx'
import { Mppx } from 'mppx/client'
import { describe, expect, test, vi } from 'vp/test'

const url = 'https://example.test/paid'
const problems = 'https://paymentauth.org/problems'
const reference = `0x${'ab'.repeat(32)}`

const mock = Method.from({
  name: 'mock',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string() }),
  },
})

const offer = (id: string) =>
  Challenge.from({
    id,
    intent: 'charge',
    method: 'mock',
    realm: 'example.test',
    request: { amount: '25', currency: 'USD' },
  })

/** A 402 offering a new Challenge, with a problem when `type` is given. */
function paymentRequired(id = 'paid', type?: string, headers: Record<string, string> = {}) {
  return new Response(type ? JSON.stringify({ type }) : null, {
    headers: {
      'WWW-Authenticate': Challenge.serialize(offer(id)),
      ...(type ? { 'Content-Type': 'application/problem+json' } : {}),
      ...headers,
    },
    status: 402,
  })
}

const receiptHeaders = {
  'Payment-Receipt': Receipt.serialize(
    Receipt.from({
      method: 'mock',
      reference,
      status: 'success',
      timestamp: '2027-01-01T00:00:00.000Z',
    }),
  ),
}

/** A client whose paid requests get `answers` in turn. */
function setup(answers: (() => Response)[], config: Partial<Mppx.create.Config> = {}) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!new Request(input, init).headers.has('Authorization')) return paymentRequired()
    return answers.shift()!()
  })
  const method = Method.toClient(mock, {
    createCredential: async ({ challenge }) =>
      Credential.serialize({ challenge, payload: { token: 'secret' } }),
  })
  const mppx = Mppx.create({
    fetch: fetch as typeof globalThis.fetch,
    methods: [method],
    polyfill: false,
    ...config,
  })
  return { fetch, mppx }
}

describe('fetchWithReceipt', () => {
  test('paid: returns the response, Receipt and payment', async () => {
    const { mppx } = setup([() => new Response('content', { headers: receiptHeaders })])
    const { payment, receipt, response } = await mppx.fetchWithReceipt(url)

    expect(await response.text()).toBe('content')
    expect(receipt).toMatchObject({ protocol: 'mpp', reference, transactionHash: reference })
    expect(payment).toMatchObject({
      challenge: { id: 'paid' },
      requirement: { amount: 25n, asset: 'USD', network: 'mock' },
      status: 'paid',
    })
    expect(Credential.deserialize(payment!.credential).challenge.id).toBe('paid')
  })

  test.each([
    ['a 2xx without a Receipt', () => new Response('ok'), 'paid'],
    [
      'an error with a Receipt',
      () => new Response(null, { headers: receiptHeaders, status: 404 }),
      'paid',
    ],
    ['an error without a Receipt', () => new Response(null, { status: 404 }), 'unknown'],
    ['a server error', () => new Response(null, { status: 500 }), 'unknown'],
    [
      'a redirect',
      () => new Response(null, { headers: { Location: '/' }, status: 303 }),
      'unknown',
    ],
    [
      'verification-failed',
      () => paymentRequired('next', `${problems}/verification-failed`),
      'refused',
    ],
    ['a 402 without a problem', () => paymentRequired('next'), 'refused'],
    [
      'invalid-challenge',
      () => paymentRequired('next', `${problems}/invalid-challenge`),
      'unknown',
    ],
    ['payment-expired', () => paymentRequired('next', `${problems}/payment-expired`), 'unknown'],
    [
      'payment-outcome-unknown',
      () => paymentRequired('next', `${problems}/payment-outcome-unknown`),
      'unknown',
    ],
    ['a 402 with a Receipt', () => paymentRequired('next', undefined, receiptHeaders), 'unknown'],
    [
      'a 402 with an unreadable Receipt',
      () => paymentRequired('next', undefined, { 'Payment-Receipt': '!' }),
      'unknown',
    ],
  ] as const)('status: %s is %s', async (_name, answer, status) => {
    const { mppx } = setup([answer], { maxPaymentRetries: 1 })
    expect((await mppx.fetchWithReceipt(url)).payment?.status).toBe(status)
  })

  test('status: a 402 to a paid HEAD is unknown', async () => {
    const { mppx } = setup([() => paymentRequired('next')])
    const { payment } = await mppx.fetchWithReceipt(url, { method: 'HEAD' })
    expect(payment?.status).toBe('unknown')
  })

  test('behavior: keeps the body of a refused payment readable', async () => {
    const type = `${problems}/verification-failed`
    const { mppx } = setup([() => paymentRequired('next', type)], { maxPaymentRetries: 1 })
    const { response } = await mppx.fetchWithReceipt(url)
    expect(response.status).toBe(402)
    expect(await response.json()).toEqual({ type })
  })

  test('behavior: reports the payment of the last round', async () => {
    const { mppx } = setup([() => paymentRequired('second'), () => new Response('ok')])
    const { payment } = await mppx.fetchWithReceipt(url)
    expect(payment).toMatchObject({ challenge: { id: 'second' }, status: 'paid' })
  })

  test('behavior: no payment when the response is free or the payment is declined', async () => {
    const free = setup([])
    free.fetch.mockImplementation(async () => new Response('free'))
    expect(await free.mppx.fetchWithReceipt(url)).toMatchObject({
      payment: undefined,
      receipt: undefined,
    })

    const declined = setup([], { onChallenge: async () => false })
    const { payment, response } = await declined.mppx.fetchWithReceipt(url)
    expect([payment, response.status]).toEqual([undefined, 402])
  })

  test('behavior: concurrent calls each get their own payment', async () => {
    const mppx = Mppx.create({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const id = new URL(request.url).pathname.slice(1)
        if (!request.headers.has('Authorization')) return paymentRequired(id)
        return new Response(id)
      }) as typeof globalThis.fetch,
      methods: [
        Method.toClient(mock, {
          createCredential: async ({ challenge }) =>
            Credential.serialize({ challenge, payload: { token: challenge.id } }),
        }),
      ],
      polyfill: false,
    })
    const ids = ['one', 'two', 'three']
    const results = await Promise.all(
      ids.map((id) => mppx.fetchWithReceipt(`https://example.test/${id}`)),
    )
    expect(results.map(({ payment }) => payment?.challenge.id)).toEqual(ids)
  })

  test('error: a request that fails after sending a Credential hands it back', async () => {
    const failure = new TypeError('fetch failed')
    const { mppx } = setup([
      () => {
        throw failure
      },
    ])
    const error = await mppx.fetchWithReceipt(url).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(error).toMatchObject({ cause: failure, challenge: { id: 'paid' } })
    expect(
      Credential.deserialize((error as Errors.PaymentOutcomeUnknownError).credential),
    ).toMatchObject({
      challenge: { id: 'paid' },
    })
  })

  test('error: a failure before a Credential is sent, or after a refusal, is thrown as is', async () => {
    const refusal = new Error('Too expensive.')
    const before = setup([], {
      onChallenge: async () => {
        throw refusal
      },
    })
    await expect(before.mppx.fetchWithReceipt(url)).rejects.toBe(refusal)

    const after = setup([() => paymentRequired('second')], {
      onChallenge: async (challenge) => {
        if (challenge.id === 'second') throw refusal
        return undefined
      },
    })
    await expect(after.mppx.fetchWithReceipt(url)).rejects.toBe(refusal)
  })
})
