import { Challenge, Credential, Method, z } from 'mppx'
import { type Fetch, Mppx, type Spend } from 'mppx/client'
import { expect, test, vi } from 'vp/test'

const mock = Method.from({
  name: 'mock',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string() }),
  },
})

const challenge = Challenge.from({
  id: 'challenge-id',
  intent: 'charge',
  method: 'mock',
  realm: 'example.test',
  request: { amount: '1', currency: 'USD' },
})

function setup(onChallenge: Parameters<typeof Mppx.create>[0]['onChallenge']) {
  const createCredential = vi.fn(async () =>
    Credential.serialize({ challenge, payload: { token: 'paid' } }),
  )
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
    new Headers(init?.headers).has('Authorization')
      ? new Response('paid', { status: 200 })
      : new Response(null, {
          status: 402,
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        }),
  )
  const mppx = Mppx.create({
    fetch: fetch as typeof globalThis.fetch,
    methods: [Method.toClient(mock, { createCredential })],
    onChallenge,
    polyfill: false,
  })
  return { createCredential, fetch, mppx }
}

test('onChallenge returning false declines: nothing is paid and the 402 is returned', async () => {
  const onChallenge = vi.fn(async () => false as const)
  const { createCredential, fetch, mppx } = setup(onChallenge)

  const response = await mppx.fetch('https://example.test/paid')

  expect(response.status).toBe(402)
  expect(onChallenge).toHaveBeenCalledWith(
    expect.objectContaining({ id: challenge.id }),
    expect.anything(),
  )
  expect(createCredential).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledTimes(1)
})

test('onChallenge returning undefined approves the default payment', async () => {
  const onChallenge = vi.fn(async () => undefined)
  const { createCredential, fetch, mppx } = setup(onChallenge)

  const response = await mppx.fetch('https://example.test/paid')

  expect(response.status).toBe(200)
  expect(onChallenge).toHaveBeenCalledTimes(1)
  expect(createCredential).toHaveBeenCalledTimes(1)
  expect(fetch).toHaveBeenCalledTimes(2)
})

test('onChallenge and authorize get the request being paid', async () => {
  const controller = new AbortController()
  const { createCredential } = setup(undefined)
  const authorize = vi.fn((_plan: Spend.Plan, _context: Spend.Context) => {})
  const onChallenge = vi.fn(
    async (_challenge: Challenge.Challenge, _helpers: Fetch.from.OnChallengeHelpers) => undefined,
  )
  const final = 'https://example.test/final?q=1'
  const mppx = Mppx.create({
    authorize,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new Request(input, init).headers.has('Authorization')) return new Response('paid')
      const response = new Response(null, {
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        status: 402,
      })
      // The server redirected within its origin before asking for payment.
      return Object.defineProperties(response, {
        redirected: { value: true },
        url: { value: final },
      })
    }) as typeof globalThis.fetch,
    methods: [Method.toClient(mock, { createCredential })],
    onChallenge,
    polyfill: false,
  })

  const init = { signal: controller.signal }
  expect((await mppx.fetch('https://example.test/paid', init)).status).toBe(200)

  const request = { method: 'GET', url: final }
  const requirement = { amount: 1n, asset: 'USD', method: 'mock', network: 'mock' }
  expect(onChallenge.mock.calls[0]![1]).toMatchObject({
    request,
    requirement,
    signal: controller.signal,
  })
  expect(authorize.mock.calls[0]![0].requirement).toMatchObject(requirement)
  expect(authorize.mock.calls[0]![1]).toMatchObject({ request, signal: controller.signal })
})

test('authorize gets the request of a replacement Credential and of prepared payments', async () => {
  const { createCredential } = setup(undefined)
  const authorize = vi.fn((_plan: Spend.Plan, _context: Spend.Context) => {})
  const other = Challenge.from({
    ...challenge,
    id: 'other',
    request: { amount: '2', currency: 'USD' },
  })
  const create = (onChallenge?: Parameters<typeof Mppx.create>[0]['onChallenge']) =>
    Mppx.create({
      authorize,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
        new Request(input, init).headers.has('Authorization')
          ? new Response('paid')
          : new Response(null, {
              headers: {
                'WWW-Authenticate': [challenge, other].map(Challenge.serialize).join(', '),
              },
              status: 402,
            })) as typeof globalThis.fetch,
      methods: [Method.toClient(mock, { createCredential })],
      onChallenge,
      polyfill: false,
    })
  const url = 'https://example.test/paid'
  const request = { method: 'POST', url }

  await create(async () =>
    Credential.serialize({ challenge: other, payload: { token: 'other' } }),
  ).fetch(url, { method: 'post' })
  expect(authorize.mock.lastCall![0].requirement.amount).toBe(2n)
  expect(authorize.mock.lastCall![1].request).toEqual(request)

  const prepared = await create().prepareRequest(url, { method: 'POST' }, { requirePayment: true })
  await prepared.payment.createCredential()
  expect(authorize.mock.lastCall![1].request).toEqual(request)

  const response = await create().rawFetch(url)
  const payment = await create().preparePayment(response, { request: new Request(url) as never })
  await payment.createCredential()
  expect(authorize.mock.lastCall![1].request).toEqual({ method: 'GET', url })

  // Without the Request that was sent, or after a redirect, its method isn't known.
  const redirected = Object.defineProperty(await create().rawFetch(url), 'redirected', {
    value: true,
  })
  const unknown: [Response, unknown][] = [
    [await create().rawFetch(url), undefined],
    [await create().rawFetch(url), { signal: new AbortController().signal }],
    [await create().rawFetch(url), { method: () => 'custom', url }],
    [redirected, new Request(url, { method: 'POST' })],
  ]
  for (const [response, request] of unknown) {
    await create().createCredential(response, undefined, { request: request as never })
    expect(authorize.mock.lastCall![1]).not.toHaveProperty('request')
  }
  // A runtime can lack Request altogether.
  const unpaid = await create().rawFetch(url)
  const mppx = create()
  vi.stubGlobal('Request', undefined)
  try {
    await mppx.createCredential(unpaid, undefined, { request: url as never })
    expect(authorize.mock.lastCall![1]).not.toHaveProperty('request')
  } finally {
    vi.unstubAllGlobals()
  }
})

test.each([
  ['outside a browser', undefined],
  ['in a browser', { href: 'https://app.example/', origin: 'https://app.example' }],
])(
  'onChallenge gets a relative URL as given when no response URL resolves it, %s',
  async (_, at) => {
    vi.stubGlobal('location', at)
    const onChallenge = vi.fn(
      async (_challenge: Challenge.Challenge, _helpers: Fetch.from.OnChallengeHelpers) => undefined,
    )
    const { mppx } = setup(onChallenge)
    try {
      expect((await mppx.fetch('/paid')).status).toBe(200)
    } finally {
      vi.unstubAllGlobals()
    }
    expect(onChallenge.mock.calls[0]![1].request).toEqual({ method: 'GET', url: '/paid' })
  },
)
