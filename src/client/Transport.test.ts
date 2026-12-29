import { runInNewContext } from 'node:vm'

import { Challenge, Constants, Credential, Mcp } from 'mppx'
import { Transport } from 'mppx/client'
import { Methods } from 'mppx/tempo'
import {
  Header as x402_Header,
  protocol as x402Protocol,
  Types as x402_Types,
  type PaymentRequired,
} from 'mppx/x402'
import { Base64 } from 'ox'
import { describe, expect, test } from 'vp/test'

import * as x402_ChallengeBrand from '../x402/internal/ChallengeBrand.js'

const realm = 'api.example.com'
const secretKey = 'test-secret-key'

const challenge = Challenge.fromMethod(Methods.charge, {
  realm,
  secretKey,
  expires: '2025-01-01T00:00:00.000Z',
  request: {
    amount: '0.001',
    currency: '0x20c0000000000000000000000000000000000001',
    decimals: 6,
    recipient: '0x742d35Cc6634C0532925a3b844Bc9e7595f8fE00',
  },
})

const credential = Credential.from({
  challenge,
  payload: { signature: '0xabc123', type: 'transaction' },
})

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
  resource: {
    url: 'https://api.example.com/x402',
  },
  x402Version: 2,
} satisfies PaymentRequired

const unsupportedSolanaAccept = {
  amount: '10000',
  asset: 'USDC',
  maxTimeoutSeconds: 60,
  network: 'solana:mainnet',
  payTo: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWdYqPxfowV5n2kg',
  scheme: 'exact',
}

const unsupportedSchemeAccept = {
  ...x402PaymentRequired.accepts[0]!,
  scheme: 'upto',
}

// Strict x402 encoding rejects unsupported accepts before the transport can filter them.
function encodeRawPaymentRequiredHeader(value: unknown): string {
  return Base64.fromString(JSON.stringify(value))
}

/** The HTTP transport with the x402 protocol added, as `mppx/x402` configures it. */
const http = () => Transport.http({ protocols: [x402Protocol()] })

describe('http', () => {
  describe('protocols', () => {
    const x402Response = () =>
      new Response(null, {
        headers: { 'PAYMENT-REQUIRED': x402_Header.encodePaymentRequired(x402PaymentRequired) },
        status: 402,
      })

    test('behavior: the default transport does not speak x402', async () => {
      const transport = Transport.http()

      expect(await transport.getChallenges(x402Response())).toEqual([])
      expect(transport.credentialHeaders).toEqual([])
      expect(transport.readReceipt?.(x402Response())).toBeUndefined()
    })

    test('behavior: the x402 protocol adds its offers, credential headers and receipts', async () => {
      const transport = http()

      expect(await transport.getChallenges(x402Response())).toHaveLength(1)
      expect(transport.credentialHeaders).toEqual(['PAYMENT-SIGNATURE', 'X-PAYMENT'])
      const settled = { network: 'eip155:8453', success: true, transaction: 'ref-1' }
      expect(
        transport.readReceipt?.(
          new Response(null, { headers: { 'PAYMENT-RESPONSE': btoa(JSON.stringify(settled)) } }),
        ),
      ).toEqual({ protocol: 'x402', raw: settled, reference: 'ref-1' })
    })

    test('behavior: an MPP credential purges the stale headers of every added protocol', () => {
      const request = {
        headers: { 'PAYMENT-SIGNATURE': 'stale', 'PAYMENT-REQUIRED': 'stale', 'X-Other': 'kept' },
      }
      const fresh = Credential.serialize(credential)

      const added = http().setCredential(request, fresh, { challenge })
      expect((added.headers as Headers).has('PAYMENT-SIGNATURE')).toBe(false)
      expect((added.headers as Headers).has('PAYMENT-REQUIRED')).toBe(false)
      expect((added.headers as Headers).get('X-Other')).toBe('kept')

      // Without the protocol, its headers are not this transport's to touch.
      const bare = Transport.http().setCredential(request, fresh, { challenge })
      expect((bare.headers as Headers).get('PAYMENT-SIGNATURE')).toBe('stale')
    })

    test('behavior: an added protocol never purges Authorization or Payment-Authorization whole', () => {
      const transport = Transport.http({
        protocols: [
          {
            getChallenges: () => [],
            setCredential: (request) => request,
            staleHeaders: ['Authorization', 'payment-authorization', 'X-Stale'],
          },
        ],
      })
      const selected = { ...challenge, header: Constants.Headers.paymentAuthorization }
      const kept = transport.setCredential(
        { headers: { Authorization: 'Bearer app', 'X-Stale': 'stale' } },
        Credential.serialize({ ...credential, challenge: selected }),
        { challenge: selected },
      )
      const headers = kept.headers as Headers
      expect(headers.get('Authorization')).toBe('Bearer app')
      expect(headers.get(Constants.Headers.paymentAuthorization)).toMatch(/^Payment /)
      expect(headers.has('X-Stale')).toBe(false)
    })

    test('behavior: a response is probed once, so a protocol that reads the body finds its offer in both calls', async () => {
      let reads = 0
      const transport = Transport.http({
        protocols: [
          {
            async getChallenges(response) {
              reads++
              await response.text()
              return [challenge]
            },
            setCredential: (request) => request,
          },
        ],
      })
      const response = new Response('offer', { status: 200 })

      expect(await transport.isPaymentRequired(response)).toBe(true)
      expect(await transport.getChallenges(response)).toEqual([challenge])
      expect(reads).toBe(1)
    })

    test('behavior: an added protocol may return a promise from another realm', async () => {
      const resolve = runInNewContext('(value) => Promise.resolve(value)')
      const transport = Transport.http({
        protocols: [
          { getChallenges: () => resolve([challenge]), setCredential: (request) => request },
        ],
      })
      const response = new Response(null, { status: 200 })

      expect(await transport.isPaymentRequired(response)).toBe(true)
      expect(await transport.getChallenges(response)).toEqual([challenge])
    })
  })

  describe('isPaymentRequired', () => {
    test.each([
      { expected: true, status: 402 },
      { expected: false, status: 200 },
      { expected: false, status: 401 },
    ])('returns $expected for $status response', ({ expected, status }) => {
      const response = new Response(null, { status })

      const transport = http()
      expect(transport.isPaymentRequired(response)).toBe(expected)
    })
  })

  describe('getChallenges', () => {
    test.each([
      {
        expectedIds: [challenge.id, 'alternate'],
        expectedMethods: ['tempo', 'stripe'],
        headers: () => ({
          'WWW-Authenticate': `${Challenge.serialize(challenge)}, ${Challenge.serialize({
            ...challenge,
            id: 'alternate',
            method: 'stripe' as const,
          })}`,
        }),
        name: 'Payment auth challenges',
      },
      {
        expectedIds: [`${x402_Types.syntheticChallengeIdPrefix}0`],
        expectedMethods: [x402_Types.paymentMethod],
        headers: () => ({
          'PAYMENT-REQUIRED': x402_Header.encodePaymentRequired(x402PaymentRequired),
        }),
        name: 'x402 challenges',
      },
      {
        expectedIds: [`${x402_Types.syntheticChallengeIdPrefix}0`],
        expectedMethods: [x402_Types.paymentMethod],
        headers: () => ({
          'PAYMENT-REQUIRED': x402_Header.encodePaymentRequired(x402PaymentRequired),
          'WWW-Authenticate': 'X402',
        }),
        name: 'x402 challenges behind a non-Payment WWW-Authenticate',
      },
      {
        expectedIds: [
          `${x402_Types.syntheticChallengeIdPrefix}0`,
          `${x402_Types.syntheticChallengeIdPrefix}1`,
        ],
        expectedMethods: [x402_Types.paymentMethod, x402_Types.paymentMethod],
        headers: () => ({
          'PAYMENT-REQUIRED': x402_Header.encodePaymentRequired({
            ...x402PaymentRequired,
            accepts: [
              x402PaymentRequired.accepts[0]!,
              {
                ...x402PaymentRequired.accepts[0]!,
                amount: '20000',
              },
            ],
          }),
        }),
        name: 'multiple x402 accepts',
      },
      {
        expectedIds: [challenge.id, `${x402_Types.syntheticChallengeIdPrefix}0`],
        expectedMethods: ['tempo', x402_Types.paymentMethod],
        headers: () => ({
          'PAYMENT-REQUIRED': x402_Header.encodePaymentRequired(x402PaymentRequired),
          'WWW-Authenticate': Challenge.serialize(challenge),
        }),
        name: 'Payment auth and x402 challenges when both are present',
      },
      {
        expectedIds: [`${x402_Types.syntheticChallengeIdPrefix}0`],
        expectedMethods: [x402_Types.paymentMethod],
        headers: () => ({
          'PAYMENT-REQUIRED': encodeRawPaymentRequiredHeader({
            ...x402PaymentRequired,
            accepts: [x402PaymentRequired.accepts[0]!, unsupportedSolanaAccept],
          }),
        }),
        name: 'x402 challenges filtered from mixed EVM and Solana accepts',
      },
      {
        expectedIds: [`${x402_Types.syntheticChallengeIdPrefix}0`],
        expectedMethods: [x402_Types.paymentMethod],
        headers: () => ({
          'PAYMENT-REQUIRED': encodeRawPaymentRequiredHeader({
            ...x402PaymentRequired,
            accepts: [x402PaymentRequired.accepts[0]!, unsupportedSchemeAccept],
          }),
        }),
        name: 'x402 challenges filtered from mixed exact and non-exact accepts',
      },
    ])('returns $name', async ({ expectedIds, expectedMethods, headers }) => {
      const transport = http()
      const response = new Response(null, {
        status: 402,
        headers: headers(),
      })
      const challenges = await transport.getChallenges(response)

      expect(challenges.map((entry) => entry.id)).toEqual(expectedIds)
      expect(challenges.map((entry) => entry.method)).toEqual(expectedMethods)
    })

    test.each([
      { resourceUrl: 'https://api.example.com/x402', responseUrl: '' },
      {
        resourceUrl: 'https://api.example.com/x402',
        responseUrl: 'http://api.example.com/x402',
      },
      {
        resourceUrl: 'https://api.example.com/x402',
        responseUrl: 'https://other.example.com/x402',
      },
      {
        resourceUrl: 'https://api.example.com/x402',
        responseUrl: 'https://api.example.com:8443/x402',
      },
      {
        resourceUrl: 'https://api.example.com/x402',
        responseUrl: 'https://api.example.com/other',
      },
      {
        resourceUrl: 'https://api.example.com/x402',
        responseUrl: 'https://api.example.com/x402',
      },
      {
        resourceUrl: 'https://api.example.com/x402',
        responseUrl: 'https://api.example.com/x402?summary=hello',
      },
      {
        resourceUrl: 'https://api.example.com/x402?summary=hello',
        responseUrl: 'https://api.example.com/x402?summary=world',
      },
      {
        resourceUrl: 'https://api.example.com/x402?summary=hello#details',
        responseUrl: 'https://api.example.com/x402',
      },
    ])(
      'accepts x402 resource $resourceUrl for response $responseUrl',
      async ({ resourceUrl, responseUrl }) => {
        const resource = { ...x402PaymentRequired.resource, url: resourceUrl }
        const response = new Response(null, {
          status: 402,
          headers: {
            'PAYMENT-REQUIRED': x402_Header.encodePaymentRequired({
              ...x402PaymentRequired,
              resource,
            }),
          },
        })
        Object.defineProperty(response, 'url', { value: responseUrl })

        const challenges = await http().getChallenges(response)

        expect(challenges).toHaveLength(1)
        expect(challenges[0]).toMatchObject({ realm, request: { resource } })
        expect(x402_ChallengeBrand.is(challenges[0])).toBe(true)
      },
    )

    test('returns Payment auth challenges when x402 accepts are unsupported', async () => {
      const transport = http()
      const response = new Response(null, {
        status: 402,
        headers: {
          'PAYMENT-REQUIRED': encodeRawPaymentRequiredHeader({
            ...x402PaymentRequired,
            accepts: [unsupportedSolanaAccept],
          }),
          'WWW-Authenticate': Challenge.serialize(challenge),
        },
      })

      const challenges = await transport.getChallenges(response)

      expect(challenges.map((entry) => entry.id)).toEqual([challenge.id])
      expect(challenges.map((entry) => entry.method)).toEqual(['tempo'])
    })

    test('returns no challenges when only unsupported x402 accepts are present', async () => {
      const transport = http()
      const response = new Response(null, {
        status: 402,
        headers: {
          'PAYMENT-REQUIRED': encodeRawPaymentRequiredHeader({
            ...x402PaymentRequired,
            accepts: [unsupportedSolanaAccept],
          }),
        },
      })

      const challenges = await transport.getChallenges(response)
      expect(challenges).toEqual([])
    })
  })

  describe('setCredential', () => {
    test.each([
      {
        challenge,
        credential: Credential.serialize(credential),
        expectedHeader: 'Authorization',
        expectedValue: Credential.serialize(credential),
        name: 'Payment auth credential for Payment auth challenge',
      },
      {
        challenge: { ...challenge, header: Constants.Headers.paymentAuthorization },
        credential: Credential.serialize(credential),
        expectedHeader: Constants.Headers.paymentAuthorization,
        expectedValue: Credential.serialize(credential),
        name: 'Payment auth credential for alternate credential header',
      },
      {
        challenge,
        credential: 'custom-credential',
        expectedHeader: 'Authorization',
        expectedValue: 'custom-credential',
        name: 'non-Payment credential for non-x402 challenge',
      },
      {
        challenge: undefined,
        credential: Credential.serialize({
          ...credential,
          challenge: { ...challenge, header: Constants.Headers.paymentAuthorization },
        }),
        expectedHeader: Constants.Headers.paymentAuthorization,
        expectedValue: Credential.serialize({
          ...credential,
          challenge: { ...challenge, header: Constants.Headers.paymentAuthorization },
        }),
        name: 'credential whose own challenge selects Payment-Authorization',
      },
      {
        challenge: undefined,
        credential: Credential.serialize(credential),
        expectedHeader: 'Authorization',
        expectedValue: Credential.serialize(credential),
        name: 'Payment auth credential without selected challenge',
      },
      {
        challenge: undefined,
        credential: 'custom-credential',
        expectedHeader: 'Authorization',
        expectedValue: 'custom-credential',
        name: 'credential without selected challenge',
      },
    ])('writes $name', ({ challenge, credential, expectedHeader, expectedValue }) => {
      const transport = http()

      const result = transport.setCredential({}, credential, { challenge })
      const headers = result.headers as Headers

      expect(headers.get(expectedHeader)).toBe(expectedValue)
    })

    test('clears a stale Payment credential from the field the new challenge does not select', () => {
      const transport = http()
      const stale = Credential.serialize({
        ...credential,
        challenge: { ...challenge, header: Constants.Headers.paymentAuthorization },
      })
      const fresh = Credential.serialize(credential)

      const result = transport.setCredential(
        { headers: { [Constants.Headers.paymentAuthorization]: stale } },
        fresh,
      )
      const headers = result.headers as Headers

      expect(headers.get('Authorization')).toBe(fresh)
      expect(headers.get(Constants.Headers.paymentAuthorization)).toBeNull()
    })

    test('drops only the Payment members of a credential field, in any case', () => {
      const transport = http()
      const fresh = Credential.serialize(credential)

      const result = transport.setCredential(
        {
          headers: {
            Authorization: 'payment stale',
            [Constants.Headers.paymentAuthorization]: 'Bearer app, PAYMENT stale',
          },
        },
        fresh,
      )
      const headers = result.headers as Headers

      expect(headers.get('Authorization')).toBe(fresh)
      expect(headers.get(Constants.Headers.paymentAuthorization)).toBe('Bearer app')
    })

    test('does not parse values that are not serialized credentials', () => {
      const transport = http()
      const value = `Payment${' '.repeat(60_000)}\n`

      const start = performance.now()
      transport.setCredential({}, value)
      expect(performance.now() - start).toBeLessThan(100)
    })

    test('keeps a non-Payment value in Payment-Authorization', () => {
      const transport = http()

      const result = transport.setCredential(
        { headers: { [Constants.Headers.paymentAuthorization]: 'Bearer app' } },
        Credential.serialize(credential),
      )
      const headers = result.headers as Headers

      expect(headers.get(Constants.Headers.paymentAuthorization)).toBe('Bearer app')
    })

    test('writes x402 credentials for x402 challenges from the same transport', () => {
      const transport = http()
      const [x402Challenge] = transport.getChallenges(
        new Response(null, {
          status: 402,
          headers: {
            'PAYMENT-REQUIRED': x402_Header.encodePaymentRequired(x402PaymentRequired),
          },
        }),
      ) as Challenge.Challenge[]

      const result = transport.setCredential({}, 'x402-signature', { challenge: x402Challenge })
      const headers = result.headers as Headers

      expect(headers.get('Authorization')).toBeNull()
      expect(headers.get(x402_Types.paymentSignatureHeader)).toBe('x402-signature')
    })

    test('does not treat unbranded Payment-auth challenges as x402', () => {
      const transport = http()
      const untrustedChallenge = Challenge.from({
        id: `${x402_Types.syntheticChallengeIdPrefix}0`,
        intent: x402_Types.exactIntent,
        method: x402_Types.paymentMethod,
        realm: 'api.example.com',
        request: x402PaymentRequired.accepts[0]!,
      })

      const result = transport.setCredential({}, 'credential', {
        challenge: untrustedChallenge,
      })
      const headers = result.headers as Headers

      expect(headers.get('Authorization')).toBe('credential')
      expect(headers.get(x402_Types.paymentSignatureHeader)).toBeNull()
    })

    test('routes JSON-RPC requests with native 402 challenges through Authorization', () => {
      const transport = http()
      const jsonRpcRequest = {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {} }),
      } satisfies RequestInit
      const [nativeChallenge] = transport.getChallenges(
        new Response(null, {
          status: 402,
          headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
        }),
        jsonRpcRequest,
      ) as Challenge.Challenge[]

      const result = transport.setCredential(jsonRpcRequest, 'credential', {
        challenge: nativeChallenge,
      })
      const headers = new Headers(result.headers)

      expect(headers.get('Authorization')).toBe('credential')
      expect(result.body).toBe(jsonRpcRequest.body)
    })

    test('marks x402 challenges with the brand the evm charge client reads', async () => {
      // Provenance guard: `evm/client/Charge.ts` recognizes x402 challenges via the same
      // brand the x402 adapter stamps. If the marking site drifts, EVM x402 charges misroute.
      const [x402Challenge] = await http().getChallenges(
        new Response(null, {
          status: 402,
          headers: {
            'PAYMENT-REQUIRED': x402_Header.encodePaymentRequired(x402PaymentRequired),
          },
        }),
      )
      expect(x402_ChallengeBrand.is(x402Challenge)).toBe(true)
      // The marker an `evm.charge` from another installed mppx version reads.
      expect(Reflect.get(x402Challenge!, Symbol.for('mppx.x402.challenge'))).toBe(true)
    })

    test('removes stale credential headers before setting the retry credential', async () => {
      const transport = http()
      const [x402Challenge] = await transport.getChallenges(
        new Response(null, {
          status: 402,
          headers: {
            'PAYMENT-REQUIRED': x402_Header.encodePaymentRequired(x402PaymentRequired),
          },
        }),
      )

      const result = transport.setCredential(
        {
          headers: {
            Authorization: 'Payment stale',
            [x402_Types.paymentSignatureHeader]: 'stale-x402',
          },
        },
        'fresh-x402',
        { challenge: x402Challenge },
      )
      const headers = result.headers as Headers

      expect(headers.get('Authorization')).toBeNull()
      expect(headers.get(x402_Types.paymentSignatureHeader)).toBe('fresh-x402')
    })

    test('preserves existing headers', () => {
      const transport = http()
      const serialized = Credential.serialize(credential)

      const result = transport.setCredential(
        { headers: { 'Content-Type': 'application/json' } },
        serialized,
      )
      const headers = result.headers as Headers

      expect(headers.get('Content-Type')).toBe('application/json')
    })
  })
})

describe('http (MCP-over-HTTP)', () => {
  // An MCP-over-HTTP call: a JSON-RPC POST whose response carries the -32042 challenge.
  const jsonRpcRequest = {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'premium' },
    }),
  } satisfies RequestInit
  const errorMessage = {
    jsonrpc: '2.0',
    id: 1,
    error: {
      code: Mcp.paymentRequiredCode,
      message: 'Payment Required',
      data: { challenges: [challenge] },
    },
  }
  const resultMessage = {
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [{ type: 'text', text: 'Payment Required' }],
      isError: true,
      _meta: {
        [Mcp.paymentRequiredMetaKey]: {
          httpStatus: 402,
          challenges: [challenge],
        },
      },
    },
  }
  const jsonBody = () =>
    new Response(JSON.stringify(errorMessage), { headers: { 'content-type': 'application/json' } })
  const jsonResultBody = () =>
    new Response(JSON.stringify(resultMessage), { headers: { 'content-type': 'application/json' } })
  const sseBody = () =>
    new Response(`event: message\ndata: ${JSON.stringify(errorMessage)}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    })

  test.each(['application/json', 'text/event-stream'])(
    'bounds %s inspection without consuming the caller response',
    async (contentType) => {
      const encoder = new TextEncoder()
      const prefix = contentType === 'application/json' ? ' ' : ':'
      const chunk = encoder.encode(prefix.repeat(16 * 1024))
      let produced = 0
      const response = new Response(
        new ReadableStream(
          {
            pull(controller) {
              produced += chunk.byteLength
              controller.enqueue(chunk)
            },
          },
          { highWaterMark: 0 },
        ),
        { headers: { 'content-type': contentType, 'content-length': '1' } },
      )
      const transport = http()
      expect(await transport.isPaymentRequired(response, jsonRpcRequest)).toBe(false)
      expect(produced).toBeLessThanOrEqual(1024 * 1024 + 3 * chunk.byteLength)
      const inspected = produced
      expect(await transport.getChallenges(response, jsonRpcRequest)).toEqual([])
      expect(produced).toBe(inspected)
      expect(response.bodyUsed).toBe(false)
      const reader = response.body!.getReader()
      expect((await reader.read()).value).toEqual(chunk)
      await reader.cancel()
    },
  )

  test.each(['application/json', 'text/event-stream'])(
    'skips declared oversized %s responses',
    async (contentType) => {
      const pull = vi.fn()
      const response = new Response(new ReadableStream({ pull }, { highWaterMark: 0 }), {
        headers: { 'content-type': contentType, 'content-length': String(1024 * 1024 + 1) },
      })
      expect(await http().isPaymentRequired(response, jsonRpcRequest)).toBe(false)
      expect(pull).not.toHaveBeenCalled()
      await response.body!.cancel()
    },
  )

  test.each([-1, 0, 1])('enforces the JSON inspection byte boundary (%i)', async (extra) => {
    const message = JSON.stringify(errorMessage)
    const body =
      ' '.repeat(1024 * 1024 - new TextEncoder().encode(message).length + extra) + message
    const response = new Response(body, { headers: { 'content-type': 'application/json' } })
    expect(await http().isPaymentRequired(response, jsonRpcRequest)).toBe(extra <= 0)
    expect(await response.text()).toBe(body)
  })

  test('detects -32042 in a JSON body (JSON-RPC request)', async () => {
    expect(await http().isPaymentRequired(jsonBody(), jsonRpcRequest)).toBe(true)
  })
  test('detects payment-required metadata in a JSON-RPC result', async () => {
    expect(await http().isPaymentRequired(jsonResultBody(), jsonRpcRequest)).toBe(true)
  })
  test('ignores a JSON-RPC response for a different request id', async () => {
    const response = new Response(JSON.stringify({ ...errorMessage, id: 2 }), {
      headers: { 'content-type': 'application/json' },
    })

    expect(await http().isPaymentRequired(response, jsonRpcRequest)).toBe(false)
  })
  test('detects -32042 in an SSE body', async () => {
    expect(await http().isPaymentRequired(sseBody(), jsonRpcRequest)).toBe(true)
  })
  test('does not scan past the first SSE data event', async () => {
    const notification = { jsonrpc: '2.0', method: 'notifications/progress', params: {} }
    const response = new Response(
      `event: message\ndata: ${JSON.stringify(notification)}\n\n` +
        `event: message\ndata: ${JSON.stringify(errorMessage)}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    )

    expect(await http().isPaymentRequired(response, jsonRpcRequest)).toBe(false)
  })
  test('detects -32042 in an open SSE stream without waiting for stream close', async () => {
    const encoder = new TextEncoder()
    let timeout: ReturnType<typeof setTimeout> | undefined
    const openSse = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(
            encoder.encode(`event: message\ndata: ${JSON.stringify(errorMessage)}\n\n`),
          )
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    )

    try {
      const result = await Promise.race([
        http().isPaymentRequired(openSse, jsonRpcRequest),
        new Promise<'timeout'>((resolve) => {
          timeout = setTimeout(() => resolve('timeout'), 100)
        }),
      ])

      expect(result).toBe(true)
    } finally {
      if (timeout) clearTimeout(timeout)
    }
  })
  test('does not read the body for a non-JSON-RPC request', async () => {
    expect(await http().isPaymentRequired(sseBody(), { method: 'POST', body: 'plain' })).toBe(false)
  })
  test('does not treat generic JSON-RPC as MCP-over-HTTP', async () => {
    const request = {
      method: 'POST',
      headers: { accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [] }),
    } satisfies RequestInit

    expect(await http().isPaymentRequired(sseBody(), request)).toBe(false)
  })
  test('ignores a 200 success', async () => {
    const ok = new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }), {
      headers: { 'content-type': 'application/json' },
    })
    expect(await http().isPaymentRequired(ok, jsonRpcRequest)).toBe(false)
  })
  test('getChallenges extracts the MCP challenge (via the mcp protocol)', async () => {
    const challenges = await http().getChallenges(sseBody(), jsonRpcRequest)
    expect(challenges.map((entry) => entry.id)).toEqual([challenge.id])
  })
  test('getChallenges extracts an MCP result metadata challenge', async () => {
    const challenges = await http().getChallenges(jsonResultBody(), jsonRpcRequest)
    expect(challenges.map((entry) => entry.id)).toEqual([challenge.id])
  })
  test('setCredential routes the MCP challenge into the JSON-RPC _meta', async () => {
    const transport = http()
    const [mcpChallenge] = await transport.getChallenges(sseBody(), jsonRpcRequest)
    const result = transport.setCredential(jsonRpcRequest, Credential.serialize(credential), {
      challenge: mcpChallenge,
    }) as RequestInit
    const parsed = JSON.parse(result.body as string)
    expect(parsed.params['_meta'][Mcp.credentialMetaKey]).toMatchObject({
      payload: { type: 'transaction' },
    })
  })
  test('detects -32042 in a JSON body containing a "data:" substring', async () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      error: {
        code: Mcp.paymentRequiredCode,
        message: 'Payment Required',
        data: { challenges: [{ ...challenge, realm: 'data:text/plain,x' }] },
      },
    })
    const response = new Response(body, { headers: { 'content-type': 'application/json' } })
    expect(await http().isPaymentRequired(response, jsonRpcRequest)).toBe(true)
  })
  test('ignores malformed payment challenge data', async () => {
    const response = new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        error: {
          code: Mcp.paymentRequiredCode,
          message: 'Payment Required',
          data: { challenges: [{ ...challenge, realm: undefined }] },
        },
      }),
      { headers: { 'content-type': 'application/json' } },
    )

    expect(await http().isPaymentRequired(response, jsonRpcRequest)).toBe(false)
  })
  test('detects -32042 for any JSON-RPC method (no method allowlist)', async () => {
    const request = {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'custom/paidMethod', params: {} }),
    } satisfies RequestInit
    expect(await http().isPaymentRequired(sseBody(), request)).toBe(true)
  })
})

describe('mcp', () => {
  const mcpRequest: Mcp.Request = {
    method: 'tools/call',
    params: {
      name: 'test-tool',
    },
  }

  const mcpResponse: Mcp.Response = {
    jsonrpc: '2.0',
    id: 1,
    error: {
      code: Mcp.paymentRequiredCode,
      message: 'Payment Required',
      data: {
        httpStatus: 402,
        challenges: [challenge],
      },
    },
  }
  const mcpResult: Mcp.Response = {
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [],
      isError: true,
      _meta: {
        [Mcp.paymentRequiredMetaKey]: {
          httpStatus: 402,
          challenges: [challenge],
        },
      },
    },
  }

  test('extracts payment-required challenges from JSON-RPC errors', async () => {
    const transport = Transport.mcp()

    expect(await transport.isPaymentRequired(mcpResponse)).toBe(true)
    expect((await transport.getChallenges(mcpResponse)).map((entry) => entry.id)).toEqual([
      challenge.id,
    ])
  })

  test('extracts payment-required challenges from tool result metadata', async () => {
    const transport = Transport.mcp()

    expect(await transport.isPaymentRequired(mcpResult)).toBe(true)
    expect((await transport.getChallenges(mcpResult)).map((entry) => entry.id)).toEqual([
      challenge.id,
    ])
  })

  test('sets credentials in JSON-RPC _meta', () => {
    const result = Transport.mcp().setCredential(mcpRequest, Credential.serialize(credential))

    expect(result.params?.['_meta']?.[Mcp.credentialMetaKey]).toMatchObject({
      payload: {
        type: 'transaction',
      },
    })
  })
})

test('http getChallenges still rejects a bare Payment challenge', () => {
  const response = new Response(null, { headers: { 'WWW-Authenticate': 'Payment' }, status: 402 })
  expect(() => http().getChallenges(response)).toThrow()
})
