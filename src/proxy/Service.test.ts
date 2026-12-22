import { describe, expect, test } from 'vp/test'

import * as Service from './Service.js'

describe('from', () => {
  test('behavior: creates service with id and baseUrl', () => {
    const service = Service.from('api', {
      baseUrl: 'https://api.example.com',
      routes: { 'GET /v1/status': true },
    })
    expect(service.id).toBe('api')
    expect(service.baseUrl).toBe('https://api.example.com')
  })

  test('behavior: preserves upstream error hook', () => {
    const onUpstreamError: Service.UpstreamErrorHandler = () => ({ retry: false })
    const service = Service.from('api', {
      baseUrl: 'https://api.example.com',
      onUpstreamError,
      routes: { 'GET /v1/status': true },
    })

    expect(service.onUpstreamError).toBe(onUpstreamError)
  })

  test('behavior: bearer sets Authorization header', async () => {
    const service = Service.from('api', {
      baseUrl: 'https://api.example.com',
      bearer: 'sk-123',
      routes: { 'GET /v1/data': true },
    })
    const req = new Request('https://example.com')
    const ctx = { request: req, service, upstreamPath: '/v1/data' }
    const result = await service.rewriteRequest!(req, ctx)
    expect(result.headers.get('authorization')).toBe('Bearer sk-123')
  })

  test('behavior: headers sets custom headers', async () => {
    const service = Service.from('api', {
      baseUrl: 'https://api.example.com',
      headers: { 'X-Api-Key': 'secret' },
      routes: { 'GET /v1/data': true },
    })
    const req = new Request('https://example.com')
    const ctx = { request: req, service, upstreamPath: '/v1/data' }
    const result = await service.rewriteRequest!(req, ctx)
    expect(result.headers.get('x-api-key')).toBe('secret')
  })

  test('behavior: multiple headers sets all headers', async () => {
    const service = Service.from('api', {
      baseUrl: 'https://api.example.com',
      headers: { 'X-Key': 'a', 'X-Secret': 'b' },
      routes: { 'GET /v1/data': true },
    })
    const req = new Request('https://example.com')
    const ctx = { request: req, service, upstreamPath: '/v1/data' }
    const result = await service.rewriteRequest!(req, ctx)
    expect(result.headers.get('x-key')).toBe('a')
    expect(result.headers.get('x-secret')).toBe('b')
  })

  test('behavior: mutate calls mutate function', async () => {
    const service = Service.from('api', {
      baseUrl: 'https://api.example.com',
      mutate: (req) => {
        req.headers.set('X-Mutated', 'yes')
        return req
      },
      routes: { 'GET /v1/data': true },
    })
    const req = new Request('https://example.com')
    const ctx = { request: req, service, upstreamPath: '/v1/data' }
    const result = await service.rewriteRequest!(req, ctx)
    expect(result.headers.get('x-mutated')).toBe('yes')
  })

  test('behavior: no auth config means no rewriteRequest', () => {
    const service = Service.from('api', {
      baseUrl: 'https://api.example.com',
      routes: { 'GET /v1/data': true },
    })
    expect(service.rewriteRequest).toBeUndefined()
  })

  test('behavior: per-endpoint options override service bearer', async () => {
    const handler: Service.IntentHandler = async () => ({
      status: 200 as const,
      withReceipt: <T>(r: T) => r,
    })
    const service = Service.from('api', {
      baseUrl: 'https://api.example.com',
      bearer: 'sk-default',
      routes: {
        'GET /v1/data': {
          pay: handler,
          options: { bearer: 'sk-override' },
        },
      },
    })
    const endpoint = service.routes['GET /v1/data']!
    const options = Service.getOptions(endpoint)
    const req = new Request('https://example.com')
    const ctx = { request: req, service, upstreamPath: '/v1/data', ...options }
    const result = await service.rewriteRequest!(req, ctx)
    expect(result.headers.get('authorization')).toBe('Bearer sk-override')
  })
})

describe('custom', () => {
  test('behavior: alias for from', () => {
    expect(Service.custom).toBe(Service.from)
  })
})

describe('paymentOf', () => {
  test('behavior: returns null for free passthrough endpoint', () => {
    expect(Service.paymentOf(true)).toBeNull()
  })

  test('behavior: returns null for paid handler without _internal metadata', () => {
    const handler: Service.IntentHandler = async () => ({
      status: 200 as const,
      withReceipt: <T>(r: T) => r,
    })
    expect(Service.paymentOf(handler)).toBeNull()
  })

  test('behavior: returns null for paid endpoint object without _internal metadata', () => {
    const handler: Service.IntentHandler = async () => ({
      status: 200 as const,
      withReceipt: <T>(r: T) => r,
    })
    expect(Service.paymentOf({ pay: handler, options: {} })).toBeNull()
  })

  test('behavior: publishes omitted amounts as null without mutating explicit offers', () => {
    const handler = Object.assign(
      async () => ({ status: 200 as const, withReceipt: <T>(r: T) => r }),
      {
        _internal: {
          _canonicalRequest: { amount: '1', currency: '0x01' },
          intent: 'charge',
          name: 'tempo',
        },
      },
    )
    const offers = [
      { currency: '0x01', intent: 'charge', method: 'tempo' },
      { amount: null, currency: '0x01', intent: 'session', method: 'tempo', unitType: 'request' },
      { amount: '0', intent: 'charge', method: 'tempo' },
    ]
    expect(Service.paymentOf({ offers, pay: handler })).toEqual({
      offers: [{ ...offers[0], amount: null }, offers[1], offers[2]],
    })
    expect(offers[0]).not.toHaveProperty('amount')
    expect(Service.paymentOf({ free: true, offers })).toBeNull()
  })

  test('behavior: derives payment metadata from the canonical request', () => {
    const handler = Object.assign(
      async () => ({
        status: 200 as const,
        withReceipt: <T>(r: T) => r,
      }),
      {
        _internal: {
          _canonicalRequest: {
            amount: '1000000',
            currency: '0xUSDC',
            recipient: '0x1',
          },
          _stableBinding: () => ({}),
          amount: '1',
          asset: 'raw-asset',
          authorize: () => undefined,
          client: { apiKey: 'secret' },
          decimals: 6,
          description: 'Generate text',
          defaults: {},
          intent: 'charge',
          name: 'mock',
          request: () => ({}),
          respond: () => undefined,
          schema: {},
          stableBinding: () => ({}),
          transport: {},
          verify: () => undefined,
        },
      },
    )

    expect(Service.paymentOf(handler as never)).toEqual({
      amount: '1000000',
      currency: '0xUSDC',
      description: 'Generate text',
      intent: 'charge',
      method: 'mock',
      recipient: '0x1',
    })
  })

  test('behavior: derives every explicitly composed payment offer', () => {
    const handler = Object.assign(
      async () => ({
        status: 200 as const,
        withReceipt: <T>(r: T) => r,
      }),
      {
        _internal: {
          offers: [
            {
              _canonicalRequest: { amount: '1000000', currency: '0xUSDC' },
              amount: '1',
              decimals: 6,
              description: 'USDC',
              intent: 'charge',
              name: 'tempo',
            },
            {
              _canonicalRequest: { amount: '2000000', currency: '0xNANOUSD' },
              amount: '2',
              decimals: 6,
              description: 'NANOUSD',
              intent: 'charge',
              name: 'tempo',
            },
          ],
        },
      },
    )

    expect(Service.paymentOf(handler as never)).toEqual({
      offers: [
        {
          amount: '1000000',
          currency: '0xUSDC',
          description: 'USDC',
          intent: 'charge',
          method: 'tempo',
        },
        {
          amount: '2000000',
          currency: '0xNANOUSD',
          description: 'NANOUSD',
          intent: 'charge',
          method: 'tempo',
        },
      ],
    })
  })
})

describe('getOptions', () => {
  test('behavior: returns options from endpoint object', () => {
    const handler: Service.IntentHandler = async () => ({
      status: 200 as const,
      withReceipt: <T>(r: T) => r,
    })
    const endpoint: Service.Endpoint = { pay: handler, options: { apiKey: 'sk-123' } }
    expect(Service.getOptions(endpoint)).toEqual({ apiKey: 'sk-123' })
  })

  test('behavior: returns undefined for function endpoint', () => {
    const handler: Service.IntentHandler = async () => ({
      status: 200 as const,
      withReceipt: <T>(r: T) => r,
    })
    expect(Service.getOptions(handler)).toBeUndefined()
  })

  test('behavior: returns undefined for true endpoint', () => {
    expect(Service.getOptions(true)).toBeUndefined()
  })
})

describe('getHandler', () => {
  const handler = (async () => ({
    status: 402,
    challenge: new Response(),
  })) as Service.IntentHandler

  test('returns the handler of a paid endpoint', () => {
    expect(Service.getHandler(handler)).toBe(handler)
    expect(Service.getHandler({ pay: handler, summary: 'Paid' })).toBe(handler)
  })

  test('returns undefined only for routes declared free', () => {
    expect(Service.getHandler(true)).toBeUndefined()
    expect(Service.getHandler({ free: true, summary: 'Free' })).toBeUndefined()
  })

  test.each([
    ['{ pay: undefined }', { pay: undefined }],
    ['a misspelled key', { charge: handler }],
    ['undefined', undefined],
    ['false', false],
  ])('fails closed for %s', (_, endpoint) => {
    expect(() => Service.getHandler(endpoint as never)).toThrowError('Invalid proxy endpoint')
  })
})
