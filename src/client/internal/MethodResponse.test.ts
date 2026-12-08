import { describe, expect, test, vi } from 'vp/test'

import * as Challenge from '../../Challenge.js'
import * as Credential from '../../Credential.js'
import * as Errors from '../../Errors.js'
import * as Mcp from '../../Mcp.js'
import type * as Method from '../../Method.js'
import * as Fetch from './Fetch.js'
import * as MethodResponse from './MethodResponse.js'

const hash = `0x${'ab'.repeat(32)}`
const senderTag = `0x${'cd'.repeat(32)}`

function makeTempoChallenge(
  overrides: Partial<{
    description: string
    id: string
    meta: Record<string, string>
    opaque: string
    request: Record<string, unknown>
  }> = {},
) {
  return Challenge.from({
    id: 'tempo-challenge',
    intent: 'charge',
    method: 'tempo',
    realm: 'api.example.com',
    request: { amount: '100', currency: '0x0000000000000000000000000000000000000001' },
    ...overrides,
  })
}

const noopMethod: Method.AnyClient = {
  createCredential: async () => 'credential',
  intent: 'charge',
  name: 'test',
  schema: {} as never,
}

describe('MethodResponse.getAttachedBroadcastPayment', () => {
  test.each([
    {
      label: 'large description',
      attached: {
        challenge: makeTempoChallenge({ description: 'a'.repeat(70 * 1024), id: 'large-desc' }),
        payload: { hash, type: 'hash' },
      },
    },
    {
      label: 'large opaque string',
      attached: {
        challenge: makeTempoChallenge({ id: 'large-opaque', opaque: 'b'.repeat(70 * 1024) }),
        payload: { hash, senderTag, type: 'zone', zoneId: 1 },
      },
    },
    {
      label: 'large meta record',
      attached: {
        challenge: makeTempoChallenge({ id: 'large-meta', meta: { blob: 'c'.repeat(70 * 1024) } }),
        payload: { hash, type: 'hash' },
      },
    },
    {
      label: 'large request metadata',
      attached: {
        challenge: makeTempoChallenge({
          id: 'large-request',
          request: {
            amount: '100',
            currency: '0x0000000000000000000000000000000000000001',
            metadata: 'd'.repeat(70 * 1024),
          },
        }),
        payload: { hash, senderTag, type: 'zone', zoneId: 1 },
      },
    },
    {
      label: 'legacy opaque string record',
      attached: {
        challenge: {
          ...makeTempoChallenge({ id: 'legacy-opaque' }),
          opaque: { blob: 'e'.repeat(70 * 1024) },
        },
        payload: { hash, type: 'hash' },
      },
    },
    {
      label: 'string opaque with extra local meta',
      attached: {
        challenge: {
          ...makeTempoChallenge({ id: 'string-opaque-local-meta', opaque: 'b'.repeat(70 * 1024) }),
          meta: { count: 1, nested: { local: true } },
        },
        payload: { hash, type: 'hash' },
      },
    },
    {
      label: 'legacy opaque record with extra local meta',
      attached: {
        challenge: {
          ...makeTempoChallenge({ id: 'legacy-opaque-local-meta' }),
          meta: { count: 1 },
          opaque: { blob: 'e'.repeat(70 * 1024) },
        },
        payload: { hash, type: 'hash' },
      },
    },
  ])('classifies oversized decoded Tempo credential directly ($label)', ({ attached }) => {
    expect(Credential.serialize(attached as Credential.Credential).length).toBeGreaterThan(
      64 * 1024,
    )

    const viaDecoded = MethodResponse.getDecodedAttachedBroadcastPayment([noopMethod], attached)
    const viaAttached = MethodResponse.getAttachedBroadcastPayment([noopMethod], attached)

    expect(viaDecoded).toMatchObject({
      challenge: { id: attached.challenge.id },
      transactionHash: hash,
    })
    expect(viaAttached).toMatchObject({
      challenge: { id: attached.challenge.id },
      transactionHash: hash,
    })
  })

  test('classifies oversized decoded credential via method decoded broadcast extractor', () => {
    const customMethod = MethodResponse.registerBroadcastHash(
      { ...noopMethod, intent: 'charge', name: 'custom' },
      (credential) => Credential.deserialize<{ hash?: string }>(credential).payload.hash,
      (credential) => (credential.payload as { hash?: string }).hash,
    )
    const attached = {
      challenge: Challenge.from({
        description: 'f'.repeat(70 * 1024),
        id: 'oversized-custom',
        intent: 'charge',
        method: 'custom',
        realm: 'api.example.com',
        request: { amount: '1' },
      }),
      payload: { hash: '0xcustom-broadcast' },
    }
    expect(Credential.serialize(attached).length).toBeGreaterThan(64 * 1024)

    expect(
      MethodResponse.getDecodedAttachedBroadcastPayment([customMethod], attached),
    ).toMatchObject({
      challenge: { id: 'oversized-custom' },
      transactionHash: '0xcustom-broadcast',
    })
    expect(MethodResponse.getBroadcastHash(customMethod, attached)).toBe('0xcustom-broadcast')
  })

  test('preserves HTTP header string classification and 64 KiB header cap', () => {
    const small = Credential.serialize({
      challenge: makeTempoChallenge({ id: 'small-http' }),
      payload: { hash, type: 'hash' },
    })
    const oversized = Credential.serialize({
      challenge: makeTempoChallenge({ description: 'g'.repeat(70 * 1024), id: 'large-http' }),
      payload: { hash, type: 'hash' },
    })

    expect(MethodResponse.getAttachedBroadcastPayment([noopMethod], small)).toEqual({
      challenge: makeTempoChallenge({ id: 'small-http' }),
      credential: small,
      transactionHash: hash,
    })
    expect(MethodResponse.getAttachedBroadcastPayment([noopMethod], oversized)).toBeUndefined()
    expect(MethodResponse.getDecodedAttachedBroadcastPayment([noopMethod], small)).toBeUndefined()
  })

  test('treats null opaque, meta, and source as absent when classifying decoded credentials', () => {
    const nullOpaque = {
      challenge: { ...makeTempoChallenge({ id: 'null-opaque' }), opaque: null },
      payload: { hash, type: 'hash' },
      source: null,
    }
    expect(
      MethodResponse.getDecodedAttachedBroadcastPayment([noopMethod], nullOpaque),
    ).toMatchObject({
      challenge: { id: 'null-opaque' },
      transactionHash: hash,
    })

    const nullOpaqueWithMeta = {
      challenge: {
        ...makeTempoChallenge({ id: 'null-opaque-with-meta' }),
        meta: { orderId: 'ord-1' },
        opaque: null,
      },
      payload: { hash, type: 'hash' },
    }
    expect(
      MethodResponse.getDecodedAttachedBroadcastPayment([noopMethod], nullOpaqueWithMeta),
    ).toMatchObject({
      challenge: { id: 'null-opaque-with-meta', meta: { orderId: 'ord-1' } },
      transactionHash: hash,
    })

    const nullMeta = {
      challenge: { ...makeTempoChallenge({ id: 'null-meta' }), meta: null },
      payload: { hash, type: 'hash' },
    }
    expect(MethodResponse.getDecodedAttachedBroadcastPayment([noopMethod], nullMeta)).toMatchObject(
      {
        challenge: { id: 'null-meta' },
        transactionHash: hash,
      },
    )
  })

  test('ignores non-broadcast and malformed decoded credential objects', () => {
    const challenge = makeTempoChallenge()
    const cases: unknown[] = [
      null,
      undefined,
      'not-an-object',
      [],
      {},
      { challenge, payload: { signature: '0x1234', type: 'transaction' } },
      { challenge, payload: null },
      { challenge, payload: [] },
      { challenge: { ...challenge, id: '' }, payload: { hash, type: 'hash' } },
      { challenge: { ...challenge, request: 'not-an-object' }, payload: { hash, type: 'hash' } },
      { challenge: { ...challenge, digest: 'md5=abc' }, payload: { hash, type: 'hash' } },
      { challenge: { ...challenge, opaque: 123 }, payload: { hash, type: 'hash' } },
      { challenge, payload: { hash, type: 'hash' }, source: 42 },
    ]

    for (const candidate of cases) {
      expect(
        MethodResponse.getDecodedAttachedBroadcastPayment([noopMethod], candidate),
      ).toBeUndefined()
    }
  })
})

describe('Fetch MCP-over-HTTP oversized decoded broadcast credentials', () => {
  test('throws PaymentOutcomeUnknownError instead of repaying on replacement challenge', async () => {
    const createCredential = vi.fn(async () => 'second-credential')
    const attached = {
      challenge: makeTempoChallenge({
        description: 'h'.repeat(70 * 1024),
        id: 'oversized-fetch-mcp-push',
      }),
      payload: { hash, type: 'hash' },
    }
    expect(Credential.serialize(attached).length).toBeGreaterThan(64 * 1024)

    const replacement = Challenge.from({
      id: 'replacement-challenge',
      intent: 'charge',
      method: 'test',
      realm: 'api.example.com',
      request: { amount: '1' },
    })
    const mockFetch = vi.fn(async () =>
      Response.json({
        jsonrpc: '2.0',
        id: 1,
        error: {
          code: Mcp.paymentRequiredCode,
          message: 'Payment Required',
          data: { challenges: [replacement], httpStatus: 402 },
        },
      }),
    )
    const fetch = Fetch.from({
      fetch: mockFetch as typeof globalThis.fetch,
      methods: [{ ...noopMethod, createCredential }],
    })

    const error = await fetch('https://api.example.com/mcp', {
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
      challenge: { id: 'oversized-fetch-mcp-push' },
      transactionHash: hash,
    })
    expect(createCredential).not.toHaveBeenCalled()
    expect(mockFetch).toHaveBeenCalledTimes(1)
  })
})
