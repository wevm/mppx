import { x402Client, x402HTTPClient } from '@x402/core/client'
import { ExactEvmScheme as ExactEvmClient } from '@x402/evm/exact/client'
import { paymentMiddleware } from '@x402/hono'
import { Hono } from 'hono'
import { verifyTypedData } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, describe, expect, test, vi } from 'vp/test'

import { baseSepolia } from './Assets.js'
import { tempoX402 } from './tempo.js'

const depositAddress = '0x1111111111111111111111111111111111111111'
const payoutAddress = '0x2222222222222222222222222222222222222222'

function stubFacilitator(payTo = { current: depositAddress }, network = 'eip155:8453') {
  const calls: { url: string; headers: Record<string, string> }[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      calls.push({ headers: Object.fromEntries(new Headers(init?.headers).entries()), url })
      if (url.endsWith('/supported'))
        return Response.json({
          extensions: [],
          kinds: [
            {
              extra: { payTo: payTo.current },
              network,
              scheme: 'exact',
              x402Version: 2,
            },
          ],
          signers: {},
        })
      return new Response('not found', { status: 404 })
    }),
  )
  return calls
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('tempoX402', () => {
  test('answers a paid route with the deposit address and the payout address', async () => {
    const calls = stubFacilitator()
    const tempo = tempoX402({ apiKey: 'tempo:sk:test', payoutAddress })
    const app = new Hono()
    app.use(paymentMiddleware({ 'GET /weather': tempo.route({ price: '$0.01' }) }, tempo.server))
    app.get('/weather', (c) => c.json({ forecast: 'sunny' }))

    const response = await app.request('/weather')
    expect(response.status).toBe(402)
    const required = JSON.parse(
      Buffer.from(response.headers.get('payment-required')!, 'base64').toString(),
    )
    expect(required.accepts).toHaveLength(1)
    expect(required.accepts[0]).toMatchObject({
      amount: '10000',
      extra: { tempoSettlement: payoutAddress },
      network: 'eip155:8453',
      payTo: depositAddress,
      scheme: 'exact',
    })
    expect(calls.every((call) => call.url.startsWith('https://api.tempo.xyz/v1/x402/'))).toBe(true)
    expect(calls.some((call) => call.url.endsWith('/supported'))).toBe(true)
    expect(calls.every((call) => call.headers['tempo-api-key'] === 'tempo:sk:test')).toBe(true)
  })

  test('pays on Base Sepolia with a sandbox key', async () => {
    const calls = stubFacilitator(undefined, 'eip155:84532')
    const tempo = tempoX402({ apiKey: 'tempo:sk:sandbox', network: 'eip155:84532', payoutAddress })
    const app = new Hono()
    app.use(paymentMiddleware({ 'GET /weather': tempo.route({ price: '$0.01' }) }, tempo.server))
    app.get('/weather', (c) => c.json({ forecast: 'sunny' }))

    const response = await app.request('/weather')
    expect(response.status).toBe(402)
    const required = JSON.parse(
      Buffer.from(response.headers.get('payment-required')!, 'base64').toString(),
    )
    expect(required.accepts).toHaveLength(1)
    expect(required.accepts[0]).toMatchObject({
      amount: '10000',
      asset: baseSepolia.USDC.address,
      extra: { name: 'USDC', tempoSettlement: payoutAddress, version: '2' },
      network: 'eip155:84532',
      payTo: depositAddress,
      scheme: 'exact',
    })
    const supported = calls.find((call) => call.url.endsWith('/supported'))
    expect(supported?.headers['tempo-api-key']).toBe('tempo:sk:sandbox')
  })

  test('advertises the payout binding only when turned on', () => {
    const unbound = tempoX402({ apiKey: 'k', payoutAddress }).route({ price: '$0.01' })
    expect(unbound.accepts).toMatchObject({ extra: { tempoSettlement: payoutAddress } })
    expect(unbound.accepts).not.toHaveProperty('extra.tempoSettlementBinding')

    const bound = tempoX402({ apiKey: 'k', binding: true, payoutAddress }).route({
      price: '$0.01',
    })
    expect(bound.accepts).toMatchObject({
      extra: { tempoSettlement: payoutAddress, tempoSettlementBinding: 'nonce-v1' },
    })
  })

  test('reads TEMPO_API_KEY and TEMPO_PAYOUT_ADDRESS', () => {
    vi.stubEnv('TEMPO_API_KEY', 'tempo:sk:env')
    vi.stubEnv('TEMPO_PAYOUT_ADDRESS', payoutAddress)
    const route = tempoX402().route({ price: '$0.01' })
    expect(route.accepts).toMatchObject({ extra: { tempoSettlement: payoutAddress } })
  })

  test('lets a route pay out to its own address', () => {
    const route = tempoX402({ apiKey: 'k', payoutAddress }).route({
      payoutAddress: depositAddress,
      price: '$0.10',
    })
    expect(route.accepts).toMatchObject({ extra: { tempoSettlement: depositAddress } })
  })

  test('fails a route with no published deposit address instead of quoting none', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          extensions: [],
          kinds: [{ network: 'eip155:8453', scheme: 'exact', x402Version: 2 }],
          signers: {},
        }),
      ),
    )
    const tempo = tempoX402({ apiKey: 'k', payoutAddress })
    const app = new Hono()
    app.use(paymentMiddleware({ 'GET /weather': tempo.route({ price: '$0.01' }) }, tempo.server))
    app.get('/weather', (c) => c.json({ forecast: 'sunny' }))
    const response = await app.request('/weather')
    expect(response.status).not.toBe(200)
    expect(response.headers.get('payment-required')).toBeNull()
  })

  test('requires an API key and a payout address', () => {
    vi.stubEnv('TEMPO_API_KEY', '')
    expect(() => tempoX402()).toThrow(/TEMPO_API_KEY/)
    vi.stubEnv('TEMPO_PAYOUT_ADDRESS', '')
    expect(() => tempoX402({ apiKey: 'k' }).route({ price: '$0.01' })).toThrow(/payout address/)
  })
})

describe('tempoX402 with a stock x402 client', () => {
  const buyer = privateKeyToAccount(
    '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  )

  /**
   * Stands in for the Tempo facilitator: checks the EIP-3009 signature and, as the facilitator
   * does, refuses a payment without a `tempoSettlementSalt` when the requirements carry
   * `tempoSettlementBinding: 'nonce-v1'`.
   */
  function stubTempoFacilitator() {
    const stats = { settle: 0, verify: 0 }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.endsWith('/supported'))
          return Response.json({
            extensions: [],
            kinds: [
              {
                extra: { payTo: depositAddress },
                network: 'eip155:8453',
                scheme: 'exact',
                x402Version: 2,
              },
            ],
            signers: {},
          })
        const { paymentPayload, paymentRequirements } = JSON.parse(String(init?.body))
        const { authorization, signature, tempoSettlementSalt } = paymentPayload.payload
        const payer = authorization.from
        const reason = await (async () => {
          if (
            paymentRequirements.extra?.tempoSettlementBinding === 'nonce-v1' &&
            !tempoSettlementSalt
          )
            return 'unbound_tempo_settlement'
          const valid = await verifyTypedData({
            address: payer,
            domain: {
              chainId: 8453,
              name: paymentRequirements.extra.name,
              verifyingContract: paymentRequirements.asset,
              version: paymentRequirements.extra.version,
            },
            message: {
              ...authorization,
              validAfter: BigInt(authorization.validAfter),
              validBefore: BigInt(authorization.validBefore),
              value: BigInt(authorization.value),
            },
            primaryType: 'TransferWithAuthorization',
            signature,
            types: {
              TransferWithAuthorization: [
                { name: 'from', type: 'address' },
                { name: 'to', type: 'address' },
                { name: 'value', type: 'uint256' },
                { name: 'validAfter', type: 'uint256' },
                { name: 'validBefore', type: 'uint256' },
                { name: 'nonce', type: 'bytes32' },
              ],
            },
          })
          return valid ? undefined : 'invalid_exact_evm_payload_signature'
        })()
        if (url.endsWith('/verify')) {
          stats.verify++
          return Response.json(
            reason ? { invalidReason: reason, isValid: false, payer } : { isValid: true, payer },
          )
        }
        stats.settle++
        return Response.json(
          reason
            ? {
                errorReason: reason,
                network: 'eip155:8453',
                payer,
                success: false,
                transaction: '',
              }
            : { network: 'eip155:8453', payer, success: true, transaction: `0x${'ab'.repeat(32)}` },
        )
      }),
    )
    return stats
  }

  /** Requests the route, pays the 402 with the stock `@x402/evm` client, and retries. */
  async function payWithStockClient(binding?: boolean) {
    const stats = stubTempoFacilitator()
    const tempo = tempoX402({ apiKey: 'k', binding, payoutAddress })
    const app = new Hono()
    app.use(paymentMiddleware({ 'GET /weather': tempo.route({ price: '$0.01' }) }, tempo.server))
    app.get('/weather', (c) => c.json({ forecast: 'sunny' }))

    const challenge = await app.request('/weather')
    expect(challenge.status).toBe(402)
    const client = new x402HTTPClient(
      x402Client.fromConfig({
        schemes: [{ client: new ExactEvmClient(buyer), network: 'eip155:8453' }],
      }),
    )
    const payload = await client.createPaymentPayload(
      client.getPaymentRequiredResponse((name) => challenge.headers.get(name)),
    )
    expect(payload.payload).not.toHaveProperty('tempoSettlementSalt')
    const response = await app.request('/weather', {
      headers: client.encodePaymentSignatureHeader(payload),
    })
    return { response, stats }
  }

  test('pays a default route', async () => {
    const { response, stats } = await payWithStockClient()
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ forecast: 'sunny' })
    expect(response.headers.get('payment-response')).toBeTruthy()
    expect(stats).toEqual({ settle: 1, verify: 1 })
  })

  test('is refused by a route with binding on', async () => {
    const { response, stats } = await payWithStockClient(true)
    expect(response.status).toBe(402)
    const required = JSON.parse(
      Buffer.from(response.headers.get('payment-required')!, 'base64').toString(),
    )
    expect(required.error).toContain('unbound_tempo_settlement')
    expect(stats).toEqual({ settle: 0, verify: 1 })
  })
})

describe('tempoX402 payout address', () => {
  test('rejects a malformed payout address', () => {
    expect(() =>
      tempoX402({ apiKey: 'k', payoutAddress: '0x1234' }).route({ price: '$0.01' }),
    ).toThrow(/not an address/)
  })
})
