import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { WebSocketClientTransport } from '@modelcontextprotocol/sdk/client/websocket.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { Challenge, Credential, Mcp as core_Mcp, Method, z } from 'mppx'
import { Mppx } from 'mppx/client'
import { afterEach, describe, expect, test, vi } from 'vp/test'

import * as McpClient from '../mcp/client/McpClient.js'
import { sessionManager } from '../tempo/session/client/SessionManager.js'
import * as Fetch from './internal/Fetch.js'

const mock = Method.from({
  name: 'mock',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string() }),
  },
})

const challenge = Challenge.from({
  id: 'challenge-id',
  intent: 'charge',
  method: 'mock',
  realm: 'example.test',
  request: { amount: '1', currency: 'USD' },
})

const challengeHeaders = { 'WWW-Authenticate': Challenge.serialize(challenge) }

afterEach(() => {
  vi.unstubAllEnvs()
})

function setup() {
  const createCredential = vi.fn(async () =>
    Credential.serialize({ challenge, payload: { token: 'paid' } }),
  )
  const sent: string[] = []
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(input instanceof Request ? input.url : String(input))
    if (new Headers(init?.headers).has('Authorization')) return new Response('paid')
    return new Response(null, { status: 402, headers: challengeHeaders })
  }) as unknown as typeof globalThis.fetch
  const methods = [Method.toClient(mock, { createCredential })] as const
  const mcp = (transport: unknown) =>
    McpClient.wrap(
      {
        transport,
        callTool: async (params: { _meta?: Record<string, unknown> }) => {
          if (!params._meta?.[core_Mcp.credentialMetaKey])
            throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
              challenges: [challenge],
              httpStatus: 402,
            })
          return { content: [] }
        },
      } as unknown as Pick<Client, 'callTool'>,
      { methods, requireHttps: true },
    )
  return { createCredential, fetch, methods, mcp, sent }
}

function challengeResponse(url: string) {
  const response = new Response(null, { status: 402, headers: challengeHeaders })
  Object.defineProperty(response, 'url', { value: url })
  return response
}

type Setup = ReturnType<typeof setup>

/** Every client path that attaches a Credential, called with an `http:`-style URL. */
const paths: readonly [string, (s: Setup, url: string) => Promise<unknown>, boolean][] = [
  ['Fetch.from', (s, url) => Fetch.from({ ...s, requireHttps: true })(url), true],
  [
    'Fetch.from rewrapping an HTTPS-only fetch',
    (s, url) =>
      Fetch.from({
        fetch: Fetch.from({ ...s, requireHttps: true }),
        methods: s.methods,
        requireHttps: false,
      })(url),
    true,
  ],
  [
    'Mppx.create with an HTTPS-only fetch',
    (s, url) =>
      Mppx.create({
        fetch: Fetch.from({ ...s, requireHttps: true }),
        methods: s.methods,
        polyfill: false,
      }).fetch(url),
    true,
  ],
  [
    'SessionManager with an HTTPS-only fetch',
    (s, url) =>
      sessionManager({
        account: '0x0000000000000000000000000000000000000001',
        fetch: Fetch.from({ ...s, requireHttps: true }),
      }).fetch(url),
    false,
  ],
  [
    'Mppx.fetch',
    (s, url) => Mppx.create({ ...s, polyfill: false, requireHttps: true }).fetch(url),
    true,
  ],
  [
    'Mppx.prepareRequest',
    (s, url) => Mppx.create({ ...s, polyfill: false, requireHttps: true }).prepareRequest(url),
    true,
  ],
  [
    'Mppx.createCredential',
    (s, url) =>
      Mppx.create({ ...s, polyfill: false, requireHttps: true }).createCredential(
        challengeResponse(url),
      ),
    true,
  ],
  [
    'McpClient.wrap (HTTP transport)',
    (s, url) => s.mcp(new StreamableHTTPClientTransport(new URL(url))).callTool({ name: 'paid' }),
    true,
  ],
  [
    'McpClient.wrap (SSE transport)',
    (s, url) => s.mcp(new SSEClientTransport(new URL(url))).callTool({ name: 'paid' }),
    true,
  ],
  [
    'McpClient.wrap (WebSocket transport)',
    (s, url) =>
      s
        .mcp(new WebSocketClientTransport(new URL(url.replace(/^http/, 'ws'))))
        .callTool({ name: 'paid' }),
    true,
  ],
  [
    'SessionManager.fetch (with bootstrap)',
    (s, url) =>
      sessionManager({
        account: '0x0000000000000000000000000000000000000001',
        bootstrap: true,
        fetch: s.fetch,
        requireHttps: true,
      }).fetch(url),
    false,
  ],
  [
    'SessionManager.ws',
    (s, url) =>
      sessionManager({
        account: '0x0000000000000000000000000000000000000001',
        bootstrap: true,
        fetch: s.fetch,
        requireHttps: true,
        webSocket: vi.fn() as never,
      }).ws(url.replace(/^http/, 'ws')),
    false,
  ],
]

describe('requireHttps', () => {
  test.each(paths)('%s: refuses plain HTTP before creating a Credential', async (_, pay) => {
    const s = setup()
    await expect(pay(s, 'http://example.test/paid')).rejects.toThrow(
      /^Refusing to send a payment (credential|request) to (http|ws):\/\/example\.test: HTTPS is required\.$/,
    )
    expect(s.createCredential).not.toHaveBeenCalled()
  })

  test.each(paths.filter(([, , pays]) => pays))(
    '%s: pays HTTPS and loopback URLs',
    async (_, pay) => {
      for (const url of [
        'https://example.test/paid',
        'http://localhost:3000/paid',
        'http://127.0.0.1:3000/paid',
        'http://[::1]:3000/paid',
      ]) {
        await expect(pay(setup(), url)).resolves.toBeDefined()
      }
    },
  )

  test('is off by default, on with MPP_REQUIRE_HTTPS=1, and requireHttps: false overrides it', async () => {
    const s = setup()
    expect((await Fetch.from(s)('http://example.test/paid')).status).toBe(200)
    vi.stubEnv('MPP_REQUIRE_HTTPS', '1')
    await expect(Fetch.from(s)('http://example.test/paid')).rejects.toThrow('HTTPS is required')
    await expect(
      Mppx.create({ ...s, polyfill: false }).fetch('http://example.test/paid'),
    ).rejects.toThrow('HTTPS is required')
    expect(
      (await Fetch.from({ ...s, requireHttps: false })('http://example.test/paid')).status,
    ).toBe(200)
  })

  test.each([
    [
      'Streamable HTTP following redirects off the origin',
      new StreamableHTTPClientTransport(new URL('https://example.test/mcp'), {
        redirectPolicy: 'follow',
      }),
      "needs the MCP SDK's redirectPolicy 'same-origin'",
    ],
    [
      'SSE following redirects off the origin',
      new SSEClientTransport(new URL('https://example.test/mcp'), { redirectPolicy: 'follow' }),
      "needs the MCP SDK's redirectPolicy 'same-origin'",
    ],
    [
      'an HTTP transport without a redirect policy',
      { _url: new URL('https://example.test/mcp') },
      "needs the MCP SDK's redirectPolicy 'same-origin'",
    ],
    [
      'an unrecognized transport',
      { endpoint: 'http://example.test/mcp', send: () => {} },
      "this transport's endpoint can't be checked",
    ],
    [
      'a transport with a URL of another scheme',
      { _url: new URL('custom://example.test/mcp') },
      "this transport's endpoint can't be checked",
    ],
  ])(
    'McpClient.wrap refuses %s, whose Challenges may arrive from anywhere',
    async (_, transport, message) => {
      const s = setup()
      await expect(s.mcp(transport).callTool({ name: 'paid' })).rejects.toThrow(message)
      expect(s.createCredential).not.toHaveBeenCalled()
    },
  )

  test('McpClient.wrap pays over local stdio and in-memory transports', async () => {
    for (const transport of [
      new StdioClientTransport({ command: 'mcp-server' }),
      InMemoryTransport.createLinkedPair()[0],
    ])
      await expect(setup().mcp(transport).callTool({ name: 'paid' })).resolves.toBeDefined()
  })

  test('McpClient.wrap refuses a client without a transport', async () => {
    const s = setup()
    await expect(s.mcp(undefined).callTool({ name: 'paid' })).rejects.toThrow(
      'requireHttps needs a client with a transport',
    )
    expect(s.createCredential).not.toHaveBeenCalled()
  })

  test('Mppx.create and sessionManager keep HTTPS-only mode from a polyfilled global fetch', async () => {
    const s = setup()
    const original = globalThis.fetch
    globalThis.fetch = Fetch.from({ ...s, requireHttps: true })
    try {
      const mppx = Mppx.create({ methods: s.methods, polyfill: false })
      await expect(
        mppx.createCredential(challengeResponse('http://example.test/paid')),
      ).rejects.toThrow('HTTPS is required')
      await expect(
        sessionManager({ account: '0x0000000000000000000000000000000000000001' }).fetch(
          'http://example.test/paid',
        ),
      ).rejects.toThrow('HTTPS is required')
    } finally {
      globalThis.fetch = original
    }
    expect(s.createCredential).not.toHaveBeenCalled()
  })

  test('refuses a relative URL outside a browser', async () => {
    const s = setup()
    await expect(Fetch.from({ ...s, requireHttps: true })('/paid')).rejects.toThrow(
      'Refusing to send a payment credential to "/paid": HTTPS is required.',
    )
    expect(s.createCredential).not.toHaveBeenCalled()
  })

  test('prepareRequest sends nothing to a plain HTTP URL, paid or not', async () => {
    const s = setup()
    const fetch = vi.fn(async () => new Response('free')) as unknown as typeof globalThis.fetch
    const mppx = Mppx.create({ fetch, methods: s.methods, polyfill: false, requireHttps: true })
    await expect(
      mppx.prepareRequest('http://example.test/start', {
        body: '{"secret":true}',
        headers: { Authorization: 'Bearer token' },
        method: 'POST',
      }),
    ).rejects.toThrow(
      'Refusing to send a payment request to http://example.test: HTTPS is required.',
    )
    expect(fetch).not.toHaveBeenCalled()
    expect(s.createCredential).not.toHaveBeenCalled()
  })

  test('prepareRequest refuses a redirect to plain HTTP before following it', async () => {
    const s = setup()
    const fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (new URL(new Request(input).url).pathname === '/start')
        return new Response(null, { status: 302, headers: { Location: 'http://payee.test/paid' } })
      return new Response(null, { status: 402, headers: challengeHeaders })
    }) as unknown as typeof globalThis.fetch
    const mppx = Mppx.create({ fetch, methods: s.methods, polyfill: false, requireHttps: true })
    await expect(mppx.prepareRequest('http://localhost:3000/start')).rejects.toThrow(
      'Refusing to send a payment request to http://payee.test: HTTPS is required.',
    )
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(s.createCredential).not.toHaveBeenCalled()
  })

  test('prepareRequest still sends plain HTTP without requireHttps', async () => {
    const s = setup()
    const fetch = vi.fn(async () => new Response('free')) as unknown as typeof globalThis.fetch
    const mppx = Mppx.create({ fetch, methods: s.methods, polyfill: false, requireHttps: false })
    const prepared = await mppx.prepareRequest('http://example.test/start')
    expect(prepared.payment).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
