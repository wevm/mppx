import * as http from 'node:http'
import type { AddressInfo } from 'node:net'

import { Method, z } from 'mppx'
import type * as Identity from 'mppx/identity'
import { describe, expect, test, vi } from 'vp/test'

import * as RequestLine from '../server/internal/requestLine.js'
import * as Mppx from '../server/Mppx.js'
import * as Replay from './internal/Replay.js'
import * as Proxy from './Proxy.js'
import * as Service from './Service.js'

describe('request bodies without a credential', () => {
  function create(parameters: { authorize?: boolean | undefined; verifier: Identity.Verifier }) {
    const method = Method.toServer(
      Method.from({
        name: 'mock',
        intent: 'charge',
        schema: {
          credential: { payload: z.object({ token: z.string() }) },
          request: z.object({ amount: z.string() }),
        },
      }),
      {
        ...(parameters.authorize && {
          authorize: () => ({
            receipt: {
              method: 'mock',
              reference: 'ref',
              status: 'success' as const,
              timestamp: new Date().toISOString(),
            },
          }),
        }),
        async broadcast() {
          throw new Error('not called')
        },
      },
    )
    const mppx = Mppx.create({
      methods: [method],
      realm: 'api.example.com',
      secretKey: 'test-secret-key-test-secret-key-32',
    })
    const upstream = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) =>
        new Response(await new Request(input, init).text()),
    )
    const proxy = Proxy.create({
      fetch: upstream,
      maxRequestBodySize: 8,
      services: [
        Service.from('api', {
          baseUrl: 'https://upstream.example',
          routes: {
            'POST /paid': mppx.charge({ amount: '1', identity: [parameters.verifier] }),
          },
        }),
      ],
    })
    return { proxy, upstream }
  }

  /** A body streamed without a Content-Length. */
  function streamed(body: string, options: { bytes?: boolean | undefined } = {}) {
    const bytes = new TextEncoder().encode(body)
    return new Request('https://proxy.example/api/paid', {
      body: new ReadableStream({
        ...(options.bytes && { type: 'bytes' as const }),
        start(controller: ReadableStreamController<Uint8Array>) {
          controller.enqueue(bytes.slice(0, 4))
          controller.enqueue(bytes.slice(4))
          controller.close()
        },
      }),
      duplex: 'half',
      method: 'POST',
    } as RequestInit)
  }

  /** A verifier that reads the whole body, as a Content-Digest check does. */
  function reader() {
    const reads: (string | null)[] = []
    const verifier: Identity.Verifier = {
      async verify(request) {
        const body = await request
          .clone()
          .text()
          .catch(() => null)
        reads.push(body)
        return body === null
          ? { status: 'invalid', reason: 'The request body could not be read.' }
          : { status: 'valid', value: true }
      },
    }
    return { reads, verifier }
  }

  test('behavior: rejects a streamed body over maxRequestBodySize that a verifier reads', async () => {
    const { reads, verifier } = reader()
    const { proxy, upstream } = create({ verifier })
    const response = await proxy.fetch(streamed('x'.repeat(64)))
    expect(response.status).toBe(413)
    expect(await response.text()).toBe('Payload Too Large')
    expect(reads).toEqual([null])
    expect(upstream).not.toHaveBeenCalled()
  })

  test('behavior: gives a verifier a streamed body within maxRequestBodySize', async () => {
    const { reads, verifier } = reader()
    const { proxy, upstream } = create({ verifier })
    const response = await proxy.fetch(streamed('{"a":1}'))
    expect(response.status).toBe(402)
    expect(reads).toEqual(['{"a":1}'])
    expect(upstream).not.toHaveBeenCalled()
  })

  test('behavior: bounds an authorized streamed body before forwarding it', async () => {
    const verifier: Identity.Verifier = { verify: () => ({ status: 'valid', value: true }) }
    const { proxy, upstream } = create({ authorize: true, verifier })
    const rejected = await proxy.fetch(streamed('x'.repeat(64)))
    expect(rejected.status).toBe(413)
    expect(upstream).not.toHaveBeenCalled()
    const accepted = await proxy.fetch(streamed('{"a":1}'))
    expect(accepted.status).toBe(200)
    expect(await accepted.text()).toBe('{"a":1}')
    expect(upstream).toHaveBeenCalledOnce()
  })

  test('behavior: lets a verifier read the body in BYOB mode', async () => {
    const reads: string[] = []
    const verifier: Identity.Verifier = {
      async verify(request) {
        const reader = request.clone().body!.getReader({ mode: 'byob' })
        let text = ''
        for (;;) {
          const { done, value } = await reader.read(new Uint8Array(16))
          if (done) break
          text += new TextDecoder().decode(value)
        }
        reads.push(text)
        return { status: 'valid', value: true }
      },
    }
    const { proxy, upstream } = create({ verifier })
    const response = await proxy.fetch(streamed('{"a":1}', { bytes: true }))
    expect(response.status).toBe(402)
    expect(reads).toEqual(['{"a":1}'])
    expect(upstream).not.toHaveBeenCalled()
  })

  test('behavior: skips empty chunks of a streamed body', async () => {
    const { reads, verifier } = reader()
    const { proxy } = create({ verifier })
    const bytes = new TextEncoder().encode('{"a":1}')
    const request = new Request('https://proxy.example/api/paid', {
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array())
          controller.enqueue(bytes.slice(0, 3))
          controller.enqueue(new Uint8Array())
          controller.enqueue(bytes.slice(3))
          controller.close()
        },
      }),
      duplex: 'half',
      method: 'POST',
    } as RequestInit)
    const response = await proxy.fetch(request)
    expect(response.status).toBe(402)
    expect(reads).toEqual(['{"a":1}'])
  })

  test('behavior: forwards an authorized body a Node client streams in parts', async () => {
    const verifier: Identity.Verifier = { verify: () => ({ status: 'valid', value: true }) }
    const { proxy, upstream } = create({ authorize: true, verifier })
    const server = http.createServer(proxy.listener)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const [status, text] = await new Promise<[number, string]>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', method: 'POST', path: '/api/paid', port },
          (res) => {
            let body = ''
            res.setEncoding('utf8')
            res.on('data', (chunk) => (body += chunk))
            res.on('end', () => resolve([res.statusCode!, body]))
          },
        )
        req.setTimeout(5_000, () => req.destroy(new Error('timed out')))
        req.on('error', reject)
        req.write('{"a"')
        setTimeout(() => req.write(':'), 50)
        setTimeout(() => req.end('1}'), 100)
      })
      expect(status).toBe(200)
      expect(text).toBe('{"a":1}')
      expect(upstream).toHaveBeenCalledOnce()
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('behavior: sends the Challenge after a verifier reads part of a Node request body', async () => {
    const verifier: Identity.Verifier = {
      async verify(request) {
        const reader = request.clone().body!.getReader()
        await reader.read()
        reader.releaseLock()
        return { status: 'valid', value: true }
      },
    }
    const { proxy, upstream } = create({ verifier })
    const server = http.createServer(proxy.listener)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', method: 'POST', path: '/api/paid', port },
          (res) => {
            res.resume()
            resolve(res.statusCode!)
          },
        )
        req.setTimeout(5_000, () => req.destroy(new Error('timed out')))
        req.on('error', reject)
        // Chunks the verifier leaves unread stay buffered in the paused Node request.
        req.write('{"a"')
        setTimeout(() => req.write(':'), 50)
        setTimeout(() => req.write('1'), 100)
        setTimeout(() => req.end('}'), 150)
      })
      expect(status).toBe(402)
      expect(upstream).not.toHaveBeenCalled()
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })

  test('behavior: sends the Challenge when a verifier leaves a Node body read pending', async () => {
    const verifier: Identity.Verifier = {
      async verify(request) {
        const reader = request.clone().body!.getReader()
        await reader.read()
        // Not awaited: this read waits on a chunk the client sends after the verifier returns.
        void reader.read().catch(() => {})
        return { status: 'valid', value: true }
      },
    }
    const { proxy, upstream } = create({ verifier })
    const server = http.createServer(proxy.listener)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as AddressInfo
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: '127.0.0.1', method: 'POST', path: '/api/paid', port },
          (res) => {
            res.resume()
            resolve(res.statusCode!)
          },
        )
        req.setTimeout(5_000, () => req.destroy(new Error('timed out')))
        req.on('error', reject)
        req.write('{"a"')
        setTimeout(() => req.write(':'), 100)
        setTimeout(() => req.write('1'), 150)
        setTimeout(() => req.end('}'), 200)
      })
      expect(status).toBe(402)
      expect(upstream).not.toHaveBeenCalled()
    } finally {
      await new Promise((resolve) => server.close(resolve))
    }
  })
})

describe('Replay.withBodyLimit', () => {
  function post(body: ReadableStream<Uint8Array>) {
    return new Request('https://proxy.example/api/paid', {
      body,
      duplex: 'half',
      method: 'POST',
    } as RequestInit)
  }

  test('behavior: copies a byte stream as a byte stream and a default stream as a default one', () => {
    const bytes = Replay.withBodyLimit(post(new ReadableStream({ type: 'bytes' })), 8)
    expect(() => bytes.request.body!.getReader({ mode: 'byob' }).releaseLock()).not.toThrow()
    const plain = Replay.withBodyLimit(post(new ReadableStream()), 8)
    expect(() => plain.request.body!.getReader({ mode: 'byob' })).toThrow()
  })

  test('behavior: cancels the source while a read of the copy is pending', async () => {
    const cancel = vi.fn()
    const { request } = Replay.withBodyLimit(post(new ReadableStream({ cancel })), 8)
    const reader = request.body!.getReader()
    const read = reader.read()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await reader.cancel('done')
    expect(cancel).toHaveBeenCalledWith('done')
    expect(await read).toEqual({ done: true, value: undefined })
  })

  test('behavior: errors once more than the limit is read', async () => {
    const result = Replay.withBodyLimit(
      post(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(6))
            controller.enqueue(new Uint8Array(6))
            controller.close()
          },
        }),
      ),
      8,
    )
    await expect(result.request.arrayBuffer()).rejects.toThrow()
    expect(result.exceeded()).toBe(true)
  })

  test('behavior: keys copies of a request by the request they were made from', () => {
    const original = post(new ReadableStream())
    const { request: copy } = Replay.withBodyLimit(original, 8)
    expect(RequestLine.origin(copy)).toBe(original)
    expect(RequestLine.origin(RequestLine.copy(copy, new Request(copy.url)))).toBe(original)
    expect(RequestLine.origin(original)).toBe(original)
  })
})
