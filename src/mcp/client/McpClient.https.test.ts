import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { Challenge, Credential, Mcp as core_Mcp, Method, z } from 'mppx'
import { afterEach, describe, expect, test, vi } from 'vp/test'

import * as McpClient from './McpClient.js'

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

afterEach(() => {
  vi.unstubAllEnvs()
})

function setup(transport: unknown, config: { requireHttps?: boolean } = {}) {
  const callTool = vi.fn(async (params: { _meta?: Record<string, unknown> }) => {
    if (!params._meta?.[core_Mcp.credentialMetaKey])
      throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
        challenges: [challenge],
        httpStatus: 402,
      })
    return { content: [{ type: 'text', text: 'ok' }] }
  })
  const createCredential = vi.fn(async () =>
    Credential.serialize({ challenge, payload: { token: 'paid' } }),
  )
  const mcp = McpClient.wrap({ callTool, transport } as unknown as Pick<Client, 'callTool'>, {
    ...config,
    methods: [Method.toClient(mock, { createCredential })],
  })
  return { callTool, createCredential, mcp }
}

describe('McpClient.wrap requireHttps', () => {
  test.each([
    ['Streamable HTTP', (url: string) => new StreamableHTTPClientTransport(new URL(url))],
    ['SSE', (url: string) => new SSEClientTransport(new URL(url))],
  ])(
    'refuses to pay over a plain HTTP %s transport, before creating a Credential',
    async (_, transport) => {
      const { callTool, createCredential, mcp } = setup(transport('http://mcp.example.test/mcp'), {
        requireHttps: true,
      })
      await expect(mcp.callTool({ name: 'paid_tool' })).rejects.toThrow(
        'Refusing to send payment credential over plain HTTP to http://mcp.example.test: HTTPS is required.',
      )
      expect(createCredential).not.toHaveBeenCalled()
      expect(callTool).toHaveBeenCalledOnce()
    },
  )

  test.each([
    'https://mcp.example.test/mcp',
    'http://localhost:3000/mcp',
    'http://127.0.0.1:3000/mcp',
  ])('pays over %s', async (url) => {
    const { createCredential, mcp } = setup(new StreamableHTTPClientTransport(new URL(url)), {
      requireHttps: true,
    })
    const result = await mcp.callTool({ name: 'paid_tool' })
    expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
    expect(createCredential).toHaveBeenCalledOnce()
  })

  test('pays over a transport without a URL', async () => {
    const { createCredential, mcp } = setup({}, { requireHttps: true })
    await mcp.callTool({ name: 'paid_tool' })
    expect(createCredential).toHaveBeenCalledOnce()
  })

  test('MPP_REQUIRE_HTTPS=1 turns it on, and requireHttps: false overrides it', async () => {
    vi.stubEnv('MPP_REQUIRE_HTTPS', '1')
    const transport = () =>
      new StreamableHTTPClientTransport(new URL('http://mcp.example.test/mcp'))
    await expect(setup(transport()).mcp.callTool({ name: 'paid_tool' })).rejects.toThrow(
      'HTTPS is required',
    )
    const { createCredential, mcp } = setup(transport(), { requireHttps: false })
    await mcp.callTool({ name: 'paid_tool' })
    expect(createCredential).toHaveBeenCalledOnce()
  })
})
