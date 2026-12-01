import { Challenge, Credential, Method, z } from 'mppx'
import { Mppx } from 'mppx/client'
import { afterEach, describe, expect, test, vi } from 'vp/test'

import * as Fetch from './internal/Fetch.js'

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

afterEach(() => {
  vi.unstubAllEnvs()
})

function setup() {
  const createCredential = vi.fn(async () =>
    Credential.serialize({ challenge, payload: { token: 'paid' } }),
  )
  const credentials: string[] = []
  const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get('Authorization')
    if (authorization) {
      credentials.push(authorization)
      return new Response('paid', { status: 200 })
    }
    return new Response(null, {
      status: 402,
      headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
    })
  }) as unknown as typeof globalThis.fetch
  const methods = [Method.toClient(mock, { createCredential })] as const
  return { createCredential, credentials, fetch, methods }
}

describe('requireHttps', () => {
  test('default: pays over plain HTTP', async () => {
    const { credentials, fetch, methods } = setup()
    const response = await Fetch.from({ fetch, methods })('http://example.test/paid')
    expect(response.status).toBe(200)
    expect(credentials).toHaveLength(1)
  })

  test('refuses to send a Credential over plain HTTP, before creating it', async () => {
    const { createCredential, credentials, fetch, methods } = setup()
    const paid = Fetch.from({ fetch, methods, requireHttps: true })
    await expect(paid('http://example.test/paid')).rejects.toThrow(
      'Refusing to send payment credential over plain HTTP to http://example.test: HTTPS is required.',
    )
    expect(createCredential).not.toHaveBeenCalled()
    expect(credentials).toEqual([])
  })

  test.each([
    'https://example.test/paid',
    'http://localhost:3000/paid',
    'http://127.0.0.1:3000/paid',
    'http://[::1]:3000/paid',
  ])('pays %s', async (url) => {
    const { credentials, fetch, methods } = setup()
    const response = await Fetch.from({ fetch, methods, requireHttps: true })(url)
    expect(response.status).toBe(200)
    expect(credentials).toHaveLength(1)
  })

  test('MPP_REQUIRE_HTTPS=1 turns it on, and requireHttps: false overrides it', async () => {
    vi.stubEnv('MPP_REQUIRE_HTTPS', '1')
    const { credentials, fetch, methods } = setup()
    await expect(Fetch.from({ fetch, methods })('http://example.test/paid')).rejects.toThrow(
      'HTTPS is required',
    )
    const response = await Fetch.from({ fetch, methods, requireHttps: false })(
      'http://example.test/paid',
    )
    expect(response.status).toBe(200)
    expect(credentials).toHaveLength(1)
  })

  test('Mppx.create: fetch and prepareRequest refuse plain HTTP', async () => {
    const { createCredential, credentials, fetch, methods } = setup()
    const mppx = Mppx.create({ fetch, methods, polyfill: false, requireHttps: true })
    await expect(mppx.fetch('http://example.test/paid')).rejects.toThrow('HTTPS is required')
    await expect(mppx.prepareRequest('http://example.test/paid')).rejects.toThrow(
      'HTTPS is required',
    )
    expect(createCredential).not.toHaveBeenCalled()
    expect(credentials).toEqual([])
    expect((await mppx.fetch('https://example.test/paid')).status).toBe(200)
  })

  test('prepareRequest: refuses a Challenge reached through a plain HTTP redirect', async () => {
    const { createCredential, methods } = setup()
    const requested: string[] = []
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      const request = new Request(input)
      requested.push(request.url)
      if (new URL(request.url).pathname === '/start')
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://payee.test/paid' },
        })
      if (request.headers.has('Authorization')) return new Response('paid', { status: 200 })
      return new Response(null, {
        status: 402,
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
      })
    }) as unknown as typeof globalThis.fetch
    const mppx = Mppx.create({ fetch, methods, polyfill: false, requireHttps: true })

    await expect(mppx.prepareRequest('http://example.test/start')).rejects.toThrow(
      'Refusing to send payment credential over plain HTTP to http://example.test: HTTPS is required.',
    )
    expect(requested).toEqual(['http://example.test/start', 'https://payee.test/paid'])
    expect(createCredential).not.toHaveBeenCalled()

    // A loopback hop stays allowed.
    const prepared = await mppx.prepareRequest('http://localhost:3000/start')
    expect(prepared.redirects).toEqual([
      { from: 'http://localhost:3000/start', status: 302, to: 'https://payee.test/paid' },
    ])
    expect(prepared.payment).toBeDefined()
  })

  test('pays the URL it checked when the caller changes its URL object meanwhile', async () => {
    const url = new URL('https://example.test/paid')
    const sent: string[] = []
    const createCredential = vi.fn(async () => {
      url.protocol = 'http:'
      return Credential.serialize({ challenge, payload: { token: 'paid' } })
    })
    const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(String(input))
      if (new Headers(init?.headers).has('Authorization')) return new Response('paid')
      return new Response(null, {
        status: 402,
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
      })
    }) as unknown as typeof globalThis.fetch
    const methods = [Method.toClient(mock, { createCredential })] as const
    const response = await Fetch.from({ fetch, methods, requireHttps: true })(url)
    expect(response.status).toBe(200)
    expect(sent).toEqual(['https://example.test/paid', 'https://example.test/paid'])
  })

  test('refuses a relative URL outside a browser with an HTTPS error', async () => {
    const { createCredential, credentials, fetch, methods } = setup()
    const paid = Fetch.from({ fetch, methods, requireHttps: true })
    await expect(paid('/paid')).rejects.toThrow(
      'Refusing to send payment credential to relative URL "/paid": HTTPS is required and its scheme is unknown.',
    )
    expect(createCredential).not.toHaveBeenCalled()
    expect(credentials).toEqual([])
  })

  test('preparePayment and createCredential refuse a Response from plain HTTP', async () => {
    const { createCredential, methods } = setup()
    const mppx = Mppx.create({ methods, polyfill: false, requireHttps: true })
    const challengeResponse = (url: string) => {
      const response = new Response(null, {
        status: 402,
        headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
      })
      Object.defineProperty(response, 'url', { value: url })
      return response
    }

    await expect(
      mppx.preparePayment(challengeResponse('http://example.test/paid')),
    ).rejects.toThrow(
      'Refusing to send payment credential over plain HTTP to http://example.test: HTTPS is required.',
    )
    await expect(
      mppx.createCredential(challengeResponse('http://example.test/paid')),
    ).rejects.toThrow('HTTPS is required')
    expect(createCredential).not.toHaveBeenCalled()

    expect(await mppx.createCredential(challengeResponse('https://example.test/paid'))).toMatch(
      /^Payment /,
    )
    expect(await mppx.createCredential(challengeResponse('http://localhost:3000/paid'))).toMatch(
      /^Payment /,
    )
    // A constructed Response has no URL to check.
    expect(await mppx.createCredential(challengeResponse(''))).toMatch(/^Payment /)
  })

  test('Mppx.create: MPP_REQUIRE_HTTPS=1 turns it on', async () => {
    vi.stubEnv('MPP_REQUIRE_HTTPS', '1')
    const { fetch, methods } = setup()
    const mppx = Mppx.create({ fetch, methods, polyfill: false })
    await expect(mppx.fetch('http://example.test/paid')).rejects.toThrow('HTTPS is required')
  })
})
