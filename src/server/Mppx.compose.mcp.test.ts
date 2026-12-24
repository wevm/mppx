import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { Credential, Errors, Mcp, Method, z } from 'mppx'
import { Mppx, Transport } from 'mppx/server'
import { describe, expect, test } from 'vp/test'

const realm = 'example.test'
const secretKey = 'test-secret-key-test-secret-key-32'

function fixture() {
  const payments: string[] = []
  const method = Method.toServer(
    Method.from({
      name: 'test',
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      },
    }),
    {
      async broadcast({ credential }) {
        payments.push(credential.challenge.request.currency)
        if (credential.payload.token !== 'valid')
          throw new Errors.VerificationFailedError({ reason: 'Payment was declined' })
        return {
          method: 'test',
          reference: credential.challenge.request.currency,
          status: 'success' as const,
          timestamp: new Date().toISOString(),
        }
      },
    },
  )
  return { method, payments }
}

describe('MCP composition', () => {
  test('preserves defaults for distinct methods sharing a wire key', async () => {
    const { method } = fixture()
    const first = { ...method, defaults: { currency: 'A' } } as const
    const second = { ...method, defaults: { currency: 'B' } } as const
    const server = Mppx.create({
      methods: [first, second],
      realm,
      secretKey,
      transport: Transport.mcpSdk(),
    })
    const offered = await server.compose([first, { amount: '1' }], [second, { amount: '1' }])({})
    expect(offered.status).toBe(402)
    if (offered.status !== 402) throw new Error()
    const data = offered.challenge.data as NonNullable<Mcp.ErrorObject['data']>
    expect(data.challenges.map((challenge) => challenge.request.currency)).toEqual(['A', 'B'])
  })

  test('SDK gathers all offers and settles only the chosen currency', async () => {
    const { method, payments } = fixture()
    const server = Mppx.create({
      methods: [method],
      realm,
      secretKey,
      transport: Transport.mcpSdk(),
    })
    const route = server.compose(
      [method, { amount: '1', currency: 'A' }],
      ['test/charge', { amount: '1', currency: 'B' }],
    )
    const offered = await route({ _meta: { trace: 'kept' } })
    expect(offered.status).toBe(402)
    if (offered.status !== 402) throw new Error()
    expect(offered.challenge).toBeInstanceOf(McpError)
    expect(offered.challenge.code).toBe(Mcp.paymentRequiredCode)
    const data = offered.challenge.data as NonNullable<Mcp.ErrorObject['data']>
    expect(data.challenges.map((challenge) => challenge.request.currency)).toEqual(['A', 'B'])
    expect(payments).toEqual([])

    const credential = Credential.from({
      challenge: data.challenges[1]!,
      payload: { token: 'valid' },
    })
    const paid = await route({ _meta: { [Mcp.credentialMetaKey]: credential } })
    expect(paid.status).toBe(200)
    expect(payments).toEqual(['B'])
    if (paid.status !== 200) throw new Error()
    const result = paid.withReceipt({
      content: [{ type: 'text', text: 'paid' }],
      _meta: { trace: 'kept' },
    })
    expect(result.content).toEqual([{ type: 'text', text: 'paid' }])
    expect(result._meta).toMatchObject({
      trace: 'kept',
      [Mcp.receiptMetaKey]: { challengeId: credential.challenge.id, reference: 'B' },
    })
  })

  test('SDK distinguishes offers with the same currency by amount and scope', async () => {
    const { method, payments } = fixture()
    const server = Mppx.create({
      methods: [method],
      realm,
      secretKey,
      transport: Transport.mcpSdk(),
    })
    const route = server.compose(
      [method, { amount: '1', currency: 'A', scope: 'first' }],
      [method, { amount: '2', currency: 'A', scope: 'second' }],
    )
    const offered = await route({})
    if (offered.status !== 402) throw new Error()
    const data = offered.challenge.data as NonNullable<Mcp.ErrorObject['data']>
    const paid = await route({
      _meta: {
        [Mcp.credentialMetaKey]: Credential.from({
          challenge: data.challenges[1]!,
          payload: { token: 'valid' },
        }),
      },
    })
    expect(paid.status).toBe(200)
    expect(payments).toEqual(['A'])
  })

  test('SDK settles a twin offer that sets a binding field an earlier offer leaves unset', async () => {
    const payments: (string | undefined)[] = []
    const method = Method.toServer(
      Method.from({
        name: 'test',
        intent: 'charge',
        schema: {
          credential: { payload: z.object({ token: z.string() }) },
          request: z.object({
            amount: z.string(),
            currency: z.string(),
            tag: z.optional(z.string()),
          }),
        },
      }),
      {
        stableBinding: ({ amount, currency, tag }) => ({ amount, currency, tag }),
        async broadcast({ credential }) {
          payments.push(credential.challenge.request.tag)
          return {
            method: 'test',
            reference: 'ref',
            status: 'success' as const,
            timestamp: new Date().toISOString(),
          }
        },
      },
    )
    const server = Mppx.create({
      methods: [method],
      realm,
      secretKey,
      transport: Transport.mcpSdk(),
    })
    const route = server.compose(
      [method, { amount: '1', currency: 'A' }],
      [method, { amount: '1', currency: 'A', tag: 'pro' }],
    )
    const offered = await route({})
    if (offered.status !== 402) throw new Error()
    const data = offered.challenge.data as NonNullable<Mcp.ErrorObject['data']>
    for (const challenge of data.challenges) {
      const paid = await route({
        _meta: {
          [Mcp.credentialMetaKey]: Credential.from({ challenge, payload: { token: 'valid' } }),
        },
      })
      expect(paid.status).toBe(200)
    }
    expect(payments).toEqual([undefined, 'pro'])
  })

  test('SDK ranks a grouped handler only by leaves with the Credential method and intent', async () => {
    const payments: string[] = []
    const request = z.object({
      amount: z.string(),
      currency: z.string(),
      tag: z.optional(z.string()),
    })
    const define = (name: string, schema: typeof request, hook?: boolean) =>
      Method.toServer(
        Method.from({
          name,
          intent: 'charge',
          schema: { credential: { payload: z.object({ token: z.string() }) }, request: schema },
        }),
        {
          // Issues Challenges with a tag its configured offer leaves unset.
          ...(hook && { request: ({ request }) => ({ ...request, tag: 'pro' }) }),
          stableBinding: ({ amount, currency, tag }) => ({ amount, currency, tag }),
          async broadcast() {
            payments.push(name)
            return {
              method: name,
              reference: 'ref',
              status: 'success' as const,
              timestamp: new Date().toISOString(),
            }
          },
        },
      )
    const test = define('test', request, true)
    const other = define(
      'other',
      z.object({
        amount: z.string(),
        currency: z.pipe(
          z.string(),
          z.transform((currency) => currency.toUpperCase()),
        ),
        tag: z.optional(z.string()),
      }) as never,
    )
    const server = Mppx.create({
      methods: [test, other],
      realm,
      secretKey,
      transport: Transport.mcpSdk(),
    })
    // The grouped charge handler's other leaf matches the test Challenge's whole binding, while
    // its test leaf does not match it at all.
    const route = server.compose([test, { amount: '1', currency: 'A' }], [
      'charge',
      { amount: '1', currency: 'a', tag: 'pro' },
    ] as never)
    const offered = await route({})
    if (offered.status !== 402) throw new Error()
    const data = offered.challenge.data as NonNullable<Mcp.ErrorObject['data']>
    const challenge = data.challenges.find(
      (challenge) => challenge.method === 'test' && challenge.request.currency === 'A',
    )!
    expect(challenge.request.tag).toBe('pro')
    const paid = await route({
      _meta: {
        [Mcp.credentialMetaKey]: Credential.from({ challenge, payload: { token: 'valid' } }),
      },
    })
    expect(paid.status).toBe(200)
    expect(payments).toEqual(['test'])
  })

  test('failed verification keeps its code and does not try another offer', async () => {
    const { method, payments } = fixture()
    const server = Mppx.create({
      methods: [method],
      realm,
      secretKey,
      transport: Transport.mcpSdk(),
    })
    const route = server.compose(
      [method, { amount: '1', currency: 'A' }],
      [method, { amount: '1', currency: 'B' }],
    )
    const offered = await route({})
    if (offered.status !== 402) throw new Error()
    const data = offered.challenge.data as NonNullable<Mcp.ErrorObject['data']>
    const result = await route({
      _meta: {
        [Mcp.credentialMetaKey]: Credential.from({
          challenge: data.challenges[1]!,
          payload: { token: 'declined' },
        }),
      },
    })
    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    expect(result.challenge.code).toBe(Mcp.paymentVerificationFailedCode)
    expect(result.challenge.data).toMatchObject({
      challenges: [{ request: { currency: 'B' } }],
      problem: { status: 402 },
    })
    expect(payments).toEqual(['B'])
  })

  test('malformed credentials keep the MCP invalid-params code', async () => {
    const { method, payments } = fixture()
    const server = Mppx.create({
      methods: [method],
      realm,
      secretKey,
      transport: Transport.mcpSdk(),
    })
    const result = await server.compose([method, { amount: '1', currency: 'A' }])({
      _meta: { [Mcp.credentialMetaKey]: 'invalid' as never },
    })
    if (result.status !== 402) throw new Error()
    expect(result.challenge.code).toBe(Mcp.invalidParamsCode)
    expect(payments).toEqual([])
  })

  test('JSON-RPC preserves the request ID and receipt metadata', async () => {
    const { method, payments } = fixture()
    const server = Mppx.create({ methods: [method], realm, secretKey, transport: Transport.mcp() })
    const route = server.compose(
      [method, { amount: '1', currency: 'A' }],
      [method, { amount: '1', currency: 'B' }],
    )
    const offered = await route({ id: 42, method: 'tools/call' })
    if (offered.status !== 402 || !offered.challenge.error?.data) throw new Error()
    expect(offered.challenge.id).toBe(42)
    expect(offered.challenge.error.data.challenges).toHaveLength(2)
    const credential = Credential.from({
      challenge: offered.challenge.error.data.challenges[1]!,
      payload: { token: 'valid' },
    })
    const result = await route({
      id: 43,
      method: 'tools/call',
      params: { _meta: { [Mcp.credentialMetaKey]: credential } },
    })
    if (result.status !== 200) throw new Error()
    const response = result.withReceipt({
      jsonrpc: '2.0',
      id: 43,
      result: { content: [], _meta: { trace: 'kept' } },
    })
    expect(response.id).toBe(43)
    expect(response.result?._meta).toMatchObject({
      trace: 'kept',
      [Mcp.receiptMetaKey]: { reference: 'B' },
    })
    expect(payments).toEqual(['B'])
  })

  test('JSON-RPC accepts a Credential in root-level _meta', async () => {
    const { method, payments } = fixture()
    const server = Mppx.create({ methods: [method], realm, secretKey, transport: Transport.mcp() })
    const route = server.compose([method, { amount: '1', currency: 'A' }])
    const offered = await route({ id: 1, method: 'eth_getBlockByNumber' })
    if (offered.status !== 402 || !offered.challenge.error?.data) throw new Error()
    const credential = Credential.from({
      challenge: offered.challenge.error.data.challenges[0]!,
      payload: { token: 'valid' },
    })
    const result = await route({
      id: 2,
      method: 'eth_getBlockByNumber',
      _meta: { [Mcp.credentialMetaKey]: credential },
    })
    expect(result.status).toBe(200)
    expect(payments).toEqual(['A'])
  })

  test('JSON-RPC never verifies or runs a paid notification', async () => {
    const { method, payments } = fixture()
    const server = Mppx.create({ methods: [method], realm, secretKey, transport: Transport.mcp() })
    const route = server.compose([method, { amount: '1', currency: 'A' }])
    const offered = await route({ id: 1, method: 'tools/call' })
    if (offered.status !== 402 || !offered.challenge.error?.data) throw new Error()
    const credential = Credential.from({
      challenge: offered.challenge.error.data.challenges[0]!,
      payload: { token: 'valid' },
    })
    const result = await route({
      method: 'tools/call',
      params: { _meta: { [Mcp.credentialMetaKey]: credential } },
    })
    expect(result.status).toBe(402)
    expect(payments).toEqual([])
  })

  test('rejects empty composition and incompatible method transports', () => {
    const { method } = fixture()
    const server = Mppx.create({
      methods: [method],
      realm,
      secretKey,
      transport: Transport.mcpSdk(),
    })
    expect(() => server.compose()).toThrow('compose() requires at least one entry')
    const mixed = Mppx.create({
      methods: [{ ...method, transport: Transport.http() }],
      realm,
      secretKey,
      transport: Transport.mcpSdk(),
    })
    expect(() => mixed.compose(['test/charge', { amount: '1', currency: 'A' }])).toThrow(
      'MCP compose() requires methods using the configured MCP transport',
    )
  })
})
