import * as http from 'node:http'

import { BodyDigest, Challenge, Constants, Credential, Errors, Method, z } from 'mppx'
import { Mppx as Mppx_client } from 'mppx/client'
import { Mppx } from 'mppx/server'
import { expect, test, vi } from 'vp/test'
import * as Http from '~test/Http.js'

const secretKey = 'test-secret-key-test-secret-key-32'
const realm = 'example.test'
const options = { amount: '1', currency: 'USD', expires: '2099-01-01T00:00:00Z' }
const url = 'https://example.test/paid'

function setup(verifyImpl?: () => Promise<never>, parameters: { requiresAuth?: boolean } = {}) {
  const verify = vi.fn(
    verifyImpl ??
      (async () => ({
        method: 'mock',
        status: 'success' as const,
        reference: 'paid',
        timestamp: new Date().toISOString(),
      })),
  )
  const method = Method.toServer(
    Method.from({
      name: 'mock',
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      },
    }),
    { verify: verify as never },
  )
  const mppx = Mppx.create({ methods: [method], realm, secretKey, ...parameters })
  return { handler: mppx.charge(options), mppx, verify }
}

function authorization(challenge: Challenge.Challenge) {
  return Credential.serialize({ challenge, payload: { token: 'valid' } })
}

async function problem(response: Response) {
  return (await response.json()) as { status: number; type: string }
}

test('more than one Payment credential gets 400 bad-request without a challenge', async () => {
  const { handler, mppx, verify } = setup()
  const challenge = await mppx.challenge.mock.charge(options)
  for (const headers of [
    { Authorization: `${authorization(challenge)}, ${authorization(challenge)}` },
    {
      Authorization: authorization(challenge),
      [Constants.Headers.paymentAuthorization]: authorization(challenge),
    },
  ]) {
    const result = await handler(new Request(url, { headers }))
    if (result.status !== 402) throw new Error('expected a rejection')
    expect(result.challenge.status).toBe(400)
    expect(result.challenge.headers.has('WWW-Authenticate')).toBe(false)
    expect((await problem(result.challenge)).type).toBe(
      'https://paymentauth.org/problems/bad-request',
    )
  }
  expect(verify).not.toHaveBeenCalled()
})

test('Mppx.toNodeListener answers repeated Authorization field lines with 400', async () => {
  const { mppx, verify } = setup()
  const listener = Mppx.toNodeListener(mppx.charge(options))
  const server = await Http.createServer(async (req, res) => {
    const result = await listener(req, res)
    if (result.status === 402) return
    res.end('OK')
  })
  try {
    const challenge = await mppx.challenge.mock.charge(options)
    const { hostname, port } = new URL(server.url)
    // Fetch joins repeated lines into one value; Node sends each line as written.
    const status = await new Promise<number | undefined>((resolve, reject) => {
      http
        .request(
          {
            headers: [
              ['Authorization', authorization(challenge)],
              ['Authorization', authorization(challenge)],
            ].flat(),
            hostname,
            port,
          },
          (res) => {
            res.resume()
            resolve(res.statusCode)
          },
        )
        .on('error', reject)
        .end()
    })
    expect(status).toBe(400)
    expect(verify).not.toHaveBeenCalled()
  } finally {
    server.close()
  }
})

test('a credential in the field the challenge did not select is ignored', async () => {
  const { handler, mppx, verify } = setup(undefined, { requiresAuth: true })
  const challenge = await mppx.challenge.mock.charge(options)
  const result = await handler(
    new Request(url, { headers: { Authorization: authorization(challenge) } }),
  )
  if (result.status !== 402) throw new Error('expected a challenge')
  expect(result.challenge.status).toBe(402)
  expect(result.challenge.headers.has('WWW-Authenticate')).toBe(true)
  expect((await problem(result.challenge)).type).toBe(
    'https://paymentauth.org/problems/payment-required',
  )
  expect(verify).not.toHaveBeenCalled()
})

test('a bare Payment scheme counts as absent; a non-JSON token is malformed', async () => {
  const { handler } = setup()
  const absent = await handler(new Request(url, { headers: { Authorization: 'Payment' } }))
  if (absent.status !== 402) throw new Error('expected a challenge')
  expect((await problem(absent.challenge)).type).toBe(
    'https://paymentauth.org/problems/payment-required',
  )
  const malformed = await handler(new Request(url, { headers: { Authorization: 'Payment !!!' } }))
  if (malformed.status !== 402) throw new Error('expected a challenge')
  expect(malformed.challenge.headers.has('WWW-Authenticate')).toBe(true)
  expect((await problem(malformed.challenge)).type).toBe(
    'https://paymentauth.org/problems/malformed-credential',
  )
})

test('a body digest mismatch gets 402 invalid-challenge with a fresh challenge', async () => {
  const { handler, verify } = setup()
  const body = JSON.stringify({ prompt: 'hello' })
  const challenge = Challenge.from({
    ...options,
    digest: BodyDigest.compute(body),
    intent: 'charge',
    method: 'mock',
    realm,
    request: { amount: '1', currency: 'USD' },
    secretKey,
  })
  const send = (payload: string) =>
    handler(
      new Request(url, {
        body: payload,
        headers: { Authorization: authorization(challenge) },
        method: 'POST',
      }),
    )

  const mismatch = await send(JSON.stringify({ prompt: 'other' }))
  if (mismatch.status !== 402) throw new Error('expected a challenge')
  expect(mismatch.challenge.headers.has('WWW-Authenticate')).toBe(true)
  expect((await problem(mismatch.challenge)).type).toBe(
    'https://paymentauth.org/problems/invalid-challenge',
  )
  expect(verify).not.toHaveBeenCalled()

  expect((await send(body)).status).toBe(200)
  expect(verify).toHaveBeenCalledTimes(1)
})

test('a body digest mismatch answers with the problem, not the payment page', async () => {
  const method = Method.toServer(
    Method.from({
      name: 'mock',
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      },
    }),
    {
      html: {
        config: {},
        content: '<script></script>',
        formatAmount: (request: Record<string, unknown>) => `$${request.amount}`,
        text: undefined,
        theme: undefined,
      },
      verify: vi.fn() as never,
    },
  )
  const handler = Mppx.create({ methods: [method], realm, secretKey }).charge(options)
  const challenge = Challenge.from({
    ...options,
    digest: BodyDigest.compute('{"prompt":"hello"}'),
    intent: 'charge',
    method: 'mock',
    realm,
    request: { amount: '1', currency: 'USD' },
    secretKey,
  })
  const result = await handler(
    new Request(url, {
      body: '{"prompt":"other"}',
      headers: { Accept: 'text/html', Authorization: authorization(challenge) },
      method: 'POST',
    }),
  )
  if (result.status !== 402) throw new Error('expected a challenge')
  expect(result.challenge.headers.get('Content-Type')).toBe('application/problem+json')
  expect((await problem(result.challenge)).type).toBe(
    'https://paymentauth.org/problems/invalid-challenge',
  )
})

test('a body digest is checked against the raw request bytes', async () => {
  const { handler, verify } = setup()
  const body = '\ufeff{"prompt":"hello"}'
  const challenge = Challenge.from({
    ...options,
    digest: BodyDigest.compute(body),
    intent: 'charge',
    method: 'mock',
    realm,
    request: { amount: '1', currency: 'USD' },
    secretKey,
  })
  const result = await handler(
    new Request(url, {
      body,
      headers: { Authorization: authorization(challenge) },
      method: 'POST',
    }),
  )
  expect(result.status).toBe(200)
  expect(verify).toHaveBeenCalledTimes(1)
})

test('a route with digest binds its challenge to the request body', async () => {
  const { mppx, verify } = setup()
  const handler = mppx.charge({ ...options, digest: true })
  const body = JSON.stringify({ prompt: 'hello' })
  const issued = await handler(new Request(url, { body, method: 'POST' }))
  if (issued.status !== 402) throw new Error('expected a challenge')
  const challenge = Challenge.fromResponse(issued.challenge)
  expect(challenge.digest).toBe(BodyDigest.compute(body))

  const request = (payload: string) =>
    new Request(url, {
      body: payload,
      headers: { Authorization: authorization(challenge) },
      method: 'POST',
    })

  const replayed = await handler(request(JSON.stringify({ prompt: 'other' })))
  if (replayed.status !== 402) throw new Error('expected a challenge')
  expect((await problem(replayed.challenge)).type).toBe(
    'https://paymentauth.org/problems/invalid-challenge',
  )
  expect(verify).not.toHaveBeenCalled()

  const paid = request(body)
  expect((await handler(paid)).status).toBe(200)
  expect(verify).toHaveBeenCalledTimes(1)
  expect(await paid.text()).toBe(body)
})

test('a route with digest issues an RFC 9530 byte-sequence digest', async () => {
  const { mppx } = setup()
  const handler = mppx.charge({ ...options, digest: true })
  const issued = await handler(new Request(url, { body: '{"prompt":"hello"}', method: 'POST' }))
  if (issued.status !== 402) throw new Error('expected a challenge')
  expect(issued.challenge.headers.get('WWW-Authenticate')).toMatch(
    /digest="sha-256=:[A-Za-z0-9+/]+=*:"/,
  )
})

test.each([
  ['a route with digest', true],
  ['a route without digest', false],
] as const)(
  '%s accepts a credential echoing the bare digest earlier versions issued',
  async (_, digest) => {
    const { mppx, verify } = setup()
    const handler = digest ? mppx.charge({ ...options, digest: true }) : mppx.charge(options)
    const body = JSON.stringify({ prompt: 'hello' })
    const bare = BodyDigest.compute(body).replace(/^sha-256=:(.*):$/, 'sha-256=$1')
    expect(bare).not.toContain(':')
    const challenge = Challenge.from({
      ...options,
      digest: bare as BodyDigest.BodyDigest,
      intent: 'charge',
      method: 'mock',
      realm,
      request: { amount: '1', currency: 'USD' },
      secretKey,
    })
    const request = (payload: string) =>
      new Request(url, {
        body: payload,
        headers: { Authorization: authorization(challenge) },
        method: 'POST',
      })

    const mismatch = await handler(request(JSON.stringify({ prompt: 'other' })))
    expect(mismatch.status).toBe(402)
    expect(verify).not.toHaveBeenCalled()
    expect((await handler(request(body))).status).toBe(200)
    expect(verify).toHaveBeenCalledTimes(1)
  },
)

test('a route with digest rejects a credential without one', async () => {
  const { mppx, verify } = setup()
  const handler = mppx.charge({ ...options, digest: true })
  const challenge = await mppx.challenge.mock.charge(options)
  const result = await handler(
    new Request(url, {
      body: '{"prompt":"hello"}',
      headers: { Authorization: authorization(challenge) },
      method: 'POST',
    }),
  )
  if (result.status !== 402) throw new Error('expected a challenge')
  expect((await problem(result.challenge)).type).toBe(
    'https://paymentauth.org/problems/invalid-challenge',
  )
  expect(verify).not.toHaveBeenCalled()
})

test("a Method's own `digest` request input is passed to the Method, not taken as the route option", async () => {
  const method = Method.toServer(
    Method.from({
      name: 'mock',
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string(), digest: z.string() }),
      },
    }),
    {
      verify: async () => ({ method: 'mock', reference: 'paid', status: 'success', timestamp: '' }),
    },
  )
  const mppx = Mppx.create({ methods: [method], realm, secretKey })
  const handler = mppx.charge({ ...options, digest: 'sha-1' })
  const issued = await handler(new Request(url, { body: '{"prompt":"hello"}', method: 'POST' }))
  if (issued.status !== 402) throw new Error('expected a challenge')
  const challenge = Challenge.fromResponse(issued.challenge)
  expect(challenge.request.digest).toBe('sha-1')
  expect(challenge.digest).toBeUndefined()
})

test('a route with digest counts its default expiry from after the body arrives', async () => {
  const { mppx } = setup()
  const handler = mppx.charge({ amount: '1', currency: 'USD', digest: true })
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    const start = Date.parse('2030-01-01T00:00:00Z')
    vi.setSystemTime(start)
    const body = new ReadableStream({
      pull(controller) {
        // The upload takes ten minutes.
        vi.setSystemTime(start + 10 * 60_000)
        controller.enqueue(new TextEncoder().encode('{"prompt":"hello"}'))
        controller.close()
      },
    })
    const issued = await handler(
      new Request(url, { body, duplex: 'half', method: 'POST' } as RequestInit),
    )
    if (issued.status !== 402) throw new Error('expected a challenge')
    const challenge = Challenge.fromResponse(issued.challenge)
    expect(Date.parse(challenge.expires!)).toBe(start + 15 * 60_000)
  } finally {
    vi.useRealTimers()
  }
})

test('a route with digest issues no digest for a request without a body', async () => {
  const { mppx } = setup()
  const handler = mppx.charge({ ...options, digest: true })
  const issued = await handler(new Request(url))
  if (issued.status !== 402) throw new Error('expected a challenge')
  const challenge = Challenge.fromResponse(issued.challenge)
  expect(challenge.digest).toBeUndefined()
  const result = await handler(
    new Request(url, { headers: { Authorization: authorization(challenge) } }),
  )
  expect(result.status).toBe(200)
})

test('a route without digest issues no digest', async () => {
  const { handler } = setup()
  const issued = await handler(new Request(url, { body: '{"prompt":"hello"}', method: 'POST' }))
  if (issued.status !== 402) throw new Error('expected a challenge')
  const challenge = Challenge.fromResponse(issued.challenge)
  expect(challenge.digest).toBeUndefined()
  const result = await handler(
    new Request(url, {
      body: '{"prompt":"other"}',
      headers: { Authorization: authorization(challenge) },
      method: 'POST',
    }),
  )
  expect(result.status).toBe(200)
})

test('a route with digest reads the body once for a paid request', async () => {
  const { mppx, verify } = setup()
  const handler = mppx.charge({ ...options, digest: true })
  const body = JSON.stringify({ prompt: 'hello' })
  const issued = await handler(new Request(url, { body, method: 'POST' }))
  if (issued.status !== 402) throw new Error('expected a challenge')
  const challenge = Challenge.fromResponse(issued.challenge)

  const clone = vi.spyOn(Request.prototype, 'clone')
  try {
    const result = await handler(
      new Request(url, {
        body,
        headers: { Authorization: authorization(challenge) },
        method: 'POST',
      }),
    )
    expect(result.status).toBe(200)
    expect(clone).toHaveBeenCalledTimes(1)
  } finally {
    clone.mockRestore()
  }
  expect(verify).toHaveBeenCalledTimes(1)
})

test('a route with digest does not read the body of a request with more than one credential', async () => {
  const { mppx, verify } = setup()
  const handler = mppx.charge({ ...options, digest: true })
  const challenge = await mppx.challenge.mock.charge(options)
  const clone = vi.spyOn(Request.prototype, 'clone')
  try {
    const result = await handler(
      new Request(url, {
        body: '{"prompt":"hello"}',
        headers: { Authorization: `${authorization(challenge)}, ${authorization(challenge)}` },
        method: 'POST',
      }),
    )
    if (result.status !== 402) throw new Error('expected a rejection')
    expect(result.challenge.status).toBe(400)
    expect(clone).not.toHaveBeenCalled()
  } finally {
    clone.mockRestore()
  }
  expect(verify).not.toHaveBeenCalled()
})

test('a composed credential without a digest reaches the offer that binds no body', async () => {
  const { mppx, verify } = setup()
  const handler = mppx.compose(
    ['mock/charge', { ...options, digest: true }],
    ['mock/charge', options],
  )
  const challenge = await mppx.challenge.mock.charge(options)
  const result = await handler(
    new Request(url, {
      body: '{"prompt":"hello"}',
      headers: { Authorization: authorization(challenge) },
      method: 'POST',
    }),
  )
  expect(result.status).toBe(200)
  expect(verify).toHaveBeenCalledTimes(1)
})

test('Mppx.toNodeListener binds a route with digest to the request body', async () => {
  const { mppx, verify } = setup()
  const listener = Mppx.toNodeListener(mppx.charge({ ...options, digest: true }))
  const server = await Http.createServer(async (req, res) => {
    const result = await listener(req, res)
    if (result.status === 402) return
    res.end('OK')
  })
  try {
    const body = JSON.stringify({ prompt: 'hello' })
    const issued = await fetch(server.url, { body, method: 'POST' })
    expect(issued.status).toBe(402)
    const challenge = Challenge.fromResponse(issued)
    expect(challenge.digest).toBe(BodyDigest.compute(body))

    const send = (payload: string) =>
      fetch(server.url, {
        body: payload,
        headers: { Authorization: authorization(challenge) },
        method: 'POST',
      })
    expect((await send(JSON.stringify({ prompt: 'other' }))).status).toBe(402)
    expect(verify).not.toHaveBeenCalled()
    const paid = await send(body)
    expect(paid.status).toBe(200)
    expect(await paid.text()).toBe('OK')
    expect(verify).toHaveBeenCalledTimes(1)
  } finally {
    server.close()
  }
})

test('a replayed credential gets 402 invalid-challenge with a fresh challenge', async () => {
  const { handler, mppx } = setup(async () => {
    throw new Errors.CredentialReplayedError()
  })
  const challenge = await mppx.challenge.mock.charge(options)
  const result = await handler(
    new Request(url, { headers: { Authorization: authorization(challenge) } }),
  )
  if (result.status !== 402) throw new Error('expected a challenge')
  expect(result.challenge.status).toBe(402)
  const fresh = Challenge.fromResponse(result.challenge)
  expect(fresh.id).not.toBe(challenge.id)
  expect(await problem(result.challenge)).toMatchObject({
    status: 402,
    type: 'https://paymentauth.org/problems/invalid-challenge',
  })
})

test('retry Challenge after a failed verify runs the request hook again', async () => {
  const deposit = Method.from({
    name: 'deposit',
    intent: 'charge',
    schema: {
      credential: { payload: z.object({ hash: z.string() }) },
      request: z.object({ amount: z.string(), currency: z.string(), recipient: z.string() }),
    },
  })
  let next = 1
  let current = 'addr-1'
  const spent = new Set<string>()
  const route = Mppx.create({
    realm,
    secretKey,
    methods: [
      Method.toServer(deposit, {
        rebuildChallengeOnFailure: true,
        stableBinding: ({ amount, currency, recipient }) => ({ amount, currency, recipient }),
        async request({ credential, request }) {
          const paid = (credential?.challenge.request as { recipient?: string } | undefined)
            ?.recipient
          return { ...request, recipient: paid && !spent.has(paid) ? paid : current }
        },
        async verify({ credential }) {
          // The payment was refunded, and its single-use recipient is retired.
          const paid = (credential.challenge.request as { recipient: string }).recipient
          spent.add(paid)
          current = `addr-${++next}`
          throw new Errors.VerificationFailedError({ reason: 'payment was refunded' })
        },
      }),
    ],
  }).charge({ amount: '1', currency: 'usd', recipient: current })

  const payments: string[] = []
  const client = Mppx_client.create({
    polyfill: false,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const result = await route(new Request(input, init))
      return result.status === 402 ? result.challenge : result.withReceipt(Response.json({}))
    }) as typeof globalThis.fetch,
    methods: [
      Method.toClient(deposit, {
        async createCredential({ challenge }) {
          payments.push((challenge.request as { recipient: string }).recipient)
          return Credential.serialize({ challenge, payload: { hash: `tx-${payments.length}` } })
        },
      }),
    ],
  })

  const response = await client.fetch(url)
  expect(response.status).toBe(402)
  // Each retry pays the recipient offered after the last verify, never a retired one.
  expect(payments.slice(0, 2)).toEqual(['addr-1', 'addr-2'])
  expect(new Set(payments).size).toBe(payments.length)
  expect(Challenge.fromResponse(response).request.recipient).toBe(current)
})

test('retry Challenge rebuild passes a null Credential and keeps the body digest', async () => {
  const credentials: unknown[] = []
  const handler = Mppx.create({
    realm,
    secretKey,
    methods: [
      Method.toServer(
        Method.from({
          name: 'mock',
          intent: 'charge',
          schema: {
            credential: { payload: z.object({ token: z.string() }) },
            request: z.object({ amount: z.string(), currency: z.string() }),
          },
        }),
        {
          rebuildChallengeOnFailure: true,
          async request({ credential, request }) {
            credentials.push(credential)
            return request
          },
          async verify() {
            throw new Errors.VerificationFailedError({ reason: 'rejected' })
          },
        },
      ),
    ],
  }).charge({ ...options, digest: true })
  const body = '{"prompt":"hello"}'
  const post = (headers: Record<string, string> = {}) =>
    new Request(url, { body, headers, method: 'POST' })

  const first = await handler(post())
  if (first.status !== 402) throw new Error('expected a challenge')
  const challenge = Challenge.fromResponse(first.challenge)
  credentials.length = 0

  const result = await handler(post({ Authorization: authorization(challenge) }))
  if (result.status !== 402) throw new Error('expected a challenge')
  // The first call carries the Credential; the retry rebuild runs as a fresh 402 would.
  expect(credentials).toHaveLength(2)
  expect(credentials[1]).toBeNull()
  expect(Challenge.fromResponse(result.challenge).digest).toBe(BodyDigest.compute(body))
})

test('retry Challenge after a failed verify reuses the original without the option', async () => {
  let calls = 0
  const handler = Mppx.create({
    realm,
    secretKey,
    methods: [
      Method.toServer(
        Method.from({
          name: 'mock',
          intent: 'charge',
          schema: {
            credential: { payload: z.object({ token: z.string() }) },
            request: z.object({ amount: z.string(), currency: z.string() }),
          },
        }),
        {
          async request({ request }) {
            calls++
            return request
          },
          async verify() {
            throw new Errors.VerificationFailedError({ reason: 'rejected' })
          },
        },
      ),
    ],
  }).charge(options)

  const first = await handler(new Request(url))
  if (first.status !== 402) throw new Error('expected a challenge')
  const challenge = Challenge.fromResponse(first.challenge)
  calls = 0

  const result = await handler(
    new Request(url, { headers: { Authorization: authorization(challenge) } }),
  )
  if (result.status !== 402) throw new Error('expected a challenge')
  // Only the Credential's own request hook call runs; the retry is not rebuilt.
  expect(calls).toBe(1)
  expect(Challenge.fromResponse(result.challenge).request).toEqual(challenge.request)
})

test('retry Challenge rebuild that stays pending falls back to the original after the bound', async () => {
  let hang = false
  const mppx = Mppx.create({
    realm,
    secretKey,
    methods: [
      Method.toServer(
        Method.from({
          name: 'mock',
          intent: 'charge',
          schema: {
            credential: { payload: z.object({ token: z.string() }) },
            request: z.object({ amount: z.string(), currency: z.string() }),
          },
        }),
        {
          rebuildChallengeOnFailure: true,
          async request({ credential, request }) {
            if (hang && credential === null) return new Promise<never>(() => {})
            return request
          },
          async verify() {
            throw new Errors.VerificationFailedError({ reason: 'rejected' })
          },
        },
      ),
    ],
  })
  const failed: (string | undefined)[] = []
  mppx.on('payment.failed', (context) => {
    failed.push(context.retryChallenge?.id)
  })
  const handler = mppx.charge(options)

  const first = await handler(new Request(url))
  if (first.status !== 402) throw new Error('expected a challenge')
  const challenge = Challenge.fromResponse(first.challenge)
  hang = true

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const pending = handler(
      new Request(url, { headers: { Authorization: authorization(challenge) } }),
    )
    await vi.advanceTimersByTimeAsync(2_000)
    const result = await pending
    if (result.status !== 402) throw new Error('expected a challenge')
    // The 402 and payment.failed go out with the original Challenge once the bound passes.
    const retry = Challenge.fromResponse(result.challenge)
    expect(retry.request).toEqual(challenge.request)
    expect(failed).toEqual([retry.id])
  } finally {
    vi.useRealTimers()
  }
})

test('a payment error subclass with its own code field answers with that code', async () => {
  class QuotaError extends Errors.VerificationFailedError {
    // Declared by a subclass written before PaymentError had a code.
    readonly code = 'quota_exceeded'
  }
  const { handler, mppx } = setup(async () => {
    throw new QuotaError({ reason: 'quota exceeded' })
  })
  const failed: string[] = []
  mppx.on('payment.failed', ({ error }) => {
    failed.push(error.code)
  })
  const challenge = await mppx.challenge.mock.charge(options)

  const result = await handler(
    new Request(url, { headers: { Authorization: authorization(challenge) } }),
  )

  if (result.status !== 402) throw new Error('expected a rejection')
  expect(result.challenge.status).toBe(402)
  expect(await result.challenge.json()).toMatchObject({
    code: 'quota_exceeded',
    detail: 'Payment verification failed: quota exceeded.',
  })
  expect(failed).toEqual(['quota_exceeded'])
})
