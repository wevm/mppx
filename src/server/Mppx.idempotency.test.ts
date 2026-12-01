import express from 'express'
import { Hono } from 'hono'
import { Challenge, Credential, Errors, Method, z } from 'mppx'
import { evm as clientEvm, Mppx as ClientMppx } from 'mppx/client'
import { payment as expressPayment } from 'mppx/express'
import { payment } from 'mppx/hono'
import { evm, Mppx, Store, Transport } from 'mppx/server'
import { Types } from 'mppx/x402'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, describe, expect, test, vi } from 'vp/test'
import * as Http from '~test/Http.js'

const secretKey = 'test-secret-key-test-secret-key-32'
const realm = 'example.test'
const options = { amount: '1', currency: 'USD', expires: '2099-01-01T00:00:00Z' }

afterEach(() => {
  vi.useRealTimers()
})

function setup(
  idempotency: Partial<Mppx.IdempotencyOptions> | false = {},
  parameters: {
    route?: Record<string, unknown> | undefined
    transport?: Transport.Http | undefined
  } = {},
) {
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
  const mppx = Mppx.create({
    methods: [method],
    realm,
    secretKey,
    ...(parameters.transport ? { transport: parameters.transport } : {}),
  })
  const handler = mppx.charge({
    ...options,
    ...(parameters.route as {}),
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
    headers?: Record<string, string> | undefined
    key?: string | undefined
    token?: string | undefined
    url?: string | undefined
  } = {},
) {
  const { body, challenge, key, token = 'valid', url = 'https://example.test/orders' } = parameters
  const headers = new Headers(parameters.headers)
  if (challenge)
    headers.set('Authorization', Credential.serialize({ challenge, payload: { token } }))
  if (key) headers.set('Idempotency-Key', key)
  return new Request(url, {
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

  test("scopes the key to the Credential, so another payer's key is neither blocked nor answered", async () => {
    const { mppx, serve, verify } = setup()
    const first = await mppx.challenge.mock.charge(options)
    const second = await mppx.challenge.mock.charge(options)
    await (await serve(request({ challenge: first, key: 'order-1' }))).text()
    const other = await serve(request({ challenge: second, key: 'order-1' }))
    expect(other.status).toBe(200)
    expect(await other.json()).toEqual({ run: 2 })
    expect(verify).toHaveBeenCalledTimes(2)
  })

  test("scopes the key to the route's URL", async () => {
    const { mppx, serve } = setup()
    const challenge = await mppx.challenge.mock.charge(options)
    await (await serve(request({ challenge, key: 'order-1' }))).text()
    const other = await serve(
      request({ challenge, key: 'order-1', url: 'https://example.test/other' }),
    )
    expect(await other.json()).toEqual({ run: 2 })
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

  test('stores an empty response before returning it', async () => {
    const { mppx, serve, store } = setup()
    // A store whose writes land later, as a remote one does.
    const put = store.put
    store.put = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return put(...args)
    }
    const challenge = await mppx.challenge.mock.charge(options)
    const first = await serve(
      request({ challenge, key: 'order-1' }),
      () => new Response(null, { status: 204 }),
    )
    expect(first.status).toBe(204)
    const duplicate = await serve(request({ challenge, key: 'order-1' }))
    expect(duplicate.status).toBe(204)
    expect(duplicate.headers.get('Payment-Receipt')).toBe(first.headers.get('Payment-Receipt'))
  })

  test('writes a pending hold with a store expiry, so the store reclaims it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { handler, mppx, store } = setup({ ttl: 1_000 })
    const put = vi.spyOn(store, 'put')
    const challenge = await mppx.challenge.mock.charge(options)
    // The handler never delivers a response, so the hold is never recorded.
    expect((await handler(request({ challenge, key: 'order-1' }))).status).toBe(200)
    expect(put).toHaveBeenCalledTimes(1)
    const [key, value, putOptions] = put.mock.calls[0]!
    expect(value).toMatchObject({ status: 'pending', type: 'mppx:idempotency' })
    expect(putOptions?.ttlMs).toBeGreaterThan(0)
    expect(putOptions?.ttlMs).toBeLessThanOrEqual(1_000)
    expect(await store.get(key)).not.toBeNull()
    vi.setSystemTime(Date.now() + 1_001)
    expect(await store.get(key)).toBeNull()
  })

  test('answers a request body larger than maxRequestBodySize with 413 before settling', async () => {
    const { mppx, serve, verify } = setup({ maxRequestBodySize: 4 })
    const challenge = await mppx.challenge.mock.charge(options)
    const declared = await serve(request({ body: '12345', challenge, key: 'order-1' }))
    expect(declared.status).toBe(413)
    expect(await declared.json()).toMatchObject({ status: 413, title: 'Request too large' })

    // A streamed body declares no length, so the limit applies as it is read.
    const streamed = new Request('https://example.test/orders', {
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('123'))
          controller.enqueue(new TextEncoder().encode('45'))
          controller.close()
        },
      }),
      duplex: 'half',
      headers: {
        Authorization: Credential.serialize({ challenge, payload: { token: 'valid' } }),
        'Idempotency-Key': 'order-1',
      },
      method: 'POST',
    } as RequestInit)
    expect((await serve(streamed)).status).toBe(413)
    expect(verify).not.toHaveBeenCalled()

    const small = await serve(request({ body: '1234', challenge, key: 'order-1' }))
    expect(small.status).toBe(200)
  })

  test('does not read the body of a request whose Credential payload is invalid', async () => {
    const { mppx, serve, verify } = setup()
    const challenge = await mppx.challenge.mock.charge(options)
    let pulled = false
    const response = await serve(
      new Request('https://example.test/orders', {
        body: new ReadableStream(
          {
            pull(controller) {
              pulled = true
              controller.close()
            },
          },
          { highWaterMark: 0 },
        ),
        duplex: 'half',
        headers: {
          Authorization: Credential.serialize({ challenge, payload: { other: 1 } }),
          'Idempotency-Key': 'order-1',
        },
        method: 'POST',
      } as RequestInit),
    )
    expect(response.status).toBe(402)
    expect(pulled).toBe(false)
    expect(verify).not.toHaveBeenCalled()
  })

  test('records the response of a transport that wraps receipts asynchronously', async () => {
    const http = Transport.http()
    const transport = {
      ...http,
      async respondReceipt(parameters: Parameters<typeof http.respondReceipt>[0]) {
        return http.respondReceipt(parameters)
      },
    } as unknown as Transport.Http
    const { mppx, runs, serve, verify } = setup({}, { transport })
    const challenge = await mppx.challenge.mock.charge(options)
    const first = await serve(request({ challenge, key: 'order-1' }))
    expect(await first.json()).toEqual({ run: 1 })
    const duplicate = await serve(request({ challenge, key: 'order-1' }))
    expect(duplicate.status).toBe(200)
    expect(await duplicate.json()).toEqual({ run: 1 })
    expect(verify).toHaveBeenCalledTimes(1)
    expect(runs()).toBe(1)
  })

  test('answers a duplicate behind toNodeListener with 409, not the headers-only placeholder', async () => {
    const { mppx, verify } = setup(false)
    const listener = Mppx.toNodeListener(
      mppx.charge({ ...options, idempotency: { store: Store.memory() } }),
    )
    let runs = 0
    const server = await Http.createServer(async (req, res) => {
      const result = await listener(req, res)
      if (result.status === 402) return
      runs++
      res.statusCode = 201
      res.end('created')
    })
    try {
      const challenge = Challenge.fromResponse(await fetch(server.url))
      const headers = {
        Authorization: Credential.serialize({ challenge, payload: { token: 'valid' } }),
        'Idempotency-Key': 'order-1',
      }
      const first = await fetch(server.url, { headers })
      expect(first.status).toBe(201)
      expect(await first.text()).toBe('created')
      const duplicate = await fetch(server.url, { headers })
      expect(duplicate.status).toBe(409)
      expect(await duplicate.json()).toMatchObject({ title: 'Response not stored' })
      expect(verify).toHaveBeenCalledTimes(1)
      expect(runs).toBe(1)
    } finally {
      server.close()
    }
  })

  test('answers a retried x402 Credential with the stored response', async () => {
    const settlements: unknown[] = []
    const method = evm.charge({
      currency: evm.assets.base.USDC,
      recipient: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      x402: {
        facilitator: {
          verify: async () => ({ isValid: true }),
          async settle(paymentPayload) {
            settlements.push(paymentPayload)
            return { success: true, transaction: `0x${'1'.repeat(64)}`, network: 'eip155:8453' }
          },
        },
      },
    })
    const server = Mppx.create({ methods: [method], realm, secretKey })
    const route = server.charge({ amount: '0.25', idempotency: { store: Store.memory() } })
    const url = 'https://example.test/paid'
    const offer = await route(new Request(url))
    if (offer.status !== 402) throw new Error('expected a Challenge')
    const client = ClientMppx.create({
      methods: [
        clientEvm.charge({
          account: privateKeyToAccount(
            '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          ),
          currencies: [clientEvm.assets.base.USDC],
          networks: [8453],
        }),
      ],
      polyfill: false,
    })
    const prepared = await client.preparePayment(
      new Response(null, {
        headers: {
          [Types.paymentRequiredHeader]: offer.challenge.headers.get(Types.paymentRequiredHeader)!,
        },
        status: 402,
      }),
    )
    const signature = await prepared.createCredential()
    let runs = 0
    const send = async () => {
      const result = await route(
        new Request(url, {
          headers: { 'Idempotency-Key': 'order-1', [Types.paymentSignatureHeader]: signature },
        }),
      )
      if (result.status === 402) return result.challenge
      runs++
      return result.withReceipt(Response.json({ run: runs }))
    }
    const first = await send()
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ run: 1 })
    const duplicate = await send()
    expect(duplicate.status).toBe(200)
    expect(await duplicate.json()).toEqual({ run: 1 })
    expect(settlements).toHaveLength(1)
    expect(runs).toBe(1)
  })

  test('answers a retried x402 Credential on a composed route with the stored response', async () => {
    const settlements: unknown[] = []
    const facilitator = {
      verify: async () => ({ isValid: true }),
      async settle(paymentPayload: unknown) {
        settlements.push(paymentPayload)
        return { success: true, transaction: `0x${'1'.repeat(64)}`, network: 'eip155:8453' }
      },
    }
    const methods = [
      evm.charge({
        currency: evm.assets.base.USDC,
        recipient: '0x1111111111111111111111111111111111111111',
        x402: { facilitator },
      }),
      evm.charge({
        currency: evm.assets.base.USDC,
        recipient: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        x402: { facilitator },
      }),
    ] as const
    const server = Mppx.create({ methods: [...methods], realm, secretKey })
    const idempotency = { store: Store.memory() }
    const route = server.compose(
      [server.methods[0]!, { amount: '0.25', idempotency }],
      [server.methods[1]!, { amount: '0.25', idempotency }],
    )
    const url = 'https://example.test/paid'
    const offer = await route(new Request(url))
    if (offer.status !== 402) throw new Error('expected a Challenge')
    // The client pays the second offer.
    const required = JSON.parse(
      Buffer.from(offer.challenge.headers.get(Types.paymentRequiredHeader)!, 'base64').toString(),
    )
    required.accepts = required.accepts.filter(
      (accept: { payTo: string }) => accept.payTo === '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
    )
    const client = ClientMppx.create({
      methods: [
        clientEvm.charge({
          account: privateKeyToAccount(
            '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
          ),
          currencies: [clientEvm.assets.base.USDC],
          networks: [8453],
        }),
      ],
      polyfill: false,
    })
    const prepared = await client.preparePayment(
      new Response(null, {
        headers: {
          [Types.paymentRequiredHeader]: Buffer.from(JSON.stringify(required)).toString('base64'),
        },
        status: 402,
      }),
    )
    const signature = await prepared.createCredential()
    let runs = 0
    const send = async () => {
      const result = await route(
        new Request(url, {
          headers: { 'Idempotency-Key': 'order-1', [Types.paymentSignatureHeader]: signature },
        }),
      )
      if (result.status === 402) return result.challenge
      runs++
      return result.withReceipt(Response.json({ run: runs }))
    }
    expect(await (await send()).json()).toEqual({ run: 1 })
    const duplicate = await send()
    expect(duplicate.status).toBe(200)
    expect(await duplicate.json()).toEqual({ run: 1 })
    expect(settlements).toHaveLength(1)
    expect(runs).toBe(1)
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

  test('runs the identity payment check before answering a duplicate', async () => {
    let allowed = true
    const { mppx, runs, serve, verify } = setup(
      {},
      {
        route: {
          identity: {
            payment: {
              requires: [{ type: 'kyc' }],
              verify: () =>
                allowed
                  ? { status: 'valid', value: 'alice' }
                  : { reason: 'Identity revoked', status: 'forbidden' },
            },
          },
        },
      },
    )
    const challenge = await mppx.challenge.mock.charge(options)
    await (await serve(request({ challenge, key: 'order-1' }))).text()
    allowed = false
    const duplicate = await serve(request({ challenge, key: 'order-1' }))
    expect(duplicate.status).toBe(403)
    expect(verify).toHaveBeenCalledTimes(1)
    expect(runs()).toBe(1)
  })

  test('answers a duplicate with an expired Challenge only after the identity payment check', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    let allowed = true
    const { mppx, serve } = setup(
      {},
      {
        route: {
          identity: {
            payment: {
              requires: [{ type: 'kyc' }],
              verify: () =>
                allowed
                  ? { status: 'valid', value: 'alice' }
                  : { reason: 'Identity revoked', status: 'forbidden' },
            },
          },
        },
      },
    )
    const challenge = await mppx.challenge.mock.charge(options)
    await (await serve(request({ challenge, key: 'order-1' }))).text()
    vi.setSystemTime(Date.now() + 6 * 60_000)
    expect(await (await serve(request({ challenge, key: 'order-1' }))).json()).toEqual({ run: 1 })
    allowed = false
    expect((await serve(request({ challenge, key: 'order-1' }))).status).toBe(403)
  })

  test('scopes the key to the identity the request proved', async () => {
    const { mppx, serve } = setup(
      {},
      {
        route: {
          identity: [
            {
              headers: { request: ['X-User'] },
              verify: (input: Request) => ({ status: 'valid', value: input.headers.get('X-User') }),
            },
          ],
        },
      },
    )
    const challenge = await mppx.challenge.mock.charge(options)
    const send = (user: string) =>
      serve(request({ challenge, headers: { 'X-User': user }, key: 'order-1' }))
    await (await send('alice')).text()
    expect(await (await send('alice')).json()).toEqual({ run: 1 })
    expect(await (await send('bob')).json()).toEqual({ run: 2 })
  })

  test('answers a retry that sends a fresh identity proof for the same identity', async () => {
    const { mppx, serve } = setup(
      {},
      {
        route: {
          identity: [
            {
              headers: { request: ['X-Proof'] },
              // Each proof is single use; it proves the user it names.
              verify: (input: Request) => ({
                status: 'valid',
                value: input.headers.get('X-Proof')!.split(':')[0],
              }),
            },
          ],
        },
      },
    )
    const challenge = await mppx.challenge.mock.charge(options)
    const send = (proof: string) =>
      serve(request({ challenge, headers: { 'X-Proof': proof }, key: 'order-1' }))
    await (await send('alice:1')).text()
    expect(await (await send('alice:2')).json()).toEqual({ run: 1 })
  })

  test('passes chunks of a stream without Content-Length at once', async () => {
    const { mppx, serve } = setup()
    const challenge = await mppx.challenge.mock.charge(options)
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const first = await serve(
      request({ challenge, key: 'order-1' }),
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              controller = c
            },
          }),
        ),
    )
    controller.enqueue(new TextEncoder().encode('hello'))
    const reader = first.body!.getReader()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('hello')
    controller.close()
    expect((await reader.read()).done).toBe(true)
    expect(await (await serve(request({ challenge, key: 'order-1' }))).text()).toBe('hello')
  })

  test('leaves a newer claim alone when an expired request finishes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { mppx, serve } = setup({ ttl: 1_000 })
    const challenge = await mppx.challenge.mock.charge(options)
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const slow = await serve(
      request({ challenge, key: 'order-1' }),
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              controller = c
            },
          }),
        ),
    )
    vi.setSystemTime(Date.now() + 1_001)
    expect(await (await serve(request({ challenge, key: 'order-1' }))).json()).toEqual({ run: 2 })
    controller.enqueue(new TextEncoder().encode('{"run":1}'))
    controller.close()
    expect(await slow.text()).toBe('{"run":1}')
    expect(await (await serve(request({ challenge, key: 'order-1' }))).json()).toEqual({ run: 2 })
  })

  test('stores the bytes it delivered when a chunk buffer is reused after it is read', async () => {
    const { mppx, serve } = setup()
    const challenge = await mppx.challenge.mock.charge(options)
    const buffer = new TextEncoder().encode('{"run":1}')
    const first = await serve(
      request({ challenge, key: 'order-1' }),
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(buffer)
              c.close()
            },
          }),
        ),
    )
    const reader = first.body!.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      // The reader reuses the chunk it was sent, as a pooled writer does.
      value.fill(0x20)
    }
    buffer.fill(0x20)
    expect(await (await serve(request({ challenge, key: 'order-1' }))).text()).toBe('{"run":1}')
  })

  test('stores the record before the last byte of a fixed-length response', async () => {
    const { mppx, serve, store } = setup()
    const put = store.put
    store.put = async (...args) => {
      await new Promise((resolve) => setTimeout(resolve, 20))
      return put(...args)
    }
    const challenge = await mppx.challenge.mock.charge(options)
    const first = await serve(
      request({ challenge, key: 'order-1' }),
      () => new Response('{"run":1}', { headers: { 'Content-Length': '9' } }),
    )
    const reader = first.body!.getReader()
    const { value } = await reader.read()
    expect(new TextDecoder().decode(value)).toBe('{"run":1}')
    const duplicate = await serve(request({ challenge, key: 'order-1' }))
    expect(duplicate.status).toBe(200)
    expect(await duplicate.json()).toEqual({ run: 1 })
  })

  describe('behind the Express middleware', () => {
    async function listen(app: express.Express) {
      return new Promise<{ close: () => void; url: string }>((resolve) => {
        const server = app.listen(0, () => {
          const { port } = server.address() as { port: number }
          resolve({ close: () => server.close(), url: `http://localhost:${port}/orders` })
        })
      })
    }

    async function paidHeaders(url: string, init: RequestInit = {}) {
      const challenge = Challenge.fromResponse(await fetch(url, init))
      return {
        Authorization: Credential.serialize({ challenge, payload: { token: 'valid' } }),
        'Idempotency-Key': 'order-1',
      }
    }

    test('replays every Set-Cookie of the stored response', async () => {
      const { mppx, verify } = setup(false)
      const app = express()
      let runs = 0
      app.get(
        '/orders',
        expressPayment(mppx.charge, { ...options, idempotency: { store: Store.memory() } }),
        (_req, res) => {
          runs++
          res.append('Set-Cookie', 'a=1')
          res.append('Set-Cookie', 'b=2')
          res.json({ run: runs })
        },
      )
      const server = await listen(app)
      try {
        const headers = await paidHeaders(server.url)
        const first = await fetch(server.url, { headers })
        expect(first.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
        expect(await first.json()).toEqual({ run: 1 })
        const duplicate = await fetch(server.url, { headers })
        expect(duplicate.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
        expect(await duplicate.json()).toEqual({ run: 1 })
        expect(verify).toHaveBeenCalledTimes(1)
      } finally {
        server.close()
      }
    })

    test('stores a HEAD response', async () => {
      const { mppx, verify } = setup(false)
      const app = express()
      let runs = 0
      app.get(
        '/orders',
        expressPayment(mppx.charge, { ...options, idempotency: { store: Store.memory() } }),
        (_req, res) => {
          runs++
          res.send('hello')
        },
      )
      const server = await listen(app)
      try {
        const headers = await paidHeaders(server.url, { method: 'HEAD' })
        const first = await fetch(server.url, { headers, method: 'HEAD' })
        expect(first.status).toBe(200)
        const duplicate = await fetch(server.url, { headers, method: 'HEAD' })
        expect(duplicate.status).toBe(200)
        expect(duplicate.headers.get('Payment-Receipt')).toBe(first.headers.get('Payment-Receipt'))
        expect(verify).toHaveBeenCalledTimes(1)
        expect(runs).toBe(1)
      } finally {
        server.close()
      }
    })

    test('refuses a keyed request whose body did not reach the middleware', async () => {
      const { mppx, verify } = setup(false)
      const app = express()
      const errors: unknown[] = []
      app.post(
        '/orders',
        expressPayment(mppx.charge, { ...options, idempotency: { store: Store.memory() } }),
        (_req, res) => {
          res.json({ ok: true })
        },
      )
      app.use((error: unknown, _req: express.Request, res: express.Response, _next: unknown) => {
        errors.push(error)
        res.status(500).end()
      })
      const server = await listen(app)
      try {
        const headers = await paidHeaders(server.url, { body: '{"item":1}', method: 'POST' })
        const response = await fetch(server.url, { body: '{"item":1}', headers, method: 'POST' })
        expect(response.status).toBe(500)
        expect(String(errors[0])).toContain('needs the request body')
        expect(verify).not.toHaveBeenCalled()
      } finally {
        server.close()
      }
    })
  })

  test('validates its options', () => {
    const { mppx } = setup()
    const store = Store.memory()
    expect(() => mppx.charge({ ...options, idempotency: { store, ttl: 0 } })).toThrow(RangeError)
    expect(() => mppx.charge({ ...options, idempotency: { maxBodySize: -1, store } })).toThrow(
      RangeError,
    )
    expect(() =>
      mppx.charge({ ...options, idempotency: { maxRequestBodySize: -1, store } }),
    ).toThrow(RangeError)
    expect(() =>
      mppx.charge({ ...options, idempotency: { store: {} as Store.AtomicStore } }),
    ).toThrow(TypeError)
  })
})
