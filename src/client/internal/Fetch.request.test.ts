import { runInNewContext } from 'node:vm'

import { describe, expect, test, vi } from 'vp/test'

import * as Challenge from '../../Challenge.js'
import * as Constants from '../../Constants.js'
import * as Credential from '../../Credential.js'
import * as Errors from '../../Errors.js'
import * as Fetch from './Fetch.js'

const url = 'https://api.example.com/jobs'
const body = JSON.stringify({ job: 'compute' })

/** Records native requests without opening connections or preparing real payments. */
function setup(challengeUrls: readonly string[], finalResponse = new Response('OK')) {
  const requests: Request[] = []
  const bodies: string[] = []
  const createCredential = vi.fn(async () => 'credential')
  const fetch = Fetch.from({
    methods: [{ name: 'test', intent: 'charge', createCredential }],
    fetch: async (input, init) => {
      const request = new Request(input, init)
      requests.push(request)
      bodies.push(await request.text())
      if (requests.length > challengeUrls.length) return finalResponse

      const response = new Response(null, {
        status: 402,
        headers: {
          'WWW-Authenticate': Challenge.serialize({
            id: `challenge-${requests.length}`,
            realm: 'api.example.com',
            method: 'test',
            intent: 'charge',
            request: {},
          }),
        },
      })
      Object.defineProperty(response, 'url', { value: challengeUrls[requests.length - 1] })
      return response
    },
  })
  return { bodies, createCredential, fetch, requests }
}

describe('Fetch.from: Request payment retries', () => {
  test('retries a Request upload without AbortSignal.any', async () => {
    const { fetch, bodies } = setup([url])
    const original = Object.getOwnPropertyDescriptor(AbortSignal, 'any')
    Object.defineProperty(AbortSignal, 'any', { configurable: true, value: undefined })
    try {
      const response = await fetch(new Request(url, { method: 'POST', body }))
      expect(response.status).toBe(200)
      expect(bodies).toEqual([body, body])
    } finally {
      if (original) Object.defineProperty(AbortSignal, 'any', original)
      else Reflect.deleteProperty(AbortSignal, 'any')
    }
  })

  test('retries a native Blob created before a constructor change', async () => {
    const { fetch, bodies, createCredential } = setup([url])
    const upload = new Blob([body])
    const original = globalThis.Blob
    try {
      globalThis.Blob = class extends original {}
      expect(upload).not.toBeInstanceOf(Blob)
      expect((await fetch(url, { method: 'POST', body: upload })).status).toBe(200)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(bodies).toEqual([body, body])
    } finally {
      globalThis.Blob = original
    }
  })

  test('retries a cross-realm ArrayBuffer with the original bytes', async () => {
    const { fetch, bodies, createCredential } = setup([url])
    const buffer = runInNewContext('new Uint8Array([97, 98]).buffer') as ArrayBuffer
    expect(buffer).not.toBeInstanceOf(ArrayBuffer)
    const response = fetch(url, { method: 'POST', body: buffer })
    new Uint8Array(buffer).fill(0)
    expect((await response).status).toBe(200)
    expect(createCredential).toHaveBeenCalledOnce()
    expect(bodies).toEqual(['ab', 'ab'])
  })

  test('keeps the original single-use decision if init changes during upload', async () => {
    const { createCredential, fetch, requests } = setup([url])
    const init = {
      method: 'POST',
      duplex: 'half',
      body: new Blob(['upload']).stream(),
    } as RequestInit
    const response = fetch(url, init)
    init.body = null
    expect((await response).status).toBe(402)
    expect(createCredential).not.toHaveBeenCalled()
    expect(requests).toHaveLength(1)
  })

  test('refuses an oversized MCP Request before sending under spending options', async () => {
    const send = vi.fn(async () => new Response())
    const fetch = Fetch.from({
      methods: [{ name: 'test', intent: 'charge', createCredential: async () => 'credential' }],
      authorize: async () => {
        throw new Error('unexpected payment')
      },
      fetch: send as typeof globalThis.fetch,
    })
    const request = new Request(url, {
      headers: { 'Mcp-Method': 'tools/call' },
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { data: 'x'.repeat(1024 * 1024) },
      }),
    })
    await expect(fetch(request)).rejects.toThrow('Cannot check this MCP request')
    expect(send).not.toHaveBeenCalled()
  })

  test('sends a binary upload with MCP-like Accept under spending options', async () => {
    const send = vi.fn(async () => new Response('ok'))
    const fetch = Fetch.from({
      methods: [{ name: 'test', intent: 'charge', createCredential: async () => 'credential' }],
      authorize: async () => {
        throw new Error('unexpected payment')
      },
      fetch: send as typeof globalThis.fetch,
    })
    const request = new Request(url, {
      headers: {
        Accept: 'application/json, text/event-stream',
        'Content-Type': 'application/octet-stream',
      },
      method: 'POST',
      body: Uint8Array.of(0xff, 0xfe, 0x00, 0x01),
    })
    expect((await fetch(request)).status).toBe(200)
    expect(send).toHaveBeenCalledTimes(1)
  })

  test('refuses an uninspectable Mcp-Method request whatever its Content-Type', async () => {
    const send = vi.fn(async () => new Response('ok'))
    const fetch = Fetch.from({
      methods: [{ name: 'test', intent: 'charge', createCredential: async () => 'credential' }],
      authorize: async () => {
        throw new Error('unexpected payment')
      },
      fetch: send as typeof globalThis.fetch,
    })
    const request = new Request(url, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Mcp-Method': 'tools/call',
      },
      method: 'POST',
      body: Uint8Array.of(0xff, 0xfe, 0x00, 0x01),
    })
    await expect(fetch(request)).rejects.toThrow('Cannot check this MCP request')
    expect(send).not.toHaveBeenCalled()
  })

  test('checks elapsed time even when empty chunks starve timers', async () => {
    const { fetch, createCredential } = setup([url])
    const stream = new ReadableStream({
      start(controller) {
        for (let i = 0; i < 10; i++) controller.enqueue(new Uint8Array(0))
        controller.enqueue(Uint8Array.of(1))
        controller.close()
      },
    })
    const request = new Request(url, {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit)
    let elapsed = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (elapsed += 500))
    try {
      expect((await fetch(request)).status).toBe(402)
      expect(createCredential).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  test('coalesces tiny upload chunks without changing the paid retry', async () => {
    const { fetch, bodies } = setup([url])
    const data = 'a'.repeat(4097)
    const stream = new ReadableStream({
      start(controller) {
        for (const byte of new TextEncoder().encode(data)) controller.enqueue(Uint8Array.of(byte))
        controller.close()
      },
    })
    const request = new Request(url, {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit)
    expect((await fetch(request)).status).toBe(200)
    expect(bodies).toEqual([data, data])
  })

  test.each(['request', 'blob', 'bytes'])('leaves an oversized %s upload unpaid', async (kind) => {
    const { fetch, createCredential, requests } = setup([url])
    const bytes = new Uint8Array(1024 * 1024 + 1)
    const init = { method: 'POST', body: kind === 'blob' ? new Blob([bytes]) : bytes }
    const response =
      kind === 'request' ? await fetch(new Request(url, init)) : await fetch(url, init)
    expect(response.status).toBe(402)
    expect(requests).toHaveLength(1)
    expect(createCredential).not.toHaveBeenCalled()
  })

  test.each(['request', 'bytes', 'blob', 'mutable'])(
    'checks attached MCP credentials before retrying %s bodies',
    async (kind) => {
      const { createCredential, fetch, requests } = setup([url])
      const bytes = new TextEncoder().encode(
        JSON.stringify({
          jsonrpc: '2.0',
          method: 'tools/call',
          params: { _meta: { 'org.paymentauth/credential': { malformed: true } } },
        }),
      )
      const headers =
        kind === 'mutable'
          ? { accept: 'application/json, text/event-stream' }
          : { accept: 'application/json' }
      const response =
        kind === 'request'
          ? fetch(new Request(url, { headers, method: 'POST', body: bytes }), { body: null })
          : fetch(url, {
              headers,
              method: 'POST',
              body: kind === 'blob' ? new Blob([bytes]) : bytes,
            })
      if (kind === 'mutable') bytes.fill(32)
      expect((await response).status).toBe(402)
      expect(requests).toHaveLength(1)
      expect(createCredential).not.toHaveBeenCalled()
    },
  )

  test.each([
    { method: 'POST', responseUrl: url },
    { method: 'PUT', responseUrl: url },
    { method: 'POST', responseUrl: `${url}/final` },
    { method: 'PUT', responseUrl: `${url}/final` },
    { method: 'POST', responseUrl: '' },
  ])(
    'preserves a Request $method body when the response URL is "$responseUrl"',
    async ({ method, responseUrl }) => {
      const { bodies, fetch, requests } = setup([responseUrl])
      const controller = new AbortController()
      const input = new Request(url, {
        body,
        cache: 'no-store',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', 'X-Job': 'compute' },
        method,
        signal: controller.signal,
      })

      expect((await fetch(input)).status).toBe(200)
      expect(requests).toHaveLength(2)
      expect(bodies).toEqual([body, body])
      expect(requests[1]!.url).toBe(responseUrl || url)
      expect(requests[1]!.method).toBe(method)
      expect(requests[1]!.cache).toBe('no-store')
      expect(requests[1]!.credentials).toBe('include')
      expect(requests[1]!.headers.get('X-Job')).toBe('compute')
      expect(requests[1]!.headers.get('Authorization')).toBe('credential')
      expect(requests[1]!.redirect).toBe('manual')
      if (responseUrl) expect(input.bodyUsed).toBe(false)

      controller.abort()
      expect(requests[1]!.signal.aborted).toBe(true)
    },
  )

  test('replays the original Request body across multiple payment challenges', async () => {
    const { bodies, fetch, requests } = setup([url, `${url}/final`])

    expect((await fetch(new Request(url, { body, method: 'POST' }))).status).toBe(200)
    expect(requests.map((request) => request.method)).toEqual(['POST', 'POST', 'POST'])
    expect(bodies).toEqual([body, body, body])
    expect(requests[2]!.url).toBe(`${url}/final`)
  })

  test.each([url, `${url}/final`])(
    'preserves keepalive Request bodies at %s',
    async (responseUrl) => {
      const { bodies, fetch, requests } = setup([responseUrl])

      expect(
        (await fetch(new Request(url, { body, keepalive: true, method: 'POST' }))).status,
      ).toBe(200)
      expect(bodies).toEqual([body, body])
      expect(requests[1]!.keepalive).toBe(true)
      expect(requests[1]!.url).toBe(responseUrl)
    },
  )

  test.each([
    { name: 'a leading BOM', bytes: [0xef, 0xbb, 0xbf, 0x7b, 0x7d] },
    { name: 'invalid UTF-8', bytes: [0x7b, 0xff, 0x7d] },
  ])('replays an MCP-over-HTTP Request body with $name byte for byte', async ({ bytes }) => {
    const sent: number[][] = []
    const fetch = Fetch.from({
      methods: [{ name: 'test', intent: 'charge', createCredential: async () => 'credential' }],
      fetch: async (input, init) => {
        sent.push([...new Uint8Array(await new Request(input, init).arrayBuffer())])
        if (sent.length > 1) return new Response('OK')
        return new Response(null, {
          status: 402,
          headers: {
            'WWW-Authenticate': Challenge.serialize({
              id: 'challenge-1',
              realm: 'api.example.com',
              method: 'test',
              intent: 'charge',
              request: {},
            }),
          },
        })
      },
    })
    const response = await fetch(
      new Request(url, {
        body: new Uint8Array(bytes),
        headers: { accept: 'application/json, text/event-stream' },
        method: 'POST',
      }),
    )
    expect(response.status).toBe(200)
    expect(sent).toEqual([bytes, bytes])
  })

  test.each([0, 1024 * 1024])(
    'sends identical multipart bytes and boundary on retry (%i extra bytes)',
    async (size) => {
      const { bodies, fetch, requests } = setup([url])
      const form = new FormData()
      form.set('prompt', 'a cat')
      if (size) form.set('file', new Blob([new Uint8Array(size)]), 'data.bin')
      const response = await fetch(url, { body: form, method: 'POST' })
      expect(response.status).toBe(200)
      expect(bodies).toHaveLength(2)
      expect(bodies[1]).toBe(bodies[0])
      expect(bodies[0]).toContain('a cat')
      const contentType = requests[0]!.headers.get('content-type')
      expect(contentType).toMatch(/^multipart\/form-data; boundary=/)
      expect(requests[1]!.headers.get('content-type')).toBe(contentType)
    },
  )

  test('applies explicit init overrides to the retried Request', async () => {
    const { bodies, fetch, requests } = setup([`${url}/final`])
    const controller = new AbortController()
    const input = new Request(url, { body, method: 'POST' })

    await fetch(input, {
      body: 'override',
      credentials: 'omit',
      method: 'PATCH',
      signal: controller.signal,
    })

    expect(bodies).toEqual(['override', 'override'])
    expect(requests.map((request) => request.method)).toEqual(['PATCH', 'PATCH'])
    expect(requests[1]!.credentials).toBe('omit')
    controller.abort()
    expect(requests[1]!.signal.aborted).toBe(true)
  })

  test.each([
    { state: 'consumed', responseUrl: url },
    { state: 'locked', responseUrl: url },
    { state: 'consumed', responseUrl: `${url}/final` },
    { state: 'locked', responseUrl: `${url}/final` },
  ])('replaces a $state original body at $responseUrl', async ({ state, responseUrl }) => {
    const { bodies, createCredential, fetch, requests } = setup([responseUrl])
    const input = new Request(url, { body, method: 'POST' })
    const reader = state === 'locked' ? input.body!.getReader() : undefined
    if (state === 'consumed') await input.text()

    try {
      expect((await fetch(input, { body: 'replacement', method: 'POST' })).status).toBe(200)
      expect(bodies).toEqual(['replacement', 'replacement'])
      expect(requests.map((request) => request.method)).toEqual(['POST', 'POST'])
      expect(createCredential).toHaveBeenCalledOnce()
    } finally {
      reader?.releaseLock()
    }
  })

  test('preserves URL-plus-init requests and forces manual redirects on the paid retry', async () => {
    const { bodies, fetch, requests } = setup([`${url}/final`])

    await fetch(url, { body, method: 'POST', redirect: 'follow' })

    expect(bodies).toEqual([body, body])
    expect(requests[1]!.method).toBe('POST')
    expect(requests[1]!.url).toBe(`${url}/final`)
    expect(requests[0]!.redirect).toBe('follow')
    expect(requests[1]!.redirect).toBe('manual')
  })

  test('rejects a cross-origin response URL before creating a credential for a Request', async () => {
    const { createCredential, fetch, requests } = setup(['https://other.example.com/jobs'])

    await expect(fetch(new Request(url, { body, method: 'POST' }))).rejects.toThrow(
      'Refusing to send payment credential across redirect from https://api.example.com to https://other.example.com',
    )
    expect(requests).toHaveLength(1)
    expect(createCredential).not.toHaveBeenCalled()
    expect(requests[0]!.headers.has('Authorization')).toBe(false)
  })

  test('returns a paid redirect without following it or preparing another credential', async () => {
    const redirect = new Response(null, {
      status: 307,
      headers: { Location: 'https://other.example.com/jobs' },
    })
    const { createCredential, fetch, requests } = setup([url], redirect)

    expect(await fetch(new Request(url, { body, method: 'POST' }))).toBe(redirect)
    expect(requests).toHaveLength(2)
    expect(requests[1]!.redirect).toBe('manual')
    expect(createCredential).toHaveBeenCalledOnce()
  })
})

describe('Fetch.from: challenge credential header', () => {
  const challenge = (id: string) =>
    Challenge.serialize({
      id,
      realm: 'api.example.com',
      method: 'test',
      intent: 'charge',
      request: {},
    })

  function setupChallenges(wwwAuthenticate: string) {
    const requests: Request[] = []
    const createCredential = vi.fn(
      async ({ challenge }: { challenge: Challenge.Challenge }) => `credential-${challenge.id}`,
    )
    const fetch = Fetch.from({
      methods: [{ name: 'test', intent: 'charge', createCredential }],
      fetch: async (input, init) => {
        requests.push(new Request(input, init))
        if (requests.length > 1) return new Response('OK')
        return new Response(null, { status: 402, headers: { 'WWW-Authenticate': wwwAuthenticate } })
      },
    })
    return { createCredential, fetch, requests }
  }

  test.each(['Authorization', 'X-Payment'])(
    'pays the valid challenge when another selects the credential header "%s"',
    async (header) => {
      const { createCredential, fetch, requests } = setupChallenges(
        `${challenge('unsupported')}, header="${header}", ${challenge('valid')}`,
      )

      expect((await fetch(url)).status).toBe(200)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(createCredential.mock.calls[0]![0].challenge.id).toBe('valid')
      expect(requests).toHaveLength(2)
      expect(requests[1]!.headers.get('Authorization')).toBe('credential-valid')
      expect(requests[1]!.headers.has(header)).toBe(header === 'Authorization')
    },
  )

  test('sends a lowercase payment-authorization challenge in Payment-Authorization and echoes it', async () => {
    const lowercase = `${challenge('lowercase')}, header="payment-authorization"`
    const requests: Request[] = []
    const createCredential = vi.fn(async ({ challenge }: { challenge: Challenge.Challenge }) =>
      Credential.serialize({ challenge, payload: { signature: '0x' } }),
    )
    const fetch = Fetch.from({
      methods: [{ name: 'test', intent: 'charge', createCredential }],
      fetch: async (input, init) => {
        requests.push(new Request(input, init))
        if (requests.length > 1) return new Response('OK')
        return new Response(null, { status: 402, headers: { 'WWW-Authenticate': lowercase } })
      },
    })

    expect((await fetch(url)).status).toBe(200)
    expect(createCredential).toHaveBeenCalledOnce()
    expect(requests[1]!.headers.has('Authorization')).toBe(false)
    const sent = requests[1]!.headers.get(Constants.Headers.paymentAuthorization)
    expect(sent).toMatch(/^Payment /)
    expect(Credential.deserialize(sent!).challenge.header).toBe('payment-authorization')
  })

  test.each(['Authorization', 'X-Payment'])(
    'creates no credential when the only challenge selects the credential header "%s"',
    async (header) => {
      const { createCredential, fetch, requests } = setupChallenges(
        `${challenge('unsupported')}, header="${header}"`,
      )

      await expect(fetch(url)).rejects.toThrow(
        'Skipped 1 challenge that selects a credential header other than Payment-Authorization',
      )
      expect(createCredential).not.toHaveBeenCalled()
      expect(requests).toHaveLength(1)
    },
  )
})

describe('Fetch.from: caller-attached credentials on Request with init.headers', () => {
  const hash = `0x${'ab'.repeat(32)}`

  function makeAttachedTempoPushCredential() {
    const attachedChallenge = Challenge.from({
      id: 'attached-tempo-push',
      intent: 'charge',
      method: 'tempo',
      realm: 'api.example.com',
      request: { amount: '100', currency: '0x0000000000000000000000000000000000000001' },
    })
    return {
      attachedChallenge,
      credential: Credential.serialize({
        challenge: attachedChallenge,
        payload: { hash, type: 'hash' },
      }),
    }
  }

  function setupRequestFetch(options?: {
    acceptPaymentPolicy?: Fetch.from.Config['acceptPaymentPolicy']
    problemType?: string
  }) {
    const requests: Request[] = []
    const createCredential = vi.fn(async () => 'credential')
    const fetch = Fetch.from({
      acceptPaymentPolicy: options?.acceptPaymentPolicy,
      methods: [{ name: 'test', intent: 'charge', createCredential }],
      fetch: async (input, init) => {
        const request = new Request(input, init)
        requests.push(request)
        if (requests.length > 1) return new Response('OK')

        const headers: Record<string, string> = {
          'WWW-Authenticate': Challenge.serialize({
            id: 'fresh-challenge',
            realm: 'api.example.com',
            method: 'test',
            intent: 'charge',
            request: {},
          }),
        }
        if (options?.problemType) {
          headers['Content-Type'] = 'application/problem+json'
          return new Response(JSON.stringify({ type: options.problemType }), {
            status: 402,
            headers,
          })
        }
        return new Response(null, { status: 402, headers })
      },
    })
    return { createCredential, fetch, requests }
  }

  test.each([
    { label: 'plain object', makeHeaders: () => ({ 'X-Trace': '1' }) },
    { label: 'Headers instance', makeHeaders: () => new Headers({ 'X-Trace': '1' }) },
  ])(
    'throws PaymentOutcomeUnknownError and does not repay when Request carries an attached broadcast Tempo credential alongside unrelated init.headers ($label)',
    async ({ makeHeaders }) => {
      const { attachedChallenge, credential } = makeAttachedTempoPushCredential()
      const { createCredential, fetch, requests } = setupRequestFetch()
      const input = new Request(url, {
        headers: { Authorization: credential },
      })

      const error = await fetch(input, { headers: makeHeaders() }).catch((e) => e)

      expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
      expect(error).toMatchObject({
        challenge: { id: attachedChallenge.id },
        credential,
        transactionHash: hash,
      })
      expect(createCredential).not.toHaveBeenCalled()
      expect(requests).toHaveLength(1)
      expect(requests[0]!.headers.get('Authorization')).toBe(credential)
      expect(requests[0]!.headers.get('X-Trace')).toBe('1')
    },
  )

  test.each(['padding', 'tab'])(
    'retains a caller-attached broadcast hash with legacy %s',
    async (form) => {
      const { credential } = makeAttachedTempoPushCredential()
      const value = form === 'padding' ? credential + '=' : credential.replace(' ', '\t')
      const { createCredential, fetch, requests } = setupRequestFetch()
      await expect(fetch(url, { headers: { Authorization: value } })).rejects.toMatchObject({
        credential: value,
        transactionHash: hash,
      })
      expect(createCredential).not.toHaveBeenCalled()
      expect(requests).toHaveLength(1)
    },
  )

  test('throws PaymentOutcomeUnknownError when Request carries Payment-Authorization and init.headers sets Authorization', async () => {
    const { attachedChallenge, credential } = makeAttachedTempoPushCredential()
    const { createCredential, fetch, requests } = setupRequestFetch()
    const input = new Request(url, {
      headers: { [Constants.Headers.paymentAuthorization]: credential },
    })

    const error = await fetch(input, {
      headers: { Authorization: 'Bearer other-token' },
    }).catch((e) => e)

    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(error).toMatchObject({
      challenge: { id: attachedChallenge.id },
      credential,
      transactionHash: hash,
    })
    expect(createCredential).not.toHaveBeenCalled()
    expect(requests).toHaveLength(1)
    expect(requests[0]!.headers.get(Constants.Headers.paymentAuthorization)).toBe(credential)
    expect(requests[0]!.headers.get('Authorization')).toBe('Bearer other-token')
  })

  test.each([
    { label: 'plain object', makeHeaders: () => ({ Authorization: 'Bearer other-token' }) },
    {
      label: 'Headers instance',
      makeHeaders: () => new Headers({ Authorization: 'Bearer other-token' }),
    },
  ])(
    'pays the 402 when init.headers explicitly overrides Request Authorization with a non-payment header ($label)',
    async ({ makeHeaders }) => {
      const { credential } = makeAttachedTempoPushCredential()
      const { createCredential, fetch, requests } = setupRequestFetch()
      const input = new Request(url, {
        headers: { Authorization: credential },
      })

      const response = await fetch(input, { headers: makeHeaders() })

      expect(response.status).toBe(200)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(requests).toHaveLength(2)
      expect(requests[0]!.headers.get('Authorization')).toBe('Bearer other-token')
      expect(requests[1]!.headers.get('Authorization')).toBe('credential')
    },
  )

  test('follows Fetch header replacement when acceptPaymentPolicy is never and init.headers replaces Request.headers', async () => {
    const { credential } = makeAttachedTempoPushCredential()
    const { createCredential, fetch, requests } = setupRequestFetch({
      acceptPaymentPolicy: 'never',
    })
    const input = new Request(url, {
      headers: { Authorization: credential },
    })

    const response = await fetch(input, { headers: { 'X-Trace': '1' } })

    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(2)
    expect(requests[0]!.headers.get('Authorization')).toBeNull()
    expect(requests[0]!.headers.get('X-Trace')).toBe('1')
    expect(requests[1]!.headers.get('Authorization')).toBe('credential')
  })

  test('does not repay an invalid-challenge 402 when Request carries a credential alongside unrelated init.headers', async () => {
    const pullCredential = Credential.serialize({
      challenge: Challenge.from({
        id: 'attached-pull',
        intent: 'charge',
        method: 'tempo',
        realm: 'api.example.com',
        request: { amount: '100', currency: '0x0000000000000000000000000000000000000001' },
      }),
      payload: { signature: '0x1234', type: 'transaction' },
    })
    const { createCredential, fetch, requests } = setupRequestFetch({
      problemType: 'https://paymentauth.org/problems/invalid-challenge',
    })
    const input = new Request(url, {
      headers: { Authorization: pullCredential },
    })

    const response = await fetch(input, { headers: { 'X-Trace': '1' } })

    expect(response.status).toBe(402)
    expect(createCredential).not.toHaveBeenCalled()
    expect(requests).toHaveLength(1)
    expect(requests[0]!.headers.get('Authorization')).toBe(pullCredential)
    expect(requests[0]!.headers.get('X-Trace')).toBe('1')
  })
})
