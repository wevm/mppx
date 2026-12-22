import { BodyDigest, Challenge, Method, z } from 'mppx'
import { describe, expect, test } from 'vp/test'

import * as Mppx from '../server/Mppx.js'
import * as Proxy from './Proxy.js'
import * as Service from './Service.js'

describe('digest routes', () => {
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
      async broadcast() {
        return {
          method: 'mock',
          reference: 'ref',
          status: 'success' as const,
          timestamp: new Date().toISOString(),
        }
      },
    },
  )
  const mppx = Mppx.create({
    methods: [method],
    realm: 'api.example.com',
    secretKey: 'test-secret-key-test-secret-key-32',
  })

  const proxy = Proxy.create({
    maxRequestBodySize: 8,
    services: [
      Service.from('api', {
        baseUrl: 'https://upstream.example',
        routes: { 'POST /paid': mppx.charge({ amount: '1', digest: true }) },
      }),
    ],
  })

  /** A body streamed without a Content-Length. */
  function streamed(body: string) {
    const bytes = new TextEncoder().encode(body)
    return new Request('https://proxy.example/api/paid', {
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes)
          controller.close()
        },
      }),
      duplex: 'half',
      method: 'POST',
    } as RequestInit)
  }

  test('rejects a streamed body over maxRequestBodySize before issuing a challenge', async () => {
    const response = await proxy.fetch(streamed('x'.repeat(64)))
    expect(response.status).toBe(413)
  })

  test('issues a challenge bound to a streamed body within maxRequestBodySize', async () => {
    const response = await proxy.fetch(streamed('{"a":1}'))
    expect(response.status).toBe(402)
    expect(Challenge.fromResponse(response).digest).toBe(BodyDigest.compute('{"a":1}'))
  })
})
