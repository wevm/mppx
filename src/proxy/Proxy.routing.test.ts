import { describe, expect, test, vi } from 'vp/test'

import * as Proxy from './Proxy.js'
import * as Service from './Service.js'

const paid: Service.IntentHandler = async () => ({
  challenge: new Response('Payment Required', { status: 402 }),
  status: 402,
})

function createProxy(fetch: typeof globalThis.fetch): Proxy.Proxy {
  return Proxy.create({
    fetch,
    services: [
      Service.from('news', {
        baseUrl: 'https://upstream.example',
        routes: {
          'GET /articles/search': paid,
          'GET /articles/:id/full': paid,
          'GET /articles/:id': true,
        },
      }),
    ],
  })
}

describe('route matching', () => {
  test('behavior: prices a percent-encoded path as the route it decodes to', async () => {
    const fetch = vi.fn(async () => new Response('ok'))
    const proxy = createProxy(fetch)

    const res = await proxy.fetch(new Request('https://proxy.example/news/articles/%73earch'))

    expect(res.status).toBe(402)
    expect(fetch).not.toHaveBeenCalled()
  })

  test('behavior: forwards the request path as sent', async () => {
    const fetch = vi.fn(
      async (_input: URL | RequestInfo, _init?: RequestInit) => new Response('ok'),
    )
    const proxy = createProxy(fetch)

    const res = await proxy.fetch(new Request('https://proxy.example/news/articles/a%20b'))

    expect(res.status).toBe(200)
    expect(String(fetch.mock.calls[0]![0])).toBe('https://upstream.example/articles/a%20b')
  })

  test('error: returns 404 for a path segment an upstream may split or rewrite', async () => {
    const fetch = vi.fn(async () => new Response('ok'))
    const proxy = createProxy(fetch)

    for (const path of [
      '/news/articles/123%2ffull',
      '/news/articles/123%2Ffull',
      '/news/articles/x%2f..%2f..%2fadmin',
      '/news/articles/x%5cadmin',
      '/news/articles/%E0%A4%A',
      '/news/articles/search%23extra',
      '/news/articles/search%3Fextra',
      '/news/articles/search%09',
      '/news/articles/search/x/%252e%252e',
      '/news/articles/search/full/%252e%252e',
    ]) {
      const res = await proxy.fetch(new Request(`https://proxy.example${path}`))
      expect(res.status, path).toBe(404)
    }
    expect(fetch).not.toHaveBeenCalled()
  })

  test('behavior: returns upstream redirects to the client instead of following them', async () => {
    const fetch = vi.fn(
      async (_input: URL | RequestInfo, _init?: RequestInit) =>
        new Response(null, { headers: { Location: '/admin' }, status: 302 }),
    )
    const proxy = createProxy(fetch)

    const res = await proxy.fetch(new Request('https://proxy.example/news/articles/1'))

    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe('/admin')
    expect(fetch.mock.calls[0]![1]?.redirect).toBe('manual')
  })
})
