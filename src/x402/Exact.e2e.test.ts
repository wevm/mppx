import { evm as evmClient, Mppx as ClientMppx, tempo as tempoClient, Transport } from 'mppx/client'
import { evm, Mppx as ServerMppx, NodeListener, Request as ServerRequest, tempo } from 'mppx/server'
import { protocol as x402Protocol } from 'mppx/x402'
import { describe, expect, test } from 'vp/test'
import * as Http from '~test/Http.js'
import { accounts, asset, client } from '~test/tempo/viem.js'

import * as evm_Types from '../evm/Types.js'
import * as Store from '../Store.js'
import * as Header from './internal/Header.js'
import * as RouteBinding from './internal/RouteBinding.js'
import * as Types from './internal/Types.js'

const secretKey = 'test-secret-key-test-secret-key-32'
const transaction = `0x${'1'.repeat(64)}`

describe('x402 exact e2e', () => {
  test('serves tempo and x402 paid routes from a live server', async () => {
    const tempoPayment = ServerMppx.create({
      methods: [
        tempo.charge({
          store: Store.memory(),
          account: accounts[0],
          currencies: [asset],
          chainId: client.chain.id,
          getClient: () => client,
          recipient: accounts[0].address,
        }),
      ],
      secretKey,
    })

    const facilitator: Types.Facilitator = {
      async verify(paymentPayload) {
        return {
          isValid: true,
          payer: payerOf(paymentPayload),
        }
      },
      async settle(paymentPayload) {
        return {
          network: paymentPayload.accepted.network,
          payer: payerOf(paymentPayload),
          success: true,
          transaction,
        }
      },
    }
    const x402Payment = ServerMppx.create({
      methods: [
        evm.charge({
          currency: evm.assets.baseSepolia.USDC,
          recipient: accounts[0].address,
          x402: { facilitator },
        }),
      ],
      secretKey,
    })

    const server = await Http.createServer(async (req, res) => {
      const request = ServerRequest.fromNodeListener(req, res)

      if (req.url === '/tempo') {
        const result = await tempoPayment.tempo.charge({
          amount: '0',
          chainId: client.chain!.id,
        })(request)
        if (result.status === 402) return NodeListener.sendResponse(res, result.challenge)
        return NodeListener.sendResponse(res, result.withReceipt(new Response('tempo ok')))
      }

      if (req.url === '/x402') {
        const result = await x402Payment.evm.charge({
          amount: '0.01',
        })(request)
        if (result.status === 402) return NodeListener.sendResponse(res, result.challenge)
        return NodeListener.sendResponse(res, result.withReceipt(new Response('x402 ok')))
      }

      return NodeListener.sendResponse(res, new Response('not found', { status: 404 }))
    })

    try {
      const tempoClientPayment = ClientMppx.create({
        methods: [
          tempoClient.charge({
            account: accounts[0],
            getClient: () => client,
          }),
        ],
        polyfill: false,
      })
      const tempoResponse = await tempoClientPayment.fetch(`${server.url}/tempo`)
      expect(tempoResponse.status).toBe(200)
      expect(await tempoResponse.text()).toBe('tempo ok')
      expect(tempoResponse.headers.has('Payment-Receipt')).toBe(true)

      const x402ClientPayment = ClientMppx.create({
        transport: Transport.http({ protocols: [x402Protocol()] }),
        methods: [
          evmClient.charge({
            account: accounts[0],
          }),
        ],
        polyfill: false,
      })
      const x402Required = await x402ClientPayment.rawFetch(`${server.url}/x402`)
      expect(x402Required.status).toBe(402)
      expect(x402Required.headers.has(Types.paymentRequiredHeader)).toBe(true)

      const paymentSignature = await x402ClientPayment.createCredential(
        pureX402Challenge(x402Required),
      )
      const paymentPayload = Header.decodePaymentSignature(paymentSignature)
      expect(paymentPayload.accepted.scheme).toBe('exact')

      const x402Response = await x402ClientPayment.rawFetch(`${server.url}/x402`, {
        headers: { [Types.paymentSignatureHeader]: paymentSignature },
      })
      expect(x402Response.status).toBe(200)
      expect(await x402Response.text()).toBe('x402 ok')

      const paymentResponseHeader = x402Response.headers.get(Types.paymentResponseHeader)
      expect(paymentResponseHeader).toBeTruthy()
      expect(Header.decodePaymentResponse(paymentResponseHeader!).transaction).toBe(transaction)
    } finally {
      server.close()
    }
  })

  test('rejects x402 payment payload replayed across resources with same requirements', async () => {
    let verifyCalls = 0
    const payment = ServerMppx.create({
      methods: [
        evm.charge({
          currency: evm.assets.baseSepolia.USDC,
          recipient: accounts[0].address,
          x402: {
            facilitator: {
              async verify() {
                verifyCalls++
                return { isValid: true }
              },
              async settle(paymentPayload: Types.PaymentPayload) {
                return {
                  network: paymentPayload.accepted.network,
                  success: true,
                  transaction,
                }
              },
            },
          },
        }),
      ],
      secretKey,
    })
    const route = payment.evm.charge({ amount: '0.01' })

    const routeAChallenge = await route(new Request('https://example.com/a'))
    expect(routeAChallenge.status).toBe(402)
    if (routeAChallenge.status !== 402) throw new Error()

    const paymentRequired = Header.decodePaymentRequired(
      routeAChallenge.challenge.headers.get(Types.paymentRequiredHeader)!,
    )
    const paymentSignature = await standardPaymentSignature(paymentRequired, {
      nonce: `0x${'1'.repeat(64)}`,
    })

    const result = await route(
      new Request('https://example.com/b', {
        headers: { [Types.paymentSignatureHeader]: paymentSignature },
      }),
    )

    expect(result.status).toBe(402)
    expect(verifyCalls).toBe(0)
  })

  test('rejects invalid x402 route bindings', async () => {
    let verifyCalls = 0
    const payment = ServerMppx.create({
      methods: [
        evm.charge({
          currency: evm.assets.baseSepolia.USDC,
          recipient: accounts[0].address,
          x402: {
            facilitator: {
              async verify() {
                verifyCalls++
                return { isValid: true }
              },
              async settle(paymentPayload: Types.PaymentPayload) {
                return {
                  network: paymentPayload.accepted.network,
                  success: true,
                  transaction,
                }
              },
            },
          },
        }),
      ],
      secretKey,
    })
    const route = payment.evm.charge({ amount: '0.01' })

    const first = await route(new Request('https://example.com/a'))
    expect(first.status).toBe(402)
    if (first.status !== 402) throw new Error()

    const paymentRequired = Header.decodePaymentRequired(
      first.challenge.headers.get(Types.paymentRequiredHeader)!,
    )
    const accepted = paymentRequired.accepts[0]!
    const mppxExtension = paymentRequired.extensions!.mppx
    if (!mppxExtension) throw new Error()
    const extensionsWithExtra: Types.Extensions = {
      ...paymentRequired.extensions!,
      mppx: {
        schema: mppxExtension.schema,
        info: {
          ...mppxExtension.info,
          extra: 'not allowed',
          nonce: '1'.repeat(64),
        },
      },
    }
    const extensionsWithNonce: Types.Extensions = {
      ...paymentRequired.extensions!,
      mppx: {
        schema: mppxExtension.schema,
        info: {
          ...mppxExtension.info,
          nonce: 'client-salt',
        },
      },
    }
    const paymentSignatures = await Promise.all([
      standardPaymentSignature(paymentRequired, {
        extensions: extensionsWithExtra,
        nonce: RouteBinding.nonce({
          accepted,
          extensions: extensionsWithExtra,
          resource: paymentRequired.resource,
        }),
      }),
      standardPaymentSignature(paymentRequired, {
        extensions: extensionsWithNonce,
        nonce: `0x${'5'.repeat(64)}`,
      }),
    ])

    for (const paymentSignature of paymentSignatures) {
      const result = await route(
        new Request('https://example.com/a', {
          headers: { [Types.paymentSignatureHeader]: paymentSignature },
        }),
      )
      expect(result.status).toBe(402)
    }
    expect(verifyCalls).toBe(0)
  })

  test('accepts standard x402 payments for body-bearing requests without a digest', async () => {
    let verifyCalls = 0
    const payment = ServerMppx.create({
      methods: [
        evm.charge({
          currency: evm.assets.baseSepolia.USDC,
          recipient: accounts[0].address,
          x402: {
            routeBinding: 'resource',
            facilitator: {
              async verify() {
                verifyCalls++
                return { isValid: true }
              },
              async settle(paymentPayload: Types.PaymentPayload) {
                return {
                  network: paymentPayload.accepted.network,
                  success: true,
                  transaction,
                }
              },
            },
          },
        }),
      ],
      secretKey,
    })
    const route = payment.evm.charge({ amount: '0.01' })
    const body = JSON.stringify({ a: 1 })

    const first = await route(
      new Request('https://example.com/body', {
        body,
        method: 'POST',
      }),
    )

    expect(first.status).toBe(402)
    if (first.status !== 402) throw new Error()
    expect(first.challenge.headers.has('WWW-Authenticate')).toBe(true)
    expect(first.challenge.headers.has(Types.paymentRequiredHeader)).toBe(true)
    const paymentRequired = Header.decodePaymentRequired(
      first.challenge.headers.get(Types.paymentRequiredHeader)!,
    )

    const paymentSignatures = await Promise.all([
      standardPaymentSignature(paymentRequired, {
        nonce: `0x${'3'.repeat(64)}`,
      }),
      standardPaymentSignature(paymentRequired, {
        extensions: paymentRequired.extensions,
        nonce: `0x${'4'.repeat(64)}`,
      }),
    ])
    for (const paymentSignature of paymentSignatures) {
      const result = await route(
        new Request('https://example.com/body', {
          body,
          headers: { [Types.paymentSignatureHeader]: paymentSignature },
          method: 'POST',
        }),
      )
      expect(result.status).toBe(200)
    }
    expect(verifyCalls).toBe(2)

    // A scoped charge at the same URL accepts the same standard credential.
    // Nothing a spec-compliant client echoes can distinguish two charges that
    // share a URL and a price: `resource` and `accepted` are equal, and neither
    // is covered by the EIP-3009 signature. Scope on the x402 rail is therefore
    // advisory unless the client implements mppx's own binding — which is what
    // `routeBinding: 'required'` demands, asserted below.
    const scopedRoute = payment.evm.charge({
      amount: '0.01',
      scope: 'POST /body',
    })
    const scopedResult = await scopedRoute(
      new Request('https://example.com/body', {
        body,
        headers: { [Types.paymentSignatureHeader]: paymentSignatures[0]! },
        method: 'POST',
      }),
    )
    expect(scopedResult.status).toBe(200)
    expect(verifyCalls).toBe(3)

    const strict = ServerMppx.create({
      methods: [
        evm.charge({
          currency: evm.assets.baseSepolia.USDC,
          recipient: accounts[0].address,
          x402: {
            facilitator: {
              async verify() {
                verifyCalls++
                return { isValid: true }
              },
              async settle(paymentPayload: Types.PaymentPayload) {
                return {
                  network: paymentPayload.accepted.network,
                  success: true,
                  transaction,
                }
              },
            },
            routeBinding: 'required',
          },
        }),
      ],
      secretKey,
    })
    const strictResult = await strict.evm.charge({
      amount: '0.01',
      scope: 'POST /body',
    })(
      new Request('https://example.com/body', {
        body,
        headers: { [Types.paymentSignatureHeader]: paymentSignatures[0]! },
        method: 'POST',
      }),
    )
    expect(strictResult.status).toBe(402)
    expect(verifyCalls).toBe(3)
  })

  test('serves tempo and x402 from one composed live endpoint', async () => {
    const payment = ServerMppx.create({
      methods: [
        tempo.charge({
          store: Store.memory(),
          account: accounts[0],
          currencies: [asset],
          chainId: client.chain.id,
          getClient: () => client,
          recipient: accounts[0].address,
        }),
        evm.charge({
          currency: evm.assets.baseSepolia.USDC,
          recipient: accounts[0].address,
          x402: {
            facilitator: {
              async verify(paymentPayload: Types.PaymentPayload) {
                return {
                  isValid: true,
                  payer: payerOf(paymentPayload),
                }
              },
              async settle(paymentPayload: Types.PaymentPayload) {
                return {
                  network: paymentPayload.accepted.network,
                  payer: payerOf(paymentPayload),
                  success: true,
                  transaction,
                }
              },
            },
          },
        }),
      ],
      secretKey,
    })
    const paid = payment.compose(
      [payment.tempo.charge, { amount: '0', chainId: client.chain!.id }],
      [payment.evm.charge, { amount: '0.01' }],
    )

    const server = await Http.createServer(async (req, res) => {
      const request = ServerRequest.fromNodeListener(req, res)
      const result = await paid(request)
      if (result.status === 402) return NodeListener.sendResponse(res, result.challenge)
      return NodeListener.sendResponse(res, result.withReceipt(new Response('paid ok')))
    })

    try {
      const challenge = await fetch(server.url)
      expect(challenge.status).toBe(402)
      expect(challenge.headers.has('WWW-Authenticate')).toBe(true)
      expect(challenge.headers.has(Types.paymentRequiredHeader)).toBe(true)

      const tempoClientPayment = ClientMppx.create({
        methods: [
          tempoClient.charge({
            account: accounts[0],
            getClient: () => client,
          }),
        ],
        polyfill: false,
      })
      const tempoResponse = await tempoClientPayment.fetch(server.url)
      expect(tempoResponse.status).toBe(200)
      expect(await tempoResponse.text()).toBe('paid ok')
      expect(tempoResponse.headers.has('Payment-Receipt')).toBe(true)

      const x402ClientPayment = ClientMppx.create({
        transport: Transport.http({ protocols: [x402Protocol()] }),
        methods: [
          evmClient.charge({
            account: accounts[0],
          }),
        ],
        polyfill: false,
      })
      const paymentSignature = await x402ClientPayment.createCredential(
        pureX402Challenge(challenge),
      )
      const x402Response = await x402ClientPayment.rawFetch(server.url, {
        headers: { [Types.paymentSignatureHeader]: paymentSignature },
      })
      expect(x402Response.status).toBe(200)
      expect(await x402Response.text()).toBe('paid ok')
      expect(x402Response.headers.has(Types.paymentResponseHeader)).toBe(true)
    } finally {
      server.close()
    }
  })
})

function payerOf(paymentPayload: Types.PaymentPayload): string {
  if ('authorization' in paymentPayload.payload) return paymentPayload.payload.authorization.from
  return paymentPayload.payload.permit2Authorization.from
}

async function standardPaymentSignature(
  paymentRequired: Types.PaymentRequired,
  options: {
    extensions?: Types.Extensions | undefined
    nonce: `0x${string}`
  },
): Promise<string> {
  const accepted = paymentRequired.accepts[0]!
  const name = accepted.extra?.name
  const version = accepted.extra?.version
  if (typeof name !== 'string' || typeof version !== 'string') throw new Error()
  const authorization = {
    from: accounts[0].address,
    nonce: options.nonce,
    to: accepted.payTo as `0x${string}`,
    validAfter: '0',
    validBefore: '9999999999',
    value: accepted.amount,
  }
  const signature = await accounts[0].signTypedData({
    domain: {
      chainId: Number(accepted.network.slice('eip155:'.length)),
      name,
      verifyingContract: accepted.asset as `0x${string}`,
      version,
    },
    message: {
      ...authorization,
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      value: BigInt(authorization.value),
    },
    primaryType: 'TransferWithAuthorization',
    types: evm_Types.authorizationTypes,
  })
  return Header.encodePaymentSignature({
    accepted,
    ...(options.extensions ? { extensions: options.extensions } : {}),
    payload: {
      authorization,
      signature,
    },
    resource: paymentRequired.resource,
    x402Version: 2,
  })
}

function pureX402Challenge(response: Response): Response {
  const paymentRequired = response.headers.get(Types.paymentRequiredHeader)
  if (!paymentRequired) throw new Error('Missing PAYMENT-REQUIRED header.')
  return new Response(null, {
    headers: { [Types.paymentRequiredHeader]: paymentRequired },
    status: 402,
  })
}
