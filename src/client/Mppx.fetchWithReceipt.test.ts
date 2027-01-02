import { Challenge, Credential, Errors, Method, Receipt, z } from 'mppx'
import { Mppx } from 'mppx/client'
import { describe, expect, test, vi } from 'vp/test'

import * as MethodResponse from './internal/MethodResponse.js'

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

  /** A client whose Credentials say their payment was already broadcast. */
  function setupPush(answer: () => Response | Promise<Response>) {
    const method = MethodResponse.registerBroadcastHash(
      Method.toClient(mock, {
        createCredential: async ({ challenge }) =>
          Credential.serialize({ challenge, payload: { token: 'pushed' } }),
      }),
      () => reference,
      () => reference,
    )
    return Mppx.create({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        new Request(input, init).headers.has('Authorization')
          ? answer()
          : paymentRequired()) as typeof globalThis.fetch,
      maxPaymentRetries: 1,
      methods: [method],
      polyfill: false,
    })
  }

  test('status: a 402 to a payment already broadcast is unknown', async () => {
    const { payment } = await setupPush(() => paymentRequired('next')).fetchWithReceipt(url)
    expect(payment?.status).toBe('unknown')
  })

  test('status: a 402 whose body breaks off is unknown and keeps the Credential', async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error('connection reset'))
          },
        }),
        {
          headers: {
            'Content-Type': 'application/problem+json',
            'WWW-Authenticate': Challenge.serialize(offer('next')),
          },
          status: 402,
        },
      )
    const { mppx } = setup([broken], { maxPaymentRetries: 1 })
    const { payment, response } = await mppx.fetchWithReceipt(url)
    expect(payment).toMatchObject({ challenge: { id: 'paid' }, status: 'unknown' })
    expect(response.status).toBe(402)
  })

  describe('a Credential the caller attached', () => {
    const Authorization = Credential.serialize({ challenge: offer('own'), payload: { token: 't' } })
    const init = { headers: { Authorization } }

    test.each([
      ['a 2xx', () => new Response('ok', { headers: receiptHeaders }), 'paid'],
      ['a server error', () => new Response(null, { status: 500 }), 'unknown'],
      ['a 402 without a problem', () => paymentRequired('next'), 'refused'],
      [
        'payment-outcome-unknown',
        () => paymentRequired('next', `${problems}/payment-outcome-unknown`),
        'unknown',
      ],
      ['a 402 with a Receipt', () => paymentRequired('next', undefined, receiptHeaders), 'unknown'],
    ] as const)('status: %s is %s', async (_name, answer, status) => {
      const { mppx } = setup([answer], { onChallenge: async () => false })
      const { payment } = await mppx.fetchWithReceipt(url, init)
      expect(payment).toMatchObject({
        challenge: { id: 'own' },
        credential: Authorization,
        requirement: { amount: 25n, asset: 'USD' },
        status,
      })
    })

    test('behavior: reports the payment mppx made after it was refused', async () => {
      const { mppx } = setup([() => paymentRequired('next'), () => new Response('ok')])
      const { payment } = await mppx.fetchWithReceipt(url, init)
      expect(payment).toMatchObject({ challenge: { id: 'next' }, status: 'paid' })
    })

    test('error: a failed request hands it back, and a canceled one paid nothing', async () => {
      const failure = new TypeError('fetch failed')
      const { fetch, mppx } = setup([])
      fetch.mockImplementation(async (_input, init) => {
        init?.signal?.throwIfAborted()
        throw failure
      })
      await expect(mppx.fetchWithReceipt(url, init)).rejects.toMatchObject({
        cause: failure,
        credential: Authorization,
        name: 'PaymentOutcomeUnknownError',
      })
      const reason = new Error('canceled')
      await expect(
        mppx.fetchWithReceipt(url, { ...init, signal: AbortSignal.abort(reason) }),
      ).rejects.toBe(reason)
    })
  })

  test('error: canceling a payment after an earlier one was accepted paid nothing more', async () => {
    const controller = new AbortController()
    const reason = new Error('canceled')
    const answers = [
      () => paymentRequired('paid', `${problems}/payment-outcome-unknown`),
      () => new Response('opened'),
    ]
    const { fetch, mppx } = setup([], {
      maxPaymentRetries: 3,
      methods: [
        MethodResponse.register(
          Method.toClient(mock, {
            createCredential: async ({ challenge }) =>
              Credential.serialize({ challenge, payload: { token: 'secret' } }),
          }),
          async ({ refetch, response }) => (refetch ? refetch() : response),
        ),
      ],
    })
    let unpaid = 0
    fetch.mockImplementation(async (input, init) => {
      init?.signal?.throwIfAborted()
      if (new Request(input, init).headers.has('Authorization')) return answers.shift()!()
      return paymentRequired(unpaid++ ? 'second' : 'paid')
    })
    mppx.on('credential.created', ({ challenge }) => {
      if (challenge.id === 'second') controller.abort(reason)
    })
    await expect(mppx.fetchWithReceipt(url, { signal: controller.signal })).rejects.toBe(reason)
    expect(answers).toHaveLength(0)
  })

  test('error: a request canceled before its Credential is sent paid nothing', async () => {
    const controller = new AbortController()
    const reason = new Error('canceled')
    const { fetch, mppx } = setup([])
    fetch.mockImplementation(async (input, init) => {
      init?.signal?.throwIfAborted()
      return new Request(input, init).headers.has('Authorization')
        ? new Response('ok')
        : paymentRequired()
    })
    mppx.on('credential.created', () => controller.abort(reason))
    await expect(mppx.fetchWithReceipt(url, { signal: controller.signal })).rejects.toBe(reason)
  })

  test.each(['payment-outcome-unknown', 'payment-expired'])(
    'error: canceling a resend after %s keeps the Credential already sent',
    async (type) => {
      const controller = new AbortController()
      const reason = new Error('canceled')
      const { fetch, mppx } = setup([], { maxPaymentRetries: 3 })
      let paid = 0
      fetch.mockImplementation(async (input, init) => {
        init?.signal?.throwIfAborted()
        if (!new Request(input, init).headers.has('Authorization')) return paymentRequired()
        paid++
        return Response.json(
          { type: `https://paymentauth.org/problems/${type}` },
          {
            headers: {
              'Content-Type': 'application/problem+json',
              'WWW-Authenticate': paymentRequired().headers.get('WWW-Authenticate')!,
            },
            status: 402,
          },
        )
      })
      let created = 0
      mppx.on('credential.created', () => {
        if (++created === 2) controller.abort(reason)
      })
      const error = await mppx
        .fetchWithReceipt(url, { signal: controller.signal })
        .catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
      expect(error).toMatchObject({ cause: reason, credential: expect.any(String) })
      expect(paid).toBe(1)
    },
  )

  test.each([1, 3])(
    'error: keeps the Credential when an observed 402 body breaks off, with %i retries',
    async (maxPaymentRetries) => {
      const cause = new Error('connection lost')
      const { mppx } = setup(
        Array.from({ length: maxPaymentRetries }, () => () => {
          const { headers } = paymentRequired('paid', `${problems}/payment-expired`)
          const body = new ReadableStream({ pull: (controller) => controller.error(cause) })
          return new Response(body, { headers, status: 402 })
        }),
        { maxPaymentRetries },
      )
      mppx.on('payment.failed', () => {})
      const error = await mppx.fetchWithReceipt(url).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
      expect(error).toMatchObject({ cause, credential: expect.any(String) })
    },
  )

  test('error: refuses to pay an MCP tool call', async () => {
    const { fetch, mppx } = setup([])
    fetch.mockImplementation(async () =>
      Response.json({
        error: { code: -32042, data: { challenges: [offer('mcp')], httpStatus: 402 }, message: '' },
        id: 1,
        jsonrpc: '2.0',
      }),
    )
    const call = mppx.fetchWithReceipt(url, {
      body: JSON.stringify({ id: 1, jsonrpc: '2.0', method: 'tools/call', params: { name: 'a' } }),
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      },
      method: 'POST',
    })
    await expect(call).rejects.toThrow('McpClient.wrap')
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
