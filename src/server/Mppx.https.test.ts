import { Challenge, Credential, Method, z } from 'mppx'
import { Mppx } from 'mppx/server'
import { afterEach, describe, expect, test, vi } from 'vp/test'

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
      verify: async () => ({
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
    ['http://example.test/paid', { Forwarded: 'for=192.0.2.60;proto=https' }],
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

  test('requireHttps: false overrides MPP_REQUIRE_HTTPS', async () => {
    vi.stubEnv('MPP_REQUIRE_HTTPS', '1')
    const { mppx } = setup({ requireHttps: false })
    const result = await mppx.alpha.charge(options)(new Request('http://example.test/paid'))
    if (result.status !== 402) throw new Error()
    expect(Challenge.fromResponse(result.challenge).method).toBe('alpha')
  })
})
