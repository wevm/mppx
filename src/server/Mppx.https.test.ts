import { Challenge, Credential, Method, Store, z } from 'mppx'
import { Mppx } from 'mppx/server'
import { afterEach, describe, expect, test, vi } from 'vp/test'

import {
  createSessionReceipt,
  serializeSessionReceipt,
} from '../tempo/session/precompile/Protocol.js'
import * as Ws from '../tempo/session/server/Ws.js'

const secretKey = 'test-secret-key-test-secret-key-32'
const realm = 'example.test'
const options = { amount: '1', currency: 'USD' }

afterEach(() => {
  vi.unstubAllEnvs()
})

function method<const name extends string>(name: name) {
  return Method.toServer(
    Method.from({
      name,
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      },
    }),
    {
      broadcast: async () => ({
        method: name,
        status: 'success' as const,
        reference: 'paid',
        timestamp: new Date().toISOString(),
      }),
    },
  )
}

function setup(config: { requireHttps?: boolean } = {}) {
  const alpha = method('alpha')
  const beta = method('beta')
  const mppx = Mppx.create({ ...config, methods: [alpha, beta], realm, secretKey })
  return { alpha, beta, mppx }
}

async function expectRefused(result: { status: number; challenge?: unknown }) {
  expect(result.status).toBe(402)
  const response = result.challenge as Response
  expect(response.status).toBe(400)
  expect(response.headers.get('WWW-Authenticate')).toBeNull()
  expect(((await response.json()) as { detail: string }).detail).toBe(
    'Bad request: Payment requires HTTPS.',
  )
}

describe('requireHttps', () => {
  test('default: issues Challenges over plain HTTP', async () => {
    const { mppx } = setup()
    const result = await mppx.alpha.charge(options)(new Request('http://example.test/paid'))
    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    expect(result.challenge.status).toBe(402)
    expect(result.challenge.headers.get('WWW-Authenticate')).toContain('method="alpha"')
  })

  test('refuses to issue a Challenge over plain HTTP', async () => {
    const { mppx } = setup({ requireHttps: true })
    await expectRefused(await mppx.alpha.charge(options)(new Request('http://example.test/paid')))
  })

  test('refuses a Credential sent over plain HTTP without verifying it', async () => {
    const { mppx } = setup({ requireHttps: true })
    const challenge = await mppx.challenge.alpha.charge(options)
    const request = new Request('http://example.test/paid', {
      headers: { Authorization: Credential.serialize({ challenge, payload: { token: 'paid' } }) },
    })
    await expectRefused(await mppx.alpha.charge(options)(request))
  })

  test.each([
    ['https://example.test/paid', {}],
    ['http://localhost:3000/paid', {}],
    ['http://127.0.0.1:3000/paid', {}],
    ['http://[::1]:3000/paid', {}],
    ['http://example.test/paid', { 'X-Forwarded-Proto': 'https' }],
    ['http://example.test/paid', { 'X-Forwarded-Proto': 'HTTPS, http' }],
  ])('issues a Challenge to %s with %j', async (url, headers) => {
    const { mppx } = setup({ requireHttps: true })
    const result = await mppx.alpha.charge(options)(new Request(url, { headers }))
    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    expect(result.challenge.status).toBe(402)
    expect(result.challenge.headers.get('WWW-Authenticate')).toContain('method="alpha"')
  })

  test('accepts a Credential over HTTPS', async () => {
    const { mppx } = setup({ requireHttps: true })
    const challenge = await mppx.challenge.alpha.charge(options)
    const request = new Request('https://example.test/paid', {
      headers: { Authorization: Credential.serialize({ challenge, payload: { token: 'paid' } }) },
    })
    expect((await mppx.alpha.charge(options)(request)).status).toBe(200)
  })

  test('compose refuses before any offer issues a Challenge', async () => {
    const { alpha, beta, mppx } = setup({ requireHttps: true })
    const handler = mppx.compose([alpha, options], [beta, options])
    await expectRefused(await handler(new Request('http://example.test/paid')))
    await expectRefused(
      await Mppx.compose(
        mppx.alpha.charge(options),
        mppx.beta.charge(options),
      )(new Request('http://example.test/paid')),
    )
    const result = await handler(new Request('https://example.test/paid'))
    if (result.status !== 402) throw new Error()
    expect(result.challenge.headers.get('WWW-Authenticate')).toContain('method="beta"')
  })

  test('MPP_REQUIRE_HTTPS=1 turns it on', async () => {
    vi.stubEnv('MPP_REQUIRE_HTTPS', '1')
    const { mppx } = setup()
    await expectRefused(await mppx.alpha.charge(options)(new Request('http://example.test/paid')))
  })

  describe('Ws.serve', () => {
    const channelId = `0x${'11'.repeat(32)}` as const

    /** Sends one in-band authorization frame over a socket served at `url` and returns its answer. */
    async function authorize(url: string, secure?: boolean) {
      const socketMethod = Method.toServer(
        Method.from({
          name: 'socket',
          intent: 'session',
          schema: {
            credential: { payload: z.object({ action: z.string(), channelId: z.string() }) },
            request: z.object({ amount: z.string(), currency: z.string() }),
          },
        }),
        {
          broadcast: async () => ({
            method: 'socket',
            status: 'success' as const,
            reference: 'paid',
            timestamp: new Date().toISOString(),
          }),
        },
      )
      const mppx = Mppx.create({ methods: [socketMethod], realm, requireHttps: true, secretKey })
      const route = mppx.socket.session(options)
      const challenge = await mppx.challenge.socket.session(options)
      const sent: string[] = []
      const listeners = new Set<(data: unknown) => void>()
      const socket: Ws.Socket = {
        bufferedAmount: 0,
        close() {},
        off: (_type: string, listener: (data: unknown) => void) => void listeners.delete(listener),
        on: (type: string, listener: (data: unknown) => void) =>
          void (type === 'message' && listeners.add(listener)),
        send: (data: string) => void sent.push(data),
      } as never
      await Ws.serve({
        amount: options.amount,
        generate: async function* () {},
        // The route's own answer, with a session Receipt for the socket.
        route: async (request) => {
          const result = await route(request)
          if (result.status === 402) return result
          return {
            status: 200,
            withReceipt(response = new Response(null, { status: 204 })) {
              const receipt = createSessionReceipt({
                acceptedCumulative: 1n,
                challengeId: challenge.id,
                channelId,
                spent: 0n,
                units: 0,
              })
              response.headers.set('Payment-Receipt', serializeSessionReceipt(receipt))
              return response
            },
          }
        },
        ...(secure !== undefined && { secure }),
        socket,
        store: Store.memory(),
        url,
      })
      const credential = Credential.serialize({
        challenge,
        payload: { action: 'topUp', channelId },
      })
      for (const listener of listeners) listener(Ws.formatAuthorizationMessage(credential))
      await expect.poll(() => sent.length).toBeGreaterThan(0)
      return Ws.parseMessage(sent[0]!)
    }

    test.each(['wss://example.test/stream', 'ws://localhost:3000/stream'])(
      'accepts in-band Credentials on %s',
      async (url) => {
        expect((await authorize(url))?.mpp).toBe('payment-receipt')
      },
    )

    test('accepts in-band Credentials on a ws: URL the server declares secure', async () => {
      // A TLS-terminating proxy in front of a server that sees only ws:.
      expect((await authorize('ws://example.test/stream', true))?.mpp).toBe('payment-receipt')
    })

    test('refuses in-band Credentials on a wss: URL the server declares not secure', async () => {
      expect(await authorize('wss://example.test/stream', false)).toMatchObject({
        mpp: 'payment-error',
        status: 400,
      })
    })

    test('refuses in-band Credentials on a plain ws: URL', async () => {
      const message = await authorize('ws://example.test/stream')
      expect(message).toMatchObject({ mpp: 'payment-error', status: 400 })
      expect(JSON.stringify(message)).toContain('Payment requires HTTPS')
    })
  })

  test('requireHttps: false overrides MPP_REQUIRE_HTTPS', async () => {
    vi.stubEnv('MPP_REQUIRE_HTTPS', '1')
    const { mppx } = setup({ requireHttps: false })
    const result = await mppx.alpha.charge(options)(new Request('http://example.test/paid'))
    if (result.status !== 402) throw new Error()
    expect(Challenge.fromResponse(result.challenge).method).toBe('alpha')
  })
})
