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

  test('Mppx.create: MPP_REQUIRE_HTTPS=1 turns it on', async () => {
    vi.stubEnv('MPP_REQUIRE_HTTPS', '1')
    const { fetch, methods } = setup()
    const mppx = Mppx.create({ fetch, methods, polyfill: false })
    await expect(mppx.fetch('http://example.test/paid')).rejects.toThrow('HTTPS is required')
  })
})
