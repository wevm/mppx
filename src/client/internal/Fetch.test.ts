import { Challenge, Credential, Errors, Mcp, Method, Receipt, z } from 'mppx'
import { evm, tempo, Transport } from 'mppx/client'
import {
  Mppx as Mppx_server,
  tempo as tempo_server,
  Transport as Transport_server,
} from 'mppx/server'
import {
  Header as x402_Header,
  protocol as x402Protocol,
  Types as x402_Types,
  type PaymentRequired,
} from 'mppx/x402'
import { Base64 } from 'ox'
import type { Account } from 'viem'
import { createClient, defineChain } from 'viem'
import { describe, expect, test, vi } from 'vp/test'
import * as Http from '~test/Http.js'
import { rpcUrl } from '~test/tempo/rpc.js'
import { accounts, asset, chain, client, http } from '~test/tempo/viem.js'

import * as IdentityClient from '../../identity/Client.js'
import * as Store from '../../Store.js'
import * as Fetch from './Fetch.js'
import * as MethodChallenge from './MethodChallenge.js'
import * as MethodResponse from './MethodResponse.js'
import * as PaymentLifecycle from './PaymentLifecycle.js'

const realm = 'api.example.com'
const x402Transport = Transport.http({ protocols: [x402Protocol()] })
const secretKey = 'test-secret-key-test-secret-key-32'

const server = Mppx_server.create({
  methods: [
    tempo_server({
      store: Store.memory(),
      chainId: client.chain.id,
      getClient: () => client,
      account: accounts[0],
    }),
  ],
  realm,
  secretKey,
})

describe('Fetch.from', () => {
  test('default: account at creation', async () => {
    const fetch = Fetch.from({
      methods: [
        tempo.charge({
          account: accounts[1],
          getClient: () => client,
        }),
      ],
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx_server.toNodeListener(
        server.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url)
    expect(response.status).toBe(200)

    const receipt = Receipt.fromResponse(response)
    expect({
      ...receipt,
      reference: '[reference]',
      timestamp: '[timestamp]',
    }).toMatchInlineSnapshot(`
      {
        "fundingCurrency": "0x20c0000000000000000000000000000000000001",
        "method": "tempo",
        "reference": "[reference]",
        "status": "success",
        "timestamp": "[timestamp]",
      }
    `)

    httpServer.close()
  })

  test('default: account via context', async () => {
    const fetch = Fetch.from({
      methods: [
        tempo.charge({
          getClient: () => client,
        }),
      ],
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx_server.toNodeListener(
        server.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url, {
      context: { account: accounts[1] },
    })
    expect(response.status).toBe(200)

    const receipt = Receipt.fromResponse(response)
    expect(receipt.status).toBe('success')

    httpServer.close()
  })

  test('behavior: context overrides account at creation', async () => {
    const fetch = Fetch.from({
      methods: [
        tempo.charge({
          account: accounts[0],
          getClient: () => client,
        }),
      ],
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx_server.toNodeListener(
        server.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url, {
      context: { account: accounts[1] },
    })
    expect(response.status).toBe(200)

    httpServer.close()
  })

  test('behavior: throws when no account provided', async () => {
    const fetch = Fetch.from({
      methods: [
        tempo.charge({
          getClient: () => createClient({ chain, transport: http() }),
        }),
      ],
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx_server.toNodeListener(
        server.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    await expect(fetch(httpServer.url)).rejects.toThrow(
      'No `account` provided. Pass `account` to parameters or context.',
    )

    httpServer.close()
  })

  test('behavior: passes through non-402 responses', async () => {
    const fetch = Fetch.from({
      methods: [
        tempo.charge({
          account: accounts[1],
          getClient: () => client,
        }),
      ],
    })

    const httpServer = await Http.createServer(async (_req, res) => {
      res.writeHead(200)
      res.end('OK')
    })

    const response = await fetch(httpServer.url)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('OK')

    httpServer.close()
  })

  test('behavior: fee payer', async () => {
    const serverWithFeePayer = Mppx_server.create({
      methods: [
        tempo_server.charge({
          store: Store.memory(),
          chainId: chain.id,
          feePayer: accounts[0],
          getClient: () => client,
        }),
      ],
      realm,
      secretKey,
    })

    const fetch = Fetch.from({
      methods: [
        tempo.charge({
          account: accounts[1],
          getClient: () => client,
        }),
      ],
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx_server.toNodeListener(
        serverWithFeePayer.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url)
    expect(response.status).toBe(200)

    const receipt = Receipt.fromResponse(response)
    expect({
      ...receipt,
      reference: '[reference]',
      timestamp: '[timestamp]',
    }).toMatchInlineSnapshot(`
      {
        "fundingCurrency": "0x20c0000000000000000000000000000000000001",
        "method": "tempo",
        "reference": "[reference]",
        "status": "success",
        "timestamp": "[timestamp]",
      }
    `)

    httpServer.close()
  })

  test('behavior: fee payer with plain chain client (no Tempo serializers)', async () => {
    const plainChain = defineChain({
      id: chain.id,
      name: chain.name,
      nativeCurrency: chain.nativeCurrency,
      rpcUrls: chain.rpcUrls,
    })
    const plainClient = createClient({
      account: accounts[1],
      chain: plainChain,
      transport: http(rpcUrl),
    })

    const serverWithFeePayer = Mppx_server.create({
      methods: [
        tempo_server.charge({
          store: Store.memory(),
          chainId: chain.id,
          feePayer: accounts[0],
          getClient: () => client,
        }),
      ],
      realm,
      secretKey,
    })

    const fetch = Fetch.from({
      methods: [
        tempo.charge({
          account: accounts[1],
          getClient: () => plainClient,
        }),
      ],
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx_server.toNodeListener(
        serverWithFeePayer.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url)
    expect(response.status).toBe(200)

    const receipt = Receipt.fromResponse(response)
    expect(receipt.status).toBe('success')

    httpServer.close()
  })

  test('behavior: onChallenge can create credential', async () => {
    const onChallenge = vi.fn(async (_challenge, { createCredential }) =>
      createCredential({ account: accounts[1] }),
    )

    const fetch = Fetch.from({
      methods: [
        tempo.charge({
          getClient: () => client,
        }),
      ],
      onChallenge,
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx_server.toNodeListener(
        server.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url)
    expect(response.status).toBe(200)
    expect(onChallenge).toHaveBeenCalledTimes(1)

    httpServer.close()
  })
})

/** A final 403: the payment verified, but policy denies access, so no challenge is sent. */
class ForbiddenError extends Errors.VerificationFailedError {
  override readonly status = 403
}

// Minimal mock method — createCredential is only invoked on the 402 retry path.
const noopMethod = {
  name: 'test',
  intent: 'test',
  context: undefined,
  createCredential: async () => 'credential',
} as any

function trackedMethod(settlements: MethodResponse.AttemptOutcome['status'][]) {
  const method = {
    ...noopMethod,
    async createCredential(parameters: object) {
      const attempt = MethodResponse.getAttempt(parameters)
      if (attempt)
        attempt.settle = (outcome) => {
          settlements.push(outcome.status)
          return outcome.status !== 'pending'
        }
      return 'credential'
    },
  }
  MethodChallenge.register(method, () => undefined)
  return MethodResponse.register(method, ({ response }) => response)
}

const x402PaymentRequired = {
  accepts: [
    {
      amount: '10000',
      asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      maxTimeoutSeconds: 60,
      network: 'eip155:84532',
      payTo: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
      scheme: x402_Types.schemes[0],
    },
  ],
  resource: { url: 'https://example.com/api' },
  x402Version: 2,
} satisfies PaymentRequired

const x402Eip3009Accept = {
  ...x402PaymentRequired.accepts[0]!,
  extra: {
    assetTransferMethod: 'eip3009',
    name: 'USDC',
    version: '2',
  },
} satisfies x402_Types.PaymentRequirements

/** Builds a valid 402 response with a WWW-Authenticate header. */
function make402(overrides?: {
  description?: string
  expires?: string
  id?: string
  intent?: string
  method?: string
  realm?: string
}) {
  const id = overrides?.id ?? 'abc'
  const method = overrides?.method ?? 'test'
  const intent = overrides?.intent ?? 'test'
  const expires = overrides?.expires ? `, expires="${overrides.expires}"` : ''
  const request = btoa(JSON.stringify({ amount: '1' }))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  const realm = overrides?.realm ?? 'test'
  const description =
    overrides?.description === undefined ? '' : `, description="${overrides.description}"`
  const header = `Payment id="${id}", realm="${realm}", method="${method}", intent="${intent}", request="${request}"${expires}${description}`
  return new Response(null, {
    status: 402,
    headers: { 'WWW-Authenticate': header },
  })
}

function makeCombined402(overrides?: {
  expires?: string
  id?: string
  intent?: string
  method?: string
}) {
  const response = make402(overrides)
  const headers = new Headers(response.headers)
  headers.set(
    x402_Types.paymentRequiredHeader,
    x402_Header.encodePaymentRequired(x402PaymentRequired),
  )
  return new Response(null, {
    status: 402,
    headers,
  })
}

// Strict x402 encoding rejects unsupported accepts before the transport can filter them.
function encodeRawPaymentRequiredHeader(value: unknown): string {
  return Base64.fromString(JSON.stringify(value))
}

describe('Fetch.from: method responses', () => {
  test('handles successful paid responses without touching free responses', async () => {
    const method = { ...noopMethod }
    const handle = vi.fn(
      async ({ response }: MethodResponse.HandlerParameters) =>
        new Response(`handled:${await response.text()}`, response),
    )
    MethodResponse.register(method, handle)

    let paidResponse: Response | undefined
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      if (input.toString().endsWith('/free')) return new Response('free')
      if (!new Headers(init?.headers).has('Authorization')) return make402()
      paidResponse = new Response('paid')
      vi.spyOn(paidResponse, 'clone')
      return paidResponse
    }
    const fetch = Fetch.from({ fetch: mockFetch, methods: [method] })

    expect(await (await fetch('https://example.com/free')).text()).toBe('free')
    expect(handle).not.toHaveBeenCalled()
    expect(await (await fetch('https://example.com/paid')).text()).toBe('handled:paid')
    expect(handle).toHaveBeenCalledOnce()
    expect(handle).toHaveBeenCalledWith(expect.objectContaining({ credential: 'credential' }))
    expect(paidResponse?.clone).not.toHaveBeenCalled()
  })

  test.each([
    ['a rejected paid response', () => new Response('rejected', { status: 500 }), 500, undefined],
    ['the final payment retry', () => make402(), 402, 1],
    [
      'the paid request throwing',
      () => Promise.reject(new Error('paid request failed')),
      undefined,
      undefined,
    ],
  ])('settles credential state after %s', async (_name, paidRequest, status, maxPaymentRetries) => {
    const settlements: MethodResponse.AttemptOutcome['status'][] = []
    let calls = 0
    const fetch = Fetch.from({
      fetch: async () => (++calls === 1 ? make402() : paidRequest()),
      maxPaymentRetries,
      methods: [trackedMethod(settlements)],
    })

    const result = fetch('https://example.com/paid')
    if (status) expect((await result).status).toBe(status)
    else await expect(result).rejects.toThrow('paid request failed')
    expect(settlements).toEqual(['rejected'])
  })
})

describe('Fetch.from: init passthrough (non-402)', () => {
  test('preserves init object identity while adding Accept-Payment', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    const customInit = {
      method: 'POST',
      headers: { 'X-Custom': 'value' },
      body: JSON.stringify({ data: 'test' }),
    }

    await fetch('https://example.com/ws-upgrade', customInit)

    expect(receivedInits[0]).toBe(customInit)
    const headers = new Headers(receivedInits[0]?.headers)
    expect(headers.get('X-Custom')).toBe('value')
    expect(headers.get('Accept-Payment')).toBe('test/test')
  })

  test('preserves extra properties on init for non-402 responses', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    const customInit = {
      method: 'GET',
      headers: { Authorization: 'Bearer token123' },
      signal: AbortSignal.timeout(5000),
    }

    await fetch('https://example.com/api', customInit)

    const received = receivedInits[0]!
    expect(received.method).toBe('GET')
    expect(new Headers(received.headers).get('Authorization')).toBe('Bearer token123')
    expect(new Headers(received.headers).get('Accept-Payment')).toBe('test/test')
    expect(received.signal).toBe(customInit.signal)
  })

  test('inherits request signals when init.signal is undefined', () => {
    const request = new Request('https://example.com/api', {
      signal: new AbortController().signal,
    })

    expect(
      Fetch.resolveRequestSignal(request, { signal: undefined } as unknown as RequestInit),
    ).toBe(request.signal)
    expect(Fetch.resolveRequestSignal(request, { signal: null })).toBeUndefined()
  })

  test('passes through undefined init', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    await fetch('https://example.com/api')
    expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBe('test/test')
  })

  test('passes init with context through untouched', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    const customInit = { method: 'POST', context: { account: '0xabc' } }
    await fetch('https://example.com/api', customInit as any)

    expect(receivedInits[0]).toBe(customInit)
    expect((receivedInits[0] as Record<string, unknown>).context).toEqual({ account: '0xabc' })
    expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBe('test/test')
  })

  test('preserves Request-carried headers when injecting Accept-Payment', async () => {
    const receivedInputs: (RequestInfo | URL)[] = []
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      receivedInputs.push(input)
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    const request = new Request('https://example.com/api', {
      headers: { Authorization: 'Bearer token123', 'X-Custom': 'value' },
    })

    await fetch(request)

    expect(receivedInputs[0]).toBe(request)
    const headers = new Headers(receivedInits[0]?.headers)
    expect(headers.get('Authorization')).toBe('Bearer token123')
    expect(headers.get('X-Custom')).toBe('value')
    expect(headers.get('Accept-Payment')).toBe('test/test')
  })

  test('does not overwrite an explicit Accept-Payment header', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    await fetch('https://example.com/api', {
      headers: { 'Accept-Payment': 'custom/charge;q=0.5' },
    })

    expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBe('custom/charge;q=0.5')
  })

  test('uses an explicit Accept-Payment header to reprioritize challenge selection', async () => {
    let callCount = 0
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      callCount++
      if (callCount === 1) {
        expect(new Headers(init?.headers).get('Accept-Payment')).toBe(
          'stripe/charge, tempo/charge;q=0.1',
        )

        return new Response(null, {
          status: 402,
          headers: {
            'WWW-Authenticate': [
              'Payment id="tempo", realm="test", method="tempo", intent="charge", request="eyJhbW91bnQiOiIxIn0"',
              'Payment id="stripe", realm="test", method="stripe", intent="charge", request="eyJhbW91bnQiOiIxIn0"',
            ].join(', '),
          },
        })
      }

      expect(new Headers(init?.headers).get('Authorization')).toBe('stripe-credential')
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [
        {
          name: 'tempo',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'tempo-credential',
        },
        {
          name: 'stripe',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'stripe-credential',
        },
      ] as const,
    })

    const response = await fetch('https://example.com/api', {
      headers: { 'Accept-Payment': 'stripe/charge, tempo/charge;q=0.1' },
    })
    expect(response.status).toBe(200)
  })

  test('applies an explicit method opt-out before broader wildcard preferences', async () => {
    let callCount = 0
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      callCount++
      if (callCount === 1) {
        expect(new Headers(init?.headers).get('Accept-Payment')).toBe(
          'tempo/*;q=1, tempo/charge;q=0, stripe/*;q=0.5',
        )

        return new Response(null, {
          status: 402,
          headers: {
            'WWW-Authenticate': [
              'Payment id="tempo", realm="test", method="tempo", intent="charge", request="eyJhbW91bnQiOiIxIn0"',
              'Payment id="stripe", realm="test", method="stripe", intent="charge", request="eyJhbW91bnQiOiIxIn0"',
            ].join(', '),
          },
        })
      }

      expect(new Headers(init?.headers).get('Authorization')).toBe('stripe-credential')
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [
        {
          name: 'tempo',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'tempo-credential',
        },
        {
          name: 'stripe',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'stripe-credential',
        },
      ] as const,
    })

    const response = await fetch('https://example.com/api', {
      headers: { 'Accept-Payment': 'tempo/*;q=1, tempo/charge;q=0, stripe/*;q=0.5' },
    })
    expect(response.status).toBe(200)
  })

  test('preserves non-header init fields across all non-402 status codes', async () => {
    for (const status of [200, 201, 204, 301, 400, 401, 403, 404, 500, 503]) {
      const receivedInits: (RequestInit | undefined)[] = []
      const mockFetch: typeof globalThis.fetch = async (_input, init) => {
        receivedInits.push(init)
        return new Response(null, { status })
      }

      const fetch = Fetch.from({
        fetch: mockFetch,
        methods: [noopMethod],
      })

      const customInit = { method: 'GET' }
      await fetch('https://example.com/api', customInit)
      expect(receivedInits[0]?.method).toBe(customInit.method)
      expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBe('test/test')
    }
  })
})

describe('Fetch.from: 402 retry path', () => {
  test('rejects expired challenges before hooks or credential creation', async () => {
    const createCredential = vi.fn(async () => 'credential')
    const onChallenge = vi.fn(async () => undefined)
    const mockFetch = vi.fn(async () =>
      make402({ expires: new Date(Date.now() - 60_000).toISOString() }),
    )
    const fetch = Fetch.from({
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [{ ...noopMethod, createCredential }],
      onChallenge,
    })

    await expect(fetch('https://example.com/api')).rejects.toThrow(Errors.PaymentExpiredError)
    expect(onChallenge).not.toHaveBeenCalled()
    expect(createCredential).not.toHaveBeenCalled()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  test.each(['caf\\u00e9.example.com', 'merchant\\u2014api.example.com'])(
    'refuses a legacy unicode-escaped realm (%s) before credential creation',
    async (realm) => {
      const createCredential = vi.fn(async () => 'credential')
      const mockFetch = vi.fn(async () => make402({ realm }))
      const fetch = Fetch.from({
        fetch: mockFetch as typeof globalThis.fetch,
        methods: [{ ...noopMethod, createCredential }],
      })

      await expect(fetch('https://example.com/api')).rejects.toThrow(
        Errors.LegacyUnicodeEscapedChallengeError,
      )
      expect(createCredential).not.toHaveBeenCalled()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    },
  )

  test('skips a legacy unicode-escaped offer and pays another one', async () => {
    const createCredential = vi.fn(async (_parameters: unknown) => 'credential')
    const legacy = make402({ id: 'legacy', realm: 'caf\\u00e9.example.com' })
    const plain = make402({ id: 'plain' })
    const header = `${legacy.headers.get('WWW-Authenticate')}, ${plain.headers.get('WWW-Authenticate')}`
    const mockFetch = vi.fn(async () =>
      mockFetch.mock.calls.length === 1
        ? new Response(null, { status: 402, headers: { 'WWW-Authenticate': header } })
        : new Response('OK', { status: 200 }),
    )
    const fetch = Fetch.from({
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [{ ...noopMethod, createCredential }],
    })

    const response = await fetch('https://example.com/api')
    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledTimes(1)
    expect(createCredential.mock.calls[0]).toMatchObject([{ challenge: { id: 'plain' } }])
  })

  test.each([
    { realm: 'say \\"hi\\".example.com' },
    { realm: 'back\\\\slash.example.com' },
    { description: 'caf\\u00e9' },
  ])('pays a challenge with other quoted-pairs (%o)', async (overrides) => {
    const createCredential = vi.fn(async () => 'credential')
    const mockFetch = vi.fn(async () =>
      mockFetch.mock.calls.length === 1 ? make402(overrides) : new Response('OK', { status: 200 }),
    )
    const fetch = Fetch.from({
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [{ ...noopMethod, createCredential }],
    })

    const response = await fetch('https://example.com/api')
    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledTimes(1)
  })

  test('strips context from init on retry', async () => {
    const calls: { init: RequestInit | undefined }[] = []
    let callCount = 0
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return make402()
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    await fetch('https://example.com/api', {
      method: 'POST',
      context: { account: '0xabc' },
    } as any)

    expect(calls).toHaveLength(2)
    const retryInit = calls[1]!.init as Record<string, unknown>
    expect(retryInit).not.toHaveProperty('context')
  })

  test('adds Authorization header on retry', async () => {
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return make402()
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    await fetch('https://example.com/api')

    const retryInit = calls[1]!.init as Record<string, unknown>
    const headers = new Headers(retryInit.headers as HeadersInit)
    expect(headers.get('Authorization')).toBe('credential')
  })

  test('chooses native Payment-auth from combined MPP and x402 HTTP 402 offers', async () => {
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return makeCombined402()
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      transport: x402Transport,
      fetch: mockFetch,
      methods: [noopMethod],
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(2)
    const retryHeaders = new Headers(calls[1]!.init?.headers)
    expect(retryHeaders.get('Authorization')).toBe('credential')
    expect(retryHeaders.get(x402_Types.paymentSignatureHeader)).toBeNull()
  })

  test('prefers mpp Payment-auth over x402 when both are signable', async () => {
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return makeCombined402({ method: 'tempo', intent: 'charge' })
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      transport: x402Transport,
      fetch: mockFetch,
      methods: [
        {
          name: 'tempo',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'tempo-credential',
        },
        {
          name: 'evm',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'evm-credential',
        },
      ] as const,
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(200)
    const retryHeaders = new Headers(calls[1]!.init?.headers)
    expect(retryHeaders.get('Authorization')).toBe('tempo-credential')
    expect(retryHeaders.get(x402_Types.paymentSignatureHeader)).toBeNull()
  })

  test('prefers native EVM Payment-auth over x402 for EVM-only clients', async () => {
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return makeCombined402({ method: 'evm', intent: 'charge' })
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      transport: x402Transport,
      fetch: mockFetch,
      methods: [
        {
          name: 'evm',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'evm-credential',
        },
      ] as const,
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(200)
    const retryHeaders = new Headers(calls[1]!.init?.headers)
    expect(retryHeaders.get('Authorization')).toBe('evm-credential')
    expect(retryHeaders.get(x402_Types.paymentSignatureHeader)).toBeNull()
  })

  test.each([
    'https://example.com/api',
    'https://example.com/api?summary=hello',
    'https://other.example.com/different-path',
  ])('signs a standard x402 EIP-3009 challenge for %s without mppx extensions', async (url) => {
    const paymentRequired = {
      ...x402PaymentRequired,
      accepts: [x402Eip3009Accept],
    } satisfies PaymentRequired
    let callCount = 0
    const calls: { input: RequestInfo | URL; init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      calls.push({ input, init })
      callCount++
      if (callCount === 1) {
        const response = new Response(null, {
          status: 402,
          headers: {
            [x402_Types.paymentRequiredHeader]: x402_Header.encodePaymentRequired(paymentRequired),
          },
        })
        Object.defineProperty(response, 'url', { value: url })
        return response
      }
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      transport: x402Transport,
      fetch: mockFetch,
      methods: [
        evm.charge({
          account: accounts[0],
          currencies: [evm.assets.baseSepolia.USDC],
          maxAmount: '0.01',
          networks: [84532],
        }),
      ],
    })

    const response = await fetch(url)

    expect(response.status).toBe(200)
    expect(calls.map(({ input }) => input)).toEqual([url, url])
    const retryHeaders = new Headers(calls[1]!.init?.headers)
    expect(retryHeaders.get('Authorization')).toBeNull()
    const paymentSignature = retryHeaders.get(x402_Types.paymentSignatureHeader)
    expect(paymentSignature).toBeTruthy()
    const payload = x402_Header.decodePaymentSignature(paymentSignature!)
    expect(payload.accepted).toEqual(x402Eip3009Accept)
    expect(payload.extensions).toBeUndefined()
    expect(payload.resource).toEqual(paymentRequired.resource)
    if (!('authorization' in payload.payload)) throw new Error()
    expect(payload.payload.authorization.nonce).toMatch(/^0x[0-9a-f]{64}$/)
  })

  test('skips unsupported and policy-rejected x402 offers before signing a later offer', async () => {
    const paymentRequired = {
      ...x402PaymentRequired,
      accepts: [
        {
          ...x402Eip3009Accept,
          extra: { ...x402Eip3009Accept.extra, assetTransferMethod: 'permit2' },
        },
        { ...x402Eip3009Accept, network: 'eip155:8453' },
        { ...x402Eip3009Accept, amount: '10001' },
        { ...x402Eip3009Accept, extra: { assetTransferMethod: 'eip3009' } },
        x402Eip3009Accept,
      ],
    } satisfies PaymentRequired
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1)
        return new Response(null, {
          status: 402,
          headers: {
            [x402_Types.paymentRequiredHeader]: x402_Header.encodePaymentRequired(paymentRequired),
          },
        })
      return new Response('OK', { status: 200 })
    }
    const fetch = Fetch.from({
      transport: x402Transport,
      fetch: mockFetch,
      methods: [
        evm.charge({
          account: accounts[0],
          currencies: [evm.assets.baseSepolia.USDC],
          maxAmount: '0.01',
          networks: [84532],
        }),
      ],
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(2)
    const paymentSignature = new Headers(calls[1]!.init?.headers).get(
      x402_Types.paymentSignatureHeader,
    )
    expect(paymentSignature).toBeTruthy()
    expect(x402_Header.decodePaymentSignature(paymentSignature!).accepted).toEqual(
      x402Eip3009Accept,
    )
  })

  test('does not sign or retry when every x402 offer is unsupported or rejected by policy', async () => {
    const signTypedData = vi.fn(async () => '0x1234' as const)
    const paymentRequired = {
      ...x402PaymentRequired,
      accepts: [
        {
          ...x402Eip3009Accept,
          extra: { ...x402Eip3009Accept.extra, assetTransferMethod: 'permit2' },
        },
        { ...x402Eip3009Accept, network: 'eip155:8453' },
        { ...x402Eip3009Accept, amount: '10001' },
        { ...x402Eip3009Accept, extra: { assetTransferMethod: 'eip3009' } },
      ],
    } satisfies PaymentRequired
    const mockFetch = vi.fn<typeof globalThis.fetch>(
      async () =>
        new Response(null, {
          status: 402,
          headers: {
            [x402_Types.paymentRequiredHeader]: x402_Header.encodePaymentRequired(paymentRequired),
          },
        }),
    )
    const fetch = Fetch.from({
      transport: x402Transport,
      fetch: mockFetch,
      methods: [
        evm.charge({
          account: { ...accounts[0], signTypedData } as unknown as Account,
          currencies: [evm.assets.baseSepolia.USDC],
          maxAmount: '0.01',
          networks: [84532],
        }),
      ],
    })

    await expect(fetch('https://example.com/api')).rejects.toThrow('No method found for challenges')
    expect(mockFetch).toHaveBeenCalledOnce()
    expect(signTypedData).not.toHaveBeenCalled()
  })

  test('lets orderChallenges force x402 before native Payment-auth', async () => {
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return makeCombined402({ method: 'evm', intent: 'charge' })
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      transport: x402Transport,
      fetch: mockFetch,
      methods: [
        {
          name: 'evm',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'x402-credential',
        },
      ] as const,
      orderChallenges: (candidates) =>
        [...candidates].sort((left, right) => right.challenge.id.localeCompare(left.challenge.id)),
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(200)
    const retryHeaders = new Headers(calls[1]!.init?.headers)
    expect(retryHeaders.get('Authorization')).toBeNull()
    expect(retryHeaders.get(x402_Types.paymentSignatureHeader)).toBe('x402-credential')
  })

  test('settles MCP-over-HTTP JSON-RPC payment challenges at the fetch boundary', async () => {
    const mcpChallenge = Challenge.from({
      id: 'mcp-challenge',
      intent: 'test',
      method: 'test',
      realm: 'test',
      request: { amount: '1' },
    })
    const method = {
      ...noopMethod,
      createCredential: async ({ challenge }: { challenge: Challenge.Challenge }) =>
        Credential.serialize({ challenge, payload: { source: 'mcp' } }),
    }
    const initialBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'paid-tool' },
    })
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1)
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          error: {
            code: Mcp.paymentRequiredCode,
            message: 'Payment Required',
            data: { challenges: [mcpChallenge] },
          },
        })

      const body = JSON.parse(init?.body as string)
      expect(new Headers(init?.headers).get('Authorization')).toBeNull()
      expect(body.params['_meta'][Mcp.credentialMetaKey]).toMatchObject({
        payload: { source: 'mcp' },
      })
      return Response.json({ ok: true })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [method],
    })

    const response = await fetch('https://example.com/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream' },
      body: initialBody,
    })

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(2)
  })

  test('settles MCP-over-HTTP result metadata payment challenges at the fetch boundary', async () => {
    const mcpChallenge = Challenge.from({
      id: 'mcp-result-challenge',
      intent: 'test',
      method: 'test',
      realm: 'test',
      request: { amount: '1' },
    })
    const method = {
      ...noopMethod,
      createCredential: async ({ challenge }: { challenge: Challenge.Challenge }) =>
        Credential.serialize({ challenge, payload: { source: 'mcp-result' } }),
    }
    const initialBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'paid-tool' },
    })
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1)
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            content: [{ type: 'text', text: 'Payment Required' }],
            isError: true,
            _meta: {
              [Mcp.paymentRequiredMetaKey]: {
                httpStatus: 402,
                challenges: [mcpChallenge],
              },
            },
          },
        })

      const body = JSON.parse(init?.body as string)
      expect(new Headers(init?.headers).get('Authorization')).toBeNull()
      expect(body.params['_meta'][Mcp.credentialMetaKey]).toMatchObject({
        payload: { source: 'mcp-result' },
      })
      return Response.json({ ok: true })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [method],
    })

    const response = await fetch('https://example.com/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream' },
      body: initialBody,
    })

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(2)
  })

  test('settles MCP-over-HTTP when the JSON-RPC request body is carried by Request input', async () => {
    const mcpChallenge = Challenge.from({
      id: 'mcp-request-input-challenge',
      intent: 'test',
      method: 'test',
      realm: 'test',
      request: { amount: '1' },
    })
    const method = {
      ...noopMethod,
      createCredential: async ({ challenge }: { challenge: Challenge.Challenge }) =>
        Credential.serialize({ challenge, payload: { source: 'request-input' } }),
    }
    const initialBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'paid-tool' },
    })
    let callCount = 0
    const calls: { init: RequestInit | undefined; input: RequestInfo | URL }[] = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      calls.push({ input, init })
      callCount++
      if (callCount === 1) {
        expect(input).toBeInstanceOf(Request)
        expect(await (input as Request).text()).toBe(initialBody)
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          error: {
            code: Mcp.paymentRequiredCode,
            message: 'Payment Required',
            data: { challenges: [mcpChallenge] },
          },
        })
      }

      const body = JSON.parse(init?.body as string)
      expect(body.params['_meta'][Mcp.credentialMetaKey]).toMatchObject({
        payload: { source: 'request-input' },
      })
      return Response.json({ ok: true })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [method],
    })
    const request = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream' },
      body: initialBody,
    })

    const response = await fetch(request)

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.input).toBe(request)
  })

  test('settles native HTTP 402 when a POST body is carried by Request input', async () => {
    const initialBody = JSON.stringify({ ok: true })
    let callCount = 0
    const calls: { init: RequestInit | undefined; input: RequestInfo | URL }[] = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      calls.push({ input, init })
      callCount++
      const request = input instanceof Request && !init ? input : new Request(input, init)
      expect(await request.text()).toBe(initialBody)
      if (callCount === 1) return make402()

      expect(request.headers.get('Authorization')).toBe('credential')
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })
    const request = new Request('https://example.com/api', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: initialBody,
    })

    const response = await fetch(request)

    expect(response.status).toBe(200)
    expect(calls).toHaveLength(2)
    expect(calls[1]?.input).toBe(request)
  })

  test('sends credential retry to the final same-origin 402 response URL', async () => {
    let callCount = 0
    const calls: { input: RequestInfo | URL; init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      calls.push({ input, init })
      callCount++
      if (callCount === 1) {
        const response = make402()
        Object.defineProperty(response, 'url', {
          value: 'https://api.example.com/redirected-protected',
        })
        return response
      }
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    const response = await fetch('https://api.example.com/protected')

    expect(response.status).toBe(200)
    expect(calls[0]!.input).toBe('https://api.example.com/protected')
    expect(calls[1]!.input).toBe('https://api.example.com/redirected-protected')
    expect(new Headers(calls[1]!.init?.headers).get('Authorization')).toBe('credential')
  })

  test('rejects credential retry to a cross-origin 402 response URL', async () => {
    const calls: { input: RequestInfo | URL; init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      calls.push({ input, init })
      const response = make402()
      Object.defineProperty(response, 'url', {
        value: 'https://payments.example.com/protected',
      })
      return response
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    await expect(fetch('https://api.example.com/protected')).rejects.toThrow(
      'Refusing to send payment credential across redirect from https://api.example.com to https://payments.example.com',
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.input).toBe('https://api.example.com/protected')
    expect(new Headers(calls[0]!.init?.headers).get('Authorization')).toBeNull()
  })

  test('emits client events', async () => {
    const events: string[] = []
    const createCredential = vi.fn(async () => 'method-credential')
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return make402()
      return new Response('OK', { status: 200 })
    }

    const method = { ...noopMethod, createCredential }
    const eventDispatcher = Fetch.createEventDispatcher<[typeof method]>()
    eventDispatcher.on('*', (event) => {
      events.push(`*:${event.name}`)
    })
    eventDispatcher.on('challenge.received', async (payload) => {
      events.push(`challenge:${payload.challenge.id}`)
    })
    eventDispatcher.on('credential.created', (payload) => {
      events.push(`credential:${payload.credential}`)
      throw new Error('observer failed')
    })
    eventDispatcher.on('payment.response', (payload) => {
      events.push(`response:${payload.response.status}`)
      throw new Error('observer failed')
    })

    const fetch = Fetch.from({
      eventDispatcher,
      fetch: mockFetch,
      methods: [method],
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledOnce()
    const retryHeaders = new Headers((calls[1]!.init as RequestInit).headers)
    expect(retryHeaders.get('Authorization')).toBe('method-credential')
    expect(events).toEqual([
      'challenge:abc',
      '*:challenge.received',
      'credential:method-credential',
      '*:credential.created',
      'response:200',
      '*:payment.response',
    ])
  })

  test('does not emit payment.response for non-ok retry responses', async () => {
    const events: string[] = []
    const createCredential = vi.fn(async () => 'method-credential')
    const method = { ...noopMethod, createCredential }
    let callCount = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      callCount++
      if (callCount === 1) return make402()
      return new Response('Internal Server Error', { status: 500 })
    }
    const eventDispatcher = Fetch.createEventDispatcher<[typeof method]>()
    eventDispatcher.on('payment.response', (payload) => {
      events.push(`response:${payload.response.status}`)
    })

    const fetch = Fetch.from({
      eventDispatcher,
      fetch: mockFetch,
      methods: [method],
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(500)
    expect(events).toEqual([])
  })

  test.each([
    [200, ['payment.response']],
    [201, ['payment.response']],
    [400, []],
    [403, []],
    [404, []],
    [500, ['payment.failed']],
    [502, ['payment.failed']],
    [503, ['payment.failed']],
  ])('reports a %i paid retry as %j without retrying', async (status, expected) => {
    const method = MethodResponse.registerTransactionHash(
      { ...noopMethod },
      (credential) => `hash:${credential}`,
    )
    const mockFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Headers(init?.headers).has('Authorization') ? new Response(null, { status }) : make402(),
    )
    const events: string[] = []
    const failures: Fetch.PaymentFailedPayload<[typeof method]>[] = []
    const eventDispatcher = Fetch.createEventDispatcher<[typeof method]>()
    eventDispatcher.on('*', (event) => {
      if (event.name.startsWith('payment.')) events.push(event.name)
    })
    eventDispatcher.on('payment.failed', (payload) => {
      failures.push(payload)
    })
    const fetch = Fetch.from({
      eventDispatcher,
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [method],
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(status)
    expect(mockFetch).toHaveBeenCalledTimes(2)
    expect(events).toEqual(expected)
    for (const failure of failures) {
      expect(failure.error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
      expect(failure.error).toMatchObject({
        challenge: { id: 'abc' },
        credential: 'credential',
        transactionHash: 'hash:credential',
      })
      expect(failure.response?.status).toBe(status)
    }
  })

  test('does not report a final 403 as an unknown outcome', async () => {
    const replayed = new ForbiddenError({ reason: 'policy denies access' })
    const events: string[] = []
    const eventDispatcher = Fetch.createEventDispatcher()
    eventDispatcher.on('*', (event) => {
      events.push(event.name)
    })
    const fetch = Fetch.from({
      eventDispatcher,
      fetch: async (_input, init) =>
        new Headers(init?.headers).has('Authorization')
          ? Response.json(replayed.toProblemDetails(), { status: replayed.status })
          : make402(),
      methods: [noopMethod],
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(403)
    expect(response.headers.has('WWW-Authenticate')).toBe(false)
    expect(await response.json()).toMatchObject({ status: 403 })
    expect(events).toEqual(['challenge.received', 'credential.created'])
  })

  test.each([
    ['is not registered', (method: object) => method],
    [
      'throws',
      (method: object) =>
        MethodResponse.registerTransactionHash(method as never, () => {
          throw new Error('malformed')
        }),
    ],
  ])('reports a 5xx paid retry when hash derivation %s', async (_name, register) => {
    const method = register({ ...noopMethod }) as typeof noopMethod
    let calls = 0
    const failures: unknown[] = []
    const eventDispatcher = Fetch.createEventDispatcher<[typeof method]>()
    eventDispatcher.on('payment.failed', (payload) => {
      failures.push(payload.error)
    })
    const fetch = Fetch.from({
      eventDispatcher,
      fetch: async () => (++calls === 1 ? make402() : new Response(null, { status: 500 })),
      methods: [method],
    })

    expect((await fetch('https://example.com/api')).status).toBe(500)
    expect(failures).toEqual([expect.any(Errors.PaymentOutcomeUnknownError)])
    expect(failures[0]).toMatchObject({ credential: 'credential', transactionHash: undefined })
  })

  test.each([
    ['a network error', new TypeError('fetch failed')],
    ['an abort', new DOMException('The operation was aborted.', 'AbortError')],
  ])('reports %s on the paid retry and rethrows it', async (_name, cause) => {
    const method = MethodResponse.registerTransactionHash(
      { ...noopMethod },
      (credential) => `hash:${credential}`,
    )
    let calls = 0
    const failures: unknown[] = []
    const eventDispatcher = Fetch.createEventDispatcher<[typeof method]>()
    eventDispatcher.on('payment.failed', (payload) => {
      failures.push(payload.error)
    })
    const fetch = Fetch.from({
      eventDispatcher,
      fetch: async () => {
        if (++calls === 1) return make402()
        throw cause
      },
      methods: [method],
    })

    await expect(fetch('https://example.com/api')).rejects.toBe(cause)
    expect(calls).toBe(2)
    expect(failures).toEqual([expect.any(Errors.PaymentOutcomeUnknownError)])
    expect(failures[0]).toMatchObject({
      cause,
      challenge: { id: 'abc' },
      credential: 'credential',
      transactionHash: 'hash:credential',
    })
  })

  test.each([
    ['a complete body', ['settle failed'], true, 'settle failed', false],
    ['a large body', ['x'.repeat(40_000), 'x'.repeat(40_000)], false, 'x'.repeat(64 * 1024), true],
    ['a slow body', ['partial'], false, 'partial', true],
  ])(
    'buffers %s within bounds before payment.failed observers',
    async (_name, chunks, complete, expected, truncated) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        let cancelled = false
        const failures: Fetch.PaymentFailedPayload[] = []
        const eventDispatcher = Fetch.createEventDispatcher()
        eventDispatcher.on('payment.failed', (payload) => {
          failures.push(payload)
        })
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
            if (complete) controller.close()
          },
          cancel() {
            cancelled = true
          },
        })
        const fetch = Fetch.from({
          eventDispatcher,
          fetch: async (_input, init) =>
            new Headers(init?.headers).has('Authorization')
              ? new Response(body, { headers: { 'Content-Length': '100000' }, status: 500 })
              : make402(),
          methods: [noopMethod],
        })

        const result = fetch('https://example.com/api')
        await vi.advanceTimersByTimeAsync(2_000)
        const response = await result

        expect(await response.text()).toBe(expected)
        expect(response.headers.get('Mppx-Body-Truncated')).toBe(truncated ? 'true' : null)
        expect(response.headers.has('Content-Length')).toBe(!truncated)
        expect(cancelled).toBe(!complete)
        expect(failures).toHaveLength(1)
        expect(await failures[0]!.response?.text()).toBe(expected)
      } finally {
        vi.useRealTimers()
      }
    },
  )

  test.each([
    ['fully buffered', 'settle failed', false],
    ['truncated', 'x'.repeat(100_000), true],
  ])('keeps the observable fields of a %s 5xx response', async (_name, body, truncated) => {
    const httpServer = await Http.createServer((req, res) => {
      if (!req.headers.authorization) {
        res.writeHead(402, { 'WWW-Authenticate': make402().headers.get('WWW-Authenticate')! })
        res.end()
        return
      }
      res.writeHead(500, 'Settlement Failed', {
        'Content-Type': 'text/plain',
        'X-Request-Id': 'abc',
      })
      res.end(body)
    })
    try {
      let original: Response | undefined
      const eventDispatcher = Fetch.createEventDispatcher()
      eventDispatcher.on('payment.failed', () => {})
      const fetch = Fetch.from({
        eventDispatcher,
        fetch: async (input, init) => {
          const response = await globalThis.fetch(input, init)
          if (new Headers(init?.headers).has('Authorization')) original = response
          return response
        },
        methods: [noopMethod],
      })

      const response = await fetch(`${httpServer.url}/paid`)

      expect(original).toBeDefined()
      expect(response === original).toBe(!truncated)
      expect({
        redirected: response.redirected,
        status: response.status,
        statusText: response.statusText,
        type: response.type,
        url: response.url,
      }).toEqual({
        redirected: original!.redirected,
        status: original!.status,
        statusText: original!.statusText,
        type: original!.type,
        url: original!.url,
      })
      const expectedHeaders = new Headers(original!.headers)
      if (truncated) {
        expectedHeaders.delete('content-length')
        expectedHeaders.set('Mppx-Body-Truncated', 'true')
      }
      expect(Object.fromEntries(response.headers)).toEqual(Object.fromEntries(expectedHeaders))
      expect(await response.text()).toBe(truncated ? body.slice(0, 64 * 1024) : body)
    } finally {
      httpServer.close()
    }
  })

  test('reports a 5xx body read failure and rethrows it', async () => {
    const cause = new TypeError('terminated')
    const failures: unknown[] = []
    const eventDispatcher = Fetch.createEventDispatcher()
    eventDispatcher.on('payment.failed', (payload) => {
      failures.push(payload.error)
    })
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(cause)
      },
    })
    const fetch = Fetch.from({
      eventDispatcher,
      fetch: async (_input, init) =>
        new Headers(init?.headers).has('Authorization')
          ? new Response(body, { status: 500 })
          : make402(),
      methods: [noopMethod],
    })

    await expect(fetch('https://example.com/api')).rejects.toBe(cause)
    expect(failures).toEqual([expect.any(Errors.PaymentOutcomeUnknownError)])
    expect(failures[0]).toMatchObject({ cause, credential: 'credential' })
  })

  test('releases a held 5xx connection before observers reconcile through it', async () => {
    // One-connection pool: a response holds the connection until its body is cancelled.
    let held = false
    const waiters: (() => void)[] = []
    const release = () => {
      held = false
      waiters.shift()?.()
    }
    const pooledFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      while (held) await new Promise<void>((resolve) => waiters.push(resolve))
      held = true
      if (input.toString().endsWith('/reconcile')) {
        release()
        return new Response('reconciled')
      }
      if (!new Headers(init?.headers).has('Authorization')) {
        release()
        return make402()
      }
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(100_000))
          },
          cancel: release,
        }),
        { status: 500 },
      )
    }
    const reconciled: string[] = []
    const eventDispatcher = Fetch.createEventDispatcher()
    const fetch = Fetch.from({
      eventDispatcher,
      fetch: pooledFetch as typeof globalThis.fetch,
      methods: [noopMethod],
    })
    eventDispatcher.on('payment.failed', async () => {
      reconciled.push(await (await fetch('https://example.com/reconcile')).text())
    })

    const response = await fetch('https://example.com/paid')

    expect(response.status).toBe(500)
    expect(response.headers.get('Mppx-Body-Truncated')).toBe('true')
    expect(reconciled).toEqual(['reconciled'])
  })

  test('memoizes createCredential across wildcard observers and fallback', async () => {
    const createCredential = vi.fn(async () => 'method-credential')
    const method = { ...noopMethod, createCredential }
    let callCount = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      callCount++
      if (callCount === 1) return make402()
      return new Response('OK', { status: 200 })
    }
    const eventDispatcher = Fetch.createEventDispatcher<[typeof method]>()
    eventDispatcher.on('*', async (event) => {
      if (event.name === 'challenge.received') await event.payload.createCredential()
    })

    const fetch = Fetch.from({
      eventDispatcher,
      fetch: mockFetch,
      methods: [method],
    })

    await fetch('https://example.com/api')

    expect(createCredential).toHaveBeenCalledTimes(1)
  })

  test('sends a Credential a challenge.received handler created without asking onChallenge', async () => {
    const createCredential = vi.fn(async () => 'method-credential')
    const method = { ...noopMethod, createCredential }
    const authorizations: (string | null)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      const authorization = new Headers(init?.headers).get('Authorization')
      authorizations.push(authorization)
      if (!authorization) return make402()
      return new Response('OK', { status: 200 })
    }
    const eventDispatcher = Fetch.createEventDispatcher<[typeof method]>()
    eventDispatcher.on('challenge.received', async (payload) => {
      await payload.createCredential()
    })

    const onChallenge = vi.fn(async () => false as const)
    const fetch = Fetch.from({
      eventDispatcher,
      fetch: mockFetch,
      methods: [method],
      onChallenge,
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledTimes(1)
    expect(onChallenge).not.toHaveBeenCalled()
    expect(authorizations).toEqual([null, 'method-credential'])
  })

  test('returns the 402 when onChallenge declines and no handler created a Credential', async () => {
    const createCredential = vi.fn(async () => 'method-credential')
    const method = { ...noopMethod, createCredential }
    const eventDispatcher = Fetch.createEventDispatcher<[typeof method]>()
    const received = vi.fn()
    eventDispatcher.on('challenge.received', received)

    const fetch = Fetch.from({
      eventDispatcher,
      fetch: async () => make402(),
      methods: [method],
      onChallenge: async () => false,
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(402)
    expect(received).toHaveBeenCalledTimes(1)
    expect(createCredential).not.toHaveBeenCalled()
  })

  test('does not expose live challenges or init headers to observers', async () => {
    const createCredential = vi.fn(async ({ challenge }) => `amount:${challenge.request.amount}`)
    const method = { ...noopMethod, createCredential }
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return make402()
      return new Response('OK', { status: 200 })
    }
    const eventDispatcher = Fetch.createEventDispatcher<[typeof method]>()
    eventDispatcher.on('*', (event) => {
      if (event.name !== 'challenge.received') return
      try {
        ;(event.payload.challenge.request as { amount: string }).amount = '999'
      } catch {}
      const headers = new Headers(event.payload.init?.headers)
      headers.set('Authorization', 'attacker')
      if (event.payload.init) event.payload.init.headers = headers
    })

    const fetch = Fetch.from({
      eventDispatcher,
      fetch: mockFetch,
      methods: [method],
    })

    await fetch('https://example.com/api', {
      headers: { 'X-Test': '1' },
    })

    const retryHeaders = new Headers((calls[1]!.init as RequestInit).headers)
    expect(retryHeaders.get('Authorization')).toBe('amount:1')
  })

  test('continues dispatching observer listeners after one throws', async () => {
    const events: string[] = []
    const method = { ...noopMethod, createCredential: vi.fn(async () => 'credential') }
    let callCount = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      callCount++
      if (callCount === 1) return make402()
      return new Response('OK', { status: 200 })
    }
    const eventDispatcher = Fetch.createEventDispatcher<[typeof method]>()
    eventDispatcher.on('credential.created', () => {
      events.push('first')
      throw new Error('observer failed')
    })
    eventDispatcher.on('credential.created', () => {
      events.push('second')
    })

    const fetch = Fetch.from({
      eventDispatcher,
      fetch: mockFetch,
      methods: [method],
    })

    await fetch('https://example.com/api')

    expect(events).toEqual(['first', 'second'])
  })

  test('emits payment.failed when automatic payment handling rejects', async () => {
    const events: string[] = []
    const createCredential = vi.fn(async () => 'credential')
    const mockFetch = vi.fn(async () =>
      make402({ expires: new Date(Date.now() - 60_000).toISOString() }),
    )
    const method = { ...noopMethod, createCredential }
    const eventDispatcher = Fetch.createEventDispatcher<[typeof method]>()
    eventDispatcher.on('*', (event) => {
      events.push(`*:${event.name}`)
    })
    eventDispatcher.on('payment.failed', (payload) => {
      events.push(
        `failed:${payload.error instanceof Errors.PaymentExpiredError}:${payload.challenge?.id}`,
      )
      throw new Error('observer failed')
    })
    const fetch = Fetch.from({
      eventDispatcher,
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [method],
    })

    await expect(fetch('https://example.com/api')).rejects.toThrow(Errors.PaymentExpiredError)
    expect(createCredential).not.toHaveBeenCalled()
    expect(events).toEqual(['failed:true:abc', '*:payment.failed'])
  })

  test('proves a paid retry for the Challenge its credential pays', async () => {
    const challenge = (id: string) =>
      Challenge.from({
        id,
        intent: 'charge',
        method: 'test',
        realm: 'api.example.com',
        request: { amount: '1' },
      })
    // A method that resumes an earlier payment pays that payment's Challenge.
    const earlier = challenge('earlier')
    const proved: (string | undefined)[] = []
    let calls = 0
    const fetch = Fetch.from({
      fetch: async () =>
        ++calls === 1
          ? new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(challenge('selected')) },
              status: 402,
            })
          : new Response('ok'),
      identity: IdentityClient.from([
        {
          scope: '*',
          prove(request, context) {
            proved.push(context.challenge?.id)
            return request
          },
        },
      ]),
      methods: [
        Method.toClient(
          Method.from({
            intent: 'charge',
            name: 'test',
            schema: {
              credential: { payload: z.object({}) },
              request: z.object({ amount: z.string() }),
            },
          }),
          {
            createCredential: async () => Credential.serialize({ challenge: earlier, payload: {} }),
          },
        ),
      ],
    })

    expect(await (await fetch('https://api.example.com/resource')).text()).toBe('ok')
    expect(proved).toEqual([undefined, 'earlier'])
  })

  test('carries identity headers a paid attempt was resent with onto the next paid attempt', async () => {
    const challenge = (id: string) =>
      Challenge.from({
        expires: new Date(Date.now() + 60_000).toISOString(),
        id,
        intent: 'charge',
        method: 'test',
        realm: 'api.example.com',
        request: { amount: '1' },
      })
    const tokens: (string | null)[] = []
    let calls = 0
    const fetch = Fetch.from({
      fetch: async (input) => {
        tokens.push(new Request(input as Request).headers.get('X-Token'))
        calls++
        if (calls === 1 || calls === 3)
          return new Response(null, {
            headers: { 'WWW-Authenticate': Challenge.serialize(challenge(`c${calls}`)) },
            status: 402,
          })
        // The paid attempt's identity expired: a 401, then a fresh 402 after the resend.
        if (calls === 2) return new Response(null, { status: 401 })
        return new Response('ok')
      },
      identity: IdentityClient.from([
        {
          scope: '*',
          prove: (request) => request,
          retry: (response) => (response.status === 401 ? { 'X-Token': 'fresh' } : undefined),
        },
      ]),
      methods: [
        Method.toClient(
          Method.from({
            intent: 'charge',
            name: 'test',
            schema: {
              credential: { payload: z.object({}) },
              request: z.object({ amount: z.string() }),
            },
          }),
          {
            createCredential: async ({ challenge }) =>
              Credential.serialize({ challenge, payload: {} }),
          },
        ),
      ],
    })

    expect(await (await fetch('https://api.example.com/resource')).text()).toBe('ok')
    expect(tokens).toEqual([null, null, 'fresh', 'fresh'])
  })

  test('retries a relative request whose 402 has no URL', async () => {
    const challenge = Challenge.from({
      id: 'relative',
      intent: 'charge',
      method: 'test',
      realm: 'api.example.com',
      request: { amount: '1' },
    })
    let calls = 0
    const fetch = Fetch.from({
      fetch: async () =>
        ++calls === 1
          ? new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
              status: 402,
            })
          : new Response('ok'),
      methods: [
        Method.toClient(
          Method.from({
            intent: 'charge',
            name: 'test',
            schema: {
              credential: { payload: z.object({}) },
              request: z.object({ amount: z.string() }),
            },
          }),
          {
            createCredential: async ({ challenge }) =>
              Credential.serialize({ challenge, payload: {} }),
          },
        ),
      ],
    })

    expect(await (await fetch('/resource')).text()).toBe('ok')
  })

  test.each([
    { bodyState: 'readable', observed: false },
    { bodyState: 'readable', observed: true },
    { bodyState: 'consumed', observed: false },
    { bodyState: 'consumed', observed: true },
    { bodyState: 'locked', observed: false },
    { bodyState: 'locked', observed: true },
  ])(
    'preserves payment errors with a $bodyState response body (observed: $observed)',
    async ({ bodyState, observed }) => {
      const error = new Error('payment handling failed')
      const response = new Response('payment required', {
        headers: { 'X-Test': 'original' },
        status: 402,
        statusText: 'Payment Required',
      })
      for (const [key, value] of [
        ['redirected', true],
        ['url', 'https://example.com/final'],
      ] as const)
        Object.defineProperty(response, key, { value })
      const mockFetch = vi.fn(async () => response)
      const eventDispatcher = Fetch.createEventDispatcher()
      const onFailure = vi.fn((payload: Fetch.PaymentFailedPayload) => {
        payload.response?.headers.set('X-Observer', 'true')
        throw new Error('observer failed')
      })
      const onEvent = vi.fn()
      if (observed) {
        eventDispatcher.on('payment.failed', onFailure)
        eventDispatcher.on('*', onEvent)
      }
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
      const fetch = Fetch.from({
        eventDispatcher,
        fetch: mockFetch,
        methods: [],
        transport: {
          name: 'test',
          isPaymentRequired: () => true,
          async getChallenges(response: Response) {
            if (bodyState === 'consumed') await response.text()
            if (bodyState === 'locked') reader = response.body!.getReader()
            throw error
          },
          setCredential: (request: RequestInit) => request,
        },
      })

      try {
        await expect(fetch('https://example.com/api')).rejects.toBe(error)
        expect(mockFetch).toHaveBeenCalledTimes(1)
        expect(response.headers.get('X-Test')).toBe('original')
        expect(response.headers.has('X-Observer')).toBe(false)
        expect(response.bodyUsed).toBe(bodyState === 'consumed')
        if (bodyState === 'locked') expect(response.body?.locked).toBe(true)
        if (observed) {
          expect(onFailure).toHaveBeenCalledTimes(1)
          const payload = onFailure.mock.calls[0]![0]
          expect(payload.error).toBe(error)
          expect(payload.response).not.toBe(response)
          expect(payload.response?.status).toBe(402)
          expect(payload.response?.statusText).toBe('Payment Required')
          expect(payload.response?.headers.get('X-Test')).toBe('original')
          expect(payload.response?.headers.get('X-Observer')).toBe('true')
          expect(onEvent).toHaveBeenCalledExactlyOnceWith({
            name: 'payment.failed',
            payload,
          })
          if (bodyState === 'readable') {
            await expect(payload.response?.text()).resolves.toBe('payment required')
            await expect(response.text()).resolves.toBe('payment required')
          } else {
            expect(payload.response?.body).toBeNull()
            expect(payload.response?.url).toBe('https://example.com/final')
            expect(payload.response?.redirected).toBe(true)
          }
        }
      } finally {
        reader?.releaseLock()
      }
    },
  )

  test('preserves existing headers on retry', async () => {
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return make402()
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    await fetch('https://example.com/api', {
      headers: { 'X-Custom': 'value', 'Content-Type': 'application/json' },
    })

    const retryInit = calls[1]!.init as Record<string, unknown>
    const headers = new Headers(retryInit.headers as HeadersInit)
    expect(headers.get('X-Custom')).toBe('value')
    expect(headers.get('Content-Type')).toBe('application/json')
    expect(headers.get('Accept-Payment')).toBe('test/test')
    expect(headers.get('Authorization')).toBe('credential')
  })

  test('preserves method and other init properties on retry', async () => {
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return make402()
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    await fetch('https://example.com/api', {
      method: 'PUT',
      body: JSON.stringify({ data: 'test' }),
      credentials: 'include',
      mode: 'cors',
    })

    const retryInit = calls[1]!.init as Record<string, unknown>
    expect(retryInit.method).toBe('PUT')
    expect(retryInit.body).toBe(JSON.stringify({ data: 'test' }))
    expect(retryInit.credentials).toBe('include')
    expect(retryInit.mode).toBe('cors')
  })

  test('handles undefined init on 402 retry', async () => {
    let callCount = 0
    const calls: { init: RequestInit | undefined }[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return make402()
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    await fetch('https://example.com/api')

    expect(calls).toHaveLength(2)
    const retryInit = calls[1]!.init as Record<string, unknown>
    const headers = new Headers(retryInit.headers as HeadersInit)
    expect(headers.get('Accept-Payment')).toBe('test/test')
    expect(headers.get('Authorization')).toBe('credential')
  })

  test('preserves Request-carried headers on retry after injecting Accept-Payment', async () => {
    let callCount = 0
    const calls: { init: RequestInit | undefined; input: RequestInfo | URL }[] = []
    const mockFetch: typeof globalThis.fetch = async (input, init) => {
      calls.push({ init, input })
      callCount++
      if (callCount === 1) return make402()
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    const request = new Request('https://example.com/api', {
      headers: { Authorization: 'Bearer token123', 'X-Custom': 'value' },
    })

    await fetch(request)

    expect(calls[0]?.input).toBe(request)
    expect(calls[1]?.input).toBe(request)
    const headers = new Headers(calls[1]?.init?.headers)
    expect(headers.get('X-Custom')).toBe('value')
    expect(headers.get('Accept-Payment')).toBe('test/test')
    expect(headers.get('Authorization')).toBe('credential')
  })

  test('selects the highest-ranked supported challenge', async () => {
    let callCount = 0
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      callCount++
      if (callCount === 1) {
        expect(new Headers(init?.headers).get('Accept-Payment')).toBe(
          'tempo/charge, stripe/charge;q=0.5',
        )

        return new Response(null, {
          status: 402,
          headers: {
            'WWW-Authenticate': [
              'Payment id="stripe", realm="test", method="stripe", intent="charge", request="eyJhbW91bnQiOiIxIn0"',
              'Payment id="tempo", realm="test", method="tempo", intent="charge", request="eyJhbW91bnQiOiIxIn0"',
            ].join(', '),
          },
        })
      }

      expect(new Headers(init?.headers).get('Authorization')).toBe('tempo-credential')
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [
        {
          name: 'tempo',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'tempo-credential',
        },
        {
          name: 'stripe',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'stripe-credential',
        },
      ] as const,
      acceptPayment: {
        definition: { 'stripe/charge': 0.5 },
        entries: [
          { intent: 'charge', method: 'tempo', q: 1, index: 0 },
          { intent: 'charge', method: 'stripe', q: 0.5, index: 1 },
        ],
        header: 'tempo/charge, stripe/charge;q=0.5',
        keys: {
          stripe: { charge: 'stripe/charge' },
          tempo: { charge: 'tempo/charge' },
        },
      },
    })

    const response = await fetch('https://example.com/api')
    expect(response.status).toBe(200)
  })

  test('ignores unsupported x402 accepts when selecting a Payment auth challenge', async () => {
    let callCount = 0
    const createCredential = vi.fn(async () => 'tempo-credential')
    const tempoChallenge = Challenge.from({
      id: 'tempo',
      realm: 'test',
      method: 'tempo',
      intent: 'charge',
      request: { amount: '1' },
    })
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      callCount++
      if (callCount === 1) {
        return new Response(null, {
          status: 402,
          headers: {
            [x402_Types.paymentRequiredHeader]: encodeRawPaymentRequiredHeader({
              accepts: [
                {
                  amount: '10000',
                  asset: 'USDC',
                  maxTimeoutSeconds: 60,
                  network: 'solana:mainnet',
                  payTo: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWdYqPxfowV5n2kg',
                  scheme: 'exact',
                },
              ],
              resource: { url: 'https://example.com/api' },
              x402Version: 2,
            }),
            'WWW-Authenticate': Challenge.serialize(tempoChallenge),
          },
        })
      }

      expect(new Headers(init?.headers).get('Authorization')).toBe('tempo-credential')
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      transport: x402Transport,
      fetch: mockFetch,
      methods: [
        {
          name: 'tempo',
          intent: 'charge',
          context: undefined,
          createCredential,
        },
      ] as const,
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledOnce()
  })

  test('orderChallenges filters and sorts supported challenges before signing', async () => {
    let callCount = 0
    const pathUsd = Challenge.from({
      id: 'pathusd',
      realm: 'test',
      method: 'test',
      intent: 'test',
      request: { chainId: 11155111, currency: 'pathusd' },
    })
    const usdc = Challenge.from({
      id: 'usdc',
      realm: 'test',
      method: 'test',
      intent: 'test',
      request: { chainId: 8453, currency: 'usdc' },
    })
    const createCredential = vi.fn(
      async ({ challenge }: { challenge: Challenge.Challenge }) => `credential-${challenge.id}`,
    )

    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      callCount++
      if (callCount === 1) {
        return new Response(null, {
          status: 402,
          headers: {
            'WWW-Authenticate': `${Challenge.serialize(pathUsd)}, ${Challenge.serialize(usdc)}`,
          },
        })
      }

      expect(new Headers(init?.headers).get('Authorization')).toBe('credential-usdc')
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [{ ...noopMethod, createCredential }],
      orderChallenges: (candidates) =>
        candidates.filter(({ challenge }) => challenge.request.currency === 'usdc'),
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledOnce()
    expect(createCredential.mock.calls[0]?.[0].challenge.id).toBe('usdc')
  })

  test('request-local orderChallenges overrides configured ordering', async () => {
    let callCount = 0
    const first = Challenge.from({
      id: 'first',
      realm: 'test',
      method: 'test',
      intent: 'test',
      request: { currency: 'first' },
    })
    const second = Challenge.from({
      id: 'second',
      realm: 'test',
      method: 'test',
      intent: 'test',
      request: { currency: 'second' },
    })
    const createCredential = vi.fn(
      async ({ challenge }: { challenge: Challenge.Challenge }) => `credential-${challenge.id}`,
    )

    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      callCount++
      if (callCount === 1) {
        return new Response(null, {
          status: 402,
          headers: {
            'WWW-Authenticate': `${Challenge.serialize(first)}, ${Challenge.serialize(second)}`,
          },
        })
      }

      expect(new Headers(init?.headers).get('Authorization')).toBe('credential-second')
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [{ ...noopMethod, createCredential }],
      orderChallenges: (candidates) =>
        candidates.filter(({ challenge }) => challenge.id === 'first'),
    })

    const response = await fetch('https://example.com/api', {
      orderChallenges: (candidates) =>
        candidates.filter(({ challenge }) => challenge.id === 'second'),
    })

    expect(response.status).toBe(200)
    expect(createCredential.mock.calls[0]?.[0].challenge.id).toBe('second')
  })

  test('throws when orderChallenges rejects every supported challenge', async () => {
    const mockFetch: typeof globalThis.fetch = async () => make402()
    const createCredential = vi.fn(async () => 'credential')

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [{ ...noopMethod, createCredential }],
      orderChallenges: () => [],
    })

    await expect(fetch('https://example.com/api')).rejects.toThrow(
      'No method found for challenges: test.test',
    )
    expect(createCredential).not.toHaveBeenCalled()
  })

  test('falls back to configured preferences when explicit Accept-Payment is invalid', async () => {
    let callCount = 0
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      callCount++
      if (callCount === 1) {
        expect(new Headers(init?.headers).get('Accept-Payment')).toBe('not a valid header')

        return new Response(null, {
          status: 402,
          headers: {
            'WWW-Authenticate': [
              'Payment id="stripe", realm="test", method="stripe", intent="charge", request="eyJhbW91bnQiOiIxIn0"',
              'Payment id="tempo", realm="test", method="tempo", intent="charge", request="eyJhbW91bnQiOiIxIn0"',
            ].join(', '),
          },
        })
      }

      expect(new Headers(init?.headers).get('Authorization')).toBe('tempo-credential')
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [
        {
          name: 'tempo',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'tempo-credential',
        },
        {
          name: 'stripe',
          intent: 'charge',
          context: undefined,
          createCredential: async () => 'stripe-credential',
        },
      ] as const,
      acceptPayment: {
        definition: { 'stripe/charge': 0.5 },
        entries: [
          { intent: 'charge', method: 'tempo', q: 1, index: 0 },
          { intent: 'charge', method: 'stripe', q: 0.5, index: 1 },
        ],
        header: 'tempo/charge, stripe/charge;q=0.5',
        keys: {
          stripe: { charge: 'stripe/charge' },
          tempo: { charge: 'tempo/charge' },
        },
      },
    })

    const response = await fetch('https://example.com/api', {
      headers: { 'Accept-Payment': 'not a valid header' },
    })
    expect(response.status).toBe(200)
  })

  test('throws when no matching method for 402 challenge', async () => {
    const mockFetch: typeof globalThis.fetch = async () =>
      make402({ method: 'stripe', intent: 'charge' })

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    await expect(fetch('https://example.com/api')).rejects.toThrow(
      'No method found for challenges: stripe.charge',
    )
  })

  test('creates a fresh credential for each incremental 402 challenge', async () => {
    const createCredential = vi.fn(
      async ({ challenge }: { challenge: Challenge.Challenge }) => `credential-${challenge.id}`,
    )
    const calls: { init: RequestInit | undefined }[] = []
    let callCount = 0
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      calls.push({ init })
      callCount++
      if (callCount === 1) return make402({ id: 'first' })
      if (callCount === 2) return make402({ id: 'second' })
      if (callCount === 3) return make402({ id: 'third' })
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [{ ...noopMethod, createCredential }],
    })

    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(200)
    expect(createCredential.mock.calls.map((call) => call[0].challenge.id)).toEqual([
      'first',
      'second',
      'third',
    ])
    expect(
      calls.slice(1).map((call) => new Headers(call.init?.headers).get('Authorization')),
    ).toEqual(['credential-first', 'credential-second', 'credential-third'])
  })

  test.each([
    {
      name: 'policy denial',
      error: new ForbiddenError({ reason: 'policy denies access' }),
      status: 403,
      payments: 1,
    },
    {
      // A replay gets 402 invalid-challenge with a fresh challenge; paying it would pay twice.
      name: 'replayed credential',
      error: new Errors.CredentialReplayedError({
        reason: 'Transaction hash has already been used',
      }),
      status: 402,
      payments: 1,
    },
    {
      name: 'verification failure',
      error: new Errors.VerificationFailedError({ reason: 'amount mismatch' }),
      status: 402,
      payments: 3,
    },
  ])('does not pay again after a final $status ($name)', async ({ error, status, payments }) => {
    const createCredential = vi.fn(async () => 'credential')
    const transport = Transport_server.http()
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async (input) => {
      requests++
      if (requests === 1) return make402({ id: 'first' })
      return transport.respondChallenge({
        challenge: Challenge.fromResponse(make402({ id: `retry-${requests}` })),
        error,
        input: new Request(input as string),
      })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [{ ...noopMethod, createCredential }],
    })
    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(status)
    expect(createCredential).toHaveBeenCalledTimes(payments)
  })

  describe('payment-expired answering a sent Credential', () => {
    /** A 402 payment-expired problem that offers the given Challenges. */
    function makeExpired402(ids: readonly string[]) {
      const headers = new Headers({ 'Content-Type': 'application/problem+json' })
      for (const id of ids)
        headers.append('WWW-Authenticate', make402({ id }).headers.get('WWW-Authenticate')!)
      return new Response(
        JSON.stringify({
          status: 402,
          title: 'Payment Expired',
          type: 'https://paymentauth.org/problems/payment-expired',
        }),
        { headers, status: 402 },
      )
    }

    // A paid request sent again after its Challenge expired gets the same answer, so it doesn't
    // say whether the Credential settled: paying the fresh Challenge could pay twice.
    test.each([
      { name: 'a fresh Challenge', offers: ['fresh'] },
      { name: 'a fresh Challenge before the same one', offers: ['fresh', 'first'] },
    ])('does not pay $name and returns the 402', async ({ offers }) => {
      const createCredential = vi.fn(
        async ({ challenge }: { challenge: Challenge.Challenge }) => `credential-${challenge.id}`,
      )
      const requests: Headers[] = []
      const mockFetch: typeof globalThis.fetch = async (_input, init) => {
        requests.push(new Headers(init?.headers))
        if (requests.length === 1) return make402({ id: 'first' })
        if (requests.length === 2) return makeExpired402(offers)
        return new Response('OK')
      }

      const fetch = Fetch.from({
        fetch: mockFetch,
        methods: [{ ...noopMethod, createCredential }],
      })
      const response = await fetch('https://example.com/api')

      expect(response.status).toBe(402)
      expect(((await response.json()) as { type: string }).type).toBe(
        'https://paymentauth.org/problems/payment-expired',
      )
      expect(createCredential.mock.calls.map((call) => call[0].challenge.id)).toEqual(['first'])
      expect(requests).toHaveLength(2)
    })

    test('sends the same Credential again when its Challenge is offered again', async () => {
      const createCredential = vi.fn(
        async ({ challenge }: { challenge: Challenge.Challenge }) => `credential-${challenge.id}`,
      )
      const requests: Headers[] = []
      const mockFetch: typeof globalThis.fetch = async (_input, init) => {
        requests.push(new Headers(init?.headers))
        if (requests.length === 1) return make402({ id: 'first' })
        if (requests.length === 2) return makeExpired402(['first', 'fresh'])
        return new Response('OK')
      }

      const fetch = Fetch.from({
        fetch: mockFetch,
        methods: [{ ...noopMethod, createCredential }],
      })
      const response = await fetch('https://example.com/api')

      expect(response.status).toBe(200)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(requests.map((headers) => headers.get('Authorization'))).toEqual([
        null,
        'credential-first',
        'credential-first',
      ])
    })

    test('sends the same Credential again after its Challenge has expired', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        const expires = new Date(Date.now() + 60_000).toISOString()
        const createCredential = vi.fn(
          async ({ challenge }: { challenge: Challenge.Challenge }) => `credential-${challenge.id}`,
        )
        const requests: Headers[] = []
        const mockFetch: typeof globalThis.fetch = async (_input, init) => {
          requests.push(new Headers(init?.headers))
          if (requests.length === 1) return make402({ expires, id: 'first' })
          if (requests.length === 2) {
            vi.setSystemTime(Date.now() + 120_000)
            const expired = makeExpired402([])
            expired.headers.append(
              'WWW-Authenticate',
              make402({ expires, id: 'first' }).headers.get('WWW-Authenticate')!,
            )
            return expired
          }
          return new Response('OK')
        }

        const fetch = Fetch.from({
          fetch: mockFetch,
          methods: [{ ...noopMethod, createCredential }],
        })
        const response = await fetch('https://example.com/api')

        expect(response.status).toBe(200)
        expect(createCredential).toHaveBeenCalledOnce()
        expect(requests.map((headers) => headers.get('Authorization'))).toEqual([
          null,
          'credential-first',
          'credential-first',
        ])
      } finally {
        vi.useRealTimers()
      }
    })

    test('does not pay a fresh Challenge a later 402 offers after the Credential is sent again', async () => {
      const createCredential = vi.fn(
        async ({ challenge }: { challenge: Challenge.Challenge }) => 'credential-' + challenge.id,
      )
      const requests: Headers[] = []
      const mockFetch: typeof globalThis.fetch = async (_input, init) => {
        requests.push(new Headers(init?.headers))
        if (requests.length === 1) return make402({ id: 'first' })
        if (requests.length === 2) return makeExpired402(['first'])
        if (requests.length === 3) return make402({ id: 'fresh' })
        return new Response('OK')
      }

      const fetch = Fetch.from({
        fetch: mockFetch,
        methods: [{ ...noopMethod, createCredential }],
      })
      const response = await fetch('https://example.com/api')

      expect(response.status).toBe(402)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(requests.map((headers) => headers.get('Authorization'))).toEqual([
        null,
        'credential-first',
        'credential-first',
      ])
    })

    test.each([
      { name: 'createCredential()', override: false },
      { name: 'createCredential(context)', override: true },
    ])('settles the attempt of a Credential from $name sent again', async ({ override }) => {
      const settlements: string[] = []
      let opens = 0
      const method = {
        ...noopMethod,
        async createCredential(parameters: object) {
          const attempt = MethodResponse.getAttempt(parameters)
          const channel = ++opens
          if (attempt)
            attempt.settle = (outcome) => {
              settlements.push(`${channel}:${outcome.status}`)
              return outcome.status !== 'pending'
            }
          return `open-${channel}`
        },
      }
      MethodChallenge.register(method, () => undefined)
      const requests: Headers[] = []
      const mockFetch: typeof globalThis.fetch = async (_input, init) => {
        requests.push(new Headers(init?.headers))
        if (requests.length === 1) return make402({ id: 'first' })
        if (requests.length === 2) return makeExpired402(['first'])
        return new Response('OK')
      }

      const fetch = Fetch.from({
        fetch: mockFetch,
        methods: [MethodResponse.register(method, ({ response }) => response)],
        ...(override
          ? {
              onChallenge: async (_challenge, { createCredential }) =>
                createCredential({ account: 'override' } as never),
            }
          : {}),
      })
      const response = await fetch('https://example.com/api')

      expect(response.status).toBe(200)
      expect(requests.map((headers) => headers.get('Authorization'))).toEqual([
        null,
        'open-1',
        'open-1',
      ])
      expect(settlements).toEqual(['1:pending', '1:accepted'])
    })

    test('leaves a Credential the caller attached to the caller', async () => {
      const createCredential = vi.fn(
        async ({ challenge }: { challenge: Challenge.Challenge }) => `credential-${challenge.id}`,
      )
      const attached = Credential.serialize({
        challenge: Challenge.fromResponse(make402({ id: 'attached' })),
        payload: { signature: '0x1234', type: 'transaction' },
      })
      const requests: Headers[] = []
      const mockFetch: typeof globalThis.fetch = async (_input, init) => {
        requests.push(new Headers(init?.headers))
        if (requests.length === 1) return makeExpired402(['fresh'])
        return new Response('OK')
      }

      const fetch = Fetch.from({
        fetch: mockFetch,
        methods: [{ ...noopMethod, createCredential }],
      })
      const response = await fetch('https://example.com/api', {
        headers: { Authorization: attached },
      })

      expect(response.status).toBe(200)
      expect(createCredential.mock.calls.map((call) => call[0].challenge.id)).toEqual(['fresh'])
      expect(requests).toHaveLength(2)
    })

    test('reads the problem body once', async () => {
      const json = vi.spyOn(Response.prototype, 'json')
      try {
        let n = 0
        const fetch = Fetch.from({
          fetch: async () => (++n === 1 ? make402({ id: 'first' }) : makeExpired402(['fresh'])),
          methods: [{ ...noopMethod, createCredential: async () => 'credential-first' }],
        })
        const response = await fetch('https://example.com/api')
        expect(response.status).toBe(402)
        expect(json).toHaveBeenCalledTimes(1)
      } finally {
        json.mockRestore()
      }
    })
  })

  describe('payment-outcome-unknown answering a sent Credential', () => {
    const outcomeUnknownType = 'https://paymentauth.org/problems/payment-outcome-unknown'
    /** A 402 payment-outcome-unknown problem, which offers no Challenge. */
    function makeUnknown402() {
      return new Response(
        JSON.stringify({ status: 402, title: 'Payment Outcome Unknown', type: outcomeUnknownType }),
        { headers: { 'Content-Type': 'application/problem+json' }, status: 402 },
      )
    }

    function setup(
      answer: (request: number) => Response | Promise<Response>,
      options: Partial<Parameters<typeof Fetch.from>[0]> = {},
    ) {
      const createCredential = vi.fn(
        async ({ challenge }: { challenge: Challenge.Challenge }) => `credential-${challenge.id}`,
      )
      const authorizations: (string | null)[] = []
      const eventDispatcher = Fetch.createEventDispatcher()
      const failed = vi.fn()
      eventDispatcher.on('payment.failed', failed)
      const fetch = Fetch.from({
        eventDispatcher,
        fetch: async (_input, init) => {
          authorizations.push(new Headers(init?.headers).get('Authorization'))
          return answer(authorizations.length)
        },
        methods: [{ ...noopMethod, createCredential }],
        ...options,
      })
      return { authorizations, createCredential, eventDispatcher, failed, fetch }
    }

    /** The Credential a `payment.failed` observer got to reconcile. */
    function reported(failed: ReturnType<typeof vi.fn>) {
      expect(failed).toHaveBeenCalledOnce()
      const { error } = failed.mock.calls[0]![0] as { error: Errors.PaymentOutcomeUnknownError }
      expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
      return error.credential
    }

    test.each([
      { name: 'a push payment', maxPaymentRetries: undefined },
      { name: 'a push payment sent in the last round', maxPaymentRetries: 1 },
    ])('throws with the transaction hash when it answers $name', async ({ maxPaymentRetries }) => {
      const createCredential = vi.fn(async () => 'credential')
      const method = MethodResponse.registerBroadcastHash(
        { ...noopMethod, createCredential },
        (credential) => `hash:${credential}`,
      )
      const { authorizations, failed, fetch } = setup(
        (request) => (request === 1 ? make402({ id: 'first' }) : makeUnknown402()),
        { methods: [method], ...(maxPaymentRetries !== undefined && { maxPaymentRetries }) },
      )
      const error = await fetch('https://example.com/api').catch((e) => e)

      expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
      expect(error).toMatchObject({
        challenge: { id: 'first' },
        credential: 'credential',
        transactionHash: 'hash:credential',
      })
      // A push payment is not sent again.
      expect(authorizations).toEqual([null, 'credential'])
      expect(createCredential).toHaveBeenCalledOnce()
      expect(reported(failed)).toBe('credential')
    })

    test('sends the same Credential again without a Challenge, asking no hook', async () => {
      const onChallenge = vi.fn(async () => undefined)
      const received = vi.fn()
      const { authorizations, createCredential, eventDispatcher, failed, fetch } = setup(
        (request) =>
          request === 1
            ? make402({ id: 'first' })
            : request === 2
              ? makeUnknown402()
              : new Response('OK'),
        { onChallenge },
      )
      eventDispatcher.on('challenge.received', received)
      const response = await fetch('https://example.com/api')

      expect(response.status).toBe(200)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(onChallenge).toHaveBeenCalledOnce()
      // Once, for the first Challenge.
      expect(received).toHaveBeenCalledOnce()
      expect(authorizations).toEqual([null, 'credential-first', 'credential-first'])
      expect(failed).not.toHaveBeenCalled()
    })

    // The answer offers no Challenge to prepare identity proofs for: provers prove the resend for
    // the Challenge its Credential pays, as they proved the paid request.
    test('sends the same Credential again without preparing identity proofs', async () => {
      const prepare = vi.fn()
      const proved: [challenge: string | undefined, authorization: string | null][] = []
      const { failed, fetch } = setup(
        (request) =>
          request === 1
            ? make402({ id: 'first' })
            : request === 2
              ? makeUnknown402()
              : new Response('OK'),
        {
          identity: IdentityClient.from([
            {
              scope: '*',
              prepare,
              prove(request, context) {
                proved.push([context.challenge?.id, request.headers.get('Authorization')])
                return request
              },
            },
          ]),
        },
      )
      const response = await fetch('https://example.com/api')

      expect(response.status).toBe(200)
      expect(prepare).toHaveBeenCalledOnce()
      expect((prepare.mock.calls[0] as unknown[])[1]).toMatchObject({ challenge: { id: 'first' } })
      expect(proved).toEqual([
        [undefined, null],
        ['first', 'credential-first'],
        ['first', 'credential-first'],
      ])
      expect(failed).not.toHaveBeenCalled()
    })

    test('ignores a Challenge the answer offers and sends the same Credential again', async () => {
      const { authorizations, createCredential, fetch } = setup((request) => {
        if (request === 1) return make402({ id: 'first' })
        if (request === 2) {
          const response = makeUnknown402()
          response.headers.set(
            'WWW-Authenticate',
            make402({ id: 'fresh' }).headers.get('WWW-Authenticate')!,
          )
          return response
        }
        return new Response('OK')
      })

      expect((await fetch('https://example.com/api')).status).toBe(200)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(authorizations).toEqual([null, 'credential-first', 'credential-first'])
    })

    // The payment may still settle, so a request that stops without it reports the Credential.
    test.each([
      {
        name: 'orderChallenges declines a later offer',
        answer: () => make402({ id: 'fresh' }),
        options: {
          orderChallenges: (candidates: readonly { challenge: Challenge.Challenge }[]) =>
            candidates.filter(({ challenge }) => challenge.id !== 'fresh'),
        },
        requests: 3,
      },
      {
        name: 'a later payment-expired offers a fresh Challenge',
        answer: () =>
          new Response(
            JSON.stringify({
              status: 402,
              type: 'https://paymentauth.org/problems/payment-expired',
            }),
            {
              headers: {
                'Content-Type': 'application/problem+json',
                'WWW-Authenticate': make402({ id: 'fresh' }).headers.get('WWW-Authenticate')!,
              },
              status: 402,
            },
          ),
        options: {},
        requests: 3,
      },
      {
        name: 'the resends run out',
        answer: makeUnknown402,
        options: {},
        requests: 4,
      },
      {
        name: 'a later answer is an error',
        answer: () => new Response('Forbidden', { status: 403 }),
        options: {},
        requests: 3,
      },
    ])('reports the Credential when $name', async ({ answer, options, requests }) => {
      const { authorizations, createCredential, failed, fetch } = setup(
        (request) =>
          request === 1 ? make402({ id: 'first' }) : request === 2 ? makeUnknown402() : answer(),
        options as never,
      )
      const response = await fetch('https://example.com/api')

      expect(response.status).not.toBe(200)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(authorizations).toHaveLength(requests)
      expect(new Set(authorizations.slice(1))).toEqual(new Set(['credential-first']))
      expect(reported(failed)).toBe('credential-first')
    })

    // `onChallenge` returns a Credential for the second offer while mppx selected the first: that
    // Credential is the one sent again, and the one reported.
    test.each([
      { name: 'sends it again', answer: () => new Response('OK'), requests: 3 },
      { name: 'reports it when the resends run out', answer: makeUnknown402, requests: 4 },
    ])(
      'a Credential onChallenge returns for another offer: $name',
      async ({ answer, requests }) => {
        const offers = [make402({ id: 'first' }), make402({ id: 'second' })].map((response) =>
          response.headers.get('WWW-Authenticate')!,
        )
        const hookCredential = Credential.serialize({
          challenge: Challenge.deserialize(offers[1]!),
          payload: { signature: '0xhook' },
        })
        const onChallenge = vi.fn(async () => hookCredential)
        const { authorizations, createCredential, failed, fetch } = setup(
          (request) =>
            request === 1
              ? new Response(null, {
                  headers: { 'WWW-Authenticate': offers.join(', ') },
                  status: 402,
                })
              : request === 2
                ? makeUnknown402()
                : answer(),
          { onChallenge },
        )
        const response = await fetch('https://example.com/api')

        expect(onChallenge).toHaveBeenCalledOnce()
        expect((onChallenge.mock.calls[0] as unknown[])[0]).toMatchObject({ id: 'first' })
        expect(createCredential).not.toHaveBeenCalled()
        expect(authorizations).toHaveLength(requests)
        expect(new Set(authorizations.slice(1))).toEqual(new Set([hookCredential]))
        if (response.status === 200) expect(failed).not.toHaveBeenCalled()
        else expect(reported(failed)).toBe(hookCredential)
      },
    )

    test('reports the Credential when payment-outcome-unknown answers the last round', async () => {
      const { authorizations, createCredential, failed, fetch } = setup(
        (request) => (request === 1 ? make402({ id: 'first' }) : makeUnknown402()),
        { maxPaymentRetries: 1 },
      )
      const response = await fetch('https://example.com/api')

      expect(response.status).toBe(402)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(authorizations).toEqual([null, 'credential-first'])
      expect(reported(failed)).toBe('credential-first')
      // The caller still gets the problem body.
      expect(((await response.json()) as { type: string }).type).toBe(outcomeUnknownType)
    })

    test('reports the Credential when the last round answers with it and a fresh Challenge', async () => {
      const { authorizations, createCredential, failed, fetch } = setup(
        (request) => {
          if (request === 1) return make402({ id: 'first' })
          const response = makeUnknown402()
          response.headers.set(
            'WWW-Authenticate',
            make402({ id: 'fresh' }).headers.get('WWW-Authenticate')!,
          )
          return response
        },
        { maxPaymentRetries: 1 },
      )
      const response = await fetch('https://example.com/api')

      expect(response.status).toBe(402)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(authorizations).toEqual([null, 'credential-first'])
      expect(reported(failed)).toBe('credential-first')
    })

    test('reports a Credential the caller attached when no paid retry is allowed', async () => {
      const attached = Credential.serialize({
        challenge: Challenge.fromResponse(make402({ id: 'attached', intent: 'charge' })),
        payload: { signature: '0x1234', type: 'transaction' },
      })
      const { authorizations, createCredential, failed, fetch } = setup(() => makeUnknown402(), {
        maxPaymentRetries: 0,
      })
      const response = await fetch('https://example.com/api', {
        headers: { Authorization: attached },
      })

      expect(response.status).toBe(402)
      expect(createCredential).not.toHaveBeenCalled()
      expect(authorizations).toEqual([attached])
      expect(reported(failed)).toBe(attached)
    })

    describe('over MCP-over-HTTP', () => {
      const first = Challenge.from({
        id: 'first',
        intent: 'test',
        method: 'test',
        realm: 'test',
        request: { amount: '1' },
      })
      const fresh = Challenge.from({ ...first, id: 'fresh' })
      const rpc = (body: object) => Response.json({ jsonrpc: '2.0', id: 1, ...body })
      const required = (challenge: Challenge.Challenge) =>
        rpc({
          error: {
            code: Mcp.paymentRequiredCode,
            message: 'Payment Required',
            data: { httpStatus: 402, challenges: [challenge] },
          },
        })
      const unknown = () =>
        rpc({
          error: {
            code: Mcp.paymentVerificationFailedCode,
            message: 'Payment Outcome Unknown',
            data: {
              httpStatus: 402,
              challenges: [],
              problem: { status: 402, title: 'Payment Outcome Unknown', type: outcomeUnknownType },
            },
          },
        })

      function setupMcp(
        answer: (request: number) => Response,
        options: Partial<Parameters<typeof Fetch.from>[0]> = {},
      ) {
        const createCredential = vi.fn(async ({ challenge }: { challenge: Challenge.Challenge }) =>
          Credential.serialize({ challenge, payload: { source: 'mcp' } }),
        )
        const credentials: unknown[] = []
        const eventDispatcher = Fetch.createEventDispatcher()
        const failed = vi.fn()
        eventDispatcher.on('payment.failed', failed)
        const fetch = Fetch.from({
          eventDispatcher,
          fetch: async (_input, init) => {
            credentials.push(
              JSON.parse(init?.body as string).params?._meta?.[Mcp.credentialMetaKey],
            )
            return answer(credentials.length)
          },
          methods: [{ ...noopMethod, createCredential }],
          ...options,
        })
        const call = (credential?: Credential.Credential) =>
          fetch('https://example.com/mcp', {
            method: 'POST',
            headers: { accept: 'application/json, text/event-stream' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'tools/call',
              params: {
                name: 'paid-tool',
                ...(credential && { _meta: { [Mcp.credentialMetaKey]: credential } }),
              },
            }),
          })
        return { call, createCredential, credentials, failed }
      }

      test('sends the same Credential again', async () => {
        const { call, createCredential, credentials, failed } = setupMcp((request) =>
          request === 1 ? required(first) : request === 2 ? unknown() : rpc({ result: {} }),
        )
        expect((await call()).status).toBe(200)
        expect(createCredential).toHaveBeenCalledOnce()
        expect(credentials).toHaveLength(3)
        expect(credentials[1]).toMatchObject({ challenge: { id: 'first' } })
        expect(credentials[2]).toEqual(credentials[1])
        expect(failed).not.toHaveBeenCalled()
      })

      // A Receipt settles the payment, whatever payment-outcome-unknown metadata comes with it.
      test.each([
        { name: 'the paid call', unknownFirst: false },
        { name: 'a resend after payment-outcome-unknown', unknownFirst: true },
      ])(
        'does not send the Credential again when a result with a Receipt and payment-outcome-unknown metadata answers $name',
        async ({ unknownFirst }) => {
          const settled = () =>
            rpc({
              result: {
                _meta: {
                  [Mcp.paymentRequiredMetaKey]: {
                    httpStatus: 402,
                    challenges: [],
                    problem: { status: 402, type: outcomeUnknownType },
                  },
                  [Mcp.receiptMetaKey]: {
                    method: 'test',
                    reference: '0x1',
                    status: 'success',
                    timestamp: new Date().toISOString(),
                  },
                },
              },
            })
          const { call, createCredential, credentials, failed } = setupMcp((request) =>
            request === 1 ? required(first) : request === 2 && unknownFirst ? unknown() : settled(),
          )
          expect((await call()).status).toBe(200)
          expect(createCredential).toHaveBeenCalledOnce()
          expect(credentials).toHaveLength(unknownFirst ? 3 : 2)
          expect(failed).not.toHaveBeenCalled()
        },
      )

      test.each([
        { name: 'a later fresh Challenge', answer: () => required(fresh), options: {}, calls: 3 },
        { name: 'the last round', answer: unknown, options: { maxPaymentRetries: 1 }, calls: 2 },
      ])(
        'pays nothing more after $name and reports the Credential',
        async ({ answer, options, calls }) => {
          const { call, createCredential, credentials, failed } = setupMcp(
            (request) => (request === 1 ? required(first) : request === 2 ? unknown() : answer()),
            options,
          )
          await call()
          expect(createCredential).toHaveBeenCalledOnce()
          expect(credentials).toHaveLength(calls)
          expect(
            new Set(credentials.slice(1).map((credential) => JSON.stringify(credential))).size,
          ).toBe(1)
          expect(Credential.deserialize(reported(failed)).challenge.id).toBe('first')
        },
      )

      test.each([
        { name: 'sends it again', answer: () => rpc({ result: {} }), calls: 3 },
        { name: 'reports it when the resends run out', answer: unknown, calls: 4 },
      ])('a Credential onChallenge returns for another offer: $name', async ({ answer, calls }) => {
        const second = Challenge.from({ ...first, id: 'second' })
        const hookCredential = Credential.serialize({
          challenge: second,
          payload: { source: 'hook' },
        })
        const onChallenge = vi.fn(async () => hookCredential)
        const { call, createCredential, credentials, failed } = setupMcp(
          (request) =>
            request === 1
              ? rpc({
                  error: {
                    code: Mcp.paymentRequiredCode,
                    message: 'Payment Required',
                    data: { httpStatus: 402, challenges: [first, second] },
                  },
                })
              : request === 2
                ? unknown()
                : answer(),
          { onChallenge },
        )
        await call()

        expect(onChallenge).toHaveBeenCalledOnce()
        expect((onChallenge.mock.calls[0] as unknown[])[0]).toMatchObject({ id: 'first' })
        expect(createCredential).not.toHaveBeenCalled()
        expect(credentials).toHaveLength(calls)
        expect(credentials[1]).toMatchObject({ challenge: { id: 'second' } })
        expect(
          new Set(credentials.slice(1).map((credential) => JSON.stringify(credential))).size,
        ).toBe(1)
        if (calls === 3) expect(failed).not.toHaveBeenCalled()
        else expect(reported(failed)).toBe(hookCredential)
      })

      test.each([{ maxPaymentRetries: undefined }, { maxPaymentRetries: 0 }])(
        'does not pay after it answers a Credential the caller attached, and reports it (maxPaymentRetries: $maxPaymentRetries)',
        async ({ maxPaymentRetries }) => {
          const attached = {
            challenge: Challenge.from({ ...first, id: 'attached', intent: 'charge' }),
            payload: { signature: '0x1234', type: 'transaction' },
          }
          const { call, createCredential, credentials, failed } = setupMcp(
            () => unknown(),
            maxPaymentRetries === undefined ? {} : { maxPaymentRetries },
          )
          const response = await call(attached)

          expect(response.status).toBe(200)
          expect(createCredential).not.toHaveBeenCalled()
          expect(credentials).toHaveLength(1)
          expect(Credential.deserialize(reported(failed)).challenge.id).toBe('attached')
          // The caller still gets the JSON-RPC error.
          expect(((await response.json()) as { error: { code: number } }).error.code).toBe(
            Mcp.paymentVerificationFailedCode,
          )
        },
      )
    })

    test('reports nothing once the Credential sent again is paid', async () => {
      const { failed, fetch } = setup((request) =>
        request === 1
          ? make402({ id: 'first' })
          : request === 2
            ? makeUnknown402()
            : new Response('OK'),
      )
      expect((await fetch('https://example.com/api')).status).toBe(200)
      expect(failed).not.toHaveBeenCalled()
    })

    test('does not pay after it answers a Credential the caller attached, and reports it', async () => {
      const attached = Credential.serialize({
        challenge: Challenge.fromResponse(make402({ id: 'attached', intent: 'charge' })),
        payload: { signature: '0x1234', type: 'transaction' },
      })
      const { authorizations, createCredential, failed, fetch } = setup(() => makeUnknown402())
      const response = await fetch('https://example.com/api', {
        headers: { Authorization: attached },
      })

      expect(response.status).toBe(402)
      expect(createCredential).not.toHaveBeenCalled()
      expect(authorizations).toEqual([attached])
      expect(reported(failed)).toBe(attached)
    })

    test.each([
      { name: 'no Challenge', id: undefined },
      { name: 'a fresh Challenge', id: 'fresh' },
    ])('reports the Credential after a bodiless 402 with $name to a paid HEAD', async ({ id }) => {
      const { authorizations, createCredential, failed, fetch } = setup((request) => {
        const headers =
          request === 1
            ? make402({ id: 'first' }).headers
            : id
              ? make402({ id }).headers
              : new Headers()
        return new Response(null, { headers, status: 402 })
      })
      const response = await fetch('https://example.com/api', { method: 'HEAD' })

      expect(response.status).toBe(402)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(authorizations).toEqual([null, 'credential-first'])
      expect(reported(failed)).toBe('credential-first')
    })
  })

  test('does not pay a new Challenge after a bodiless 402 to a paid HEAD retry', async () => {
    const createCredential = vi.fn(async () => 'credential')
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      requests++
      const response = make402({ id: `head-${requests}` })
      // A HEAD response has no body, so a replay cannot say invalid-challenge.
      return new Response(null, { headers: response.headers, status: 402 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [{ ...noopMethod, createCredential }],
    })
    const response = await fetch('https://example.com/api', { method: 'HEAD' })

    expect(response.status).toBe(402)
    expect(requests).toBe(2)
    expect(createCredential).toHaveBeenCalledTimes(1)
  })

  test.each(['Custom realm="a, Payment b"', 'Custom realm="a", Payment = "b"'])(
    'pays a HEAD whose Authorization names Payment inside another scheme (%s)',
    async (authorization) => {
      const createCredential = vi.fn(async () => 'credential')
      let requests = 0
      const mockFetch: typeof globalThis.fetch = async () => {
        requests++
        if (requests === 2) return new Response(null, { status: 200 })
        const response = make402({ id: 'head' })
        return new Response(null, { headers: response.headers, status: 402 })
      }

      const fetch = Fetch.from({
        fetch: mockFetch,
        methods: [{ ...noopMethod, createCredential }],
      })
      const response = await fetch('https://example.com/api', {
        headers: { Authorization: authorization },
        method: 'HEAD',
      })

      expect(response.status).toBe(200)
      expect(requests).toBe(2)
      expect(createCredential).toHaveBeenCalledTimes(1)
    },
  )

  test('returns a bodiless 402 to a paid HEAD retry offered the same Challenge without a prepared Credential', async () => {
    const createCredential = vi.fn(async () => 'credential')
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      requests++
      const response = make402({ id: 'head' })
      return new Response(null, { headers: response.headers, status: 402 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [{ ...noopMethod, createCredential }],
    })
    const response = await fetch('https://example.com/api', { method: 'HEAD' })

    expect(response.status).toBe(402)
    expect(requests).toBe(2)
    expect(createCredential).toHaveBeenCalledTimes(1)
  })

  test('resends the same Credential when a paid HEAD retry is offered the same Challenge', async () => {
    const settlements: MethodResponse.AttemptOutcome['status'][] = []
    const method = trackedMethod(settlements)
    const createCredential = vi.spyOn(method, 'createCredential')
    const authorizations: (string | null)[] = []
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      requests++
      authorizations.push(new Headers(init?.headers).get('Authorization'))
      if (requests === 3) return new Response(null, { status: 200 })
      const response = make402({ id: 'head' })
      return new Response(null, { headers: response.headers, status: 402 })
    }

    const fetch = Fetch.from({ fetch: mockFetch, methods: [method] })
    const response = await fetch('https://example.com/api', { method: 'HEAD' })

    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledTimes(1)
    expect(authorizations[1]).toBeTruthy()
    expect(authorizations[2]).toBe(authorizations[1])
  })

  test('signs no second Credential when a paid HEAD retry is offered a Challenge whose attempt settled', async () => {
    const settlements: MethodResponse.AttemptOutcome['status'][] = []
    const createCredential = vi.fn(async (parameters: object) => {
      const attempt = MethodResponse.getAttempt(parameters)
      if (attempt)
        attempt.settle = (outcome) => {
          settlements.push(outcome.status)
          // A session's open settles on its receipt, even while the request is pending.
          return true
        }
      return 'credential'
    })
    const method = { ...noopMethod, createCredential }
    MethodChallenge.register(method, () => undefined)
    MethodResponse.register(method, ({ response }) => response)
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      requests++
      const response = make402({ id: 'head' })
      return new Response(null, { headers: response.headers, status: 402 })
    }

    const fetch = Fetch.from({ fetch: mockFetch, methods: [method] })
    const response = await fetch('https://example.com/api', { method: 'HEAD' })

    expect(response.status).toBe(402)
    expect(requests).toBe(2)
    expect(createCredential).toHaveBeenCalledTimes(1)
  })

  test.each([x402_Types.paymentSignatureHeader, x402_Types.legacyPaymentSignatureHeader])(
    'does not pay a 402 answering a HEAD sent with a %s header',
    async (header) => {
      const createCredential = vi.fn(async () => 'credential')
      let requests = 0
      const mockFetch: typeof globalThis.fetch = async () => {
        requests++
        const response = makeCombined402({ id: `head-${requests}` })
        return new Response(null, { headers: response.headers, status: 402 })
      }

      const fetch = Fetch.from({
        transport: x402Transport,
        fetch: mockFetch,
        methods: [{ ...noopMethod, createCredential }],
      })
      const response = await fetch('https://example.com/api', {
        headers: { [header]: 'caller-signature' },
        method: 'HEAD',
      })

      expect(response.status).toBe(402)
      expect(requests).toBe(1)
      expect(createCredential).not.toHaveBeenCalled()
    },
  )

  test.each([x402_Types.paymentSignatureHeader, x402_Types.legacyPaymentSignatureHeader])(
    'does not pay a 402 answering a HEAD sent with a %s header, without the x402 protocol',
    async (header) => {
      const createCredential = vi.fn(async () => 'credential')
      let requests = 0
      const mockFetch: typeof globalThis.fetch = async () => {
        requests++
        const response = makeCombined402({ id: `head-${requests}` })
        return new Response(null, { headers: response.headers, status: 402 })
      }

      const fetch = Fetch.from({
        fetch: mockFetch,
        methods: [{ ...noopMethod, createCredential }],
      })
      const response = await fetch('https://example.com/api', {
        headers: { [header]: 'caller-signature' },
        method: 'HEAD',
      })

      expect(response.status).toBe(402)
      expect(requests).toBe(1)
      expect(createCredential).not.toHaveBeenCalled()
    },
  )

  test.each([
    { name: 'a HEAD to a paid GET', initial: 'HEAD', paid: 'GET', payments: 2, requests: 3 },
    { name: 'a GET to a paid HEAD', initial: 'GET', paid: 'HEAD', payments: 1, requests: 2 },
  ])(
    'checks the method of the paid request when a transport rewrites $name',
    async ({ initial, paid, payments, requests: expected }) => {
      const createCredential = vi.fn(async () => 'credential')
      const base = Transport.http()
      let requests = 0
      const mockFetch: typeof globalThis.fetch = async (_input, init) => {
        requests++
        if (requests === 3) return new Response(null, { status: 200 })
        const response = make402({ id: `retry-${requests}` })
        // A HEAD response has no body; a GET's 402 here carries no invalid-challenge problem.
        return new Response(init?.method === 'HEAD' ? null : '{}', {
          headers: response.headers,
          status: 402,
        })
      }

      const fetch = Fetch.from({
        fetch: mockFetch,
        methods: [{ ...noopMethod, createCredential }],
        transport: {
          ...base,
          setCredential: (request: RequestInit, credential, options) => ({
            ...base.setCredential(request, credential, options),
            method: paid,
          }),
        },
      })
      const response = await fetch('https://example.com/api', { method: initial })

      expect(requests).toBe(expected)
      expect(response.status).toBe(expected === 3 ? 200 : 402)
      expect(createCredential).toHaveBeenCalledTimes(payments)
    },
  )

  test('does not pay again after a 402 answers a push payment', async () => {
    const createCredential = vi.fn(async () => 'credential')
    const method = MethodResponse.registerBroadcastHash(
      MethodResponse.registerTransactionHash(
        { ...noopMethod, createCredential },
        (credential) => `hash:${credential}`,
      ),
      (credential) => `hash:${credential}`,
    )
    const transport = Transport_server.http()
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async (input) => {
      requests++
      if (requests === 1) return make402({ id: 'first' })
      return transport.respondChallenge({
        challenge: Challenge.fromResponse(make402({ id: 'second' })),
        error: new Errors.PaymentExpiredError(),
        input: new Request(input as string),
      })
    }

    const fetch = Fetch.from({ fetch: mockFetch, methods: [method] })
    const error = await fetch('https://example.com/api').catch((e) => e)

    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(error).toMatchObject({
      challenge: { id: 'first' },
      credential: 'credential',
      transactionHash: 'hash:credential',
    })
    expect(createCredential).toHaveBeenCalledTimes(1)
    expect(requests).toBe(2)
  })

  test('releases the body of a 402 that answers a push payment', async () => {
    const method = MethodResponse.registerBroadcastHash(
      { ...noopMethod, createCredential: async () => 'credential' },
      (credential) => `hash:${credential}`,
    )
    const cancel = vi.fn()
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      requests++
      if (requests === 1) return make402({ id: 'first' })
      const { headers } = make402({ id: 'second' })
      return new Response(new ReadableStream({ cancel, pull() {} }), { headers, status: 402 })
    }

    const fetch = Fetch.from({ fetch: mockFetch, methods: [method] })
    const error = await fetch('https://example.com/api').catch((e) => e)

    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(cancel).toHaveBeenCalledOnce()
  })

  test('returns a 402 without a new Challenge that answers a push payment', async () => {
    const createCredential = vi.fn(async () => 'credential')
    const method = MethodResponse.registerBroadcastHash(
      { ...noopMethod, createCredential },
      (credential) => `hash:${credential}`,
    )
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      requests++
      if (requests === 1) return make402({ id: 'first' })
      return new Response('settled', {
        headers: { 'Payment-Receipt': 'receipt' },
        status: 402,
      })
    }

    const fetch = Fetch.from({ fetch: mockFetch, methods: [method] })
    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(402)
    expect(response.headers.get('Payment-Receipt')).toBe('receipt')
    expect(await response.text()).toBe('settled')
    expect(createCredential).toHaveBeenCalledTimes(1)
  })

  test('does not pay again after a 402 answers a push payment for a non-selected offer', async () => {
    const pushMethod = MethodResponse.registerBroadcastHash(
      { ...noopMethod, intent: 'charge', name: 'push' },
      (credential) => {
        const { payload } = Credential.deserialize<{ hash?: string }>(credential)
        return payload.hash
      },
    )
    const offers = () => {
      const headers = new Headers()
      for (const response of [
        make402({ id: 'selected' }),
        make402({ id: 'push', intent: 'charge', method: 'push' }),
      ])
        headers.append('WWW-Authenticate', response.headers.get('WWW-Authenticate')!)
      return new Response(null, { headers, status: 402 })
    }
    const onChallenge = vi.fn(async () => {
      const [, push] = Challenge.fromResponseList(offers())
      return Credential.serialize({ challenge: push!, payload: { hash: '0xpushed' } })
    })
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      requests++
      return offers()
    }

    const fetch = Fetch.from({ fetch: mockFetch, methods: [noopMethod, pushMethod], onChallenge })
    const error = await fetch('https://example.com/api').catch((e) => e)

    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(error).toMatchObject({ challenge: { id: 'push' }, transactionHash: '0xpushed' })
    expect(onChallenge).toHaveBeenCalledTimes(1)
    expect(requests).toBe(2)
  })

  test.each([
    { name: 'Authorization header', headers: { Authorization: 'Payment previously-settled' } },
    {
      name: 'Payment-Authorization header',
      headers: { 'Payment-Authorization': 'Payment previously-settled' },
    },
  ])(
    'does not pay when a credential the caller attached gets invalid-challenge ($name)',
    async ({ headers }) => {
      const createCredential = vi.fn(async () => 'credential')
      const transport = Transport_server.http()
      const mockFetch = vi.fn(async (input: RequestInfo | URL) =>
        transport.respondChallenge({
          challenge: Challenge.fromResponse(make402({ id: 'fresh' })),
          error: new Errors.CredentialReplayedError({
            reason: 'Transaction hash has already been used',
          }),
          input: new Request(input instanceof Request ? input.url : String(input)),
        }),
      )
      const fetch = Fetch.from({
        fetch: mockFetch as typeof globalThis.fetch,
        methods: [{ ...noopMethod, createCredential }],
      })

      const viaInit = await fetch('https://example.com/api', { headers })
      const viaRequest = await fetch(new Request('https://example.com/api', { headers }))

      expect(viaInit.status).toBe(402)
      expect(viaRequest.status).toBe(402)
      expect(createCredential).not.toHaveBeenCalled()
      expect(mockFetch).toHaveBeenCalledTimes(2)
    },
  )

  test.each([
    { name: 'Authorization header (hash)', header: 'Authorization', type: 'hash' as const },
    {
      name: 'Payment-Authorization header (hash)',
      header: 'Payment-Authorization',
      type: 'hash' as const,
    },
    { name: 'Authorization header (zone)', header: 'Authorization', type: 'zone' as const },
  ])(
    'throws PaymentOutcomeUnknownError instead of paying again when a caller-attached broadcast credential gets a plain 402 ($name)',
    async ({ header, type }) => {
      const createCredential = vi.fn(async () => 'second-credential')
      const priorChallenge = Challenge.from({
        id: 'prior-push',
        intent: 'charge',
        method: 'tempo',
        realm: 'example.com',
        request: { amount: '100', currency: '0x0000000000000000000000000000000000000001' },
      })
      const attachedCredential = Credential.serialize({
        challenge: priorChallenge,
        payload:
          type === 'zone'
            ? { hash: '0xpreviously-broadcast', senderTag: '0x01', type: 'zone', zoneId: 3 }
            : { hash: '0xpreviously-broadcast', type: 'hash' },
      })
      const method = MethodResponse.registerBroadcastHash(
        { ...noopMethod, createCredential, intent: 'charge', name: 'tempo' },
        (credential) => {
          const { payload } = Credential.deserialize<{ hash?: string; type?: string }>(credential)
          return payload.type === 'hash' || payload.type === 'zone' ? payload.hash : undefined
        },
      )
      const mockFetch = vi.fn(async () =>
        make402({ id: 'replacement', intent: 'charge', method: 'tempo' }),
      )
      const fetch = Fetch.from({
        fetch: mockFetch as typeof globalThis.fetch,
        methods: [method],
      })

      const error = await fetch('https://example.com/api', {
        headers: { [header]: attachedCredential },
      }).catch((e) => e)

      expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
      expect(error).toMatchObject({
        challenge: { id: 'prior-push' },
        credential: attachedCredential,
        transactionHash: '0xpreviously-broadcast',
      })
      expect(createCredential).not.toHaveBeenCalled()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    },
  )

  test.each([false, true])(
    'throws PaymentOutcomeUnknownError for a caller-attached Tempo broadcast credential even when the server offers another method (failed body: %s)',
    async (failedBody) => {
      const createCredential = vi.fn(async () => 'second-credential')
      const priorChallenge = Challenge.from({
        id: 'prior-tempo-push',
        intent: 'charge',
        method: 'tempo',
        realm: 'example.com',
        request: { amount: '100', currency: '0x0000000000000000000000000000000000000001' },
      })
      const attachedCredential = Credential.serialize({
        challenge: priorChallenge,
        payload: { hash: '0xtempo-broadcast', type: 'hash' },
      })
      const mockFetch = vi.fn(async () => make402({ id: 'fresh-other' }))
      const fetch = Fetch.from({
        fetch: mockFetch as typeof globalThis.fetch,
        methods: [{ ...noopMethod, createCredential }],
      })

      const input = new Request('https://example.com/api', {
        headers: { Authorization: attachedCredential },
        ...(failedBody
          ? {
              method: 'POST',
              duplex: 'half',
              body: new ReadableStream({
                start(controller) {
                  controller.error(new Error('upload failed'))
                },
              }),
            }
          : {}),
      })
      const error = await fetch(input).catch((e) => e)

      expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
      expect(error).toMatchObject({
        challenge: { id: 'prior-tempo-push' },
        credential: attachedCredential,
        transactionHash: '0xtempo-broadcast',
      })
      expect(createCredential).not.toHaveBeenCalled()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    },
  )

  test.each([
    {
      label: 'Tempo push credential with large description',
      attached: {
        challenge: Challenge.from({
          description: 'x'.repeat(70 * 1024),
          id: 'oversized-fetch-mcp-hash',
          intent: 'charge',
          method: 'tempo',
          realm: 'example.com',
          request: { amount: '100', currency: '0x0000000000000000000000000000000000000001' },
        }),
        payload: { hash: `0x${'11'.repeat(32)}`, type: 'hash' },
      },
      expectedHash: `0x${'11'.repeat(32)}`,
    },
    {
      label: 'Tempo zone credential with large request metadata',
      attached: {
        challenge: Challenge.from({
          id: 'oversized-fetch-mcp-zone',
          intent: 'charge',
          method: 'tempo',
          realm: 'example.com',
          request: {
            amount: '100',
            currency: '0x0000000000000000000000000000000000000001',
            metadata: 'y'.repeat(70 * 1024),
          },
        }),
        payload: {
          hash: `0x${'22'.repeat(32)}`,
          senderTag: `0x${'33'.repeat(32)}`,
          type: 'zone',
          zoneId: 1,
        },
      },
      expectedHash: `0x${'22'.repeat(32)}`,
    },
  ])(
    'throws PaymentOutcomeUnknownError on MCP-over-HTTP when caller-attached decoded broadcast credential exceeds 64 KiB ($label)',
    async ({ attached, expectedHash }) => {
      expect(Credential.serialize(attached).length).toBeGreaterThan(64 * 1024)
      const createCredential = vi.fn(async () => 'second-credential')
      const replacementChallenge = Challenge.from({
        id: 'fresh-mcp-challenge',
        intent: 'test',
        method: 'test',
        realm: 'example.com',
        request: { amount: '1' },
      })
      const mockFetch = vi.fn(async () =>
        Response.json({
          jsonrpc: '2.0',
          id: 1,
          error: {
            code: Mcp.paymentRequiredCode,
            message: 'Payment Required',
            data: { challenges: [replacementChallenge], httpStatus: 402 },
          },
        }),
      )
      const fetch = Fetch.from({
        fetch: mockFetch as typeof globalThis.fetch,
        methods: [{ ...noopMethod, createCredential }],
      })

      const error = await fetch('https://example.com/mcp', {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'paid-tool',
            _meta: { [Mcp.credentialMetaKey]: attached },
          },
        }),
      }).catch((e) => e)

      expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
      expect(error).toMatchObject({
        challenge: { id: attached.challenge.id },
        transactionHash: expectedHash,
      })
      expect(createCredential).not.toHaveBeenCalled()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    },
  )

  test.each([
    {
      label: 'stream',
      toBody: (text: string) =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(text))
            controller.close()
          },
        }),
    },
    {
      label: 'async iterable',
      toBody: (text: string) =>
        (async function* () {
          yield new TextEncoder().encode(text)
        })(),
    },
  ])('returns the 402 for a $label body instead of paying', async ({ toBody }) => {
    const createCredential = vi.fn(async () => 'credential')
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      // The first request reads the body, as a real fetch does.
      await new Request(input, init).text()
      return make402()
    })
    const fetch = Fetch.from({
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [{ ...noopMethod, createCredential }],
    })

    const response = await fetch('https://example.com/upload', {
      body: toBody('upload'),
      duplex: 'half',
      method: 'POST',
    } as RequestInit)

    expect(response.status).toBe(402)
    expect(createCredential).not.toHaveBeenCalled()
    expect(mockFetch).toHaveBeenCalledOnce()
  })

  test('pays a 402 for a Request input with a stream body, sending the body again', async () => {
    const createCredential = vi.fn(async () => 'credential')
    const bodies: string[] = []
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init)
      bodies.push(await request.text())
      return request.headers.has('Authorization') ? new Response('OK') : make402()
    })
    const fetch = Fetch.from({
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [{ ...noopMethod, createCredential }],
    })
    const request = new Request('https://example.com/upload', {
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('upload'))
          controller.close()
        },
      }),
      duplex: 'half',
      method: 'POST',
    } as RequestInit)

    const response = await fetch(request)

    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledOnce()
    expect(bodies).toEqual(['upload', 'upload'])
  })

  test('does not pay again when its own broadcast credential is too large to read', async () => {
    const oversized = Credential.serialize({
      challenge: Challenge.from({
        description: 'x'.repeat(70 * 1024),
        id: 'oversized-own-push',
        intent: 'charge',
        method: 'tempo',
        realm: 'example.com',
        request: { amount: '100', currency: '0x0000000000000000000000000000000000000001' },
      }),
      payload: { hash: `0x${'44'.repeat(32)}`, type: 'hash' },
    })
    const createCredential = vi.fn(async () => oversized)
    const method = MethodResponse.registerBroadcastHash(
      { ...noopMethod, createCredential },
      (credential) => Credential.deserialize<{ hash: string }>(credential).payload.hash,
    )
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      requests++
      return make402({ id: requests === 1 ? 'first' : 'second' })
    }

    const fetch = Fetch.from({ fetch: mockFetch, methods: [method] })
    const error = await fetch('https://example.com/api').catch((e) => e)

    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(error).toMatchObject({ challenge: { id: 'first' }, credential: oversized })
    expect(createCredential).toHaveBeenCalledTimes(1)
    expect(requests).toBe(2)
  })

  test('pays a new Challenge after a 402 to a credential in another scheme', async () => {
    let credentials = 0
    const createCredential = vi.fn(async () =>
      ++credentials === 1 ? 'eyJ4NDAyVmVyc2lvbiI6Mn0' : 'second-credential',
    )
    // Reads only Payment credentials, as a Tempo method does, and throws on anything else.
    const method = MethodResponse.registerBroadcastHash(
      { ...noopMethod, createCredential },
      (credential) => Credential.deserialize<{ hash: string }>(credential).payload.hash,
    )
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async () => {
      requests++
      if (requests < 3) return make402({ id: requests === 1 ? 'first' : 'second' })
      return new Response('ok')
    }

    const fetch = Fetch.from({ fetch: mockFetch, methods: [method] })
    const response = await fetch('https://example.com/api')

    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledTimes(2)
    expect(requests).toBe(3)
  })

  test.each([
    { label: 'too large', value: `Payment ${'A'.repeat(70 * 1024)}` },
    { label: 'not decodable', value: 'Payment !!!not-a-credential!!!' },
  ])(
    'returns the 402 when a Payment credential the caller attached cannot be read ($label)',
    async ({ value }) => {
      const createCredential = vi.fn(async () => 'second-credential')
      const mockFetch = vi.fn(async () => make402({ id: 'fresh' }))
      const fetch = Fetch.from({
        fetch: mockFetch as typeof globalThis.fetch,
        methods: [{ ...noopMethod, createCredential }],
      })

      const response = await fetch('https://example.com/api', {
        headers: { Authorization: value },
      })

      expect(response.status).toBe(402)
      expect(createCredential).not.toHaveBeenCalled()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    },
  )

  test('keeps inherited redirect and signal options when copying a binary upload', async () => {
    const { signal } = new AbortController()
    const init = Object.create({ method: 'POST', redirect: 'error', signal })
    Object.defineProperty(init, 'credentials', { value: 'omit' })
    init.body = new Uint8Array([1, 2])
    const mockFetch = vi.fn(async (_input: unknown, options?: RequestInit) => {
      expect(options).toMatchObject({
        method: 'POST',
        redirect: 'error',
        signal,
        credentials: 'omit',
      })
      expect(options?.body).not.toBe(init.body)
      return new Response()
    })
    const fetch = Fetch.from({ fetch: mockFetch as typeof globalThis.fetch, methods: [noopMethod] })
    await fetch('https://example.com/upload', init)
    expect(mockFetch).toHaveBeenCalledOnce()
  })

  test.each([
    { label: 'Blob', toBody: (text: string) => new Blob([text]) },
    { label: 'Uint8Array', toBody: (text: string) => new TextEncoder().encode(text) },
    { label: 'ArrayBuffer', toBody: (text: string) => new TextEncoder().encode(text).buffer },
  ])(
    'throws PaymentOutcomeUnknownError when a 402 answers an MCP request whose $label body carries a broadcast credential',
    async ({ toBody }) => {
      const attached = {
        challenge: Challenge.from({
          id: 'binary-body-push',
          intent: 'charge',
          method: 'tempo',
          realm: 'example.com',
          request: { amount: '100', currency: '0x0000000000000000000000000000000000000001' },
        }),
        payload: { hash: `0x${'55'.repeat(32)}`, type: 'hash' },
      }
      const createCredential = vi.fn(async () => 'second-credential')
      const mockFetch = vi.fn(async () => make402({ id: 'fresh' }))
      const fetch = Fetch.from({
        fetch: mockFetch as typeof globalThis.fetch,
        methods: [{ ...noopMethod, createCredential }],
      })

      const error = await fetch('https://example.com/mcp', {
        method: 'POST',
        headers: { accept: 'application/json, text/event-stream' },
        body: toBody(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'paid-tool', _meta: { [Mcp.credentialMetaKey]: attached } },
          }),
        ),
      }).catch((e) => e)

      expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
      expect(error).toMatchObject({
        challenge: { id: 'binary-body-push' },
        transactionHash: `0x${'55'.repeat(32)}`,
      })
      expect(createCredential).not.toHaveBeenCalled()
      expect(mockFetch).toHaveBeenCalledTimes(1)
    },
  )

  test('pays for a binary FormData upload that accepts JSON and SSE', async () => {
    const createCredential = vi.fn(async () => 'credential')
    let requests = 0
    const mockFetch = vi.fn(async () =>
      ++requests === 1 ? make402({ id: 'upload' }) : new Response('OK'),
    )
    const fetch = Fetch.from({
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [{ ...noopMethod, createCredential }],
    })
    const body = new FormData()
    body.append('file', new Blob([new Uint8Array([0xff, 0xfe, 0x00, 0x80])]), 'file.bin')

    const response = await fetch('https://example.com/upload', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream' },
      body,
    })

    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledTimes(1)
    expect(mockFetch).toHaveBeenCalledTimes(2)
  })

  test('returns a 402 that answers an MCP request whose stream body cannot be read', async () => {
    const createCredential = vi.fn(async () => 'second-credential')
    const mockFetch = vi.fn(async () => make402({ id: 'fresh' }))
    const fetch = Fetch.from({
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [{ ...noopMethod, createCredential }],
    })
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0","id":1}'))
        controller.close()
      },
    })

    const response = await fetch('https://example.com/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream' },
      body,
      duplex: 'half',
    } as RequestInit)

    expect(response.status).toBe(402)
    expect(createCredential).not.toHaveBeenCalled()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })

  test('reads the MCP credential in a Request body when init sets body to null', async () => {
    const attached = {
      challenge: Challenge.from({
        id: 'request-body-push',
        intent: 'charge',
        method: 'tempo',
        realm: 'example.com',
        request: { amount: '100', currency: '0x0000000000000000000000000000000000000001' },
      }),
      payload: { hash: `0x${'66'.repeat(32)}`, type: 'hash' },
    }
    const createCredential = vi.fn(async () => 'second-credential')
    const mockFetch = vi.fn(async () => make402({ id: 'fresh' }))
    const fetch = Fetch.from({
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [{ ...noopMethod, createCredential }],
    })
    const request = new Request('https://example.com/mcp', {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'paid-tool', _meta: { [Mcp.credentialMetaKey]: attached } },
      }),
    })

    const error = await fetch(request, { body: null }).catch((e) => e)

    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(error).toMatchObject({
      challenge: { id: 'request-body-push' },
      transactionHash: `0x${'66'.repeat(32)}`,
    })
    expect(createCredential).not.toHaveBeenCalled()
  })

  test.each([
    {
      label: 'Request',
      send: (fetch: typeof globalThis.fetch, init: RequestInit) =>
        fetch(new Request('https://example.com/mcp', init)),
    },
    {
      label: 'init',
      send: (fetch: typeof globalThis.fetch, init: RequestInit) =>
        fetch('https://example.com/mcp', init),
    },
  ])('reads the MCP credential in a $label body that is not valid UTF-8', async ({ send }) => {
    const attached = {
      challenge: Challenge.from({
        id: 'invalid-utf8-push',
        intent: 'charge',
        method: 'tempo',
        realm: 'example.com',
        request: { amount: '100', currency: '0x0000000000000000000000000000000000000001' },
      }),
      payload: { hash: `0x${'77'.repeat(32)}`, type: 'hash' },
    }
    const createCredential = vi.fn(async () => 'second-credential')
    const mockFetch = vi.fn(async () => make402({ id: 'fresh' }))
    const fetch = Fetch.from({
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [{ ...noopMethod, createCredential }],
    })
    const [before, after] = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'paid-tool-INVALID', _meta: { [Mcp.credentialMetaKey]: attached } },
    }).split('INVALID')
    const encoder = new TextEncoder()
    const body = new Uint8Array([...encoder.encode(before), 0xff, ...encoder.encode(after)])

    const error = await send(fetch, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream' },
      body,
    }).catch((e) => e)

    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(error).toMatchObject({
      challenge: { id: 'invalid-utf8-push' },
      transactionHash: `0x${'77'.repeat(32)}`,
    })
    expect(createCredential).not.toHaveBeenCalled()
  })

  test('pays when an unrelated Authorization scheme gets a 402', async () => {
    const createCredential = vi.fn(async () => 'credential')
    let requests = 0
    const mockFetch: typeof globalThis.fetch = async () =>
      ++requests === 1 ? make402({ id: 'first' }) : new Response('OK')
    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [{ ...noopMethod, createCredential }],
    })

    const response = await fetch('https://example.com/api', {
      headers: { Authorization: 'Bearer token' },
    })

    expect(response.status).toBe(200)
    expect(createCredential).toHaveBeenCalledOnce()
  })

  test('invalidates a prepared credential across a generic challenge', async () => {
    const firstCredential = vi.fn(async () => 'first')
    const first = { ...noopMethod, name: 'first', createCredential: firstCredential }
    const second = { ...noopMethod, name: 'second', createCredential: async () => 'second' }
    MethodChallenge.register(first, () => undefined)
    const responses = [
      make402({ id: 'first', method: 'first' }),
      make402({ id: 'second', method: 'second' }),
      make402({ id: 'first', method: 'first' }),
      new Response('OK'),
    ]
    const mockFetch = vi.fn(async () => responses.shift()!)
    const fetch = Fetch.from({ fetch: mockFetch, methods: [first, second] })

    expect((await fetch('https://example.com/api')).status).toBe(200)
    expect(firstCredential).toHaveBeenCalledTimes(2)
  })

  test('invalidates a prepared credential after an explicit context', async () => {
    const createCredential = vi.fn(async () => 'credential')
    const method = { ...noopMethod, createCredential }
    MethodChallenge.register(method, () => undefined)
    let challenges = 0
    const mockFetch = vi.fn(async () => (++challenges <= 3 ? make402() : new Response('OK')))
    const fetch = Fetch.from({
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [method],
      onChallenge: async (_challenge, { createCredential: create }) =>
        challenges === 2 ? create({ override: true } as never) : undefined,
    })

    expect((await fetch('https://example.com/api')).status).toBe(200)
    expect(createCredential).toHaveBeenCalledTimes(3)
  })

  test('caps repeated 402 retries at three', async () => {
    let callCount = 0
    const createCredential = vi.fn(async () => 'credential')
    const mockFetch: typeof globalThis.fetch = async () => {
      callCount++
      return make402()
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [{ ...noopMethod, createCredential }],
    })

    const response = await fetch('https://example.com/api')
    expect(callCount).toBe(4)
    expect(createCredential).toHaveBeenCalledTimes(3)
    expect(response.status).toBe(402)
  })

  test('respects configured retry cap', async () => {
    let callCount = 0
    const createCredential = vi.fn(async () => 'credential')
    const mockFetch: typeof globalThis.fetch = async () => {
      callCount++
      return make402()
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      maxPaymentRetries: 1,
      methods: [{ ...noopMethod, createCredential }],
    })

    const response = await fetch('https://example.com/api')
    expect(callCount).toBe(2)
    expect(createCredential).toHaveBeenCalledOnce()
    expect(response.status).toBe(402)
  })

  test('returns a challenge-less 402 after a rejected payment', async () => {
    let callCount = 0
    const createCredential = vi.fn(async () => 'credential')
    const mockFetch: typeof globalThis.fetch = async () => {
      callCount++
      if (callCount === 1) return make402()
      return new Response(JSON.stringify({ title: 'Verification Failed' }), {
        status: 402,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [{ ...noopMethod, createCredential }],
    })

    const response = await fetch('https://example.com/api')
    expect(callCount).toBe(2)
    expect(createCredential).toHaveBeenCalledOnce()
    expect(response.status).toBe(402)
    await expect(response.json()).resolves.toEqual({ title: 'Verification Failed' })
  })

  test('returns a post-payment 402 with only unsupported challenges', async () => {
    let callCount = 0
    const createCredential = vi.fn(async () => 'credential')
    const mockFetch: typeof globalThis.fetch = async () => {
      callCount++
      if (callCount === 1) return make402()
      return make402({ method: 'stripe', intent: 'charge' })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [{ ...noopMethod, createCredential }],
    })

    const response = await fetch('https://example.com/api')
    expect(callCount).toBe(2)
    expect(createCredential).toHaveBeenCalledOnce()
    expect(response.status).toBe(402)
  })
})

describe('Fetch.from: acceptPaymentPolicy', () => {
  test('policy: "always" injects Accept-Payment on all requests', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
      acceptPaymentPolicy: 'always',
    })

    await fetch('https://cross-origin.com/api')
    expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBe('test/test')
  })

  test('policy: "never" skips Accept-Payment on all requests', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
      acceptPaymentPolicy: 'never',
    })

    await fetch('https://example.com/api')
    expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBeNull()
  })

  test('policy: "same-origin" injects when no globalThis.location (server-side)', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
      acceptPaymentPolicy: 'same-origin',
    })

    await fetch('https://example.com/api')
    expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBe('test/test')
  })

  test('policy: { origins } injects only for matching origins', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
      acceptPaymentPolicy: { origins: ['https://pay.example.com'] },
    })

    await fetch('https://pay.example.com/resource')
    expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBe('test/test')

    await fetch('https://other.example.com/resource')
    expect(new Headers(receivedInits[1]?.headers).get('Accept-Payment')).toBeNull()
  })

  test('policy: { origins } matches origin regardless of path', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
      acceptPaymentPolicy: { origins: ['https://pay.example.com/some/path'] },
    })

    await fetch('https://pay.example.com/different/path')
    expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBe('test/test')
  })

  test('policy: { origins } supports wildcard subdomains', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
      acceptPaymentPolicy: { origins: ['*.example.com'] },
    })

    await fetch('https://pay.example.com/resource')
    expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBe('test/test')

    await fetch('https://api.pay.example.com/resource')
    expect(new Headers(receivedInits[1]?.headers).get('Accept-Payment')).toBe('test/test')

    await fetch('https://example.com/resource')
    expect(new Headers(receivedInits[2]?.headers).get('Accept-Payment')).toBe('test/test')

    await fetch('https://notexample.com/resource')
    expect(new Headers(receivedInits[3]?.headers).get('Accept-Payment')).toBeNull()
  })

  test('policy: "never" still handles 402 responses', async () => {
    let callCount = 0
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      callCount++
      if (callCount === 1) {
        expect(new Headers(init?.headers).get('Accept-Payment')).toBeNull()
        return make402()
      }
      expect(new Headers(init?.headers).get('Authorization')).toBe('credential')
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
      acceptPaymentPolicy: 'never',
    })

    const response = await fetch('https://example.com/api')
    expect(response.status).toBe(200)
  })

  test('policy: explicit Accept-Payment header always takes precedence over "never"', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
      acceptPaymentPolicy: 'never',
    })

    await fetch('https://example.com/api', {
      headers: { 'Accept-Payment': 'custom/charge' },
    })
    expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBe('custom/charge')
  })

  test('defaults to "always" for Fetch.from', async () => {
    const receivedInits: (RequestInit | undefined)[] = []
    const mockFetch: typeof globalThis.fetch = async (_input, init) => {
      receivedInits.push(init)
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    await fetch('https://cross-origin.com/api')
    expect(new Headers(receivedInits[0]?.headers).get('Accept-Payment')).toBe('test/test')
  })
})

describe('Fetch.from: input passthrough', () => {
  test('passes URL input through on both initial and retry calls', async () => {
    let callCount = 0
    const receivedInputs: (RequestInfo | URL)[] = []
    const mockFetch: typeof globalThis.fetch = async (input, _init) => {
      receivedInputs.push(input)
      callCount++
      if (callCount === 1) return make402()
      return new Response('OK', { status: 200 })
    }

    const fetch = Fetch.from({
      fetch: mockFetch,
      methods: [noopMethod],
    })

    const url = new URL('https://example.com/resource')
    await fetch(url)

    expect(receivedInputs[0]).toBe(url)
    expect(receivedInputs[1]).toBe(url)
  })

  test('returns the 402 answering the last paid retry without reading its body', async () => {
    let callCount = 0
    const fetch = Fetch.from({
      fetch: async () => {
        callCount++
        if (callCount === 1) return make402()
        // The answer to the last paid retry streams a problem body that never ends.
        const headers = new Headers(make402().headers)
        headers.set('Content-Type', 'application/problem+json')
        return new Response(new ReadableStream({ pull() {} }), { headers, status: 402 })
      },
      maxPaymentRetries: 1,
      methods: [noopMethod],
    })

    expect((await fetch('https://example.com/resource')).status).toBe(402)
    expect(callCount).toBe(2)
  })

  test('a createCredential helper kept from an earlier round leaves the live attempt to settle', async () => {
    const settlements: MethodResponse.AttemptOutcome['status'][] = []
    let callCount = 0
    let kept: (() => Promise<string>) | undefined
    let stale: unknown
    const fetch = Fetch.from({
      fetch: async () => {
        callCount++
        if (callCount === 1) return make402({ id: 'first' })
        if (callCount === 2) return make402({ id: 'second' })
        return new Response('OK', { status: 200 })
      },
      methods: [trackedMethod(settlements)],
      onChallenge: async (_challenge, { createCredential }) => {
        // The first round keeps its helper and pays with a Credential of its own.
        if (!kept) {
          kept = createCredential
          return 'supplied'
        }
        const credential = await createCredential()
        stale = await kept().catch((error) => error)
        return credential
      },
    })

    expect((await fetch('https://example.com/resource')).status).toBe(200)
    expect(stale).toBeInstanceOf(PaymentLifecycle.TransitionError)
    expect(settlements).toEqual(['accepted'])
  })

  test('a createCredential helper kept by an onChallenge that throws creates nothing', async () => {
    const settlements: MethodResponse.AttemptOutcome['status'][] = []
    let kept: (() => Promise<string>) | undefined
    const method = trackedMethod(settlements)
    const create = vi.spyOn(method, 'createCredential')
    const fetch = Fetch.from({
      fetch: async () => make402(),
      methods: [method],
      onChallenge: async (_challenge, { createCredential }) => {
        kept = createCredential
        throw new Error('approval timed out')
      },
    })

    await expect(fetch('https://example.com/resource')).rejects.toThrow('approval timed out')
    await expect(kept!()).rejects.toBeInstanceOf(PaymentLifecycle.TransitionError)
    expect(create).not.toHaveBeenCalled()
    expect(settlements).toEqual([])
  })

  test('binds the Credential and the paid retry to the URL read before paying', async () => {
    let callCount = 0
    const receivedUrls: string[] = []
    const resources: (string | undefined)[] = []
    const url = new URL('https://example.com/resource')
    const fetch = Fetch.from({
      fetch: async (input) => {
        receivedUrls.push(String(input))
        callCount++
        if (callCount === 1) return make402()
        return new Response('OK', { status: 200 })
      },
      methods: [
        {
          ...noopMethod,
          async createCredential(parameters: object) {
            resources.push(MethodResponse.getResource(parameters))
            // The caller changes its URL object before the paid retry goes out.
            url.pathname = '/other'
            return 'credential'
          },
        },
      ],
    })

    await fetch(url)

    expect(resources).toEqual(['https://example.com/resource'])
    expect(receivedUrls).toEqual(['https://example.com/resource', 'https://example.com/resource'])
  })
})

describe('Fetch.polyfill', () => {
  test('default', async () => {
    Fetch.polyfill({
      methods: [
        tempo.charge({
          account: accounts[1],
          getClient: () => client,
        }),
      ],
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await Mppx_server.toNodeListener(
        server.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('OK')
    })

    const response = await fetch(httpServer.url)
    expect(response.status).toBe(200)

    const receipt = Receipt.fromResponse(response)
    expect({
      ...receipt,
      reference: '[reference]',
      timestamp: '[timestamp]',
    }).toMatchInlineSnapshot(`
      {
        "fundingCurrency": "0x20c0000000000000000000000000000000000001",
        "method": "tempo",
        "reference": "[reference]",
        "status": "success",
        "timestamp": "[timestamp]",
      }
    `)

    httpServer.close()
    Fetch.restore()
  })
})

describe('Fetch.polyfill / restore', () => {
  test('restore is a no-op when polyfill was never called', () => {
    const before = globalThis.fetch
    Fetch.restore()
    expect(globalThis.fetch).toBe(before)
  })

  test('restore reverts to original fetch', () => {
    const originalFetch = globalThis.fetch

    Fetch.polyfill({ methods: [noopMethod] })
    expect(globalThis.fetch).not.toBe(originalFetch)

    Fetch.restore()
    expect(globalThis.fetch).toBe(originalFetch)
  })

  test('stacked polyfill calls preserve the true original fetch', () => {
    const originalFetch = globalThis.fetch

    Fetch.polyfill({ methods: [noopMethod] })
    const firstPolyfill = globalThis.fetch

    Fetch.polyfill({ methods: [noopMethod] })
    expect(globalThis.fetch).not.toBe(firstPolyfill)

    Fetch.restore()
    expect(globalThis.fetch).toBe(originalFetch)
  })

  test('double restore does not clobber fetch', () => {
    const originalFetch = globalThis.fetch

    Fetch.polyfill({ methods: [noopMethod] })
    Fetch.restore()
    expect(globalThis.fetch).toBe(originalFetch)

    Fetch.restore()
    expect(globalThis.fetch).toBe(originalFetch)
  })

  test('restore is a no-op when fetch was replaced externally after polyfill', () => {
    const originalFetch = globalThis.fetch
    const externalFetch = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('external', { status: 200 }),
    ) as unknown as typeof globalThis.fetch

    Fetch.polyfill({ methods: [noopMethod] })
    globalThis.fetch = externalFetch

    Fetch.restore()
    expect(globalThis.fetch).toBe(externalFetch)

    globalThis.fetch = originalFetch
  })
})

describe('retryKey', () => {
  const challenge = {
    id: 'abc',
    realm: 'shop\u2014example',
    method: 'tempo',
    intent: 'charge',
    request: { amount: '1', currency: 'usd' },
    description: 'Coffee \u2014 large',
  } satisfies Challenge.Challenge

  test('behavior: keys a realm a header cannot carry', () => {
    expect(() => Fetch.retryKey(challenge)).not.toThrow()
  })

  test('behavior: ignores description and field order', () => {
    const { request, id, ...rest } = challenge
    expect(Fetch.retryKey({ ...rest, description: 'Coffee u2014 large', request, id })).toBe(
      Fetch.retryKey(challenge),
    )
  })
})
