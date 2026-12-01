import { afterEach, describe, expect, test, vi } from 'vp/test'

import * as Https from './https.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('Https.required', () => {
  test('is off when MPP_REQUIRE_HTTPS is unset', () => {
    vi.stubEnv('MPP_REQUIRE_HTTPS', '')
    expect(Https.required()).toBe(false)
  })

  test.each(['1', 'true', 'TRUE', ' true '])('is on for MPP_REQUIRE_HTTPS=%j', (value) => {
    vi.stubEnv('MPP_REQUIRE_HTTPS', value)
    expect(Https.required()).toBe(true)
  })

  test.each(['0', 'false', 'yes'])('is off for MPP_REQUIRE_HTTPS=%j', (value) => {
    vi.stubEnv('MPP_REQUIRE_HTTPS', value)
    expect(Https.required()).toBe(false)
  })
})

describe('Https.allows', () => {
  test.each([
    ['https://example.com/paid', true],
    ['http://example.com/paid', false],
    ['http://localhost:3000/paid', true],
    ['http://LOCALHOST/paid', true],
    ['http://127.0.0.1:8080/paid', true],
    ['http://127.10.0.1/paid', true],
    ['http://[::1]:8080/paid', true],
    ['http://128.0.0.1/paid', false],
    ['http://localhost.example.com/paid', false],
    ['http://127.0.0.1.example.com/paid', false],
  ])('%s: %s', (url, allowed) => {
    expect(Https.allows(new URL(url))).toBe(allowed)
  })
})

describe('Https.allowsRequest', () => {
  test.each([
    ['https://example.com/paid', {}, true],
    ['http://example.com/paid', {}, false],
    ['http://localhost:3000/paid', {}, true],
    ['http://example.com/paid', { 'X-Forwarded-Proto': 'https' }, true],
    ['http://example.com/paid', { 'X-Forwarded-Proto': 'HTTPS, http' }, true],
    ['http://example.com/paid', { 'X-Forwarded-Proto': 'http' }, false],
    ['http://example.com/paid', { Forwarded: 'for=192.0.2.60;proto=https;by=203.0.113.43' }, true],
    ['http://example.com/paid', { Forwarded: 'Proto="https"' }, true],
    ['http://example.com/paid', { Forwarded: 'proto=http, proto=https' }, false],
    // Forwarded takes precedence over X-Forwarded-Proto.
    ['http://example.com/paid', { Forwarded: 'proto=http', 'X-Forwarded-Proto': 'https' }, false],
    // A proxy on loopback forwarding a plain HTTP request from another host.
    [
      'http://127.0.0.1:3000/paid',
      { 'X-Forwarded-Proto': 'http', 'X-Forwarded-Host': 'example.com' },
      false,
    ],
    ['http://127.0.0.1:3000/paid', { Forwarded: 'proto=http;host=example.com' }, false],
    ['http://127.0.0.1:3000/paid', { Forwarded: 'proto=http;host="localhost:8080"' }, true],
    ['https://example.com/paid', { 'X-Forwarded-Proto': 'http' }, false],
    // The first of a repeated parameter wins.
    ['http://example.com/paid', { Forwarded: 'proto=https;proto=http' }, true],
  ])('%s with %j: %s', (url, headers, allowed) => {
    expect(Https.allowsRequest(new Request(url, { headers }))).toBe(allowed)
  })

  test('reads the Forwarded header once, and parses only its first element', () => {
    const tail = ',for=192.0.2.60'.repeat(1_000)
    const request = new Request('http://example.com/paid', {
      headers: {
        Forwarded: `proto=http;host=example.com${tail}`,
        'X-Forwarded-Proto': `http${tail}`,
      },
    })
    const get = vi.spyOn(request.headers, 'get')
    const split = vi.spyOn(String.prototype, 'split')
    try {
      expect(Https.allowsRequest(request)).toBe(false)
      expect(get.mock.calls.filter(([name]) => name.toLowerCase() === 'forwarded')).toHaveLength(1)
      expect(split.mock.contexts.some((value) => String(value).includes(tail))).toBe(false)
    } finally {
      split.mockRestore()
    }
  })
})

describe('Https.refusal', () => {
  test('is a 400 Problem Details response without a Challenge', async () => {
    const response = Https.refusal()
    expect(response.status).toBe(400)
    expect(response.headers.get('WWW-Authenticate')).toBeNull()
    expect(response.headers.get('Content-Type')).toBe('application/problem+json')
    expect(await response.json()).toMatchInlineSnapshot(`
      {
        "detail": "Bad request: Payment requires HTTPS.",
        "status": 400,
        "title": "Bad Request",
        "type": "https://paymentauth.org/problems/bad-request",
      }
    `)
  })
})
