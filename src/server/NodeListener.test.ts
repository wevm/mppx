import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import * as net from 'node:net'

import { Mppx, NodeListener, Request, Store, tempo } from 'mppx/server'
import { afterEach, describe, expect, test } from 'vp/test'
import * as Http from '~test/Http.js'

let server: Awaited<ReturnType<typeof Http.createServer>> | undefined

afterEach(() => server?.close())

/** Sends a raw HTTP/1.1 GET and returns the response status line exactly as written. */
async function readStatusLine(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
    })
    let data = ''
    socket.setEncoding('latin1')
    socket.on('data', (chunk: string) => {
      data += chunk
      const end = data.indexOf('\r\n')
      if (end === -1) return
      socket.destroy()
      resolve(data.slice(0, end))
    })
    socket.on('error', reject)
  })
}

function createMockRequest(options: {
  method?: string
  url?: string
  rawHeaders?: string[]
}): [
  IncomingMessage,
  ServerResponse & { body: Buffer[]; headers?: Record<string, string | string[]> },
] {
  type MockResponse = ServerResponse & {
    body: Buffer[]
    headers?: Record<string, string | string[]>
  }

  const rawHeaders = options.rawHeaders ?? []
  const headers = Object.fromEntries(
    rawHeaders.reduce<[string, string][]>((acc, value, index, values) => {
      if (index % 2 === 0 && values[index + 1]) acc.push([value.toLowerCase(), values[index + 1]!])
      return acc
    }, []),
  )
  const req = Object.assign(new EventEmitter(), {
    method: options.method ?? 'GET',
    url: options.url ?? '/',
    headers,
    rawHeaders,
    socket: {},
  }) as unknown as IncomingMessage

  const res = Object.assign(new EventEmitter(), {
    req,
    body: [] as Buffer[],
    writeHead(
      this: MockResponse,
      _statusCode: number,
      statusMessageOrHeaders?: string | Record<string, string | string[]>,
      headersMaybe?: Record<string, string | string[]>,
    ) {
      this.headers =
        typeof statusMessageOrHeaders === 'string'
          ? (headersMaybe ?? {})
          : (statusMessageOrHeaders ?? {})
      return this
    },
    write(this: MockResponse, chunk: Uint8Array | string) {
      this.body.push(Buffer.from(chunk))
      return true
    },
    end(this: MockResponse, chunk?: Uint8Array | string) {
      if (chunk) this.body.push(Buffer.from(chunk))
      this.emit('finish')
      return this
    },
  }) as unknown as MockResponse

  return [req, res]
}

describe('sendResponse', () => {
  test('cancels a response body when the connection already closed', async () => {
    const [_, res] = createMockRequest({})
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({ cancel }))
    Object.assign(res, { destroyed: true })

    await expect(NodeListener.sendResponse(res, response)).resolves.toBeUndefined()
    expect(cancel).toHaveBeenCalledWith('response connection closed')
  })

  test('ignores cancellation errors when the connection already closed', async () => {
    const [_, res] = createMockRequest({})
    Object.assign(res, { destroyed: true })
    const response = new Response(
      new ReadableStream({
        cancel() {
          throw new Error('cancel failed')
        },
      }),
    )

    await expect(NodeListener.sendResponse(res, response)).resolves.toBeUndefined()
  })

  test('stops waiting for drain when the connection closes', async () => {
    const [_, res] = createMockRequest({})
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('chunk'))
          controller.close()
        },
      }),
    )
    res.write = () => false

    const sending = NodeListener.sendResponse(res, response)
    await new Promise((resolve) => setImmediate(resolve))
    res.emit('close')

    await expect(sending).resolves.toBeUndefined()
  })

  test('cancels a pending response body when the connection closes', async () => {
    const [_, res] = createMockRequest({})
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({ cancel }))

    const sending = NodeListener.sendResponse(res, response)
    await new Promise((resolve) => setImmediate(resolve))
    res.emit('close')

    await expect(sending).resolves.toBeUndefined()
    expect(cancel).toHaveBeenCalledWith('response connection closed')
  })

  test('cancels a response body when an HTTP/2 stream is already closed', async () => {
    const cancel = vi.fn()
    const response = new Response(new ReadableStream({ cancel }))
    const writeHead = vi.fn()
    const res = Object.assign(new EventEmitter(), {
      stream: { closed: true, destroyed: false },
      writeHead,
    })

    await NodeListener.sendResponse(res as never, response)

    expect(cancel).toHaveBeenCalledWith('response connection closed')
    expect(writeHead).not.toHaveBeenCalled()
  })

  test('cancels a response body when waiting for drain errors', async () => {
    const [_, res] = createMockRequest({})
    const cancel = vi.fn()
    const response = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('chunk'))
        },
        cancel,
      }),
    )
    res.write = () => false
    const error = new Error('write failed')

    const sending = NodeListener.sendResponse(res, response)
    await new Promise((resolve) => setImmediate(resolve))
    res.emit('error', error)

    await expect(sending).rejects.toBe(error)
    expect(cancel).toHaveBeenCalledWith(error)
  })

  test('handles an upstream abort that errors a pending read before downstream cancellation', async () => {
    const [req, res] = createMockRequest({})
    const request = Request.fromNodeListener(req, res)
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const stream = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value
      },
    })
    request.signal.addEventListener('abort', () => controller.error(new Error('upstream aborted')))
    const sending = NodeListener.sendResponse(res, new Response(stream))
    await new Promise((resolve) => setImmediate(resolve))
    res.emit('close')
    await expect(sending).resolves.toBeUndefined()
  })

  test('contains real stream failures at the listener boundary', async () => {
    const error = new Error('upstream broke')
    const onError = vi.fn(() => {
      throw new Error('logging failed')
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const [req, res] = createMockRequest({})
    const destroy = vi.fn()
    Object.assign(res, { destroy })
    const listener = Request.toNodeListener(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(error)
            },
          }),
        ),
      { onError },
    )
    try {
      await expect(listener(req, res)).resolves.toBeUndefined()
      expect(onError).toHaveBeenCalledWith(error)
      expect(destroy).toHaveBeenCalledOnce()
    } finally {
      log.mockRestore()
    }
  })

  test('writes status and headers', async () => {
    server = await Http.createServer(async (_, res) => {
      const response = new Response(null, {
        status: 204,
        headers: { 'X-Custom': 'hello' },
      })
      await NodeListener.sendResponse(res, response)
    })

    const response = await fetch(server.url)
    expect(response.status).toBe(204)
    expect(response.headers.get('X-Custom')).toBe('hello')
  })

  test('writes the standard reason phrase when statusText is empty', async () => {
    server = await Http.createServer(async (_, res) => {
      await NodeListener.sendResponse(res, new Response(null, { status: 402 }))
    })

    expect(await readStatusLine(server.port)).toBe('HTTP/1.1 402 Payment Required')
  })

  test('keeps a custom statusText', async () => {
    server = await Http.createServer(async (_, res) => {
      await NodeListener.sendResponse(
        res,
        new Response(null, { status: 402, statusText: 'Pay Up' }),
      )
    })

    expect(await readStatusLine(server.port)).toBe('HTTP/1.1 402 Pay Up')
  })

  test('streams text body', async () => {
    server = await Http.createServer(async (_, res) => {
      const response = new Response('hello world', {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      })
      await NodeListener.sendResponse(res, response)
    })

    const response = await fetch(server.url)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('hello world')
  })

  test('streams json body', async () => {
    server = await Http.createServer(async (_, res) => {
      const response = Response.json({ fortune: 'You will be rich' })
      await NodeListener.sendResponse(res, response)
    })

    const response = await fetch(server.url)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ fortune: 'You will be rich' })
  })

  test('streams chunked body', async () => {
    server = await Http.createServer(async (_, res) => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('chunk1'))
          controller.enqueue(new TextEncoder().encode('chunk2'))
          controller.close()
        },
      })
      const response = new Response(stream, { status: 200 })
      await NodeListener.sendResponse(res, response)
    })

    const response = await fetch(server.url)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('chunk1chunk2')
  })

  test('handles null body', async () => {
    server = await Http.createServer(async (_, res) => {
      const response = new Response(null, { status: 204 })
      await NodeListener.sendResponse(res, response)
    })

    const response = await fetch(server.url)
    expect(response.status).toBe(204)
    expect(await response.text()).toBe('')
  })

  test('preserves multiple Set-Cookie headers', async () => {
    server = await Http.createServer(async (_req, res) => {
      const headers = new Headers()
      headers.append('Set-Cookie', 'a=1')
      headers.append('Set-Cookie', 'b=2')
      const response = new Response('ok', { headers })
      await NodeListener.sendResponse(res, response)
    })

    const response = await fetch(server.url)
    expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
  })

  test('skips body for HEAD requests', async () => {
    let bodyWritten = false
    server = await Http.createServer(async (_req, res) => {
      const original = res.write.bind(res)
      res.write = (...args: any[]) => {
        bodyWritten = true
        // @ts-expect-error
        return original(...(args as any))
      }
      const response = new Response('should not be sent', {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      })
      await NodeListener.sendResponse(res, response)
    })

    const response = await fetch(server.url, { method: 'HEAD' })
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('text/plain')
    expect(bodyWritten).toBe(false)
  })
})

describe('toNodeListener', () => {
  test('writes a 402 Challenge with the Payment Required reason phrase', async () => {
    const payment = Mppx.create({
      methods: [
        tempo.charge({
          chainId: 42431,
          currencies: ['0x20c0000000000000000000000000000000000001'],
          recipient: '0x0000000000000000000000000000000000000002',
          store: Store.memory(),
        }),
      ],
      realm: 'api.example.com',
      secretKey: 'test-secret-key-test-secret-key-32',
    })
    server = await Http.createServer(async (req, res) => {
      const result = await Mppx.toNodeListener(payment.charge({ amount: '0.01' }))(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    expect(await readStatusLine(server.port)).toBe('HTTP/1.1 402 Payment Required')
    const response = await fetch(server.url)
    expect(response.status).toBe(402)
    expect(response.statusText).toBe('Payment Required')
    expect(response.headers.get('WWW-Authenticate')).toMatch(/^Payment /)
  })

  test('converts fetch handler to node listener', async () => {
    const handler = Request.toNodeListener(async (request) => {
      const url = new URL(request.url)
      return Response.json({ path: url.pathname })
    })

    server = await Http.createServer(handler)

    const response = await fetch(`${server.url}/hello`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ path: '/hello' })
  })

  test('copies all receipt response headers for successful payment handlers', async () => {
    const handler = Mppx.toNodeListener(async () => ({
      status: 200,
      withReceipt(response?: Response) {
        if (!response) {
          const error = new Error('withReceipt() requires a response argument')
          error.name = 'MissingReceiptResponseError'
          throw error
        }
        const headers = new Headers(response?.headers)
        headers.set('Payment-Receipt', 'receipt')
        headers.set('PAYMENT-RESPONSE', 'x402-response')
        return new Response(response?.body, { headers })
      },
    }))

    server = await Http.createServer(async (req, res) => {
      await handler(req, res)
      res.end('ok')
    })

    const response = await fetch(server.url)
    expect(response.headers.get('Payment-Receipt')).toBe('receipt')
    expect(response.headers.get('PAYMENT-RESPONSE')).toBe('x402-response')
    expect(await response.text()).toBe('ok')
  })

  test('forwards request method', async () => {
    const handler = Request.toNodeListener(async (request) => {
      return Response.json({ method: request.method })
    })

    server = await Http.createServer(handler)

    const response = await fetch(server.url, { method: 'POST' })
    expect(await response.json()).toEqual({ method: 'POST' })
  })

  test('forwards request headers', async () => {
    const handler = Request.toNodeListener(async (request) => {
      return Response.json({ auth: request.headers.get('X-Api-Key') })
    })

    server = await Http.createServer(handler)

    const response = await fetch(server.url, {
      headers: { 'X-Api-Key': 'secret123' },
    })
    expect(await response.json()).toEqual({ auth: 'secret123' })
  })

  test('forwards request body', async () => {
    const handler = Request.toNodeListener(async (request) => {
      const body = await request.json()
      return Response.json({ echo: body })
    })

    server = await Http.createServer(handler)

    const response = await fetch(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    })
    expect(await response.json()).toEqual({ echo: { hello: 'world' } })
  })

  test('streams response body', async () => {
    const handler = Request.toNodeListener(async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('a'))
          controller.enqueue(new TextEncoder().encode('b'))
          controller.enqueue(new TextEncoder().encode('c'))
          controller.close()
        },
      })
      return new Response(stream, {
        headers: { 'Content-Type': 'text/plain' },
      })
    })

    server = await Http.createServer(handler)

    const response = await fetch(server.url)
    expect(await response.text()).toBe('abc')
  })

  test('routes malformed host header URL parsing errors through onError', async () => {
    const [req, res] = createMockRequest({
      rawHeaders: ['Host', 'a, b'],
    })
    const onError = vi.fn((error: unknown) => {
      return new Response(error instanceof TypeError ? 'bad host' : 'unexpected', {
        status: 500,
        headers: { 'Content-Type': 'text/plain' },
      })
    })
    const handler = Request.toNodeListener(async () => new Response('ok'), { onError })

    await expect(Promise.resolve(handler(req, res))).resolves.toBeUndefined()
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onError.mock.calls[0]![0]).toBeInstanceOf(TypeError)
    expect(Buffer.concat(res.body).toString()).toBe('bad host')
  })
})
