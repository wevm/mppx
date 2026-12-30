import { Challenge, Method, type Receipt, Store, z } from 'mppx'
import { Types as evm_Types } from 'mppx/evm'
import { Proxy } from 'mppx/proxy'
import { evm, Mppx } from 'mppx/server'
import { Header as x402_Header, Types as x402_Types, type PaymentPayload } from 'mppx/x402'
import { privateKeyToAccount } from 'viem/accounts'
import { defineToken } from 'viem/tokens'
import { describe, expect, expectTypeOf, test, vi } from 'vp/test'
import * as Http from '~test/Http.js'

import * as RouteBinding from '../internal/RouteBinding.js'
import * as TempoSettlement from '../internal/TempoSettlement.js'

const transaction = `0x${'1'.repeat(64)}`
/** Pays. */
const account = privateKeyToAccount(
  '0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
)
/** Gets paid. Derived rather than written out so the two are known to differ. */
const recipient = privateKeyToAccount(`0x${'42'.repeat(32)}`).address
const secretKey = 'test-secret-key-test-secret-key-32'

/** Records how far a credential got before settlement. */
function createFacilitator() {
  const reached: string[] = []
  return {
    reached,
    facilitator: {
      async verify() {
        reached.push('verify')
        return { isValid: true }
      },
      async settle(_payload: PaymentPayload, requirements: x402_Types.PaymentRequirements) {
        reached.push('settle')
        return { network: requirements.network, success: true, transaction }
      },
    },
  }
}

function createMppx(options?: { routeBinding?: 'required' | 'resource' | undefined }) {
  const { facilitator, reached } = createFacilitator()
  const mppx = Mppx.create({
    methods: [
      evm({
        currencies: [evm.assets.baseSepolia.USDC],
        recipient,
        x402: {
          facilitator,
          ...(options?.routeBinding ? { routeBinding: options.routeBinding } : {}),
        },
      }),
    ],
    secretKey,
  })
  return { mppx, reached }
}

function readChallenge(response: Response) {
  return x402_Header.decodePaymentRequired(response.headers.get(x402_Types.paymentRequiredHeader)!)
}

function readError(response: Response) {
  return readChallenge(response).error
}

/**
 * Builds the credential a spec-compliant third-party x402 wallet produces: the
 * advertised `accepted`, `resource`, and optional extensions echoed back, with
 * a nonce of its own choosing. A client mppx did not write cannot compute the
 * unpublished route-bound nonce.
 */
async function thirdPartyCredential(parameters: {
  accepted: x402_Types.PaymentRequirements
  extensions?: x402_Types.Extensions | undefined
  nonce?: `0x${string}` | undefined
  resource?: x402_Types.ResourceInfo | undefined
  tempoSettlementSalt?: `0x${string}` | undefined
}): Promise<string> {
  const { accepted } = parameters
  const now = Math.floor(Date.now() / 1000)
  const authorization = {
    from: account.address,
    nonce: parameters.nonce ?? (`0x${'ab'.repeat(32)}` as const),
    to: accepted.payTo as `0x${string}`,
    validAfter: (now - 600).toString(),
    validBefore: (now + accepted.maxTimeoutSeconds).toString(),
    value: accepted.amount,
  }

  const signature = await account.signTypedData({
    domain: evm_Types.authorizationDomain({
      authorization: {
        name: accepted.extra!.name as string,
        version: accepted.extra!.version as string,
      },
      chainId: Number(accepted.network.slice('eip155:'.length)),
      currency: accepted.asset as `0x${string}`,
    }),
    message: {
      from: authorization.from,
      nonce: authorization.nonce,
      to: authorization.to,
      validAfter: BigInt(authorization.validAfter),
      validBefore: BigInt(authorization.validBefore),
      value: BigInt(authorization.value),
    },
    primaryType: 'TransferWithAuthorization',
    types: evm_Types.authorizationTypes,
  })

  return x402_Header.encodePaymentSignature({
    accepted,
    ...(parameters.extensions ? { extensions: parameters.extensions } : {}),
    payload: {
      authorization,
      signature,
      ...(parameters.tempoSettlementSalt
        ? { tempoSettlementSalt: parameters.tempoSettlementSalt }
        : {}),
    },
    ...(parameters.resource ? { resource: parameters.resource } : {}),
    x402Version: 2,
  })
}

function routeBoundExtensions(
  extensions: x402_Types.Extensions,
  info?: Record<string, unknown> | undefined,
): x402_Types.Extensions {
  const mppx = extensions.mppx!
  return {
    ...extensions,
    mppx: {
      ...mppx,
      info: { ...mppx.info, nonce: 'client-salt', ...info },
    },
  }
}

async function routeBoundCredential(parameters: {
  accepted: x402_Types.PaymentRequirements
  extensions: x402_Types.Extensions
  resource: x402_Types.ResourceInfo
}): Promise<string> {
  return thirdPartyCredential({
    ...parameters,
    nonce: RouteBinding.nonce(parameters),
  })
}

function request(url: string, credential?: string) {
  return new Request(url, {
    ...(credential ? { headers: { [x402_Types.paymentSignatureHeader]: credential } } : {}),
  })
}

describe('x402 evm charge route binding', () => {
  const url = 'https://example.com/paid-scoped'
  const scope = 'GET /paid-scoped'

  test('a scoped charge takes a stock x402 client by default', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', scope })

    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)
    const result = await route(
      request(
        url,
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          resource: challenge.resource,
        }),
      ),
    )

    expect(result.status).toBe(200)
    expect(reached).toEqual(['verify', 'settle'])
  })

  test("`routeBinding: 'required'` asks a stock client for a route-bound nonce", async () => {
    const { mppx, reached } = createMppx({ routeBinding: 'required' })
    const route = mppx.evm.charge({ amount: '0.25', scope })

    const challenged = await route(request(url))
    expect(challenged.status).toBe(402)
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)

    expect(challenge.extensions?.mppx?.info).toMatchObject({
      _mppx_scope: scope,
      method: 'GET',
    })
    expect(challenge.extensions?.mppx?.info.nonce).toBeUndefined()

    const result = await route(
      request(
        url,
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          extensions: challenge.extensions,
          resource: challenge.resource,
        }),
      ),
    )

    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    expect(readError(result.challenge)).toBe(
      'Payment verification failed: this route accepts only route-bound x402 payments (extensions.mppx), which this client did not send; pay with an mppx client.',
    )
    expect(reached).toEqual([])
  })

  test("`routeBinding: 'resource'` requires the resource to be echoed", async () => {
    const { mppx, reached } = createMppx({ routeBinding: 'resource' })
    const route = mppx.evm.charge({ amount: '0.25', scope })

    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)

    const result = await route(
      request(url, await thirdPartyCredential({ accepted: challenge.accepts[0]! })),
    )

    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    expect(readError(result.challenge)).toBe(
      'Payment verification failed: x402 payment payload resource does not match route resource.',
    )
    expect(reached).toEqual([])
  })

  test("`routeBinding: 'resource'` accepts an enriched echoed resource", async () => {
    const { mppx, reached } = createMppx({ routeBinding: 'resource' })
    const route = mppx.evm.charge({ amount: '0.25', scope })

    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)

    // Only the URL is load-bearing. A client that round-trips the resource with
    // descriptive fields filled in has still bound the route, so rejecting it
    // would cost interop and buy nothing.
    const result = await route(
      request(
        url,
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          resource: { ...challenge.resource, description: 'A paid route.' },
        }),
      ),
    )

    expect(result.status).toBe(200)
    expect(reached).toEqual(['verify', 'settle'])
  })

  test('a scoped charge rejects a credential minted for another route', async () => {
    const { mppx, reached } = createMppx({ routeBinding: 'resource' })
    const route = mppx.evm.charge({ amount: '0.25', scope })
    const other = mppx.evm.charge({ amount: '0.25', scope: 'GET /other' })

    const challenged = await other(request('https://example.com/other'))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)

    // Same price, same rail, different route: the echoed resource is what makes
    // this distinguishable, so the credential does not travel.
    const result = await route(
      request(
        url,
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          extensions: challenge.extensions,
          resource: challenge.resource,
        }),
      ),
    )

    expect(result.status).toBe(402)
    expect(reached).toEqual([])
  })

  test('a scoped charge rejects altered payment requirements', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', scope })

    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)

    const result = await route(
      request(
        url,
        await thirdPartyCredential({
          accepted: { ...challenge.accepts[0]!, amount: '1' },
          resource: challenge.resource,
        }),
      ),
    )

    expect(result.status).toBe(402)
    expect(reached).toEqual([])
  })

  test('an unscoped charge is payable by a third-party client', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25' })

    const challenged = await route(request('https://example.com/paid'))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)

    const result = await route(
      request(
        'https://example.com/paid',
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          resource: challenge.resource,
        }),
      ),
    )

    expect(result.status).toBe(200)
    expect(reached).toEqual(['verify', 'settle'])
  })

  test('an unscoped charge rejects an unrelated resource', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25' })

    const challenged = await route(request('https://example.com/paid'))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)

    const result = await route(
      request(
        'https://example.com/paid',
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          resource: { ...challenge.resource, url: 'https://example.com/other' },
        }),
      ),
    )

    expect(result.status).toBe(402)
    expect(reached).toEqual([])
  })

  test('a credential claiming mppx binding is still verified in full', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', scope })

    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)

    // `extensions.mppx.info.nonce` present means the client claims to have bound
    // the route into the EIP-3009 nonce. That claim is checked against the
    // derivation, so a wrong nonce is rejected rather than downgraded.
    const result = await route(
      request(
        url,
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          extensions: {
            mppx: {
              ...challenge.extensions!.mppx!,
              info: { ...challenge.extensions!.mppx!.info, nonce: 'client-salt' },
            },
          },
          resource: challenge.resource,
        }),
      ),
    )

    expect(result.status).toBe(402)
    expect(reached).toEqual([])
  })

  test('a valid mppx-bound credential remains payable', async () => {
    const { mppx, reached } = createMppx({ routeBinding: 'required' })
    const route = mppx.evm.charge({ amount: '0.25', scope })

    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)
    const parameters = {
      accepted: challenge.accepts[0]!,
      extensions: routeBoundExtensions(challenge.extensions!),
      resource: challenge.resource,
    }

    const result = await route(request(url, await routeBoundCredential(parameters)))

    expect(result.status).toBe(200)
    expect(reached).toEqual(['verify', 'settle'])
  })

  test('a bound credential rejects a mismatched resource', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', scope })

    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)
    const parameters = {
      accepted: challenge.accepts[0]!,
      extensions: routeBoundExtensions(challenge.extensions!),
      resource: { ...challenge.resource, url: 'https://example.com/other' },
    }

    const result = await route(request(url, await routeBoundCredential(parameters)))

    expect(result.status).toBe(402)
    expect(reached).toEqual([])
  })

  test('a bound credential rejects altered route extensions', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', scope })

    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)
    const parameters = {
      accepted: challenge.accepts[0]!,
      extensions: routeBoundExtensions(challenge.extensions!, { _mppx_scope: 'GET /other' }),
      resource: challenge.resource,
    }

    const result = await route(request(url, await routeBoundCredential(parameters)))

    expect(result.status).toBe(402)
    expect(reached).toEqual([])
  })

  test('a route with digest accepts a byte-identical retry of a body that is not valid text', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', digest: true })
    // A leading BOM and an invalid UTF-8 byte, which decoding the body as text would change.
    const body = new Uint8Array([0xef, 0xbb, 0xbf, 0x7b, 0xff, 0x7d])
    const post = (payload: Uint8Array<ArrayBuffer>, credential?: string) =>
      new Request(url, {
        body: payload,
        ...(credential ? { headers: { [x402_Types.paymentSignatureHeader]: credential } } : {}),
        method: 'POST',
      })

    const challenged = await route(post(body))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)
    expect(challenge.extensions?.mppx?.info.digest).toBeDefined()
    const credential = await routeBoundCredential({
      accepted: challenge.accepts[0]!,
      extensions: routeBoundExtensions(challenge.extensions!),
      resource: challenge.resource,
    })

    const replayed = await route(post(new Uint8Array([0x7b, 0x7d]), credential))
    expect(replayed.status).toBe(402)
    expect(reached).toEqual([])

    const result = await route(post(body, credential))
    expect(result.status).toBe(200)
    expect(reached).toEqual(['verify', 'settle'])
  })

  test("a route with digest rejects a credential without `extensions.mppx` under `routeBinding: 'resource'`", async () => {
    const { mppx, reached } = createMppx({ routeBinding: 'resource' })
    const route = mppx.evm.charge({ amount: '0.25', digest: true })
    const post = (body: string, credential?: string) =>
      new Request(url, {
        body,
        ...(credential ? { headers: { [x402_Types.paymentSignatureHeader]: credential } } : {}),
        method: 'POST',
      })

    const challenged = await route(post('{"prompt":"hello"}'))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)

    const result = await route(
      post(
        '{"prompt":"other"}',
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          resource: challenge.resource,
        }),
      ),
    )

    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    expect(readError(result.challenge)).toBe(
      'Payment verification failed: x402 payment payload does not bind the request body.',
    )
    expect(reached).toEqual([])
  })

  test("`routeBinding: 'required'` keeps a scoped charge mppx-only", async () => {
    const { mppx, reached } = createMppx({ routeBinding: 'required' })
    const route = mppx.evm.charge({ amount: '0.25', scope })

    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)

    const result = await route(
      request(
        url,
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          resource: challenge.resource,
        }),
      ),
    )

    expect(result.status).toBe(402)
    expect(reached).toEqual([])
  })

  test("`routeBinding: 'required'` leaves an unscoped charge payable", async () => {
    const { mppx, reached } = createMppx({ routeBinding: 'required' })
    const route = mppx.evm.charge({ amount: '0.25' })

    const challenged = await route(request('https://example.com/paid'))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)

    const result = await route(
      request(
        'https://example.com/paid',
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          resource: challenge.resource,
        }),
      ),
    )

    expect(result.status).toBe(200)
    expect(reached).toEqual(['verify', 'settle'])
  })
})

/** `Proxy` scopes every route, so third-party clients require the explicit resource mode. */
describe('x402 evm charge behind Proxy', () => {
  const origin = 'https://example.com'
  const basePath = '/__proxy'
  const serviceId = 'local_free'
  const proxyUrl = `${origin}${basePath}/${serviceId}/free`

  function createProxy() {
    const { mppx, reached } = createMppx({ routeBinding: 'resource' })
    const proxy = Proxy.create({
      basePath,
      async fetch() {
        return Response.json({ free: true })
      },
      services: [
        {
          id: serviceId,
          baseUrl: origin,
          routes: { 'GET /free': mppx.charge({ amount: '0.25' }) },
        },
      ],
    })
    return { proxy, reached }
  }

  test("is payable by a third-party client with `routeBinding: 'resource'`", async () => {
    const { proxy, reached } = createProxy()

    const challenged = await proxy.fetch(request(proxyUrl))
    expect(challenged.status).toBe(402)
    const challenge = readChallenge(challenged)

    // No `scope` is set anywhere; `Proxy` derived one, and the challenge carries
    // it as route metadata.
    expect(challenge.extensions?.mppx?.info).toMatchObject({
      _mppx_scope: `GET ${basePath}/${serviceId}/free`,
      method: 'GET',
    })

    const response = await proxy.fetch(
      request(
        proxyUrl,
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          resource: challenge.resource,
        }),
      ),
    )

    expect(response.status).toBe(200)
    expect(reached).toEqual(['verify', 'settle'])
    expect(response.headers.get(x402_Types.paymentResponseHeader)).toBeTruthy()
  })
})

describe('x402 evm charge facilitator extra and payTo', () => {
  const depositAddress = privateKeyToAccount(`0x${'77'.repeat(32)}`).address
  const tempoPayout = '0x5555555555555555555555555555555555555555'

  /** A facilitator that publishes its own payTo, and records what it was asked to settle. */
  function createDepositFacilitator(options?: {
    extensions?: Record<string, unknown> | undefined
    payTo?: string | undefined
  }) {
    const settled: x402_Types.PaymentRequirements[] = []
    let supportedCalls = 0
    return {
      settled,
      supportedCalls: () => supportedCalls,
      facilitator: {
        async verify() {
          return { isValid: true }
        },
        async settle(_payload: PaymentPayload, requirements: x402_Types.PaymentRequirements) {
          settled.push(requirements)
          return {
            network: requirements.network,
            success: true,
            transaction,
            ...(options?.extensions ? { extensions: options.extensions } : {}),
          }
        },
        async supported() {
          supportedCalls++
          return {
            kinds: [
              { network: 'eip155:1', scheme: 'exact', x402Version: 2, extra: { payTo: recipient } },
              {
                network: 'eip155:84532',
                scheme: 'exact',
                x402Version: 2,
                extra:
                  options?.payTo === undefined
                    ? { payTo: depositAddress }
                    : { payTo: options.payTo },
              },
            ],
          }
        },
      } satisfies x402_Types.Facilitator,
    }
  }

  test('x402.extra reaches the payment requirements and settlement', async () => {
    const { facilitator, settled } = createDepositFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient: depositAddress,
          x402: { facilitator, extra: { tempoSettlement: tempoPayout } },
        }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25' })

    const challenged = await route(request('https://example.com/paid'))
    if (challenged.status !== 402) throw new Error()
    const accepted = readChallenge(challenged.challenge).accepts[0]!
    expect(accepted.payTo).toBe(depositAddress)
    expect(accepted.extra).toEqual({
      assetTransferMethod: 'eip3009',
      name: 'USDC',
      tempoSettlement: tempoPayout,
      version: '2',
    })

    const result = await route(
      request('https://example.com/paid', await thirdPartyCredential({ accepted })),
    )
    expect(result.status).toBe(200)
    expect(settled[0]!.extra?.tempoSettlement).toBe(tempoPayout)
  })

  test('x402.extra with undefined values stays payable', async () => {
    const { facilitator, settled } = createDepositFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient: depositAddress,
          x402: { facilitator, extra: { routingHint: undefined, tempoSettlement: tempoPayout } },
        }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25' })
    const challenged = await route(request('https://example.com/paid'))
    if (challenged.status !== 402) throw new Error()
    const accepted = readChallenge(challenged.challenge).accepts[0]!
    expect('routingHint' in accepted.extra!).toBe(false)
    const result = await route(
      request('https://example.com/paid', await thirdPartyCredential({ accepted })),
    )
    expect(result.status).toBe(200)
    expect(settled[0]!.extra).not.toHaveProperty('routingHint')
  })

  test('x402.extra cannot override the asset transfer fields', async () => {
    const { facilitator } = createDepositFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          x402: { facilitator, extra: { name: 'Fake', version: '9', assetTransferMethod: 'x' } },
        }),
      ],
      secretKey,
    })
    const challenged = await mppx.evm.charge({ amount: '0.25' })(
      request('https://example.com/paid'),
    )
    if (challenged.status !== 402) throw new Error()
    expect(readChallenge(challenged.challenge).accepts[0]!.extra).toEqual({
      assetTransferMethod: 'eip3009',
      name: 'USDC',
      version: '2',
    })
  })

  test('evm.facilitatorPayTo() reads the recipient from the facilitator', async () => {
    const { facilitator, settled, supportedCalls } = createDepositFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient: await evm.facilitatorPayTo(facilitator, { network: 'eip155:84532' }),
          x402: { facilitator, extra: { tempoSettlement: tempoPayout } },
        }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25' })

    const challenged = await route(request('https://example.com/paid'))
    if (challenged.status !== 402) throw new Error()
    const accepted = readChallenge(challenged.challenge).accepts[0]!
    expect(accepted.payTo).toBe(depositAddress)

    const result = await route(
      request('https://example.com/paid', await thirdPartyCredential({ accepted })),
    )
    expect(result.status).toBe(200)
    expect(settled[0]!.payTo).toBe(depositAddress)
    expect(settled[0]!.extra?.tempoSettlement).toBe(tempoPayout)
    // Once for payTo at startup, once to check the network before the first offer.
    expect(supportedCalls()).toBe(2)
  })

  test('facilitator settle extensions reach the Receipt and PAYMENT-RESPONSE', async () => {
    const extensions = {
      tempoSettlement: {
        network: 'eip155:4217',
        payoutId: 'payout_1',
        status: 'submitted',
        transaction: '0x' + '9'.repeat(64),
      },
    }
    const { facilitator } = createDepositFacilitator({ extensions })
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient: depositAddress,
          x402: { facilitator, extra: { tempoSettlement: tempoPayout } },
        }),
      ],
      secretKey,
    })
    const receipts: Receipt.Receipt[] = []
    mppx.on('payment.success', ({ receipt }) => void receipts.push(receipt as Receipt.Receipt))
    const route = mppx.evm.charge({ amount: '0.25' })

    const challenged = await route(request('https://example.com/paid'))
    if (challenged.status !== 402) throw new Error()
    const accepted = readChallenge(challenged.challenge).accepts[0]!
    const result = await route(
      request('https://example.com/paid', await thirdPartyCredential({ accepted })),
    )
    if (result.status !== 200) throw new Error()

    expect(receipts[0]!.extensions).toEqual(extensions)
    const response = result.withReceipt(Response.json({ ok: true }))
    const paymentResponse = x402_Header.decodePaymentResponse(
      response.headers.get(x402_Types.paymentResponseHeader)!,
    )
    expect(paymentResponse.transaction).toBe(transaction)
    expect(paymentResponse.extensions).toEqual(extensions)
  })

  test('PAYMENT-RESPONSE omits extensions when the facilitator returns none', async () => {
    const { facilitator } = createDepositFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({ currencies: [evm.assets.baseSepolia.USDC], recipient, x402: { facilitator } }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25' })

    const challenged = await route(request('https://example.com/paid'))
    if (challenged.status !== 402) throw new Error()
    const accepted = readChallenge(challenged.challenge).accepts[0]!
    const result = await route(
      request('https://example.com/paid', await thirdPartyCredential({ accepted })),
    )
    if (result.status !== 200) throw new Error()

    const response = result.withReceipt(Response.json({ ok: true }))
    const paymentResponse = x402_Header.decodePaymentResponse(
      response.headers.get(x402_Types.paymentResponseHeader)!,
    )
    expect(paymentResponse).not.toHaveProperty('extensions')
  })

  test('evm.facilitatorPayTo() fails when the facilitator publishes no payTo', async () => {
    const { facilitator } = createDepositFacilitator({ payTo: 'nope' })
    await expect(evm.facilitatorPayTo(facilitator, { network: 'eip155:84532' })).rejects.toThrow(
      /publishes no payTo/,
    )
  })
})

describe('x402 evm charge rejections without a Challenge', () => {
  test('more than one Payment credential gets 400 without an x402 offer', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25' })

    const result = await route(
      new Request('https://example.com/paid', {
        headers: { Authorization: 'Payment a, Payment b' },
      }),
    )

    expect(result.status).toBe(402)
    if (result.status !== 402) throw new Error()
    expect(result.challenge.status).toBe(400)
    expect(result.challenge.headers.has('WWW-Authenticate')).toBe(false)
    expect(result.challenge.headers.has(x402_Types.paymentRequiredHeader)).toBe(false)
    expect(reached).toEqual([])
  })
})

describe('x402 evm charge extensions', () => {
  const url = 'https://example.com/paid-scoped'
  const bazaar = {
    info: { input: { method: 'GET', type: 'http' }, output: { type: 'json' } },
    schema: { type: 'object' },
  }

  /** A facilitator that records the payment payloads it was asked to verify and settle. */
  function createRecordingFacilitator() {
    const payloads: { verify: PaymentPayload[]; settle: PaymentPayload[] } = {
      settle: [],
      verify: [],
    }
    return {
      payloads,
      facilitator: {
        async verify(payload: PaymentPayload) {
          payloads.verify.push(payload)
          return { isValid: true }
        },
        async settle(payload: PaymentPayload, requirements: x402_Types.PaymentRequirements) {
          payloads.settle.push(payload)
          return { network: requirements.network, success: true, transaction }
        },
      },
    }
  }

  test('x402.extensions are declared beside the route binding and reach the facilitator', async () => {
    const { facilitator, payloads } = createRecordingFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          // A declared `mppx` extension can't replace the route binding.
          x402: { extensions: { bazaar, mppx: bazaar }, facilitator },
        }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25', scope: 'GET /paid-scoped' })

    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)
    expect(challenge.extensions?.bazaar).toEqual(bazaar)
    expect(challenge.extensions?.mppx?.info).toMatchObject({ method: 'GET' })

    const extensions = routeBoundExtensions(challenge.extensions!)
    const result = await route(
      request(
        url,
        await routeBoundCredential({
          accepted: challenge.accepts[0]!,
          extensions,
          resource: challenge.resource,
        }),
      ),
    )

    expect(result.status).toBe(200)
    for (const payload of [payloads.verify[0], payloads.settle[0]]) {
      expect(payload?.extensions).toEqual(extensions)
      expect(payload?.resource).toEqual({ url })
    }
  })

  test("the facilitator gets a third-party client's echoed extensions and resource", async () => {
    const { facilitator, payloads } = createRecordingFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({ currencies: [evm.assets.baseSepolia.USDC], recipient, x402: { facilitator } }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25' })

    const challenged = await route(request('https://example.com/paid'))
    if (challenged.status !== 402) throw new Error()
    const accepted = readChallenge(challenged.challenge).accepts[0]!
    const resource = { description: 'A paid route.', url: 'https://example.com/paid' }
    const result = await route(
      request(
        'https://example.com/paid',
        await thirdPartyCredential({ accepted, extensions: { bazaar }, resource }),
      ),
    )

    expect(result.status).toBe(200)
    for (const payload of [payloads.verify[0], payloads.settle[0]]) {
      expect(payload?.extensions).toEqual({ bazaar })
      expect(payload?.resource).toEqual(resource)
    }
  })
  test('a payload that echoes extensions without a resource reaches the facilitator with the route resource', async () => {
    const { facilitator, payloads } = createRecordingFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({ currencies: [evm.assets.baseSepolia.USDC], recipient, x402: { facilitator } }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25' })

    const challenged = await route(request('https://example.com/paid'))
    if (challenged.status !== 402) throw new Error()
    const accepted = readChallenge(challenged.challenge).accepts[0]!
    const result = await route(
      request(
        'https://example.com/paid',
        await thirdPartyCredential({ accepted, extensions: { bazaar } }),
      ),
    )

    expect(result.status).toBe(200)
    for (const payload of [payloads.verify[0], payloads.settle[0]]) {
      expect(payload?.extensions).toEqual({ bazaar })
      expect(payload?.resource).toEqual({ url: 'https://example.com/paid' })
    }
  })

  test('the facilitator does not get an echoed SIWX extension, which holds the query string', async () => {
    const { facilitator, payloads } = createRecordingFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          x402: {
            extensions: { bazaar },
            facilitator,
            siwx: { grant: () => false, origin: 'https://example.com', store: Store.memory() },
          },
        }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25' })
    const queried = 'https://example.com/paid?q=private&token=abc'

    const challenged = await route(request(queried))
    if (challenged.status !== 402) throw new Error()
    const paymentRequired = readChallenge(challenged.challenge)
    expect(paymentRequired.extensions?.['sign-in-with-x']?.info.uri).toContain('token=abc')
    // A spec-compliant client echoes every extension the challenge declared.
    const result = await route(
      request(
        queried,
        await thirdPartyCredential({
          accepted: paymentRequired.accepts[0]!,
          extensions: paymentRequired.extensions,
          resource: paymentRequired.resource,
        }),
      ),
    )

    expect(result.status).toBe(200)
    expect(payloads.verify).toHaveLength(1)
    expect(payloads.settle).toHaveLength(1)
    for (const payload of [payloads.verify[0], payloads.settle[0]]) {
      expect(Object.keys(payload?.extensions ?? {}).sort()).toEqual(['bazaar', 'mppx'])
      expect(JSON.stringify(payload)).not.toContain('token=abc')
    }
  })

  test('the facilitator gets the resource without the request query string', async () => {
    const { facilitator, payloads } = createRecordingFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({ currencies: [evm.assets.baseSepolia.USDC], recipient, x402: { facilitator } }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25' })
    const queried = 'https://example.com/paid?q=private&token=abc#section'

    const challenged = await route(request(queried))
    if (challenged.status !== 402) throw new Error()
    const paymentRequired = readChallenge(challenged.challenge)
    const accepted = paymentRequired.accepts[0]!
    const resource = { description: 'A paid route.', url: paymentRequired.resource.url }
    const result = await route(
      request(queried, await thirdPartyCredential({ accepted, extensions: { bazaar }, resource })),
    )

    expect(result.status).toBe(200)
    expect(payloads.verify).toHaveLength(1)
    expect(payloads.settle).toHaveLength(1)
    for (const payload of [payloads.verify[0], payloads.settle[0]]) {
      expect(payload?.resource).toEqual({
        description: 'A paid route.',
        url: 'https://example.com/paid',
      })
    }
  })

  test('composed offers keep every offer when only one declares x402.extensions', async () => {
    const { facilitator } = createRecordingFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          x402: { extensions: { bazaar }, facilitator },
        }),
        evm({ currencies: [evm.assets.base.USDC], recipient, x402: { facilitator } }),
      ],
      secretKey,
    })
    const result = await mppx.compose(
      [mppx.methods[0]!, { amount: '0.25' }],
      [mppx.methods[1]!, { amount: '0.25' }],
    )(request('https://example.com/paid'))
    if (result.status !== 402) throw new Error()
    const paymentRequired = readChallenge(result.challenge)
    expect(paymentRequired.error).not.toContain('Cannot merge')
    expect(paymentRequired.accepts.map((offer) => offer.network)).toEqual([
      'eip155:84532',
      'eip155:8453',
    ])
    expect(paymentRequired.extensions?.bazaar).toEqual(bazaar)
  })

  test('composed offers that declare the same extension differently are not merged', async () => {
    const { facilitator } = createRecordingFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          x402: { extensions: { bazaar }, facilitator },
        }),
        evm({
          currencies: [evm.assets.base.USDC],
          recipient,
          x402: { extensions: { bazaar: { ...bazaar, schema: {} } }, facilitator },
        }),
      ],
      secretKey,
    })
    const result = await mppx.compose(
      [mppx.methods[0]!, { amount: '0.25' }],
      [mppx.methods[1]!, { amount: '0.25' }],
    )(request('https://example.com/paid'))
    if (result.status !== 402) throw new Error()
    const paymentRequired = readChallenge(result.challenge)
    expect(paymentRequired.error).toContain('Cannot merge')
    expect(paymentRequired.accepts).toHaveLength(1)
  })
})

describe('x402 evm charge Tempo facilitator recipient binding (nonce-v1)', () => {
  const tempoSettlement = '0x5555555555555555555555555555555555555555'
  const salt = `0x${'cd'.repeat(32)}` as const

  function create() {
    const payloads: { verify: PaymentPayload[]; settle: PaymentPayload[] } = {
      settle: [],
      verify: [],
    }
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          x402: {
            extra: { tempoSettlement, tempoSettlementBinding: 'nonce-v1' },
            facilitator: {
              async verify(payload: PaymentPayload) {
                payloads.verify.push(payload)
                return { isValid: true }
              },
              async settle(payload: PaymentPayload, requirements: x402_Types.PaymentRequirements) {
                payloads.settle.push(payload)
                return { network: requirements.network, success: true, transaction }
              },
            },
          },
        }),
      ],
      secretKey,
    })
    return { mppx, payloads }
  }

  test('forwards the buyer salt to verify and settle', async () => {
    const { mppx, payloads } = create()
    const route = mppx.evm.charge({ amount: '0.25' })
    const challenged = await route(request('https://example.com/paid'))
    if (challenged.status !== 402) throw new Error()
    const accepted = readChallenge(challenged.challenge).accepts[0]!
    const nonce = TempoSettlement.nonce({ chainId: 84532, recipient: tempoSettlement, salt })

    const result = await route(
      request(
        'https://example.com/paid',
        await thirdPartyCredential({ accepted, nonce, tempoSettlementSalt: salt }),
      ),
    )

    expect(result.status).toBe(200)
    for (const payload of [payloads.verify[0], payloads.settle[0]]) {
      if (!payload || !('authorization' in payload.payload)) throw new Error()
      expect(payload.payload.tempoSettlementSalt).toBe(salt)
      expect(payload.payload.authorization.nonce).toBe(nonce)
    }
  })

  test('a scoped charge accepts a commitment salted with the route-bound nonce', async () => {
    const { mppx, payloads } = create()
    const url = 'https://example.com/paid-scoped'
    const route = mppx.evm.charge({ amount: '0.25', scope: 'GET /paid-scoped' })
    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)
    const accepted = challenge.accepts[0]!
    const extensions = routeBoundExtensions(challenge.extensions!)
    const routeNonce = RouteBinding.nonce({ accepted, extensions, resource: challenge.resource })

    // The route-bound nonce alone doesn't commit to the Tempo recipient.
    const unbound = await route(
      request(
        url,
        await routeBoundCredential({ accepted, extensions, resource: challenge.resource }),
      ),
    )
    expect(unbound.status).toBe(402)
    if (unbound.status !== 402) throw new Error()
    expect(readError(unbound.challenge)).toContain(
      'x402 authorization nonce does not match route binding',
    )

    const result = await route(
      request(
        url,
        await thirdPartyCredential({
          accepted,
          extensions,
          nonce: TempoSettlement.nonce({
            chainId: 84532,
            recipient: tempoSettlement,
            salt: routeNonce,
          }),
          resource: challenge.resource,
          tempoSettlementSalt: routeNonce,
        }),
      ),
    )
    expect(result.status).toBe(200)
    if (!('authorization' in payloads.settle[0]!.payload)) throw new Error()
    expect(payloads.settle[0]!.payload.tempoSettlementSalt).toBe(routeNonce)
  })
})

describe('x402 evm charge facilitator rejections', () => {
  const url = 'https://example.com/paid'
  const upstream =
    'The contract function "transferWithAuthorization" reverted with the following reason:\nERC20: transfer amount exceeds balance\n\nContract Call:\n  args: (0xabc, 0xdef, 10000)'

  async function pay(facilitator: {
    verify: () => Promise<x402_Types.VerifyResponse>
    settle: () => Promise<x402_Types.SettleResponse>
  }) {
    const mppx = Mppx.create({
      methods: [
        evm({ currencies: [evm.assets.baseSepolia.USDC], recipient, x402: { facilitator } }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25' })
    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)
    const result = await route(
      request(
        url,
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          resource: challenge.resource,
        }),
      ),
    )
    if (result.status !== 402) throw new Error()
    return { body: await result.challenge.text(), error: readError(result.challenge) }
  }

  test('a verify rejection shows the reason code, not the facilitator message', async () => {
    const { body, error } = await pay({
      async verify() {
        return { invalidMessage: upstream, invalidReason: 'insufficient_funds', isValid: false }
      },
      async settle() {
        throw new Error('unreachable')
      },
    })

    expect(error).toBe('Payment verification failed: insufficient_funds.')
    expect(body).not.toContain('transferWithAuthorization')
  })

  test('a verify rejection without a usable reason code shows a generic reason', async () => {
    const { body, error } = await pay({
      async verify() {
        return { invalidMessage: upstream, invalidReason: upstream, isValid: false }
      },
      async settle() {
        throw new Error('unreachable')
      },
    })

    expect(error).toBe('Payment verification failed: EVM facilitator verify failed.')
    expect(body).not.toContain('transferWithAuthorization')
  })

  test('a settle rejection shows the reason code, not the facilitator message', async () => {
    const { body, error } = await pay({
      async verify() {
        return { isValid: true }
      },
      async settle() {
        return {
          errorMessage: upstream,
          errorReason: 'transaction_failed',
          network: 'eip155:84532',
          success: false,
          transaction: '',
        }
      },
    })

    expect(error).toBe('Payment verification failed: transaction_failed.')
    expect(body).not.toContain('transferWithAuthorization')
  })
})

describe('x402 evm charge route options', () => {
  test('a "$" price fails when the route is defined, with a readable error', () => {
    const { mppx } = createMppx()
    expect(() => mppx.evm.charge({ amount: '$0.01' })).toThrow(
      'Invalid evm/charge route options. amount: Invalid amount "$0.01": use a decimal string like "0.01". Drop the "$": amounts are in units of the payment currency.',
    )
  })
})

describe('x402 evm charge facilitator network check', () => {
  const url = 'https://example.com/paid'

  function createRoute(
    supported: () => Promise<x402_Types.SupportedResponse>,
    options: { settle?: boolean; siwx?: boolean } = {},
  ) {
    const calls = { supported: 0 }
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          ...(options.settle && {
            settle: async () => ({ reference: `0x${'1'.repeat(64)}` }),
          }),
          x402: {
            facilitator: {
              ...createFacilitator().facilitator,
              async supported() {
                calls.supported++
                return supported()
              },
            },
            ...(options.siwx && {
              siwx: { grant: () => false, origin: 'https://example.com', store: Store.memory() },
            }),
          },
        }),
      ],
      secretKey,
    })
    return { calls, route: mppx.evm.charge({ amount: '0.25' }) }
  }

  async function offers(route: ReturnType<typeof createRoute>['route']) {
    const result = await route(request(url))
    if (result.status !== 402) throw new Error()
    return {
      mpp: result.challenge.headers.has('WWW-Authenticate'),
      x402: result.challenge.headers.has(x402_Types.paymentRequiredHeader),
    }
  }

  test('withholds the x402 offer on a network the facilitator does not support, and says why', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { route } = createRoute(async () => ({
        kinds: [{ network: 'eip155:8453', scheme: 'exact', x402Version: 2 }],
      }))
      expect(await offers(route)).toEqual({ mpp: true, x402: false })
      expect(error).toHaveBeenCalledWith(
        'mppx: the x402 facilitator does not support exact payments on eip155:84532, so routes on it offer no x402 payment. It supports: eip155:8453.',
      )
    } finally {
      error.mockRestore()
    }
  })

  test('asks once for a route offering several currencies on one facilitator', async () => {
    let calls = 0
    let release!: () => void
    const answered = new Promise<void>((resolve) => {
      release = resolve
    })
    const second = defineToken({
      addresses: { 84532: `0x${'2'.repeat(40)}` },
      currency: 'USD',
      decimals: 6,
    })
    const mppx = Mppx.create({
      methods: evm({
        authorization: { name: 'USDC', version: '2' },
        chainId: 84532,
        currencies: [evm.assets.baseSepolia.USDC, second],
        recipient,
        x402: {
          facilitator: {
            ...createFacilitator().facilitator,
            async supported() {
              calls++
              await answered
              return { kinds: [{ network: 'eip155:84532', scheme: 'exact', x402Version: 2 }] }
            },
          },
        },
      }),
      secretKey,
    })
    const pending = mppx.charge({ amount: '0.25' })(request(url))
    release()
    const result = await pending
    if (result.status !== 402) throw new Error()
    expect(readChallenge(result.challenge).accepts).toHaveLength(2)
    expect(calls).toBe(1)
  })

  test('uses a facilitator swapped into reused options', async () => {
    const asked: string[] = []
    const facilitatorNamed = (name: string) => ({
      ...createFacilitator().facilitator,
      async supported() {
        asked.push(name)
        return { kinds: [{ network: 'eip155:84532', scheme: 'exact' as const, x402Version: 2 }] }
      },
    })
    const x402: evm.Parameters['x402'] = { facilitator: facilitatorNamed('old') }
    const build = () =>
      Mppx.create({
        methods: [
          evm({
            authorization: { name: 'USDC', version: '2' },
            chainId: 84532,
            currencies: [evm.assets.baseSepolia.USDC],
            recipient,
            x402,
          }),
        ],
        secretKey,
      })
    await build().charge({ amount: '0.25' })(request(url))
    x402!.facilitator = facilitatorNamed('new')
    await build().charge({ amount: '0.25' })(request(url))
    expect(asked).toEqual(['old', 'new'])
  })

  test('counts only x402 v2 exact kinds', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const { route } = createRoute(async () => ({
        kinds: [{ network: 'eip155:84532', scheme: 'exact', x402Version: 1 }],
      }))
      expect(await offers(route)).toEqual({ mpp: true, x402: false })
    } finally {
      error.mockRestore()
    }
  })

  test('asks again a minute after an unsupported answer', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      let network = 'eip155:8453'
      const { calls, route } = createRoute(async () => ({
        kinds: [{ network, scheme: 'exact', x402Version: 2 }],
      }))
      expect((await offers(route)).x402).toBe(false)
      network = 'eip155:84532'
      expect((await offers(route)).x402).toBe(false)
      expect(calls.supported).toBe(1)
      vi.advanceTimersByTime(60_001)
      expect((await offers(route)).x402).toBe(true)
      expect(calls.supported).toBe(2)
    } finally {
      vi.useRealTimers()
      error.mockRestore()
    }
  })

  test('offers a supported network and asks the facilitator once', async () => {
    const { calls, route } = createRoute(async () => ({
      kinds: [{ network: 'eip155:84532', scheme: 'exact', x402Version: 2 }],
    }))

    expect(await offers(route)).toEqual({ mpp: true, x402: true })
    expect(await offers(route)).toEqual({ mpp: true, x402: true })
    expect(calls.supported).toBe(1)
  })

  test('still offers when GET /supported fails or is unreadable, and asks again a minute later', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      let fail = true
      const { calls, route } = createRoute(async () => {
        if (fail) throw new Error('facilitator unavailable')
        return {} as x402_Types.SupportedResponse
      })

      expect((await offers(route)).x402).toBe(true)
      expect((await offers(route)).x402).toBe(true)
      expect(calls.supported).toBe(1)
      fail = false
      vi.advanceTimersByTime(60_001)
      expect((await offers(route)).x402).toBe(true)
      expect(calls.supported).toBe(2)
    } finally {
      vi.useRealTimers()
    }
  })

  test('still offers when GET /supported hangs, and waits for it once a minute at most', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    try {
      const { calls, route } = createRoute(() => new Promise(() => {}))
      const result = offers(route)
      await vi.advanceTimersByTimeAsync(5_000)
      expect((await result).x402).toBe(true)
      // The next 402 goes out without waiting on the facilitator again.
      expect((await offers(route)).x402).toBe(true)
      expect(calls.supported).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  test('keeps the x402 offer on a SIWX route, which carries the sign-in challenge', async () => {
    const { calls, route } = createRoute(
      async () => ({ kinds: [{ network: 'eip155:8453', scheme: 'exact', x402Version: 2 }] }),
      { siwx: true },
    )
    const result = await route(request(url))
    if (result.status !== 402) throw new Error()
    const required = x402_Header.decodePaymentRequired(
      result.challenge.headers.get(x402_Types.paymentRequiredHeader)!,
    )
    expect(Object.keys(required.extensions ?? {})).toContain('sign-in-with-x')
    expect(calls.supported).toBe(0)
  })

  test('skips the check when the route settles without the facilitator', async () => {
    const { calls, route } = createRoute(
      async () => ({ kinds: [{ network: 'eip155:8453', scheme: 'exact', x402Version: 2 }] }),
      { settle: true },
    )
    expect((await offers(route)).x402).toBe(true)
    expect(calls.supported).toBe(0)
  })
})

describe('x402 evm charge with settle: after-handler', () => {
  const url = 'https://example.com/paid'

  async function paidRequest(route: (input: Request) => Promise<any>) {
    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)
    return request(
      url,
      await thirdPartyCredential({
        accepted: challenge.accepts[0]!,
        nonce: randomNonce(),
        resource: challenge.resource,
      }),
    )
  }

  // Claims are shared by every route in the process, so each test signs its own authorization.
  function randomNonce() {
    return `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('')}` as const
  }

  test('settles only when the handler succeeds', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })

    const result = await route(await paidRequest(route))
    expect(result.status).toBe(200)
    if (result.status !== 200) throw new Error()
    expect(reached).toEqual(['verify'])

    const response = await result.withReceipt(Response.json({ ok: true }))
    expect(response.status).toBe(200)
    expect(response.headers.get('payment-receipt')).toBeTruthy()
    expect(reached).toEqual(['verify', 'verify', 'settle'])
  })

  test('charges nothing when the handler fails', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })

    const result = await route(await paidRequest(route))
    if (result.status !== 200) throw new Error()
    const response = await result.withReceipt(new Response('boom', { status: 500 }))

    expect(response.status).toBe(500)
    expect(response.headers.get('payment-receipt')).toBeNull()
    expect(response.headers.get('cache-control')).toBe('private')
    expect(await response.text()).toBe('boom')
    expect(reached).toEqual(['verify'])
  })

  test('answers a 402 when settlement fails after the handler', async () => {
    const reached: string[] = []
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          x402: {
            facilitator: {
              async verify() {
                reached.push('verify')
                return { isValid: true }
              },
              async settle(_payload: PaymentPayload, requirements: x402_Types.PaymentRequirements) {
                reached.push('settle')
                return {
                  errorReason: 'transaction_failed',
                  network: requirements.network,
                  success: false,
                  transaction: '',
                }
              },
            },
          },
        }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })

    const result = await route(await paidRequest(route))
    if (result.status !== 200) throw new Error()
    const response = await result.withReceipt(Response.json({ ok: true }))

    expect(response.status).toBe(402)
    expect(reached).toEqual(['verify', 'verify', 'settle'])
  })

  test('settles once when withReceipt is called twice', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })

    const result = await route(await paidRequest(route))
    if (result.status !== 200) throw new Error()
    await result.withReceipt(Response.json({ ok: true }))
    await result.withReceipt(Response.json({ ok: true }))

    expect(reached.filter((step) => step === 'settle')).toEqual(['settle'])
  })

  test('withReceipt() without a response does not settle', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })

    const result = await route(await paidRequest(route))
    if (result.status !== 200) throw new Error()
    expect(() => (result.withReceipt as () => unknown)()).toThrow(
      'withReceipt() requires a response argument',
    )
    expect(reached).toEqual(['verify'])
  })

  test('one Credential runs the handler once', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })
    const paid = await paidRequest(route)

    const first = await route(paid.clone())
    if (first.status !== 200) throw new Error()
    // A concurrent copy can't run the handler while the first is in flight.
    expect((await route(paid.clone())).status).toBe(402)
    expect((await first.withReceipt(Response.json({ ok: true }))).status).toBe(200)
    // Nor can a copy sent after it settled.
    expect((await route(paid.clone())).status).toBe(402)
    expect(reached.filter((step) => step === 'settle')).toEqual(['settle'])
  })

  test('one Credential runs the handler once when middleware defines the route per request', async () => {
    const { mppx } = createMppx()
    // Hono, Express, Next.js and Elysia configure the route again on every request.
    const define = () => mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })
    const paid = await paidRequest(define())

    const first = await define()(paid.clone())
    if (first.status !== 200) throw new Error()
    expect((await define()(paid.clone())).status).toBe(402)
  })

  test('a copy with its hex in another case runs the handler once', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })
    const paid = await paidRequest(route)

    const first = await route(paid.clone())
    if (first.status !== 200) throw new Error()
    const header = paid.headers.get(x402_Types.paymentSignatureHeader)!
    const payload = JSON.parse(Buffer.from(header, 'base64').toString())
    payload.payload.signature = `0x${payload.payload.signature.slice(2).toUpperCase()}`
    const copy = request(url, Buffer.from(JSON.stringify(payload)).toString('base64'))
    expect((await route(copy)).status).toBe(402)
    // Refused before it was checked, so the handler never ran for it.
    expect(reached).toEqual(['verify'])
  })

  test('a copy with a re-encoded validAfter runs the handler once', async () => {
    const { mppx, reached } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })
    const paid = await paidRequest(route)

    const first = await route(paid.clone())
    if (first.status !== 200) throw new Error()
    const header = paid.headers.get(x402_Types.paymentSignatureHeader)!
    const payload = JSON.parse(Buffer.from(header, 'base64').toString())
    payload.payload.authorization.validAfter = `00${payload.payload.authorization.validAfter}`
    const copy = request(url, Buffer.from(JSON.stringify(payload)).toString('base64'))
    expect((await route(copy)).status).toBe(402)
    expect(reached).toEqual(['verify'])
  })

  test('refuses a method with a credentialGrace', () => {
    const { facilitator } = createFacilitator()
    const [charge] = [
      evm({ currencies: [evm.assets.baseSepolia.USDC], recipient, x402: { facilitator } }),
    ].flat()
    const method = Method.toServer(charge!, { ...charge, credentialGrace: () => 30_000 } as never)
    const mppx = Mppx.create({ methods: [method], secretKey }) as unknown as {
      evm: { charge(options: object): unknown }
    }
    expect(() => mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })).toThrow(
      "settle: 'after-handler' doesn't support credentialGrace.",
    )
  })

  test('refuses an authorization that expires before it could settle', async () => {
    const { facilitator, reached } = createFacilitator()
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          x402: { facilitator, maxTimeoutSeconds: 30 },
        }),
      ],
      secretKey,
    })
    expect(() => mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })).toThrow(
      'needs x402 maxTimeoutSeconds of at least 120, but the evm charge has 30',
    )
    // A Credential signed for less than the route requires is refused before verification.
    const { mppx: other, reached: otherReached } = createMppx()
    const route = other.evm.charge({ amount: '0.25', settle: 'after-handler' })
    const challenged = await route(request(url))
    if (challenged.status !== 402) throw new Error()
    const challenge = readChallenge(challenged.challenge)
    const result = await route(
      request(
        url,
        await thirdPartyCredential({
          accepted: { ...challenge.accepts[0]!, maxTimeoutSeconds: 30 },
          nonce: randomNonce(),
          resource: challenge.resource,
        }),
      ),
    )
    expect(result.status).toBe(402)
    expect(reached).toEqual([])
    expect(otherReached).toEqual([])
  })

  test('refuses a custom settle function and an unknown settle value', () => {
    const custom = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          async settle() {
            return { reference: `0x${'00'.repeat(32)}` }
          },
        } as never),
      ],
      secretKey,
    })
    expect(() => custom.evm.charge({ amount: '0.25', settle: 'after-handler' })).toThrow(
      "evm/charge can't settle after the handler",
    )
    const { mppx } = createMppx()
    expect(() => mppx.evm.charge({ amount: '0.25', settle: 'after_handler' } as never)).toThrow(
      'Invalid settle option "after_handler"',
    )
  })

  test('a failed handler frees the Credential for a retry', async () => {
    const { mppx } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })
    const paid = await paidRequest(route)

    const first = await route(paid.clone())
    if (first.status !== 200) throw new Error()
    await first.withReceipt(new Response('boom', { status: 500 }))
    const retry = await route(paid.clone())
    expect(retry.status).toBe(200)
  })

  test('cancels the handler body when settlement fails', async () => {
    const mppx = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          x402: {
            facilitator: {
              ...createFacilitator().facilitator,
              async settle(_payload: PaymentPayload, requirements: x402_Types.PaymentRequirements) {
                return {
                  errorReason: 'transaction_failed',
                  network: requirements.network,
                  success: false,
                  transaction: '',
                }
              },
            },
          },
        }),
      ],
      secretKey,
    })
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })
    const result = await route(await paidRequest(route))
    if (result.status !== 200) throw new Error()
    let cancelled = false
    const body = new ReadableStream({
      cancel() {
        cancelled = true
      },
    })
    expect((await result.withReceipt(new Response(body))).status).toBe(402)
    expect(cancelled).toBe(true)
  })

  test('compose() and Mppx.toNodeListener refuse it', async () => {
    const { mppx } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })
    expect(() =>
      mppx.compose(['evm/charge', { amount: '0.25', settle: 'after-handler' }] as never),
    ).toThrow("compose() doesn't support routes with settle: 'after-handler' yet.")

    const listener = Mppx.toNodeListener(route as never)
    let error: unknown
    const server = await Http.createServer(async (req, res) => {
      try {
        await listener(req, res)
      } catch (e) {
        error = e
      }
      if (!res.headersSent) res.end()
    })
    try {
      const challenge = readChallenge(await fetch(server.url))
      const paid = request(
        server.url,
        await thirdPartyCredential({
          accepted: challenge.accepts[0]!,
          resource: challenge.resource,
        }),
      )
      await fetch(server.url, { headers: paid.headers })
      expect(String(error)).toContain("Mppx.toNodeListener doesn't support settle: 'after-handler'")
    } finally {
      server.close()
    }
  })

  test("leaves a Method's own settle input in its request", async () => {
    const custom = Method.toServer(
      Method.from({
        name: 'custom',
        intent: 'charge',
        schema: {
          credential: { payload: z.object({ token: z.string() }) },
          request: z.object({ amount: z.string(), settle: z.string() }),
        },
      }),
      {
        async broadcast() {
          return {
            method: 'custom',
            reference: 'ref',
            status: 'success' as const,
            timestamp: new Date().toISOString(),
          }
        },
      },
    )
    const mppx = Mppx.create({ methods: [custom], secretKey })
    const result = await mppx.custom.charge({ amount: '1', settle: 'after-handler' })(request(url))
    if (result.status !== 402) throw new Error()
    expect(Challenge.fromResponse(result.challenge).request.settle).toBe('after-handler')
  })

  test('refuses sessions and intent handlers with several methods', () => {
    const other = Method.toServer(
      Method.from({
        name: 'custom',
        intent: 'charge',
        schema: {
          credential: { payload: z.object({ token: z.string() }) },
          request: z.object({ amount: z.string() }),
        },
      }),
      {
        async broadcast() {
          return {
            method: 'custom',
            reference: 'ref',
            status: 'success' as const,
            timestamp: new Date().toISOString(),
          }
        },
      },
    )
    const grouped = Mppx.create({
      methods: [
        evm({
          currencies: [evm.assets.baseSepolia.USDC],
          recipient,
          x402: { facilitator: createFacilitator().facilitator },
        }),
        other,
      ],
      secretKey,
    })
    expect(() => grouped.charge({ amount: '1', settle: 'after-handler' })).toThrow(
      "settle: 'after-handler' needs a route with one method, but charge() offers 2: evm/charge, custom/charge.",
    )

    const session = Method.toServer(
      Method.from({
        name: 'metered',
        intent: 'session',
        schema: {
          credential: { payload: z.object({ token: z.string() }) },
          request: z.object({ amount: z.string() }),
        },
      }),
      {
        async validate() {
          return {}
        },
        async broadcast() {
          return {
            method: 'metered',
            reference: 'ref',
            status: 'success' as const,
            timestamp: new Date().toISOString(),
          }
        },
        async verify() {
          return {
            method: 'metered',
            reference: 'ref',
            status: 'success' as const,
            timestamp: new Date().toISOString(),
          }
        },
      } as never,
    )
    const metered = Mppx.create({ methods: [session], secretKey })
    expect(() =>
      metered.metered.session({ amount: '1', settle: 'after-handler' } as never),
    ).toThrow(
      "metered/session can't settle after the handler: settle: 'after-handler' supports evm charges settled by an x402 facilitator only.",
    )
  })

  test('types withReceipt as async', async () => {
    const { mppx } = createMppx()
    const route = mppx.evm.charge({ amount: '0.25', settle: 'after-handler' })
    const result = await route(await paidRequest(route))
    if (result.status !== 200) throw new Error()
    expectTypeOf(result.withReceipt).returns.toEqualTypeOf<Promise<Response>>()
  })
})
