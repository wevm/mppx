import { Credential, Errors, Method, z } from 'mppx'
import { Mppx } from 'mppx/server'
import { expect, test, vi } from 'vp/test'

const secretKey = 'test-secret-key-test-secret-key-32'
const options = { amount: '1', currency: 'USD', expires: '2099-01-01T00:00:00Z' }
const url = 'https://example.test/paid'

function setup(
  idempotency?: Mppx.IdempotencyOptions | boolean,
  verifyImpl?: () => Promise<unknown>,
) {
  const verify = vi.fn(
    verifyImpl ??
      (async () => ({
        method: 'mock',
        reference: 'paid',
        status: 'success' as const,
        timestamp: new Date().toISOString(),
      })),
  )
  const method = Method.toServer(
    Method.from({
      intent: 'charge',
      name: 'mock',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      },
    }),
    { verify: verify as never },
  )
  const mppx = Mppx.create({ methods: [method], realm: 'example.test', secretKey })
  const handler = mppx.charge({ ...options, ...(idempotency !== undefined && { idempotency }) })
  let runs = 0
  // Runs the route like a framework middleware: a non-200 result is sent as is.
  const fetch = async (
    headers: Record<string, string>,
    target = url,
    body = 'paid',
    method = 'POST',
  ) => {
    const init = method === 'GET' ? { headers } : { body: 'x', headers, method }
    const result = await handler(new Request(target, init))
    if (result.status === 402) return result.challenge
    runs++
    return result.withReceipt(new Response(body))
  }
  const credential = async () =>
    Credential.serialize({
      challenge: await mppx.challenge.mock.charge(options),
      payload: { token: 'valid' },
    })
  return { credential, fetch, runs: () => runs, verify }
}

test('a duplicate gets the stored response without paying or running again', async () => {
  const { credential, fetch, runs, verify } = setup(true)
  const headers = { Authorization: await credential(), 'Idempotency-Key': 'a' }
  const first = await fetch(headers)
  expect(await first.text()).toBe('paid')
  const second = await fetch(headers, url, 'again')
  expect(second.status).toBe(200)
  expect(await second.text()).toBe('paid')
  expect(second.headers.get('Payment-Receipt')).toBe(first.headers.get('Payment-Receipt'))
  expect(verify).toHaveBeenCalledTimes(1)
  expect(runs()).toBe(1)
})

test('off by default and without the header', async () => {
  const off = setup()
  const headers = { Authorization: await off.credential(), 'Idempotency-Key': 'a' }
  await off.fetch(headers)
  await off.fetch(headers)
  expect(off.verify).toHaveBeenCalledTimes(2)

  const on = setup(true)
  const authorization = await on.credential()
  await on.fetch({ Authorization: authorization })
  await on.fetch({ Authorization: authorization })
  // GET is idempotent already, so the header is ignored there.
  const get = { Authorization: authorization, 'Idempotency-Key': 'a' }
  await on.fetch(get, url, 'paid', 'GET')
  await on.fetch(get, url, 'paid', 'GET')
  expect(on.verify).toHaveBeenCalledTimes(4)
})

test('422 for the same key with another Credential or URL', async () => {
  const { credential, fetch, verify } = setup(true)
  await (await fetch({ Authorization: await credential(), 'Idempotency-Key': 'a' })).text()
  const other = await fetch({ Authorization: await credential(), 'Idempotency-Key': 'a' })
  expect(other.status).toBe(422)
  expect(other.headers.get('Content-Type')).toBe('application/problem+json')
  expect(verify).toHaveBeenCalledTimes(1)
})

test('409 while the first request is in progress; concurrent duplicates pay once', async () => {
  let resolve!: () => void
  const paid = new Promise<void>((r) => (resolve = r))
  const { credential, fetch, verify } = setup(true, async () => {
    await paid
    return {
      method: 'mock',
      reference: 'paid',
      status: 'success',
      timestamp: '2025-01-01T00:00:00Z',
    }
  })
  const headers = { Authorization: await credential(), 'Idempotency-Key': 'a' }
  const first = fetch(headers)
  const duplicates = await Promise.all([fetch(headers), fetch(headers)])
  expect(duplicates.map((response) => response.status)).toEqual([409, 409])
  resolve()
  expect(await (await first).text()).toBe('paid')
  expect(verify).toHaveBeenCalledTimes(1)
})

test('a failed payment releases the key for a retry with a new Credential', async () => {
  let fail = true
  const { credential, fetch } = setup(true, async () => {
    if (fail) throw new Errors.VerificationFailedError({ reason: 'declined' })
    return {
      method: 'mock',
      reference: 'paid',
      status: 'success',
      timestamp: '2025-01-01T00:00:00Z',
    }
  })
  const failed = await fetch({ Authorization: await credential(), 'Idempotency-Key': 'a' })
  expect(failed.status).toBe(402)
  fail = false
  const retry = await fetch({ Authorization: await credential(), 'Idempotency-Key': 'a' })
  expect(await retry.text()).toBe('paid')
})

test('keys are scoped to the route path', async () => {
  const { credential, fetch, verify } = setup(true)
  const authorization = await credential()
  await (await fetch({ Authorization: authorization, 'Idempotency-Key': 'a' })).text()
  await fetch(
    { Authorization: authorization, 'Idempotency-Key': 'a' },
    'https://example.test/other',
  )
  expect(verify).toHaveBeenCalledTimes(2)
})

test('a response over maxBodyBytes is not stored: duplicates get 409', async () => {
  const { credential, fetch, runs } = setup({ maxBodyBytes: 2 })
  const headers = { Authorization: await credential(), 'Idempotency-Key': 'a' }
  await (await fetch(headers)).text()
  expect((await fetch(headers)).status).toBe(409)
  expect(runs()).toBe(1)
})

test('records expire after ttlMs', async () => {
  const { credential, fetch, verify } = setup({ ttlMs: 20 })
  const headers = { Authorization: await credential(), 'Idempotency-Key': 'a' }
  await (await fetch(headers)).text()
  await new Promise((r) => setTimeout(r, 40))
  await (await fetch(headers)).text()
  expect(verify).toHaveBeenCalledTimes(2)
})

test('rejects a key over 255 characters and invalid options', async () => {
  const { credential, fetch, verify } = setup(true)
  const response = await fetch({
    Authorization: await credential(),
    'Idempotency-Key': 'k'.repeat(256),
  })
  expect(response.status).toBe(400)
  expect(verify).not.toHaveBeenCalled()
  expect(() => setup({ ttlMs: 0 })).toThrowErrorMatchingInlineSnapshot(
    `[TypeError: idempotency.ttlMs must be a positive integer.]`,
  )
})
