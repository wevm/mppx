import { Challenge, Credential, Errors, Mcp, Receipt } from 'mppx'
import { Mppx, Spend, Transport } from 'mppx/client'
import { protocol as x402Protocol } from 'mppx/x402'
import { expect, test, vi } from 'vp/test'

import * as MethodResponse from './internal/MethodResponse.js'

const url = 'https://example.test/resource'
const hash = `0x${'ab'.repeat(32)}`
const offer = Challenge.from({
  id: 'first',
  realm: 'example.test',
  method: 'test',
  intent: 'charge',
  request: { amount: '1' },
})

function required(id = offer.id) {
  return new Response(null, {
    status: 402,
    headers: { 'WWW-Authenticate': Challenge.serialize({ ...offer, id }) },
  })
}

async function setup(
  options: {
    broadcast?: boolean
    identity?: boolean
    rejectProof?: boolean
    rejectSigning?: boolean
    signal?: AbortSignal
    method?: string
  } = {},
) {
  const createCredential = vi.fn(async () => {
    if (options.rejectSigning) throw new Error('declined')
    return Credential.serialize({ challenge: offer, payload: {} })
  })
  const hashed = MethodResponse.registerTransactionHash(
    { name: 'test', intent: 'charge', createCredential },
    () => hash,
  )
  const method = options.broadcast
    ? MethodResponse.registerBroadcastHash(hashed, () => hash)
    : hashed
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(required())
  const client = Mppx.create({
    transport: x402Transport,
    methods: [method],
    fetch: send,
    polyfill: false,
    ...(options.identity && {
      identity: [
        {
          scope: '*' as const,
          prove(request: Request) {
            if (options.rejectProof && request.headers.has('Authorization'))
              throw new Error('proof')
            return request
          },
        },
      ],
    }),
  })
  const failed = vi.fn()
  client.on('payment.failed', failed)
  const { payment } = await client.prepareRequest(
    url,
    options.method
      ? { method: options.method }
      : options.signal
        ? { signal: options.signal }
        : undefined,
    { requirePayment: true },
  )
  return { client, createCredential, failed, payment, send }
}

test.each([false, true])(
  'prepared charge: a lost response reports the original payment and rethrows the transport error (identity: %s)',
  async (identity) => {
    const { createCredential, failed, payment, send } = await setup({ identity })
    const cause = new Error('disconnected')
    send.mockRejectedValueOnce(cause)
    await expect(payment.pay()).rejects.toBe(cause)
    expect(createCredential).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledTimes(2)
    expect(failed).toHaveBeenCalledOnce()
    const event = failed.mock.calls[0]![0]
    expect(event.error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(event.error.cause).toBe(cause)
    expect(event.error.challenge.id).toBe('first')
    expect(event.error.transactionHash).toBe(hash)
    expect(event.response).toBeUndefined()
  },
)

test.each([402, 503])(
  'prepared charge: preserves a %i and gives observers the Receipt',
  async (status) => {
    const { client, failed, payment, send } = await setup()
    const headers = required('second').headers
    headers.set(
      'Payment-Receipt',
      Receipt.serialize({
        method: 'test',
        reference: 'server-reference',
        status: 'success',
        timestamp: new Date().toISOString(),
      }),
    )
    const reply = new Response('original body', { status, headers })
    send.mockResolvedValueOnce(reply)
    client.on('payment.failed', () => {
      throw new Error('observer')
    })
    const response = await payment.pay()
    expect(response).toBe(reply)
    expect(await response.text()).toBe('original body')
    expect(send).toHaveBeenCalledTimes(2)
    expect(failed).toHaveBeenCalledOnce()
    const event = failed.mock.calls[0]![0]
    expect(event.error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(event.error.challenge.id).toBe('first')
    expect(event.response.status).toBe(status)
    expect(event.response.body).toBeNull()
    expect(Spend.readReceipt(event.response)?.reference).toBe('server-reference')
  },
)

test.each([200, 402, 403, 503])(
  'prepared charge: preserves a plain %i response',
  async (status) => {
    const { failed, payment, send } = await setup()
    const reply = new Response(null, { status })
    send.mockResolvedValueOnce(reply)
    expect(await payment.pay()).toBe(reply)
    expect(failed).toHaveBeenCalledTimes(status === 503 ? 1 : 0)
  },
)

const x402Transport = Transport.http({ protocols: [x402Protocol()] })

test('a signing refusal is not a lost response', async () => {
  const { failed, payment, send } = await setup({ rejectSigning: true })
  await expect(payment.pay()).rejects.toThrow('declined')
  expect(send).toHaveBeenCalledOnce()
  expect(failed).toHaveBeenCalledOnce()
  expect(failed.mock.calls[0]![0].error).not.toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
})

test('a proof failure before the paid send is not a lost response', async () => {
  const { failed, payment, send } = await setup({ identity: true, rejectProof: true })
  await expect(payment.pay()).rejects.toThrow('proof')
  expect(send).toHaveBeenCalledOnce()
  expect(failed).not.toHaveBeenCalled()
})

test('a prepared charge reports the Challenge its Credential actually pays', async () => {
  const { failed, payment, send, createCredential } = await setup()
  createCredential.mockResolvedValueOnce(
    Credential.serialize({
      challenge: { ...offer, id: 'resumed' },
      payload: {},
    }),
  )
  send.mockResolvedValueOnce(new Response(null, { status: 503 }))
  expect((await payment.pay()).status).toBe(503)
  expect(createCredential).toHaveBeenCalledOnce()
  expect(failed).toHaveBeenCalledOnce()
  const event = failed.mock.calls[0]![0]
  expect(event.challenge.id).toBe('resumed')
  expect(event.error.challenge.id).toBe('resumed')
})

test('prepared charge: reads a failed response body before awaiting observers', async () => {
  const { client, payment, send } = await setup()
  let finished = false
  const encoder = new TextEncoder()
  const chunks = ['original ', 'body']
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.shift()
      if (chunk === undefined) {
        finished = true
        controller.close()
      } else controller.enqueue(encoder.encode(chunk))
    },
  })
  const reply = new Response(body, { status: 503 })
  send.mockResolvedValueOnce(reply)
  const observed: boolean[] = []
  client.on('payment.failed', () => {
    observed.push(finished)
  })
  const response = await payment.pay()
  expect(observed).toEqual([true])
  expect(response).toBe(reply)
  expect(await response.text()).toBe('original body')
})

test('prepared charge: a request aborted before the paid send is not a lost response', async () => {
  const controller = new AbortController()
  const { failed, payment, send } = await setup({ signal: controller.signal })
  controller.abort()
  const cause = new DOMException('aborted', 'AbortError')
  send.mockRejectedValueOnce(cause)
  await expect(payment.pay()).rejects.toBe(cause)
  expect(failed).not.toHaveBeenCalled()
})

test('prepared charge: an aborted send still reports a payment broadcast before it', async () => {
  const controller = new AbortController()
  const { failed, payment, send } = await setup({ broadcast: true, signal: controller.signal })
  controller.abort()
  const cause = new DOMException('aborted', 'AbortError')
  send.mockRejectedValueOnce(cause)
  await expect(payment.pay()).rejects.toBe(cause)
  expect(failed).toHaveBeenCalledOnce()
  const event = failed.mock.calls[0]![0]
  expect(event.error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
  expect(event.error.transactionHash).toBe(hash)
})

test('prepared charge: a 402 with a settled x402 PAYMENT-RESPONSE is reported', async () => {
  const { failed, payment, send } = await setup()
  const settled = btoa(
    JSON.stringify({ network: 'eip155:8453', success: true, transaction: hash, payer: hash }),
  )
  const reply = new Response('original body', {
    status: 402,
    headers: { 'PAYMENT-RESPONSE': settled },
  })
  send.mockResolvedValueOnce(reply)
  const response = await payment.pay()
  expect(response).toBe(reply)
  expect(await response.text()).toBe('original body')
  expect(failed).toHaveBeenCalledOnce()
  const event = failed.mock.calls[0]![0]
  expect(event.error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
  expect(Spend.readReceipt(event.response, x402Transport)?.reference).toBe(hash)
})

test('prepared charge: a 402 after a broadcast payment is reported', async () => {
  const { failed, payment, send } = await setup({ broadcast: true })
  const reply = required('second')
  send.mockResolvedValueOnce(reply)
  expect(await payment.pay()).toBe(reply)
  expect(failed).toHaveBeenCalledOnce()
  const event = failed.mock.calls[0]![0]
  expect(event.error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
  expect(event.error.transactionHash).toBe(hash)
})

test('prepared charge: a proof failure after a broadcast payment is reported', async () => {
  const { failed, payment, send } = await setup({
    broadcast: true,
    identity: true,
    rejectProof: true,
  })
  await expect(payment.pay()).rejects.toThrow('proof')
  expect(send).toHaveBeenCalledOnce()
  expect(failed).toHaveBeenCalledOnce()
  const event = failed.mock.calls[0]![0]
  expect(event.error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
  expect(event.error.transactionHash).toBe(hash)
  expect(event.error.cause.message).toBe('proof')
})

test('prepared session: a failed response is returned unread', async () => {
  const { createCredential, failed, payment, send } = await setup()
  createCredential.mockResolvedValueOnce(
    Credential.serialize({ challenge: { ...offer, intent: 'session' }, payload: {} }),
  )
  let pulled = false
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        pulled = true
        controller.enqueue(new TextEncoder().encode('original body'))
        controller.close()
      },
    },
    { highWaterMark: 0 },
  )
  const reply = new Response(body, { status: 503 })
  send.mockResolvedValueOnce(reply)
  const response = await payment.pay()
  expect(response).toBe(reply)
  expect(pulled).toBe(false)
  expect(failed).not.toHaveBeenCalled()
})

test('a prepared charge reports the terms a same-ID Credential pays', async () => {
  const { createCredential, failed, payment, send } = await setup()
  createCredential.mockResolvedValueOnce(
    Credential.serialize({
      challenge: { ...offer, request: { amount: '2' } },
      payload: {},
    }),
  )
  send.mockResolvedValueOnce(new Response(null, { status: 503 }))
  expect((await payment.pay()).status).toBe(503)
  expect(failed).toHaveBeenCalledOnce()
  const event = failed.mock.calls[0]![0]
  expect(event.challenge.id).toBe('first')
  expect(event.challenge.request).toEqual({ amount: '2' })
  expect(event.error.challenge.request).toEqual({ amount: '2' })
})

test('prepared charge: a paid HEAD cannot disambiguate a bodiless 402', async () => {
  const { failed, payment, send } = await setup({ method: 'HEAD' })
  send.mockResolvedValueOnce(new Response(null, { status: 402 }))
  const response = await payment.pay()
  expect(response.status).toBe(402)
  expect(response.body).toBeNull()
  expect(failed).toHaveBeenCalledOnce()
  expect(send).toHaveBeenCalledTimes(2)
})

test.each(['reset', 'truncated'])('prepared charge: unreadable 402 problem (%s)', async (mode) => {
  const { failed, payment, send } = await setup()
  const cause = new Error('reset')
  const body =
    mode === 'reset'
      ? new ReadableStream({ start: (controller) => controller.error(cause) })
      : 'x'.repeat(65537)
  send.mockResolvedValueOnce(
    new Response(body, { status: 402, headers: { 'Content-Type': 'application/problem+json' } }),
  )
  const response = await payment.pay()
  expect(response.status).toBe(402)
  expect(failed).toHaveBeenCalledOnce()
  const { error } = failed.mock.calls[0]![0]
  expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
  if (mode === 'reset') {
    expect(error.cause).toBe(cause)
    await expect(response.text()).rejects.toBe(cause)
  } else expect(response.headers.get('Mppx-Body-Truncated')).toBe('true')
  expect(send).toHaveBeenCalledTimes(2)
})

test('prepared charge: reports an unknown outcome without a receipt and preserves the problem', async () => {
  const { failed, payment, send } = await setup()
  const problem = { type: 'https://paymentauth.org/problems/payment-outcome-unknown' }
  const reply = Response.json(problem, {
    status: 402,
    headers: { 'Content-Type': 'application/problem+json' },
  })
  send.mockResolvedValueOnce(reply)
  const response = await payment.pay()
  expect(failed).toHaveBeenCalledOnce()
  expect(failed.mock.calls[0]![0].error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
  expect(await response.json()).toEqual(problem)
  expect(send).toHaveBeenCalledTimes(2)
})

test.each([
  { id: 1, mode: 'json', reports: 1 },
  { id: 2, mode: 'json', reports: 0 },
  { id: 1, mode: 'progress', reports: 1 },
  { id: 1, mode: 'stream', reports: 1 },
  { id: 1, mode: 'delayed', reports: 1 },
  { id: 1, mode: 'cancel', reports: 0 },
  { id: 1, mode: 'delayed-json', reports: 1 },
  { id: 1, mode: 'ping', reports: 1 },
  { id: 1, mode: 'boundary', reports: 1 },
  { id: 1, mode: 'reconcile', reports: 1 },
  { id: 2, mode: 'progress', reports: 0 },
  { id: 1, mode: 'push', reports: 1 },
  { id: 1, mode: 'reset', reports: 1 },
  { id: 1, mode: 'json-reset', reports: 1 },
  { id: 1, mode: 'internal', reports: 1 },
  { id: 1, mode: 'push-invalid', reports: 1 },
  { id: 1, mode: 'tool-error', reports: 0 },
  { id: 1, mode: 'payment-500', reports: 1 },
  { id: 1, mode: 'empty-503', reports: 1 },
])('prepared MCP: $mode reply with id $id', async ({ id, mode, reports }) => {
  const message = (id: number, data: unknown) =>
    Response.json({
      jsonrpc: '2.0',
      id,
      error: { code: Mcp.paymentRequiredCode, message: 'Payment Required', data },
    })
  const problem = { type: 'https://paymentauth.org/problems/payment-outcome-unknown' }
  const event = await message(id, { problem }).text()
  const progress = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} })
  const headers = { 'Content-Type': 'text/event-stream' }
  let reply = message(id, mode === 'push' ? { challenges: [offer] } : { problem })
  if (mode === 'progress')
    reply = new Response(`data: ${progress}\n\ndata: ${event}\n\n`, { headers })
  if (mode === 'boundary')
    reply = new Response(`data: ${event}\n\n:${'x'.repeat(1024 * 1024)}\n\n`, { headers })
  if (mode === 'ping') {
    const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })
    const other = JSON.stringify({ jsonrpc: '2.0', id: 2, result: {} })
    reply = new Response(`data: ${ping}\n\ndata: ${other}\n\ndata: ${event}\n\n`, { headers })
  }
  let finish: (() => void) | undefined
  const cancel = vi.fn()
  if (mode === 'stream' || mode === 'cancel' || mode.startsWith('delayed'))
    reply = new Response(
      new ReadableStream({
        cancel,
        start(controller) {
          const encoder = new TextEncoder()
          if (mode !== 'delayed-json') controller.enqueue(encoder.encode(`data: ${progress}\n\n`))
          finish = () => {
            controller.enqueue(
              encoder.encode(mode === 'delayed-json' ? event : `data: ${event}\n\n`),
            )
            controller.close()
          }
        },
      }),
      { headers: mode === 'delayed-json' ? { 'Content-Type': 'application/json' } : headers },
    )
  if (mode === 'payment-500') reply = message(id, { httpStatus: 500, challenges: [offer] })
  if (mode === 'empty-503') reply = message(id, { httpStatus: 503, challenges: [] })
  if (mode === 'internal' || mode === 'push-invalid' || mode === 'tool-error')
    reply = Response.json({
      jsonrpc: '2.0',
      id,
      error: {
        code: mode === 'push-invalid' ? Mcp.invalidParamsCode : Mcp.internalErrorCode,
        message: 'error',
        data:
          mode === 'tool-error'
            ? {}
            : { challenges: [offer], httpStatus: mode === 'internal' ? 500 : 400 },
      },
    })
  if (mode.endsWith('reset'))
    reply = new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('reset'))
        },
      }),
      { headers: mode === 'reset' ? headers : { 'Content-Type': 'application/json' } },
    )
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(message(1, { challenges: [offer] }))
    .mockResolvedValueOnce(reply)
  const method = {
    name: 'test',
    intent: 'charge',
    createCredential: async () => Credential.serialize({ challenge: offer, payload: {} }),
  }
  const client = Mppx.create({
    methods: [
      mode.startsWith('push') ? MethodResponse.registerBroadcastHash(method, () => hash) : method,
    ],
    fetch: send,
    polyfill: false,
  })
  const failed = vi.fn()
  client.on('payment.failed', failed)
  const { payment } = await client.prepareRequest(
    url,
    {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }),
    },
    { requirePayment: true },
  )
  let release!: () => void
  const consumed = new Promise<void>((resolve) => {
    release = resolve
  })
  if (mode === 'reconcile') client.on('payment.failed', () => consumed)
  if (mode.startsWith('delayed')) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const response = await payment.pay()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(failed).not.toHaveBeenCalled()
      finish!()
      expect(await response.text()).toContain(event)
    } finally {
      vi.useRealTimers()
    }
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1))
    return
  }
  const response = await payment.pay()
  if (mode === 'cancel') {
    await response.body!.cancel()
    expect(cancel).toHaveBeenCalledOnce()
    expect(failed).not.toHaveBeenCalled()
    return
  }
  if (finish) {
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    expect((await reader.read()).value).toContain(progress)
    expect(failed).not.toHaveBeenCalled()
    finish()
    expect((await reader.read()).value).toContain(event)
    await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(1))
    return
  }
  if (mode.endsWith('reset')) await expect(response.text()).rejects.toThrow('reset')
  else if (mode === 'progress' || mode === 'ping' || mode === 'boundary')
    expect(await response.text()).toContain(event)
  else expect(await response.json()).toMatchObject({ id })
  release()
  if (reports) await vi.waitFor(() => expect(failed).toHaveBeenCalledTimes(reports))
  expect(failed).toHaveBeenCalledTimes(reports)
  if (mode === 'push') expect(failed.mock.calls[0]![0].error.transactionHash).toBe(hash)
  expect(send).toHaveBeenCalledTimes(2)
})
