import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterEach, expect, test, vi } from 'vp/test'

import * as Challenge from '../../Challenge.js'
import * as Mppx from '../../client/Mppx.js'
import type * as Spend from '../../client/Spend.js'
import * as Credential from '../../Credential.js'
import * as Mcp from '../../Mcp.js'
import * as Method from '../../Method.js'
import * as z from '../../zod.js'
import * as McpClient from './McpClient.js'

const definition = Method.from({
  name: 'test',
  intent: 'charge',
  schema: {
    request: z.object({ amount: z.string() }),
    credential: { payload: z.object({ payer: z.string() }) },
  },
})
afterEach(() => {
  Mppx.restore()
  vi.unstubAllGlobals()
})

test.each([false, true])(
  'ambient SDK transport honors adapter approval %s and payer context',
  async (approved) => {
    const challenge = Challenge.from({
      id: 'test',
      realm: 'api.example',
      method: 'test',
      intent: 'charge',
      request: { amount: '1' },
    })
    const createCredential = vi.fn(async ({ challenge, context }) =>
      Credential.serialize({ challenge, payload: { payer: context?.payer ?? 'global' } }),
    )
    const method = Method.toClient(definition, {
      context: z.object({ payer: z.optional(z.string()) }),
      createCredential,
    })
    const paid: unknown[] = []
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init) => {
        if (!init?.body) return new Response(null, { status: 405 })
        const request = JSON.parse(String(init.body))
        if (request.id === undefined) return new Response(null, { status: 202 })
        const respond = (message: object) =>
          Response.json({ jsonrpc: '2.0', id: request.id, ...message })
        if (request.method === 'initialize')
          return respond({
            result: {
              protocolVersion: '2025-03-26',
              capabilities: { tools: {} },
              serverInfo: { name: 'test', version: '1' },
            },
          })
        const credential = request.params?._meta?.[Mcp.credentialMetaKey]
        if (credential) {
          paid.push(credential.payload)
          return respond({ result: { content: [{ type: 'text', text: 'ok' }] } })
        }
        return respond({
          error: {
            code: Mcp.paymentRequiredCode,
            message: 'Payment Required',
            data: { httpStatus: 402, challenges: [challenge] },
          },
        })
      }),
    )
    Mppx.create({ methods: [method] })
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL('https://api.example/mcp')) as Parameters<
        Client['connect']
      >[0],
    )
    try {
      const wrapped = McpClient.wrap(client, { methods: [method] })
      const approval = vi.fn(async () => (approved ? undefined : false))
      const result = wrapped.callTool({ name: 'paid' }, undefined, {
        context: { payer: 'selected' },
        onChallenge: approval,
      })
      if (approved) {
        await result
        expect(paid).toEqual([{ payer: 'selected' }])
        expect(createCredential).toHaveBeenCalledOnce()
      } else {
        await expect(result).rejects.toThrow('Payment declined')
        expect(createCredential).not.toHaveBeenCalled()
        expect(paid).toEqual([])
      }
      expect(approval).toHaveBeenCalledOnce()
      expect(approval).toHaveBeenCalledWith(
        expect.objectContaining({ id: challenge.id }),
        expect.objectContaining({ tool: 'paid' }),
      )
    } finally {
      await client.close()
    }
  },
)

test('onChallenge and authorize get the tool being paid', async () => {
  const charge = Method.from({
    name: 'test',
    intent: 'charge',
    schema: {
      request: z.object({ amount: z.string(), currency: z.string() }),
      credential: { payload: z.object({ payer: z.string() }) },
    },
  })
  const challenge = Challenge.from({
    id: 'test',
    realm: 'api.example',
    method: 'test',
    intent: 'charge',
    request: { amount: '5', currency: 'USD' },
  })
  const client = {
    callTool: vi.fn(async (params: { _meta?: Record<string, unknown> }) => {
      if (params._meta?.[Mcp.credentialMetaKey]) return { content: [] }
      throw Object.assign(new Error('Payment Required'), {
        code: Mcp.paymentRequiredCode,
        data: { httpStatus: 402, challenges: [challenge] },
      })
    }),
  }
  const authorize = vi.fn((_plan: Spend.Plan, _context: Spend.Context) => {})
  const onChallenge = vi.fn(async () => undefined)
  const { signal } = new AbortController()
  const wrapped = McpClient.wrap(client as never as Pick<Client, 'callTool'>, {
    authorize,
    methods: [
      Method.toClient(charge, {
        createCredential: async ({ challenge }) =>
          Credential.serialize({ challenge, payload: { payer: 'me' } }),
      }),
    ],
    onChallenge,
  })

  await wrapped.callTool({ name: 'search' }, undefined, { signal })

  expect(onChallenge).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'test' }),
    expect.objectContaining({
      requirement: expect.objectContaining({ amount: 5n, asset: 'USD' }),
      signal,
      tool: 'search',
    }),
  )
  expect(authorize.mock.calls[0]![1]).toMatchObject({ signal, tool: 'search' })
  expect(authorize.mock.calls[0]![1]).not.toHaveProperty('request')
})
