import { Challenge, Constants, Credential, Mcp, Receipt } from 'mppx'
import { Transport } from 'mppx/server'
import { Methods } from 'mppx/tempo'
import { describe, expect, test } from 'vp/test'

import { BadRequestError, ChannelClosedError } from '../Errors.js'
import {
  CredentialReplayedError,
  InternalPaymentError,
  InvalidPayloadError,
  MalformedCredentialError,
  MultipleCredentialsError,
  PaymentOutcomeUnknownError,
  PaymentRequiredError,
  VerificationFailedError,
} from '../Errors.js'

const realm = 'api.example.com'
const secretKey = 'test-secret-key-test-secret-key-32'

const challenge = Challenge.fromMethod(Methods.charge, {
  realm,
  secretKey,
  expires: '2025-01-01T00:00:00.000Z',
  request: {
    amount: '1000',
    currency: '0x20c0000000000000000000000000000000000001',
    decimals: 6,
    recipient: '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
  },
})

const credential = Credential.from({
  challenge,
  payload: { signature: '0xabc123', type: 'transaction' },
})

const receipt = Receipt.from({
  method: 'tempo',
  status: 'success',
  timestamp: '2025-01-01T00:00:00.000Z',
  reference: '0xtxhash',
})

describe('http', () => {
  test('answers an unknown payment outcome with a 402 problem and no challenge', async () => {
    const response = await Transport.http().respondChallenge({
      challenge,
      error: new PaymentOutcomeUnknownError({
        challenge,
        credential: Credential.serialize(credential),
      }),
      input: new Request('https://example.com/resource', {
        headers: { Accept: 'text/html' },
      }),
    })

    expect(response.status).toBe(402)
    expect(response.headers.get(Constants.Headers.wwwAuthenticate)).toBeNull()
    expect(response.headers.get('Content-Type')).toBe('application/problem+json')
    expect(await response.json()).toMatchObject({
      status: 402,
      type: 'https://paymentauth.org/problems/payment-outcome-unknown',
    })
  })

  describe('captureRequest', () => {
    test('captures method, url, and headers into a cloned snapshot', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com/resource?foo=bar', {
        method: 'POST',
        body: JSON.stringify({ prompt: 'hello' }),
        headers: { Authorization: Credential.serialize(credential), 'X-Test': '1' },
      })

      const captured = await transport.captureRequest?.(request)
      expect(captured).toEqual({
        headers: new Headers(request.headers),
        hasBody: true,
        method: 'POST',
        url: new URL('https://example.com/resource?foo=bar'),
      })
      expect(captured).not.toBe(request)
      expect(captured?.headers).not.toBe(request.headers)
    })
  })

  describe('getCredential', () => {
    test('returns credential from Authorization header', () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      })

      expect(transport.getCredential(request)).toMatchInlineSnapshot(`
        {
          "challenge": {
            "expires": "2025-01-01T00:00:00.000Z",
            "id": "ITdnfSy5EVxmsDHMll-mcEbGENBvnz3jfySVS8uFS7Y",
            "intent": "charge",
            "method": "tempo",
            "realm": "api.example.com",
            "request": {
              "amount": "1000000000",
              "currency": "0x20c0000000000000000000000000000000000001",
              "recipient": "0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00",
            },
          },
          "payload": {
            "signature": "0xabc123",
            "type": "transaction",
          },
        }
      `)
    })

    test('returns null when no Authorization header', () => {
      const transport = Transport.http()
      const request = new Request('https://example.com')

      expect(transport.getCredential(request)).toBeNull()
    })

    test('returns null when no Payment scheme present', () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Authorization: 'Bearer invalid' },
      })

      expect(transport.getCredential(request)).toBeNull()
    })

    test('ignores a Payment credential in the field the challenge did not select', () => {
      const transport = Transport.http({ requiresAuth: true })
      const request = new Request('https://example.com', {
        headers: { Authorization: Credential.serialize(credential) },
      })

      expect(transport.getCredential(request)).toBeNull()
    })

    test.each(['Payment', 'Payment ', 'Bearer x, Payment'])(
      'treats %j without a token as absent',
      (value) => {
        const transport = Transport.http()
        const request = new Request('https://example.com', { headers: { Authorization: value } })

        expect(transport.getCredential(request)).toBeNull()
      },
    )

    test('throws malformed for a token that is not base64url JSON', () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Authorization: 'Payment not-json' },
      })

      expect(() => transport.getCredential(request)).toThrow(
        Credential.InvalidCredentialEncodingError,
      )
    })

    test('throws malformed for a credential field over 65536 octets', () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Authorization: `Payment ${'a'.repeat(64 * 1024)}` },
      })

      expect(() => transport.getCredential(request)).toThrow(
        Credential.InvalidCredentialEncodingError,
      )
    })

    test.each([
      {
        name: 'comma-joined in Authorization',
        headers: {
          Authorization: `${Credential.serialize(credential)}, ${Credential.serialize(credential)}`,
        },
      },
      {
        name: 'across Authorization and Payment-Authorization',
        headers: {
          Authorization: Credential.serialize(credential),
          [Constants.Headers.paymentAuthorization]: Credential.serialize(credential),
        },
      },
    ])('throws bad request for more than one Payment credential: $name', ({ headers }) => {
      for (const transport of [Transport.http(), Transport.http({ requiresAuth: true })]) {
        const request = new Request('https://example.com', { headers })
        expect(() => transport.getCredential(request)).toThrow(MultipleCredentialsError)
      }
    })

    test.each([
      {
        name: 'quoted comma in another scheme',
        authorization: 'Digest username="alice, Payment bob", realm="x"',
      },
      {
        name: 'oversized unselected field',
        authorization: 'Payment a, Payment b, ' + 'x'.repeat(64 * 1024),
      },
    ])('ignores Authorization text that is not a second credential: $name', ({ authorization }) => {
      const transport = Transport.http({ requiresAuth: true })
      const request = new Request('https://example.com', {
        headers: {
          Authorization: authorization,
          [Constants.Headers.paymentAuthorization]: Credential.serialize(credential),
        },
      })

      expect(transport.getCredential(request)?.challenge.id).toBe(challenge.id)
    })

    test('reads the Payment credential the count counted, past a quoted comma', () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: {
          Authorization: `Digest realm="a, Payment bogus", ${Credential.serialize(credential)}`,
        },
      })

      expect(transport.getCredential(request)?.challenge.id).toBe(challenge.id)
    })

    test('uses Payment-Authorization when application authentication is required', () => {
      const transport = Transport.http({ requiresAuth: true })
      const request = new Request('https://example.com', {
        headers: {
          Authorization: 'Bearer ordinary-authentication',
          [Constants.Headers.paymentAuthorization]: Credential.serialize(credential),
        },
      })

      expect(transport.getCredential(request)?.challenge.id).toBe(challenge.id)
    })
  })

  describe('respondChallenge', () => {
    test('default', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com')

      const response = await transport.respondChallenge({ challenge, input: request })

      expect({
        status: response.status,
        headers: Object.fromEntries(response.headers),
      }).toMatchInlineSnapshot(`
        {
          "headers": {
            "cache-control": "no-store",
            "www-authenticate": "Payment id="ITdnfSy5EVxmsDHMll-mcEbGENBvnz3jfySVS8uFS7Y", realm="api.example.com", method="tempo", intent="charge", request="eyJhbW91bnQiOiIxMDAwMDAwMDAwIiwiY3VycmVuY3kiOiIweDIwYzAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDEiLCJyZWNpcGllbnQiOiIweDc0MmQzNUNjNjYzNEMwNTMyOTI1YTNiODQ0QmM5ZTc1OTVmOGZFMDAifQ", expires="2025-01-01T00:00:00.000Z"",
          },
          "status": 402,
        }
      `)
    })
  })

  describe('respondChallenge html', () => {
    const htmlOptions = {
      config: { foo: 'bar' },
      content: '<script src="/pay.js"></script>',
      formatAmount: () => '$10.00',
      text: undefined,
      theme: undefined,
    } satisfies Parameters<Transport.Http['respondChallenge']>[0]['html']

    test('returns html when Accept includes text/html', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Accept: 'text/html' },
      })

      const response = await transport.respondChallenge({
        challenge,
        input: request,
        html: htmlOptions,
      })

      expect(response.status).toBe(402)
      expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8')
      expect(response.headers.get('WWW-Authenticate')).toContain('Payment')
      expect(response.headers.get('Cache-Control')).toBe('no-store')

      const body = await response.text()
      expect(body).toContain('<!doctype html>')
      expect(body).toContain('<title>Payment Required</title>')
      expect(body).toContain('$10.00')
      expect(body).toContain('Payment Required')
      expect(body).toContain('<script src="/pay.js"></script>')
      expect(body).toContain('__MPPX_DATA__')
    })

    test('loads lazy content only when rendering html', async () => {
      const transport = Transport.http()
      let loads = 0
      const html = {
        ...htmlOptions,
        content: async () => {
          loads++
          return '<script src="/lazy.js"></script>'
        },
      }

      await transport.respondChallenge({
        challenge,
        input: new Request('https://example.com'),
        html,
      })
      expect(loads).toBe(0)

      const response = await transport.respondChallenge({
        challenge,
        input: new Request('https://example.com', { headers: { Accept: 'text/html' } }),
        html,
      })
      expect(loads).toBe(1)
      expect(await response.text()).toContain('<script src="/lazy.js"></script>')
    })

    test('returns service worker script when __mppx_worker param is set', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com?__mppx_worker')

      const response = await transport.respondChallenge({
        challenge,
        input: request,
        html: htmlOptions,
      })

      expect(response.status).toBe(200)
      expect(response.headers.get('Content-Type')).toBe('application/javascript')
      expect(response.headers.get('Cache-Control')).toBe('no-store')

      const body = await response.text()
      expect(body).toContain('addEventListener')
    })

    test('does not return html when Accept does not include text/html', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Accept: 'application/json' },
      })

      const response = await transport.respondChallenge({
        challenge,
        input: request,
        html: htmlOptions,
      })

      expect(response.status).toBe(402)
      expect(response.headers.get('Content-Type')).toBeNull()
      expect(await response.text()).toBe('')
    })

    test('renders description when challenge has one', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Accept: 'text/html' },
      })

      const challengeWithDescription = {
        ...challenge,
        description: 'Access to premium content',
      }

      const response = await transport.respondChallenge({
        challenge: challengeWithDescription,
        input: request,
        html: htmlOptions,
      })

      const body = await response.text()
      expect(body).toContain('Access to premium content')
      expect(body).toContain('mppx-summary-description')
    })

    test('renders expires when challenge has one', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Accept: 'text/html' },
      })

      const response = await transport.respondChallenge({
        challenge,
        input: request,
        html: htmlOptions,
      })

      const body = await response.text()
      expect(body).toContain('Expires at')
      expect(body).toContain('2025-01-01T00:00:00.000Z')
      expect(body).toContain('mppx-summary-expires')
    })

    test('does not render description when challenge lacks one', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Accept: 'text/html' },
      })

      const challengeNoDescription = { ...challenge }
      delete (challengeNoDescription as any).description

      const response = await transport.respondChallenge({
        challenge: challengeNoDescription,
        input: request,
        html: htmlOptions,
      })

      const body = await response.text()
      expect(body).not.toMatch(/<p class="mppx-summary-description"/)
    })

    test('applies custom text', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Accept: 'text/html' },
      })

      const response = await transport.respondChallenge({
        challenge,
        input: request,
        html: {
          ...htmlOptions,
          text: { title: 'Pay Up', paymentRequired: 'Gotta Pay' },
        },
      })

      const body = await response.text()
      expect(body).toContain('<title>Pay Up</title>')
      expect(body).toContain('Gotta Pay')
    })

    test('uses paymentRequired as the title when title is omitted', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Accept: 'text/html' },
      })

      const response = await transport.respondChallenge({
        challenge,
        input: request,
        html: {
          ...htmlOptions,
          text: { paymentRequired: 'Gotta Pay' },
        },
      })

      const body = await response.text()
      expect(body).toContain('<title>Gotta Pay</title>')
      expect(body).toContain('<span>Gotta Pay</span>')
    })

    test('applies custom theme logo', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Accept: 'text/html' },
      })

      const response = await transport.respondChallenge({
        challenge,
        input: request,
        html: {
          ...htmlOptions,
          theme: { logo: 'https://example.com/logo.png' },
        },
      })

      const body = await response.text()
      expect(body).toContain('https://example.com/logo.png')
      expect(body).toContain('mppx-logo')
    })

    test('embeds config and challenge in data script', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Accept: 'text/html' },
      })

      const response = await transport.respondChallenge({
        challenge,
        input: request,
        html: htmlOptions,
      })

      const body = await response.text()
      // Extract the JSON data from the script tag
      const dataMatch = body.match(
        /<script[^>]*id="__MPPX_DATA__"[^>]*type="application\/json"[^>]*>\s*([\s\S]*?)\s*<\/script>/s,
      )
      expect(dataMatch).not.toBeNull()

      const dataMap = JSON.parse(dataMatch?.[1]?.replace(/\\u003c/g, '<') ?? '')
      expect(typeof dataMap).toBe('object')
      expect(Object.keys(dataMap)).toHaveLength(1)
      const data = dataMap[challenge.id]
      expect(data.config).toEqual({ foo: 'bar' })
      expect(data.challenge.id).toBe(challenge.id)
      expect(data.challenge.method).toBe('tempo')
      expect(data.text.paymentRequired).toBe('Payment Required')
    })

    test('sanitizes html in formatted amount', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com', {
        headers: { Accept: 'text/html' },
      })

      const response = await transport.respondChallenge({
        challenge,
        input: request,
        html: {
          ...htmlOptions,
          formatAmount: () => '<script>alert("xss")</script>',
        },
      })

      const body = await response.text()
      expect(body).not.toContain('<script>alert("xss")</script>')
      expect(body).toContain('&lt;script&gt;')
    })
  })

  describe('respondChallenge with error status codes', () => {
    test('BadRequestError returns 400', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com')
      const error = new BadRequestError({ reason: 'invalid parameters' })

      const response = await transport.respondChallenge({ challenge, input: request, error })

      expect(response.status).toBe(400)
      const body = await response.json()
      expect(body.type).toBe('https://paymentauth.org/problems/bad-request')
      expect(body.status).toBe(400)
    })

    test('ChannelClosedError returns 410', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com')
      const error = new ChannelClosedError({ reason: 'channel finalized' })

      const response = await transport.respondChallenge({ challenge, input: request, error })

      expect(response.status).toBe(410)
      const body = await response.json()
      expect(body.type).toBe('https://paymentauth.org/problems/session/channel-finalized')
      expect(body.status).toBe(410)
    })

    test('sends Retry-After when the error sets retryAfter', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com')
      const error = new VerificationFailedError({ reason: 'settlement pending', retryAfter: 5 })

      const response = await transport.respondChallenge({ challenge, input: request, error })

      expect(response.status).toBe(402)
      expect(response.headers.get('Retry-After')).toBe('5')
      expect(response.headers.has('WWW-Authenticate')).toBe(true)
      expect(await response.json()).toEqual({
        ...error.toProblemDetails(challenge.id),
        hint: expect.stringContaining('Wait at least 5 seconds'),
      })
    })

    test('sends Retry-After on a 500 that sets retryAfter', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com')
      const error = new InternalPaymentError({ retryAfter: 30 })

      const response = await transport.respondChallenge({ challenge, input: request, error })

      expect(response.status).toBe(500)
      expect(response.headers.get('Retry-After')).toBe('30')
    })

    test('sends no Retry-After by default', async () => {
      const transport = Transport.http()
      const request = new Request('https://example.com')

      for (const error of [
        undefined,
        new VerificationFailedError({ reason: 'amount mismatch' }),
        new InternalPaymentError(),
      ]) {
        const response = await transport.respondChallenge({ challenge, input: request, error })
        expect(response.headers.has('Retry-After')).toBe(false)
      }
    })

    test.each([
      {
        name: 'verification failure',
        error: new VerificationFailedError({ reason: 'amount mismatch' }),
        status: 402,
        challenged: true,
      },
      {
        name: 'replayed credential',
        error: new CredentialReplayedError({ reason: 'Transaction hash has already been used' }),
        status: 402,
        challenged: true,
      },
      {
        name: 'multiple credentials',
        error: new MultipleCredentialsError(),
        status: 400,
        challenged: false,
      },
    ])('$name returns $status (challenged=$challenged)', async ({ error, status, challenged }) => {
      const transport = Transport.http()
      const request = new Request('https://example.com', { headers: { Accept: 'text/html' } })

      const response = await transport.respondChallenge({
        challenge,
        input: request,
        error,
        html: {
          config: {},
          content: '<script src="/pay.js"></script>',
          formatAmount: () => '$10.00',
          text: undefined,
          theme: undefined,
        },
      })

      expect(response.status).toBe(status)
      expect(response.headers.has('WWW-Authenticate')).toBe(challenged)
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      if (challenged) return
      expect(response.headers.get('Content-Type')).toBe('application/problem+json')
      expect(await response.json()).toEqual(error.toProblemDetails())
    })
  })

  describe('respondReceipt', () => {
    test('default', () => {
      const transport = Transport.http()
      const originalResponse = new Response('OK', { status: 200 })

      const response = transport.respondReceipt({
        credential,
        input: new Request('https://example.com'),
        receipt,
        response: originalResponse,
        challengeId: challenge.id,
      })

      expect({
        status: response.status,
        headers: Object.fromEntries(response.headers),
      }).toMatchInlineSnapshot(`
        {
          "headers": {
            "cache-control": "private",
            "content-type": "text/plain;charset=UTF-8",
            "payment-receipt": "eyJtZXRob2QiOiJ0ZW1wbyIsInJlZmVyZW5jZSI6IjB4dHhoYXNoIiwic3RhdHVzIjoic3VjY2VzcyIsInRpbWVzdGFtcCI6IjIwMjUtMDEtMDFUMDA6MDA6MDAuMDAwWiJ9",
          },
          "status": 200,
        }
      `)
    })

    test('preserves existing cache directives while marking receipts private', () => {
      const transport = Transport.http()
      const originalResponse = new Response('OK', {
        status: 200,
        headers: { 'Cache-Control': 'max-age=60' },
      })

      const response = transport.respondReceipt({
        credential,
        input: new Request('https://example.com'),
        receipt,
        response: originalResponse,
        challengeId: challenge.id,
      })

      expect(response.headers.get('Cache-Control')).toBe('max-age=60, private')
    })
  })
})

describe('mcp', () => {
  const mcpRequest: Mcp.JsonRpcRequest = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'test-tool',
    },
  }

  describe('captureRequest', () => {
    test('captures MCP method into a synthetic request snapshot', async () => {
      const transport = Transport.mcp()

      expect(await transport.captureRequest?.(mcpRequest)).toEqual({
        hasBody: true,
        headers: new Headers(),
        method: 'POST',
        url: new URL('mcp://request/tools%2Fcall'),
      })
    })
  })

  describe('getCredential', () => {
    test('returns credential from _meta', () => {
      const transport = Transport.mcp()
      const request: Mcp.JsonRpcRequest = {
        ...mcpRequest,
        params: {
          ...mcpRequest.params,
          _meta: {
            [Mcp.credentialMetaKey]: credential,
          },
        },
      }

      expect(transport.getCredential(request)).toMatchInlineSnapshot(`
        {
          "challenge": {
            "expires": "2025-01-01T00:00:00.000Z",
            "id": "ITdnfSy5EVxmsDHMll-mcEbGENBvnz3jfySVS8uFS7Y",
            "intent": "charge",
            "method": "tempo",
            "realm": "api.example.com",
            "request": {
              "amount": "1000000000",
              "currency": "0x20c0000000000000000000000000000000000001",
              "recipient": "0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00",
            },
          },
          "payload": {
            "signature": "0xabc123",
            "type": "transaction",
          },
        }
      `)
    })

    test('returns null when no credential in _meta', () => {
      const transport = Transport.mcp()

      expect(transport.getCredential(mcpRequest)).toBeNull()
    })

    test('returns credential from root-level _meta', () => {
      const transport = Transport.mcp()
      const request: Mcp.JsonRpcRequest = {
        ...mcpRequest,
        _meta: { [Mcp.credentialMetaKey]: credential },
      }

      expect(transport.getCredential(request)).toEqual(
        transport.getCredential({
          ...mcpRequest,
          params: { ...mcpRequest.params, _meta: { [Mcp.credentialMetaKey]: credential } },
        }),
      )
      expect(transport.getCredential(request)).not.toBeNull()
    })

    test('throws when root-level credential metadata is malformed', () => {
      const transport = Transport.mcp()
      const request = {
        ...mcpRequest,
        _meta: { [Mcp.credentialMetaKey]: { challenge: {}, payload: {} } },
      } as Mcp.JsonRpcRequest

      expect(() => transport.getCredential(request)).toThrow(
        Credential.InvalidCredentialEncodingError,
      )
    })

    test('ignores a credential on a notification', () => {
      const transport = Transport.mcp()
      const { id: _, ...notification } = mcpRequest

      expect(
        transport.getCredential({
          ...notification,
          params: { ...notification.params, _meta: { [Mcp.credentialMetaKey]: credential } },
        }),
      ).toBeNull()
    })

    test('throws when credential metadata is malformed', () => {
      const transport = Transport.mcp()
      const request = {
        ...mcpRequest,
        params: {
          ...mcpRequest.params,
          _meta: { [Mcp.credentialMetaKey]: { challenge: {}, payload: {} } },
        },
      } as Mcp.JsonRpcRequest

      expect(() => transport.getCredential(request)).toThrow(
        Credential.InvalidCredentialEncodingError,
      )
    })
  })

  describe('respondChallenge', () => {
    test('default', () => {
      const transport = Transport.mcp()

      expect(transport.respondChallenge({ challenge, input: mcpRequest })).toMatchInlineSnapshot(`
        {
          "error": {
            "code": -32042,
            "data": {
              "challenges": [
                {
                  "expires": "2025-01-01T00:00:00.000Z",
                  "id": "ITdnfSy5EVxmsDHMll-mcEbGENBvnz3jfySVS8uFS7Y",
                  "intent": "charge",
                  "method": "tempo",
                  "realm": "api.example.com",
                  "request": {
                    "amount": "1000000000",
                    "currency": "0x20c0000000000000000000000000000000000001",
                    "recipient": "0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00",
                  },
                },
              ],
              "httpStatus": 402,
            },
            "message": "Payment Required",
          },
          "id": 1,
          "jsonrpc": "2.0",
        }
      `)
    })

    test.each([
      {
        code: Mcp.paymentRequiredCode,
        error: new PaymentRequiredError(),
        name: 'payment required',
      },
      {
        code: Mcp.paymentVerificationFailedCode,
        error: new VerificationFailedError(),
        name: 'verification failed',
      },
      {
        code: Mcp.invalidParamsCode,
        error: new MalformedCredentialError(),
        name: 'malformed credential',
      },
      {
        code: Mcp.invalidParamsCode,
        error: new InvalidPayloadError(),
        name: 'invalid payload',
      },
      {
        code: Mcp.internalErrorCode,
        error: new InternalPaymentError(),
        name: 'internal payment error',
      },
    ])('uses $code for $name', async ({ code, error }) => {
      const response = await Transport.mcp().respondChallenge({
        challenge,
        error,
        input: mcpRequest,
      })
      if (!response.error) throw new Error()

      expect(response.error.code).toBe(code)
      expect(response.error.data?.httpStatus).toBe(error.status)
    })
  })

  describe('respondReceipt', () => {
    test('default', () => {
      const transport = Transport.mcp()
      const successResponse: Mcp.Response = {
        jsonrpc: '2.0',
        id: 1,
        result: { content: [] },
      }

      expect(
        transport.respondReceipt({
          credential,
          input: mcpRequest,
          receipt,
          response: successResponse,
          challengeId: challenge.id,
        }),
      ).toMatchInlineSnapshot(`
        {
          "id": 1,
          "jsonrpc": "2.0",
          "result": {
            "_meta": {
              "org.paymentauth/receipt": {
                "challengeId": "ITdnfSy5EVxmsDHMll-mcEbGENBvnz3jfySVS8uFS7Y",
                "method": "tempo",
                "reference": "0xtxhash",
                "status": "success",
                "timestamp": "2025-01-01T00:00:00.000Z",
              },
            },
            "content": [],
          },
        }
      `)
    })

    test('returns error response unchanged', () => {
      const transport = Transport.mcp()
      const errorResponse: Mcp.Response = {
        jsonrpc: '2.0',
        id: 1,
        error: {
          code: -32600,
          message: 'Invalid Request',
        },
      }

      expect(
        transport.respondReceipt({
          credential,
          input: mcpRequest,
          receipt,
          response: errorResponse,
          challengeId: challenge.id,
        }),
      ).toBe(errorResponse)
    })
  })
})

describe('mcp and mcpSdk', () => {
  const meta = { [Mcp.credentialMetaKey]: credential }
  const mcpRequest: Mcp.JsonRpcRequest = { id: 1, method: 'tools/call', params: { _meta: meta } }

  test('read the same credential from _meta', () => {
    expect(Transport.mcpSdk().getCredential({ _meta: meta })).toEqual(
      Transport.mcp().getCredential(mcpRequest),
    )
  })

  test.each([undefined, new PaymentRequiredError(), new VerificationFailedError()])(
    'issue the same challenge error (%s)',
    async (error) => {
      const sdk = await Transport.mcpSdk().respondChallenge({ challenge, error, input: {} })
      const raw = await Transport.mcp().respondChallenge({ challenge, error, input: mcpRequest })

      expect({ code: sdk.code, data: sdk.data }).toEqual({
        code: raw.error?.code,
        data: raw.error?.data,
      })
    },
  )

  test('offer no challenge for an unknown payment outcome', async () => {
    const error = new PaymentOutcomeUnknownError({
      challenge,
      credential: Credential.serialize(credential),
    })
    const sdk = await Transport.mcpSdk().respondChallenge({ challenge, error, input: {} })
    const raw = await Transport.mcp().respondChallenge({ challenge, error, input: mcpRequest })

    for (const data of [sdk.data, raw.error?.data])
      expect(data).toMatchObject({
        challenges: [],
        httpStatus: 402,
        problem: { type: 'https://paymentauth.org/problems/payment-outcome-unknown' },
      })
  })

  test('attach the same receipt', () => {
    const options = { challengeId: challenge.id, credential, receipt }
    const sdk = Transport.mcpSdk().respondReceipt({
      ...options,
      input: {},
      response: { content: [] },
    })
    const raw = Transport.mcp().respondReceipt({
      ...options,
      input: mcpRequest,
      response: { id: 1, result: { content: [] } },
    })

    expect(sdk).toEqual(raw.result)
  })
})
