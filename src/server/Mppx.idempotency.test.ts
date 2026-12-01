import { Hono } from 'hono'
import { Challenge, Credential, Errors, Method, z } from 'mppx'
import { payment } from 'mppx/hono'
import { Mppx, Store } from 'mppx/server'
import { afterEach, describe, expect, test, vi } from 'vp/test'

const secretKey = 'test-secret-key-test-secret-key-32'
const realm = 'example.test'
const options = { amount: '1', currency: 'USD', expires: '2099-01-01T00:00:00Z' }

afterEach(() => {
  vi.useRealTimers()
})

function setup(idempotency: Partial<Mppx.IdempotencyOptions> | false = {}) {
  const verify = vi.fn(async () => ({
    method: 'mock',
    status: 'success' as const,
    reference: 'paid',
    timestamp: new Date().toISOString(),
  }))
  const method = Method.toServer(
    Method.from({
      name: 'mock',
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      },
    }),
    { verify },
  )
  const store = Store.memory()
  const mppx = Mppx.create({ methods: [method], realm, secretKey })
  const handler = mppx.charge({
    ...options,
    ...(idempotency ? { idempotency: { store, ...idempotency } } : {}),
  })
  let runs = 0
  /** Serves `request` as a route would: the paid handler runs only on the 200 branch. */
  async function serve(request: Request, body?: (run: number) => Response) {
    const result = await handler(request)
    if (result.status === 402) return result.challenge
    runs++
    return result.withReceipt(body ? body(runs) : Response.json({ run: runs }))
  }
  return { handler, mppx, runs: () => runs, serve, store, verify }
}

function request(
  parameters: {
    body?: string | undefined
    challenge?: Challenge.Challenge | undefined
    key?: string | undefined
    token?: string | undefined
  } = {},
) {
  const { body, challenge, key, token = 'valid' } = parameters
  const headers = new Headers()
  if (challenge)
    headers.set('Authorization', Credential.serialize({ challenge, payload: { token } }))
  if (key) headers.set('Idempotency-Key', key)
  return new Request('https://example.test/orders', {
    body: body ?? null,
    headers,
    method: body === undefined ? 'GET' : 'POST',
  })
}

describe('idempotency', () => {
  test('answers a duplicate with the stored response without settling or running again', async () => {
    const { mppx, runs, serve, verify } = setup()
    const challenge = await mppx.challenge.mock.charge(options)
    const first = await serve(request({ body: '{"item":1}', challenge, key: 'order-1' }))
    expect(first.status).toBe(200)
    const body = await first.text()
    const receipt = first.headers.get('Payment-Receipt')
    expect(receipt).toBeTypeOf('string')

    const duplicate = await serve(request({ body: '{"item":1}', challenge, key: 'order-1' }))
    expect(duplicate.status).toBe(200)
    expect(await duplicate.text()).toBe(body)
    expect(duplicate.headers.get('Payment-Receipt')).toBe(receipt)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(runs()).toBe(1)
  })

  test('answers a duplicate on the non-200 branch, so a direct caller sends it as is', async () => {
    const { handler, mppx, serve } = setup()
    const challenge = await mppx.challenge.mock.charge(options)
    await (await serve(request({ challenge, key: 'order-1' }))).text()
    const result = await handler(request({ challenge, key: 'order-1' }))
    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error('expected the stored response')
    expect(result.challenge.status).toBe(200)
    expect(await result.challenge.json()).toEqual({ run: 1 })
  })

  test('is off by default', async () => {
    const { mppx, runs, serve, verify } = setup(false)
    const challenge = await mppx.challenge.mock.charge(options)
    await (await serve(request({ challenge, key: 'order-1' }))).text()
    const second = await serve(request({ challenge, key: 'order-1' }))
    expect(await second.json()).toEqual({ run: 2 })
    expect(verify).toHaveBeenCalledTimes(2)
    expect(runs()).toBe(2)
  })

  test('ignores requests without an Idempotency-Key', async () => {
    const { mppx, serve, store, verify } = setup()
    const challenge = await mppx.challenge.mock.charge(options)
    await (await serve(request({ challenge }))).text()
    expect(await (await serve(request({ challenge }))).json()).toEqual({ run: 2 })
    expect(verify).toHaveBeenCalledTimes(2)
    const put = vi.spyOn(store, 'put')
    await (await serve(request({ challenge }))).text()
    expect(put).not.toHaveBeenCalled()
  })

  test('rejects the key with another request body with 422', async () => {
    const { mppx, runs, serve, verify } = setup()
    const challenge = await mppx.challenge.mock.charge(options)
    await (await serve(request({ body: '{"item":1}', challenge, key: 'order-1' }))).text()
    const other = await serve(request({ body: '{"item":2}', challenge, key: 'order-1' }))
    expect(other.status).toBe(422)
    expect(other.headers.get('Content-Type')).toBe('application/problem+json')
    expect(await other.json()).toMatchObject({ status: 422, title: 'Idempotency-Key reused' })
    expect(verify).toHaveBeenCalledTimes(1)
    expect(runs()).toBe(1)
  })

  test('rejects the key with another Credential with 422, without settling it', async () => {
    const { mppx, serve, verify } = setup()
    const first = await mppx.challenge.mock.charge(options)
    const second = await mppx.challenge.mock.charge(options)
    await (await serve(request({ challenge: first, key: 'order-1' }))).text()
    const other = await serve(request({ challenge: second, key: 'order-1' }))
    expect(other.status).toBe(422)
    expect(verify).toHaveBeenCalledTimes(1)
  })

  test('answers a duplicate that arrives while the first is in progress with 409', async () => {
    const { handler, mppx, runs, serve, verify } = setup()
    const challenge = await mppx.challenge.mock.charge(options)
    const first = await handler(request({ challenge, key: 'order-1' }))
    expect(first.status).toBe(200)

    const duplicate = await serve(request({ challenge, key: 'order-1' }))
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toMatchObject({ status: 409, title: 'Request in progress' })
    expect(verify).toHaveBeenCalledTimes(1)
    expect(runs()).toBe(0)
  })

  test('settles once for concurrent duplicates', async () => {
    const { mppx, runs, serve, verify } = setup()
    const challenge = await mppx.challenge.mock.charge(options)
    const responses = await Promise.all(
      Array.from({ length: 5 }, () => serve(request({ challenge, key: 'order-1' }))),
    )
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409, 409, 409, 409])
    expect(verify).toHaveBeenCalledTimes(1)
    expect(runs()).toBe(1)
  })

  test('releases the key when the payment fails', async () => {
    const { mppx, serve, verify } = setup()
    verify.mockRejectedValueOnce(new Errors.VerificationFailedError({ reason: 'declined' }))
    const challenge = await mppx.challenge.mock.charge(options)
    const failed = await serve(request({ challenge, key: 'order-1' }))
    expect(failed.status).toBe(402)
    const retry = await serve(request({ challenge, key: 'order-1' }))
    expect(retry.status).toBe(200)
    expect(verify).toHaveBeenCalledTimes(2)
  })

  test('does not store a response larger than maxBodySize', async () => {
    const { mppx, runs, serve } = setup({ maxBodySize: 4 })
    const challenge = await mppx.challenge.mock.charge(options)
    const first = await serve(request({ challenge, key: 'order-1' }), () => new Response('12345'))
    expect(await first.text()).toBe('12345')
    const duplicate = await serve(request({ challenge, key: 'order-1' }))
    expect(duplicate.status).toBe(409)
    expect(await duplicate.json()).toMatchObject({ title: 'Response not stored' })
    expect(runs()).toBe(1)
  })

  test('stores an empty response', async () => {
    const { mppx, serve } = setup()
    const challenge = await mppx.challenge.mock.charge(options)
    await serve(request({ challenge, key: 'order-1' }), () => new Response(null, { status: 204 }))
    await vi.waitFor(async () => {
      const duplicate = await serve(request({ challenge, key: 'order-1' }))
      expect(duplicate.status).toBe(204)
    })
  })

  test('frees the key after ttl', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { mppx, runs, serve } = setup({ ttl: 1_000 })
    const challenge = await mppx.challenge.mock.charge(options)
    await (await serve(request({ challenge, key: 'order-1' }))).text()
    vi.setSystemTime(Date.now() + 1_001)
    const after = await serve(request({ challenge, key: 'order-1' }))
    expect(await after.json()).toEqual({ run: 2 })
    expect(runs()).toBe(2)
  })

  test('skips the route handler for a duplicate behind the Hono middleware', async () => {
    const { mppx, verify } = setup(false)
    const store = Store.memory()
    let runs = 0
    const app = new Hono()
    app.post('/orders', payment(mppx.charge, { ...options, idempotency: { store } }), (c) => {
      runs++
      return c.json({ run: runs })
    })
    const send = (headers: Record<string, string> = {}) =>
      app.request('https://example.test/orders', { body: '{"item":1}', headers, method: 'POST' })
    const challenge = Challenge.fromResponse(await send())
    const headers = {
      Authorization: Credential.serialize({ challenge, payload: { token: 'valid' } }),
      'Idempotency-Key': 'order-1',
    }
    const first = await send(headers)
    expect(await first.json()).toEqual({ run: 1 })
    const duplicate = await send(headers)
    expect(duplicate.status).toBe(200)
    expect(await duplicate.json()).toEqual({ run: 1 })
    expect(duplicate.headers.get('Payment-Receipt')).toBe(first.headers.get('Payment-Receipt'))
    expect(verify).toHaveBeenCalledTimes(1)
    expect(runs).toBe(1)
  })

  test('validates its options', () => {
    const { mppx } = setup()
    const store = Store.memory()
    expect(() => mppx.charge({ ...options, idempotency: { store, ttl: 0 } })).toThrow(RangeError)
    expect(() => mppx.charge({ ...options, idempotency: { maxBodySize: -1, store } })).toThrow(
      RangeError,
    )
    expect(() =>
      mppx.charge({ ...options, idempotency: { store: {} as Store.AtomicStore } }),
    ).toThrow(TypeError)
  })
})
