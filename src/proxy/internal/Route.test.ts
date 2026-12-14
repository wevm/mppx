import { describe, expect, test } from 'vp/test'

import * as Route from './Route.js'

describe('pathname', () => {
  test('behavior: returns pathname without basePath', () => {
    expect(
      Route.pathname(new URL('http://localhost/api/proxy/openai/v1/models'), '/api/proxy'),
    ).toBe('/openai/v1/models')
  })

  test('behavior: handles basePath with trailing slash', () => {
    expect(
      Route.pathname(new URL('http://localhost/api/proxy/stripe/v1/charges'), '/api/proxy/'),
    ).toBe('/stripe/v1/charges')
  })

  test('behavior: returns pathname as-is when no basePath', () => {
    expect(Route.pathname(new URL('http://localhost/openai/v1/models'))).toBe('/openai/v1/models')
  })

  test('error: returns null when basePath does not match', () => {
    expect(
      Route.pathname(new URL('http://localhost/other/openai/v1/models'), '/api/proxy'),
    ).toBeNull()
  })

  test('error: returns null for basePath prefix collision', () => {
    expect(Route.pathname(new URL('http://localhost/proxy2/openai/v1/models'), '/proxy')).toBeNull()
  })

  test('behavior: returns empty string when pathname equals basePath', () => {
    expect(Route.pathname(new URL('http://localhost/proxy'), '/proxy')).toBe('')
  })
})

describe('parse', () => {
  test('behavior: extracts serviceId and upstreamPath', () => {
    expect(Route.parse('/openai/v1/chat/completions')).toMatchInlineSnapshot(`
      {
        "serviceId": "openai",
        "upstreamPath": "/v1/chat/completions",
      }
    `)
  })

  test('behavior: parses anthropic service path', () => {
    expect(Route.parse('/anthropic/v1/messages')).toMatchInlineSnapshot(`
      {
        "serviceId": "anthropic",
        "upstreamPath": "/v1/messages",
      }
    `)
  })

  test('behavior: returns root upstreamPath when no sub-path', () => {
    expect(Route.parse('/stripe')).toMatchInlineSnapshot(`
      {
        "serviceId": "stripe",
        "upstreamPath": "/",
      }
    `)
  })

  test('error: returns null for root path', () => {
    expect(Route.parse('/news/forms/submit/')?.upstreamPath).toBe('/forms/submit/')
    expect(Route.parse('/news//forms//submit')?.upstreamPath).toBe('/forms/submit')
    expect(Route.parse('/news/')?.upstreamPath).toBe('/')
    expect(Route.parse('/')).toBeNull()
  })

  test('error: returns null for empty pathname', () => {
    expect(Route.parse('')).toBeNull()
  })
})

describe('decode', () => {
  test('behavior: percent-decodes each path segment', () => {
    expect(Route.decode('/articles/%73earch')).toBe('/articles/search')
    expect(Route.decode('/articles/a%20b')).toBe('/articles/a b')
    expect(Route.decode('/articles/%2573')).toBeNull()
    expect(Route.decode('/v1/models')).toBe('/v1/models')
  })

  test('error: returns null for segments an upstream may split or rewrite', () => {
    for (const path of [
      '/articles/123%2ffull',
      '/articles/123%2Ffull',
      '/articles/x%5cadmin',
      '/articles/%2e%2e',
      '/articles/search%23extra',
      '/articles/search%3Fextra',
      '/articles/a%09b',
      '/articles/a%0Ab',
      '/articles/%252e%252e',
      '/articles/%252E',
      '/articles/.%252e',
      '/articles/%zz',
      '/articles/%E0%A4%A',
    ])
      expect(Route.decode(path), path).toBeNull()
  })
})

describe('decodePattern', () => {
  test('behavior: percent-decodes the escapes in literal text', () => {
    expect(Route.decodePattern('/items/%40private')).toBe('/items/@private')
    expect(Route.decodePattern('/items/%e2%82%ac/:id')).toBe('/items/€/:id')
    expect(Route.decodePattern('/items/%2540')).toBe('/items/%40')
    expect(Route.decodePattern('/v1/models')).toBe('/v1/models')
  })

  test('behavior: escapes decoded pattern syntax', () => {
    expect(Route.decodePattern('/items/%3Aid')).toBe('/items/\\:id')
    expect(Route.decodePattern('/items/%2A')).toBe('/items/\\*')
  })

  test('behavior: keeps regexp groups, escaped characters and unreadable escapes as written', () => {
    expect(Route.decodePattern('/items/(%40.*)')).toBe('/items/(%40.*)')
    expect(Route.decodePattern('/items/\\%40')).toBe('/items/\\%40')
    expect(Route.decodePattern('/items/a%2Fb')).toBe('/items/a%2Fb')
    expect(Route.decodePattern('/items/%E0%A4%A')).toBe('/items/%E0%A4%A')
  })
})

describe('match', () => {
  test('normalizes an escaped trailing slash without disrupting later routes', () => {
    const routes = { 'GET /status\\/': 'status', 'GET /next': 'next', 'GET /': 'root' }
    for (const [path, value] of [
      ['/status', 'status'],
      ['/next', 'next'],
      ['/', 'root'],
    ] as const) {
      expect(Route.match(routes, 'GET', path)?.value).toBe(value)
      expect(Route.matchPath(routes, path)?.value).toBe(value)
    }
  })

  test('behavior: matches a decoded path against a key written with escapes', () => {
    const routes = { 'GET /items/%40private': 'private', 'GET /items/%3Aid': 'literal' }
    expect(Route.match(routes, 'GET', '/items/@private')?.value).toBe('private')
    expect(Route.match(routes, 'GET', '/items/:id')?.value).toBe('literal')
    expect(Route.match(routes, 'GET', '/items/1')).toBeNull()
  })

  test('behavior: matches exact method and path', () => {
    const routes = { 'POST /v1/chat/completions': 'chat' }
    const result = Route.match(routes, 'POST', '/v1/chat/completions')
    expect(result).toMatchInlineSnapshot(`
      {
        "key": "POST /v1/chat/completions",
        "value": "chat",
      }
    `)
  })

  test('behavior: matches wildcard pattern', () => {
    const routes = { 'POST /v1/images/*': 'images' }
    const result = Route.match(routes, 'POST', '/v1/images/generations')
    expect(result).toMatchInlineSnapshot(`
      {
        "key": "POST /v1/images/*",
        "value": "images",
      }
    `)
  })

  test('behavior: method-less pattern matches any method', () => {
    const routes = { '/v1/*': 'catchall' }
    expect(Route.match(routes, 'GET', '/v1/models')).toMatchInlineSnapshot(`
      {
        "key": "/v1/*",
        "value": "catchall",
      }
    `)
    expect(Route.match(routes, 'POST', '/v1/completions')).toMatchInlineSnapshot(`
      {
        "key": "/v1/*",
        "value": "catchall",
      }
    `)
  })

  test('behavior: matches named params', () => {
    const routes = { 'GET /v1/users/:id': 'user' }
    const result = Route.match(routes, 'GET', '/v1/users/123')
    expect(result).toMatchInlineSnapshot(`
      {
        "key": "GET /v1/users/:id",
        "value": "user",
      }
    `)
  })

  test('behavior: first match wins', () => {
    const routes = {
      'POST /v1/chat/completions': 'specific',
      'POST /v1/*': 'general',
    }
    expect(Route.match(routes, 'POST', '/v1/chat/completions')?.value).toBe('specific')
  })

  test('behavior: case insensitive method matching', () => {
    const routes = { 'POST /v1/chat': 'chat' }
    expect(Route.match(routes, 'post', '/v1/chat')).toMatchInlineSnapshot(`
      {
        "key": "POST /v1/chat",
        "value": "chat",
      }
    `)
  })

  test('error: returns null when no match', () => {
    const routes = { 'POST /v1/chat/completions': 'chat' }
    expect(Route.match(routes, 'POST', '/v2/unknown')).toBeNull()
  })

  test('error: returns null for wrong method', () => {
    const routes = { 'POST /v1/chat/completions': 'chat' }
    expect(Route.match(routes, 'GET', '/v1/chat/completions')).toBeNull()
  })
})

describe('matchPath', () => {
  const paidOnly = (v: unknown) => v !== true

  test('behavior: matches route by path without filter', () => {
    const routes = { 'GET /v1/models': true }
    expect(Route.matchPath(routes, '/v1/models')).toMatchObject({
      key: 'GET /v1/models',
    })
  })

  test('behavior: matches paid endpoint by path', () => {
    const routes = { 'GET /v1/generate': { pay: () => {} } }
    expect(Route.matchPath(routes, '/v1/generate', paidOnly)).toMatchObject({
      key: 'GET /v1/generate',
    })
  })

  test('behavior: skips free passthrough routes with filter', () => {
    const routes = {
      'GET /v1/models': true,
      'POST /v1/generate': { pay: () => {} },
    }
    expect(Route.matchPath(routes, '/v1/models', paidOnly)).toBeNull()
  })

  test('behavior: matches paid route even with different method', () => {
    const routes = {
      'GET /v1/stream': { pay: () => {} },
    }
    expect(Route.matchPath(routes, '/v1/stream', paidOnly)).toMatchObject({
      key: 'GET /v1/stream',
    })
  })

  test('behavior: skips free and matches next paid route', () => {
    const routes = {
      'GET /v1/*': true,
      'POST /v1/*': { pay: () => {} },
    }
    const result = Route.matchPath(routes, '/v1/cachedContents', paidOnly)
    expect(result).toMatchObject({ key: 'POST /v1/*' })
  })

  // TODO (brendanryan): Relax this if `matchPath()` gains method-aware disambiguation.
  test('error: returns null when multiple paid routes share the same path', () => {
    const routes = {
      'GET /v1/stream': { pay: () => {} },
      'POST /v1/stream': { pay: () => {} },
    }
    expect(Route.matchPath(routes, '/v1/stream', paidOnly)).toBeNull()
  })

  test('error: returns null when all routes are free', () => {
    const routes = {
      'GET /v1/models': true,
      'GET /v1/status': true,
    }
    expect(Route.matchPath(routes, '/v1/models', paidOnly)).toBeNull()
  })

  test('error: returns null when no path match', () => {
    const routes = { 'POST /v1/generate': { pay: () => {} } }
    expect(Route.matchPath(routes, '/v2/unknown', paidOnly)).toBeNull()
  })
})
