import { afterEach, describe, expect, test, vi } from 'vp/test'

import * as Https from './https.js'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('Https.required', () => {
  test.each([
    ['', false],
    ['0', false],
    ['false', false],
    ['yes', false],
    ['1', true],
    ['true', true],
    [' TRUE ', true],
  ])('MPP_REQUIRE_HTTPS=%j: %s', (value, required) => {
    vi.stubEnv('MPP_REQUIRE_HTTPS', value)
    expect(Https.required()).toBe(required)
  })
})

describe('Https.assertSecureUrl', () => {
  test.each([
    ['https://example.com/paid', true],
    ['wss://example.com/paid', true],
    ['http://example.com/paid', false],
    ['ws://example.com/paid', false],
    ['/paid', false],
    ['http://localhost:3000/paid', true],
    ['ws://LOCALHOST/paid', true],
    ['http://127.10.0.1/paid', true],
    ['http://[::1]:8080/paid', true],
    ['http://128.0.0.1/paid', false],
    ['http://localhost.example.com/paid', false],
    ['http://127.0.0.1.example.com/paid', false],
  ])('%s: %s', (url, allowed) => {
    if (allowed) expect(() => Https.assertSecureUrl(url)).not.toThrow()
    else expect(() => Https.assertSecureUrl(url)).toThrow('HTTPS is required')
  })
})

describe('Https.allowsRequest', () => {
  test.each([
    ['https://example.com/paid', {}, true],
    ['http://example.com/paid', {}, false],
    ['http://localhost:3000/paid', {}, true],
    ['http://example.com/paid', { 'X-Forwarded-Proto': 'https' }, true],
    ['http://example.com/paid', { 'X-Forwarded-Proto': 'HTTPS, http' }, true],
    ['http://example.com/paid', { 'X-Forwarded-Proto': 'http, https' }, false],
    // A proxy on loopback forwarding a plain HTTP request.
    ['http://127.0.0.1:3000/paid', { 'X-Forwarded-Proto': 'http' }, false],
    ['https://example.com/paid', { 'X-Forwarded-Proto': 'http' }, false],
    // Only X-Forwarded-Proto is read.
    ['http://example.com/paid', { Forwarded: 'proto=https' }, false],
  ])('%s with %j: %s', (url, headers, allowed) => {
    expect(Https.allowsRequest(new Request(url, { headers }))).toBe(allowed)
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
        "code": "bad_request",
        "detail": "Bad request: Payment requires HTTPS.",
        "status": 400,
        "title": "Bad Request",
        "type": "https://paymentauth.org/problems/bad-request",
      }
    `)
  })
})
