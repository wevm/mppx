import { Challenge, Constants, Credential } from 'mppx'
import { Base64 } from 'ox'
import { describe, expect, test } from 'vp/test'

const challenge = Challenge.from({
  id: 'x7Tg2pLqR9mKvNwY3hBcZa',
  realm: 'api.example.com',
  method: 'tempo',
  intent: 'charge',
  request: { amount: '1000' },
})

describe('from', () => {
  test('behavior: creates credential with parsed request', () => {
    const credential = Credential.from({
      challenge,
      payload: { signature: '0x1234' },
    })

    expect(credential).toMatchInlineSnapshot(`
      {
        "challenge": {
          "id": "x7Tg2pLqR9mKvNwY3hBcZa",
          "intent": "charge",
          "method": "tempo",
          "realm": "api.example.com",
          "request": {
            "amount": "1000",
          },
        },
        "payload": {
          "signature": "0x1234",
        },
      }
    `)
  })

  test('behavior: creates credential with source', () => {
    const credential = Credential.from({
      challenge,
      source: 'did:pkh:eip155:1:0x1234567890abcdef',
      payload: { hash: '0xabcd' },
    })

    expect(credential).toMatchInlineSnapshot(`
      {
        "challenge": {
          "id": "x7Tg2pLqR9mKvNwY3hBcZa",
          "intent": "charge",
          "method": "tempo",
          "realm": "api.example.com",
          "request": {
            "amount": "1000",
          },
        },
        "payload": {
          "hash": "0xabcd",
        },
        "source": "did:pkh:eip155:1:0x1234567890abcdef",
      }
    `)
  })

  test('behavior: includes optional challenge fields', () => {
    const credential = Credential.from({
      challenge: {
        ...challenge,
        expires: '2025-01-15T12:00:00Z',
        digest: 'sha-256=abc123',
      },
      payload: { signature: '0x1234' },
    })

    expect(credential.challenge.expires).toBe('2025-01-15T12:00:00Z')
    expect(credential.challenge.digest).toBe('sha-256=abc123')
  })
})

describe('serialize', () => {
  test('behavior: serializes credential to Authorization header format', () => {
    const credential = Credential.from({
      challenge,
      payload: { signature: '0x1234' },
    })

    const header = Credential.serialize(credential)

    expect(header).toMatch(/^Payment /)
    const deserialized = Credential.deserialize(header)
    expect(deserialized.challenge.request).toEqual({ amount: '1000' })
  })

  test('behavior: serializes opaque as a base64url string', () => {
    const credential = Credential.from({
      challenge: Challenge.from({
        id: 'opaque123',
        intent: 'charge',
        meta: { pi: 'pi_3abc123XYZ' },
        method: 'tempo',
        realm: 'api.example.com',
        request: { amount: '1000' },
      }),
      payload: { signature: '0x1234' },
    })

    const header = Credential.serialize(credential)
    const encoded = header.replace(/^Payment\s+/i, '')
    const parsed = JSON.parse(Base64.toString(encoded)) as {
      challenge: { opaque?: unknown }
    }

    expect(parsed.challenge.opaque).toBe('eyJwaSI6InBpXzNhYmMxMjNYWVoifQ')
  })

  test('behavior: echoes raw opaque unchanged', () => {
    const rawChallenge = Challenge.deserialize(
      'Payment id="opaque123", realm="api.example.com", method="tempo", intent="charge", request="eyJhbW91bnQiOiIxMDAwIn0", opaque="eXkgd3Jvbmc"',
    )
    const credential = Credential.from({
      challenge: rawChallenge,
      payload: { signature: '0x1234' },
    })

    const header = Credential.serialize(credential)
    const encoded = header.replace(/^Payment\s+/i, '')
    const parsed = JSON.parse(Base64.toString(encoded)) as {
      challenge: { opaque?: unknown }
    }

    expect(parsed.challenge.opaque).toBe('eXkgd3Jvbmc')
  })
})

describe('deserialize', () => {
  test('behavior: deserializes to credential with parsed request', () => {
    const original = Credential.from({
      challenge,
      payload: { signature: '0x1234' },
    })
    const header = Credential.serialize(original)

    const credential = Credential.deserialize(header)

    expect(credential).toMatchInlineSnapshot(`
      {
        "challenge": {
          "id": "x7Tg2pLqR9mKvNwY3hBcZa",
          "intent": "charge",
          "method": "tempo",
          "realm": "api.example.com",
          "request": {
            "amount": "1000",
          },
        },
        "payload": {
          "signature": "0x1234",
        },
      }
    `)
  })

  test('behavior: roundtrip preserves data', () => {
    const original = Credential.from({
      challenge,
      source: 'did:pkh:eip155:1:0x1234567890abcdef',
      payload: { hash: '0xabcd' },
    })

    const header = Credential.serialize(original)
    const deserialized = Credential.deserialize(header)

    expect(deserialized.challenge.id).toBe(original.challenge.id)
    expect(deserialized.challenge.request).toEqual(original.challenge.request)
    expect(deserialized.payload).toEqual(original.payload)
    expect(deserialized.source).toBe(original.source)
  })

  test('behavior: deserializes spec-compliant opaque string credentials', () => {
    const encoded = Base64.fromString(
      JSON.stringify({
        challenge: {
          id: 'opaque123',
          intent: 'charge',
          method: 'tempo',
          opaque: 'eyJwaSI6InBpXzNhYmMxMjNYWVoifQ',
          realm: 'api.example.com',
          request: 'eyJhbW91bnQiOiIxMDAwIn0',
        },
        payload: { signature: '0x1234' },
      }),
      { pad: false, url: true },
    )

    const credential = Credential.deserialize(`Payment ${encoded}`)

    expect(credential.challenge.opaque).toBe('eyJwaSI6InBpXzNhYmMxMjNYWVoifQ')
    expect(credential.challenge.meta).toBeUndefined()
    expect(credential.challenge.request).toEqual({ amount: '1000' })
  })

  test('security: drops injected meta when opaque is a string', () => {
    const encoded = Base64.fromString(
      JSON.stringify({
        challenge: {
          id: 'opaque123',
          intent: 'charge',
          meta: { _mppx_scope: 'GET /admin' },
          method: 'tempo',
          opaque: 'eyJfbXBweF9zY29wZSI6IkdFVCAvcHVibGljIn0',
          realm: 'api.example.com',
          request: 'eyJhbW91bnQiOiIxMDAwIn0',
        },
        payload: { signature: '0x1234' },
      }),
      { pad: false, url: true },
    )

    const credential = Credential.deserialize(`Payment ${encoded}`)

    expect(credential.challenge.opaque).toBe('eyJfbXBweF9zY29wZSI6IkdFVCAvcHVibGljIn0')
    expect(credential.challenge.meta).toBeUndefined()
  })

  test('behavior: preserves non-json opaque string credentials', () => {
    const encoded = Base64.fromString(
      JSON.stringify({
        challenge: {
          id: 'opaque123',
          intent: 'charge',
          method: 'tempo',
          opaque: 'eXkgd3Jvbmc',
          realm: 'api.example.com',
          request: 'eyJhbW91bnQiOiIxMDAwIn0',
        },
        payload: { signature: '0x1234' },
      }),
      { pad: false, url: true },
    )

    const credential = Credential.deserialize(`Payment ${encoded}`)

    expect(credential.challenge.opaque).toBe('eXkgd3Jvbmc')
    expect(credential.challenge.meta).toBeUndefined()
    expect(credential.challenge.request).toEqual({ amount: '1000' })
  })

  test.each([
    { name: 'array payload', fields: { payload: [] } },
    { name: 'number payload', fields: { payload: 0 } },
    { name: 'string payload', fields: { payload: 'x' } },
    { name: 'null payload', fields: { payload: null } },
    { name: 'missing payload', fields: {} },
    { name: 'array source', fields: { payload: {}, source: [0] } },
    { name: 'object source', fields: { payload: {}, source: {} } },
    { name: 'number source', fields: { payload: {}, source: 1 } },
  ])('error: rejects $name', ({ fields }) => {
    const encoded = Base64.fromString(
      JSON.stringify({
        challenge: {
          id: 'abc',
          intent: 'charge',
          method: 'tempo',
          realm: 'api.example.com',
          request: 'eyJhbW91bnQiOiIxMDAwIn0',
        },
        ...fields,
      }),
      { pad: false, url: true },
    )

    expect(() => Credential.deserialize(`Payment ${encoded}`)).toThrow(
      Credential.InvalidCredentialEncodingError,
    )
  })

  test('behavior: accepts an empty payload object and a string source', () => {
    const encoded = Base64.fromString(
      JSON.stringify({
        challenge: {
          id: 'abc',
          intent: 'charge',
          method: 'tempo',
          realm: 'api.example.com',
          request: 'eyJhbW91bnQiOiIxMDAwIn0',
        },
        payload: {},
        source: 'did:pkh:eip155:4217:0x0000000000000000000000000000000000000001',
      }),
      { pad: false, url: true },
    )

    const credential = Credential.deserialize(`Payment ${encoded}`)

    expect(credential.payload).toEqual({})
    expect(credential.source).toBe('did:pkh:eip155:4217:0x0000000000000000000000000000000000000001')
  })

  test('behavior: preserves legacy object-shaped opaque credentials', () => {
    const encoded = Base64.fromString(
      JSON.stringify({
        challenge: {
          id: 'opaque123',
          intent: 'charge',
          method: 'tempo',
          opaque: { pi: 'pi_3abc123XYZ' },
          realm: 'api.example.com',
          request: 'eyJhbW91bnQiOiIxMDAwIn0',
        },
        payload: { signature: '0x1234' },
      }),
      { pad: false, url: true },
    )

    const credential = Credential.deserialize(`Payment ${encoded}`)

    expect(credential.challenge.opaque).toBe('eyJwaSI6InBpXzNhYmMxMjNYWVoifQ')
    expect(credential.challenge.meta).toEqual({ pi: 'pi_3abc123XYZ' })
  })

  test('error: rejects legacy object-shaped opaque with non-string values', () => {
    const encoded = Base64.fromString(
      JSON.stringify({
        challenge: {
          id: 'opaque123',
          intent: 'charge',
          method: 'tempo',
          opaque: { pi: 123 },
          realm: 'api.example.com',
          request: 'eyJhbW91bnQiOiIxMDAwIn0',
        },
        payload: { signature: '0x1234' },
      }),
      { pad: false, url: true },
    )

    expect(() => Credential.deserialize(`Payment ${encoded}`)).toThrow('Invalid base64url or JSON.')
  })

  test('error: throws for missing Payment scheme', () => {
    expect(() => Credential.deserialize('Bearer abc123')).toThrow('Missing Payment scheme.')
  })

  test('error: throws for invalid base64url', () => {
    expect(() => Credential.deserialize('Payment !!invalid!!')).toThrow(
      'Invalid base64url or JSON.',
    )
  })

  test('error: throws for invalid JSON', () => {
    const invalidJson = btoa('not valid json')
    expect(() => Credential.deserialize(`Payment ${invalidJson}`)).toThrow(
      'Invalid base64url or JSON.',
    )
  })

  test('error: throws for invalid challenge (missing required fields)', () => {
    const invalidCredential = {
      challenge: {
        id: 'abc123',
        // missing realm, method, intent, request
      },
      payload: { signature: '0x1234' },
    }
    const encoded = btoa(JSON.stringify(invalidCredential))
    expect(() => Credential.deserialize(`Payment ${encoded}`)).toThrow()
  })

  test('error: throws for invalid challenge (invalid digest format)', () => {
    const invalidCredential = {
      challenge: {
        id: 'abc123',
        realm: 'api.example.com',
        method: 'tempo',
        intent: 'charge',
        request: 'eyJhbW91bnQiOiIxMDAwIn0',
        digest: 'invalid-digest-format',
      },
      payload: { signature: '0x1234' },
    }
    const encoded = btoa(JSON.stringify(invalidCredential))
    expect(() => Credential.deserialize(`Payment ${encoded}`)).toThrow()
  })
})

describe('fromRequest', () => {
  test('behavior: extracts credential from Request', () => {
    const original = Credential.from({
      challenge,
      payload: { signature: '0x1234' },
    })
    const request = new Request('https://api.example.com/resource', {
      headers: { Authorization: Credential.serialize(original) },
    })

    const credential = Credential.fromRequest(request)

    expect(credential.challenge.id).toBe('x7Tg2pLqR9mKvNwY3hBcZa')
    expect(credential.challenge.request).toEqual({ amount: '1000' })
    expect(credential.payload).toEqual({ signature: '0x1234' })
  })

  test('behavior: extracts Payment from multiple Authorization schemes', () => {
    const original = Credential.from({
      challenge,
      payload: { signature: '0x1234' },
    })
    const headers = new Headers()
    headers.append('Authorization', 'Bearer some-jwt-token')
    headers.append('Authorization', Credential.serialize(original))
    const request = new Request('https://api.example.com/resource', { headers })

    const credential = Credential.fromRequest(request)

    expect(credential.challenge.id).toBe('x7Tg2pLqR9mKvNwY3hBcZa')
    expect(credential.payload).toEqual({ signature: '0x1234' })
  })

  test('behavior: extracts a credential from an alternate header', () => {
    const request = new Request('https://api.example.com/resource', {
      headers: {
        [Constants.Headers.paymentAuthorization]: Credential.serialize(
          Credential.from({ challenge, payload: {} }),
        ),
      },
    })

    expect(
      Credential.fromRequest(request, { header: Constants.Headers.paymentAuthorization }).challenge
        .id,
    ).toBe(challenge.id)
  })

  test('error: throws for missing Authorization header', () => {
    const request = new Request('https://api.example.com/resource')
    expect(() => Credential.fromRequest(request)).toThrow('Missing Authorization header.')
  })

  test('error: throws when no Payment scheme present', () => {
    const request = new Request('https://api.example.com/resource', {
      headers: { Authorization: 'Bearer some-jwt-token' },
    })
    expect(() => Credential.fromRequest(request)).toThrow('Missing Payment scheme.')
  })
})

describe('paymentSchemes', () => {
  test.each([
    { header: 'Payment abc', schemes: ['Payment abc'] },
    { header: 'Bearer x, payment abc', schemes: ['payment abc'] },
    { header: 'Digest realm="a, Payment b", Payment c', schemes: ['Payment c'] },
    { header: 'Digest realm="a\\", Payment b", Payment c', schemes: ['Payment c'] },
    { header: 'Payment a, Digest realm="x, Payment b', schemes: ['Payment a'] },
    { header: 'Payment, Payment a', schemes: ['Payment a'] },
    { header: 'Payment a, Payment b', schemes: ['Payment a', 'Payment b'] },
    { header: 'Custom realm="a", Payment = "b"', schemes: [] },
    { header: 'Custom realm="a", Payment =b, Payment c', schemes: ['Payment c'] },
  ])('splits only on commas outside quoted strings: $header', ({ header, schemes }) => {
    expect(Credential.paymentSchemes(header)).toEqual(schemes)
    expect(Credential.extractPaymentScheme(header)).toBe(schemes[0] ?? null)
  })
})

describe('authorization size limits', () => {
  test.each([
    'Bearer ' + 'a'.repeat(64 * 1024) + ', Payment abc',
    'Basic a,'.repeat(64 * 1024),
    ' '.repeat(64 * 1024) + 'Payment abc',
    'Payment ' + 'a'.repeat(64 * 1024),
  ])('rejects oversized input before extraction or decoding', (header) => {
    expect(Credential.extractPaymentScheme(header)).toBeNull()
    expect(() => Credential.deserialize(header)).toThrow(Credential.InvalidCredentialEncodingError)
    expect(() =>
      Credential.fromRequest(
        new Request('https://example.com', {
          headers: { Authorization: header },
        }),
      ),
    ).toThrow()
  })
  test.each(['opaque', 'request'])('accepts an expanded %s from a valid challenge', (field) => {
    const large = Challenge.from({
      ...challenge,
      ...(field === 'opaque'
        ? { opaque: 'a'.repeat(12 * 1024) }
        : { request: { data: 'a'.repeat(12277) } }),
    })
    const parsed = Challenge.deserialize(Challenge.serialize(large))
    const header = Credential.serialize(
      Credential.from({ challenge: parsed, payload: { type: 'hash', hash: '0x1' } }),
    )
    expect(header.length).toBeGreaterThan(16 * 1024)
    expect(Credential.extractPaymentScheme(header)).toBe(header)
    expect(Credential.deserialize(header).challenge).toEqual(parsed)
  })
  test('accepts a credential at the limit', () => {
    const prefix = Credential.serialize(
      Credential.from({ challenge, payload: { type: 'hash', hash: '0x1' } }),
    )
    const json = Base64.toString(prefix.slice('Payment '.length)).padEnd(49146, ' ')
    const header = 'Payment ' + Base64.fromString(json, { url: true, pad: false })
    expect(header).toHaveLength(64 * 1024)
    expect(Credential.extractPaymentScheme(header)).toBe(header)
    expect(Credential.deserialize(header).challenge).toEqual(challenge)
  })
  test('rejects a long space run before an embedded newline in linear time', () => {
    const header = 'Payment' + ' '.repeat(60_000) + 'x\nx'
    const start = performance.now()
    expect(() => Credential.deserialize(header)).toThrow(Credential.MissingPaymentSchemeError)
    expect(() => Credential.deserializeReceived(header)).toThrow(
      Credential.MissingPaymentSchemeError,
    )
    expect(performance.now() - start).toBeLessThan(500)
  })
  test('reads a received credential after a long space separator', () => {
    const header = Credential.serialize(
      Credential.from({ challenge, payload: { type: 'hash', hash: '0x1' } }),
    ).replace('Payment ', 'Payment' + ' '.repeat(1_000))
    expect(Credential.deserializeReceived(header).challenge).toEqual(challenge)
  })
})

describe('Credential wire grammar', () => {
  const header = Credential.serialize({ challenge, payload: {} })
  const standard = Credential.serialize({ challenge, payload: { text: '~~~???' } })
    .replaceAll('-', '+')
    .replaceAll('_', '/')
  test('accepts multiple spaces and a case-insensitive scheme', () => {
    expect(Credential.deserialize(header.replace('Payment ', 'pAyMeNt   ')).challenge.method).toBe(
      'tempo',
    )
  })
  test.each([header.replace(' ', '\t'), header + '=', standard])(
    'rejects legacy encoding outside the server',
    (value) => {
      expect(() => Credential.deserialize(value)).toThrow()
      const request = new Request('https://example.com', { headers: { Authorization: value } })
      expect(Credential.fromRequest(request).challenge.method).toBe('tempo')
    },
  )
  test.each(['Tempo', 'tempo1', 'tempo:charge'])('rejects method %s', (method) => {
    const value = Credential.serialize({ challenge: { ...challenge, method }, payload: {} })
    expect(() => Credential.deserialize(value)).toThrow()
  })
})
