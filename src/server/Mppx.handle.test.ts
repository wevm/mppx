import * as vm from 'node:vm'

import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { Challenge, Credential, Mcp, Method, z } from 'mppx'
import { evm as evm_client, Mppx as Mppx_client, Transport as Transport_client } from 'mppx/client'
import { evm as evm_server, Mppx, Transport } from 'mppx/server'
import {
  paymentRequiredHeader,
  paymentSignatureHeader,
  protocol as x402Protocol,
  type PaymentPayload,
} from 'mppx/x402'
import { describe, expect, test, vi } from 'vp/test'
import { accounts } from '~test/tempo/viem.js'

const realm = 'api.example.com'
const secretKey = 'test-secret-key-test-secret-key-32'

function createMethod<const name extends string>(
  name: name,
  options: { respond?: (() => Response | undefined) | undefined } = {},
) {
  return Method.toServer(
    Method.from({
      name,
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      },
    }),
    {
      async broadcast() {
        return {
          method: name,
          reference: 'ref',
          status: 'success' as const,
          timestamp: new Date().toISOString(),
        }
      },
      ...(options.respond && { respond: options.respond }),
    },
  )
}

const route = { amount: '1', currency: 'USD' }

async function pay(
  handler: (request: Request) => Promise<{ status: number; challenge?: unknown }>,
  url = 'https://example.com/resource',
) {
  const first = await handler(new Request(url))
  if (first.status !== 402) throw new Error('expected a challenge')
  const challenge = Challenge.fromResponse(first.challenge as Response)
  const credential = Credential.from({ challenge, payload: { token: 'valid' } })
  return new Request(url, { headers: { Authorization: Credential.serialize(credential) } })
}

describe('handle', () => {
  test('returns the 402 Challenge without running the route', async () => {
    const mppx = Mppx.create({ methods: [createMethod('test')], realm, secretKey })
    const run = vi.fn(() => Response.json({ ok: true }))

    const response = await mppx.charge(route).handle(new Request('https://example.com/r'), run)

    expect(response.status).toBe(402)
    expect(response.headers.get('WWW-Authenticate')).toContain('Payment')
    expect(run).not.toHaveBeenCalled()
  })

  test('runs the route and attaches the Receipt once paid', async () => {
    const mppx = Mppx.create({ methods: [createMethod('test')], realm, secretKey })
    const handler = mppx.charge(route)
    const request = await pay(handler)

    const response = await handler.handle(request, () => Response.json({ ok: true }))

    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
    expect(response.headers.get('Payment-Receipt')).toBeTruthy()
  })

  test('behavior: matches the two-step form', async () => {
    const mppx = Mppx.create({ methods: [createMethod('test')], realm, secretKey })
    const handler = mppx.charge(route)
    const request = await pay(handler)

    const result = await handler(request.clone())
    if (result.status !== 200) throw new Error()
    const twoStep = result.withReceipt(new Response('ok', { status: 201 }))
    const oneStep = await handler.handle(request, () => new Response('ok', { status: 201 }))

    expect(oneStep.status).toBe(twoStep.status)
    expect(await oneStep.text()).toBe(await twoStep.text())
    expect(oneStep.headers.has('Payment-Receipt')).toBe(twoStep.headers.has('Payment-Receipt'))
  })

  test('behavior: passes the paid result to the route and awaits an async route', async () => {
    const mppx = Mppx.create({ methods: [createMethod('test')], realm, secretKey })
    const handler = mppx.charge(route)
    const request = await pay(handler)

    const response = await handler.handle(request, async (result) => {
      await Promise.resolve()
      return Response.json({ challenge: result.challenge?.method })
    })

    expect(await response.json()).toEqual({ challenge: 'test' })
    expect(response.headers.get('Payment-Receipt')).toBeTruthy()
  })

  test('behavior: returns a management response without running the route', async () => {
    const mppx = Mppx.create({
      methods: [createMethod('test', { respond: () => new Response(null, { status: 204 }) })],
      realm,
      secretKey,
    })
    const handler = mppx.charge(route)
    const request = await pay(handler)
    const run = vi.fn(() => Response.json({ ok: true }))

    const response = await handler.handle(request, run)

    expect(response.status).toBe(204)
    expect(response.headers.get('Payment-Receipt')).toBeTruthy()
    expect(run).not.toHaveBeenCalled()
  })

  test('behavior: rejects with the route error', async () => {
    const mppx = Mppx.create({ methods: [createMethod('test')], realm, secretKey })
    const handler = mppx.charge(route)
    const request = await pay(handler)

    await expect(
      handler.handle(request, () => {
        throw new Error('route failed')
      }),
    ).rejects.toThrow('route failed')
  })

  test.each([
    {
      when: 'the route throws',
      run: () => {
        throw new Error('route failed')
      },
    },
    { when: 'the route resolves without a response', run: async () => undefined },
  ])('behavior: frees an after-handler Credential when $when', async ({ run }) => {
    const payerOf = (payload: PaymentPayload) =>
      'authorization' in payload.payload
        ? payload.payload.authorization.from
        : payload.payload.permit2Authorization.from
    const settled: string[] = []
    const mppx = Mppx.create({
      methods: [
        evm_server.charge({
          currency: evm_server.assets.baseSepolia.USDC,
          recipient: accounts[0].address,
          x402: {
            facilitator: {
              async verify(payload: PaymentPayload) {
                return { isValid: true, payer: payerOf(payload) }
              },
              async settle(payload: PaymentPayload) {
                settled.push(payload.accepted.network)
                return {
                  network: payload.accepted.network,
                  payer: payerOf(payload),
                  success: true,
                  transaction: `0x${'3'.repeat(64)}`,
                }
              },
            },
          },
        }),
      ],
      secretKey,
    })
    const handler = mppx.charge({ amount: '0.01', settle: 'after-handler' })
    const url = 'https://example.com/resource'
    const challenged = (await handler(new Request(url))) as { challenge: Response }
    const paymentRequired = challenged.challenge.headers.get(paymentRequiredHeader)!
    const signer = Mppx_client.create({
      methods: [evm_client.charge({ account: accounts[0] })],
      polyfill: false,
      transport: Transport_client.http({ protocols: [x402Protocol()] }),
    })
    const signature = await signer.createCredential(
      new Response(null, { headers: { [paymentRequiredHeader]: paymentRequired }, status: 402 }),
    )
    const paid = () => new Request(url, { headers: { [paymentSignatureHeader]: signature } })

    await expect(handler.handle(paid(), run as never)).rejects.toThrow()
    expect(settled).toHaveLength(0)

    const retry = await handler.handle(paid(), () => Response.json({ ok: true }))
    expect(retry.status).toBe(200)
    expect(settled).toHaveLength(1)
  })

  test('behavior: available on every handler form', async () => {
    const alpha = createMethod('alpha')
    const beta = createMethod('beta')
    const mppx = Mppx.create({ methods: [alpha, beta], realm, secretKey })

    const handlers = [
      mppx.charge(route),
      mppx['alpha/charge'](route),
      mppx.alpha.charge(route),
      mppx.compose([alpha, route], [beta, route]),
    ]
    for (const handler of handlers) {
      expect(typeof handler.handle).toBe('function')
      const response = await handler.handle(new Request('https://example.com/r'), () =>
        Response.json({ ok: true }),
      )
      expect(response.status).toBe(402)
    }

    const handler = mppx.charge(route)
    const response = await handler.handle(await pay(handler), () => Response.json({ ok: true }))
    expect(response.status).toBe(200)
    expect(response.headers.get('Payment-Receipt')).toBeTruthy()
  })

  test('behavior: standalone compose() handlers have handle', async () => {
    const alpha = createMethod('alpha')
    const mppx = Mppx.create({ methods: [alpha], realm, secretKey })
    const composed = Mppx.compose(mppx.charge(route))

    const response = await composed.handle(
      new Request('https://example.com/r'),
      () => new Response(),
    )

    expect(response.status).toBe(402)
  })

  test('behavior: rejects with the McpError Challenge on the MCP SDK transport', async () => {
    const method = createMethod('test')
    const mppx = Mppx.create({ methods: [method], realm, secretKey, transport: Transport.mcpSdk() })
    const handler = mppx.charge(route)
    const run = vi.fn(() => ({ content: [{ type: 'text' as const, text: 'ok' }] }))

    // The MCP SDK answers a thrown McpError with a JSON-RPC error the client can pay.
    const challenged = await handler.handle({}, run).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(challenged).toBeInstanceOf(McpError)
    expect(run).not.toHaveBeenCalled()

    const data = (challenged as McpError).data as NonNullable<Mcp.ErrorObject['data']>
    const credential = Credential.from({
      challenge: data.challenges[0]!,
      payload: { token: 'valid' },
    })
    const paid = await handler.handle({ _meta: { [Mcp.credentialMetaKey]: credential } }, run)

    expect(run).toHaveBeenCalledTimes(1)
    expect(paid).toMatchObject({ _meta: { [Mcp.receiptMetaKey]: expect.anything() } })
  })

  test.each([
    { kind: 'an Error from another realm', make: () => vm.runInNewContext('new Error("pay")') },
    { kind: 'an object tagged as an Error', make: () => ({ [Symbol.toStringTag]: 'Error' }) },
  ])('behavior: returns $kind Challenge on another transport', async ({ make }) => {
    const challenge = make()
    const transport = Transport.from<Request, unknown, Response>({
      ...Transport.http(),
      name: 'custom',
      respondChallenge: () => challenge,
    })
    const mppx = Mppx.create({ methods: [createMethod('test')], realm, secretKey, transport })
    const run = vi.fn(() => new Response('ok'))

    const result = await mppx.charge(route).handle(new Request('https://example.com/resource'), run)

    expect(result).toBe(challenge)
    expect(run).not.toHaveBeenCalled()
  })

  test('behavior: awaits a Promise from another realm before attaching the Receipt', async () => {
    const respondReceipt = vi.fn(({ response }: { response: unknown }) => response)
    const transport = Transport.from<Request, Response, Response, unknown>({
      ...Transport.http(),
      name: 'custom',
      respondReceipt: respondReceipt as never,
    })
    const mppx = Mppx.create({ methods: [createMethod('test')], realm, secretKey, transport })
    const handler = mppx.charge(route)
    const response = new Response('ok')

    await handler.handle(await pay(handler as never), () =>
      vm.runInNewContext('Promise.resolve(response)', { response }),
    )

    expect(respondReceipt).toHaveBeenCalledTimes(1)
    expect(respondReceipt.mock.calls[0]![0].response).toBe(response)
  })
})
