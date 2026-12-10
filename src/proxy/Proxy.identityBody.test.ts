import { Method, z } from 'mppx'
import type * as Identity from 'mppx/identity'
import { describe, expect, test, vi } from 'vp/test'

import * as Mppx from '../server/Mppx.js'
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
        async verify() {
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
  function streamed(body: string) {
    const bytes = new TextEncoder().encode(body)
    return new Request('https://proxy.example/api/paid', {
      body: new ReadableStream({
        start(controller) {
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
})
