import { createClient, custom, encodeFunctionResult, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { describe, expect, test, vi } from 'vp/test'

import * as Challenge from '../../../Challenge.js'
import * as Fetch from '../../../client/internal/Fetch.js'
import * as Constants from '../../../Constants.js'
import * as Credential from '../../../Credential.js'
import * as IdentityClient from '../../../identity/Client.js'
import type { ChannelEntry } from '../client/ChannelOps.js'
import { createJsonChannelStore, entryKey, type ChannelStore } from '../client/ChannelStore.js'
import * as Channel from '../precompile/Channel.js'
import { escrowAbi } from '../precompile/escrow.abi.js'
import { tip20ChannelEscrow } from '../precompile/Protocol.js'
import { createSessionReceipt, serializeSessionReceipt } from '../precompile/Protocol.js'
import type { NeedVoucherEvent, SessionReceipt } from '../precompile/Protocol.js'
import { formatNeedVoucherEvent, parseEvent } from '../precompile/Protocol.js'
import type { SessionCredentialPayload } from '../precompile/Protocol.js'
import * as Voucher from '../precompile/Voucher.js'
import { getSessionManagerInternals } from './internal/SessionManager.js'
import {
  computeFallbackCloseAmount,
  mergeSessionCredentialContext,
  sessionManager,
} from './SessionManager.js'
import { isTempoSessionChallenge } from './Transports.js'

const channelId = '0x0000000000000000000000000000000000000000000000000000000000000001' as Hex
const challengeId = 'test-challenge-1'
const realm = 'api.example.com'
const account = privateKeyToAccount(
  '0xac0974bec39a17e36ba6a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
)

const client = createClient({
  account,
  chain: { id: 4217 } as never,
  transport: custom(
    {
      async request(args) {
        if (args.method === 'eth_chainId') return '0x1079'
        if (args.method === 'eth_getTransactionCount') return '0x0'
        if (args.method === 'eth_estimateGas') return '0x5208'
        if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
        if (args.method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
        if (args.method === 'eth_call')
          return encodeFunctionResult({
            abi: escrowAbi,
            functionName: 'getChannelState',
            result: { settled: 0n, deposit: 10_000_000n, closeRequestedAt: 0 },
          })
        throw new Error(`unexpected rpc request: ${args.method}`)
      },
    },
    { retryCount: 0 },
  ),
})

function channelStateClient(state: { closeRequestedAt: number; deposit: bigint; settled: bigint }) {
  return createClient({
    account,
    chain: { id: 4217 } as never,
    transport: custom(
      {
        async request(args) {
          if (args.method === 'eth_call')
            return encodeFunctionResult({
              abi: escrowAbi,
              functionName: 'getChannelState',
              result: state,
            })
          throw new Error(`unexpected rpc request: ${args.method}`)
        },
      },
      { retryCount: 0 },
    ),
  })
}

const storedDescriptor = {
  authorizedSigner: account.address,
  expiringNonceHash: `0x${'11'.repeat(32)}` as Hex,
  operator: '0x0000000000000000000000000000000000000000' as Address,
  payee: '0x742d35cc6634c0532925a3b844bc9e7595f8fe00' as Address,
  payer: account.address,
  salt: `0x${'22'.repeat(32)}` as Hex,
  token: '0x20c0000000000000000000000000000000000001' as Address,
}

const storedChannelId = Channel.computeId({
  ...storedDescriptor,
  chainId: 4217,
  escrow: tip20ChannelEscrow,
})

function channelEntry(overrides: Partial<ChannelEntry> = {}): ChannelEntry {
  return {
    origin: 'https://api.example.com',
    channelId: storedChannelId,
    cumulativeAmount: 1_000_000n,
    deposit: 10_000_000n,
    descriptor: storedDescriptor,
    escrow: tip20ChannelEscrow,
    chainId: 4217,
    opened: true,
    ...overrides,
  }
}

/**
 * In-memory {@link ChannelStore} with spied `set`/`delete`, optionally seeded.
 * Seeded entries live in the entry index, so the plugin resumes them from
 * `store.get(resolved.key)` after a 402 (there is no first-request hint).
 */
function makeChannelStore(seed: readonly ChannelEntry[] = []) {
  const map = new Map<string, ChannelEntry>(seed.map((entry) => [entryKey(entry), entry]))
  const set = vi.fn((entry: ChannelEntry) => {
    map.set(entryKey(entry), entry)
  })
  const remove = vi.fn((key: string) => {
    map.delete(key)
  })
  const store: ChannelStore = {
    get: (key) => map.get(key),
    set,
    delete: remove,
  }
  return { store, set, delete: remove, map }
}

function makeDurableChannelStore() {
  const backend = new Map<string, string>()
  const store = createJsonChannelStore({
    get: (key) => backend.get(key),
    set: (key, value) => {
      backend.set(key, value)
    },
    delete: (key) => {
      backend.delete(key)
    },
  })
  return { backend, store }
}

function makeChallenge(overrides: Record<string, unknown> = {}): Challenge.Challenge {
  return Challenge.from({
    id: challengeId,
    realm,
    method: 'tempo',
    intent: 'session',
    request: {
      amount: '1000000',
      currency: '0x20c0000000000000000000000000000000000001',
      recipient: '0x742d35cc6634c0532925a3b844bc9e7595f8fe00',
      decimals: 6,
      methodDetails: {
        escrowContract: tip20ChannelEscrow,
        chainId: 4217,
        sessionProtocol: Constants.SessionProtocols.v2,
      },
      ...overrides,
    },
  })
}

function makeChargeChallenge(
  overrides: Record<string, unknown> = {},
  challengeRealm = 'api.example.com',
): Challenge.Challenge {
  return Challenge.from({
    id: 'charge-bootstrap',
    realm: challengeRealm,
    method: 'tempo',
    intent: 'charge',
    request: {
      amount: '0',
      currency: '0x20c0000000000000000000000000000000000001',
      recipient: '0x742d35cc6634c0532925a3b844bc9e7595f8fe00',
      methodDetails: { chainId: 4217 },
      ...overrides,
    },
  })
}

function make402Response(challenge?: Challenge.Challenge): Response {
  const c = challenge ?? makeChallenge()
  return new Response(null, {
    status: 402,
    headers: { 'WWW-Authenticate': Challenge.serialize(c) },
  })
}

function makeOkResponse(body?: string): Response {
  return new Response(body ?? 'ok', { status: 200 })
}

function makeSseResponse(events: string[]): Response {
  const body = events.join('')
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

describe('Session', () => {
  describe('computeFallbackCloseAmount', () => {
    test('uses matching close-ready receipt spend first', () => {
      const receipt = createSessionReceipt({
        acceptedCumulative: 100n,
        challengeId,
        channelId,
        spent: 80n,
      })

      expect(
        computeFallbackCloseAmount({
          challengeId,
          channelId,
          closeReadyReceipt: receipt,
          cumulativeAmount: 100n,
          deliveredChunks: 10n,
          socketChallengeId: challengeId,
          socketChannelId: channelId,
          spent: 50n,
          tickCost: 10n,
        }),
      ).toBe(80n)
    })

    test('keeps locally confirmed spend when the close-ready receipt is stale', () => {
      const receipt = createSessionReceipt({
        acceptedCumulative: 100n,
        challengeId,
        channelId,
        spent: 40n,
      })

      expect(
        computeFallbackCloseAmount({
          challengeId,
          channelId,
          closeReadyReceipt: receipt,
          cumulativeAmount: 100n,
          spent: 50n,
        }),
      ).toBe(50n)
    })

    test('uses matching socket delivery estimate clamped to cumulative authorization', () => {
      expect(
        computeFallbackCloseAmount({
          challengeId,
          channelId,
          cumulativeAmount: 90n,
          deliveredChunks: 10n,
          socketChallengeId: challengeId,
          socketChannelId: channelId,
          spent: 40n,
          tickCost: 10n,
        }),
      ).toBe(90n)
    })

    test('uses local cumulative authorization when no socket estimate applies', () => {
      expect(
        computeFallbackCloseAmount({
          challengeId,
          channelId,
          cumulativeAmount: 100n,
          deliveredChunks: 10n,
          socketChallengeId: 'other-challenge',
          socketChannelId: channelId,
          spent: 40n,
          tickCost: 10n,
        }),
      ).toBe(100n)
    })
  })

  describe('parseEvent round-trip via SSE', () => {
    test('parses message events from SSE stream', () => {
      const raw = 'event: message\ndata: hello world\n\n'
      const event = parseEvent(raw)
      expect(event).toEqual({ type: 'message', data: 'hello world' })
    })

    test('parses payment-need-voucher events', () => {
      const params: NeedVoucherEvent = {
        channelId,
        requiredCumulative: '6000000',
        acceptedCumulative: '5000000',
        deposit: '10000000',
      }
      const raw = formatNeedVoucherEvent(params)
      const event = parseEvent(raw)
      expect(event).toEqual({ type: 'payment-need-voucher', data: params })
    })
  })

  describe('session creation', () => {
    test('creates session with initial state', () => {
      const s = sessionManager({
        account: '0x0000000000000000000000000000000000000001',
        maxDeposit: '10',
      })

      expect(s.channelId).toBeUndefined()
      expect(s.cumulative).toBe(0n)
      expect(s.opened).toBe(false)
    })

    test('merges manager credential context into generated session operations', () => {
      expect(
        mergeSessionCredentialContext(
          { account, action: 'close', depositRaw: '2000000' },
          { action: 'open', channelId },
        ),
      ).toEqual({ account, action: 'open', channelId, depositRaw: '2000000' })
    })
  })

  describe('.fetch()', () => {
    test('uses a server-advertised custom escrow when allowed', async () => {
      const customEscrow = '0x0000000000000000000000000000000000000005' as Address
      let openPayload: Extract<SessionCredentialPayload, { action: 'open' }> | undefined
      const challenge = makeChallenge({
        suggestedDeposit: '1000000',
        methodDetails: {
          chainId: 4217,
          escrowContract: customEscrow,
          sessionProtocol: Constants.SessionProtocols.v2,
        },
      })
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization) return Promise.resolve(make402Response(challenge))
        const payload = Credential.deserialize<SessionCredentialPayload>(authorization).payload
        if (payload.action === 'open') openPayload = payload
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        allowCustomEscrow: true,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
      })

      expect((await s.fetch('https://api.example.com/data')).status).toBe(200)
      if (!openPayload) throw new Error('expected open payload')
      expect(openPayload.channelId).toBe(
        Channel.computeId({ ...openPayload.descriptor, chainId: 4217, escrow: customEscrow }),
      )
    })

    test.each([false, true])(
      'inherits identity and redirect mode through a payment fetch (%s)',
      async (manual) => {
        const base = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const request = new Request(input, init)
          expect(request.headers.get('Signature')).toBe('session-identity')
          expect(request.redirect).toBe(manual ? 'manual' : 'error')
          return makeOkResponse('hello')
        })
        const identity = IdentityClient.from([
          {
            scope: '*',
            prove(request) {
              const headers = new Headers(request.headers)
              headers.set('Signature', 'session-identity')
              return new Request(request, { headers })
            },
          },
        ])
        const innerChallenge = vi.fn()
        const inner = Fetch.from({
          fetch: base,
          identity,
          methods: [],
          onChallenge: innerChallenge,
        })
        const manager = sessionManager({
          account: '0x0000000000000000000000000000000000000001',
          fetch: inner,
        })
        expect(
          (
            await manager.fetch(
              new Request('https://api.example.com/data', {
                redirect: manual ? 'manual' : 'follow',
              }),
            )
          ).status,
        ).toBe(200)
        expect(base).toHaveBeenCalledOnce()
        expect(innerChallenge).not.toHaveBeenCalled()
        await expect(manager.fetch('https://evil.example/data')).rejects.toThrow('origin mismatch')
        expect(base).toHaveBeenCalledOnce()
      },
    )

    test('passes through non-402 responses', async () => {
      const mockFetch = vi.fn().mockResolvedValue(makeOkResponse('hello'))

      const s = sessionManager({
        account: '0x0000000000000000000000000000000000000001',
        fetch: mockFetch as typeof globalThis.fetch,
      })

      const res = await s.fetch('https://api.example.com/data')
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('hello')
      expect(mockFetch).toHaveBeenCalledOnce()
    })

    test.each([
      'https://evil.example/data',
      'http://api.example.com/data',
      'https://api.example.com:8443/data',
    ])('rejects cross-origin reuse before fetching %s', async (url) => {
      const mockFetch = vi.fn().mockResolvedValue(makeOkResponse('hello'))
      const manager = sessionManager({ account, fetch: mockFetch })
      await manager.fetch('https://API.example.com:443/data')
      await expect(manager.fetch(url)).rejects.toThrow('origin mismatch')
      await expect(manager.sse(url)).rejects.toThrow('origin mismatch')
      expect(mockFetch).toHaveBeenCalledTimes(1)
      await manager.fetch('https://api.example.com/another')
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    test('binds request-like values from other realms by their actual URL', async () => {
      const fetch = vi.fn().mockResolvedValue(makeOkResponse())
      const manager = sessionManager({ account, fetch })
      await manager.fetch('https://api.example.com/data')
      const foreign = {
        url: 'https://evil.example/stream',
        method: 'GET',
        headers: new Headers(),
        clone() {
          return this
        },
        toString() {
          return '[object Request]'
        },
      } as Request
      await expect(manager.fetch(foreign)).rejects.toThrow('origin mismatch')
      expect(fetch).toHaveBeenCalledTimes(1)
    })

    test('rejects responses redirected to another origin', async () => {
      const response = makeOkResponse('hello')
      Object.defineProperty(response, 'url', { value: 'https://evil.example/data' })
      const mockFetch = vi.fn().mockResolvedValue(response)
      const manager = sessionManager({ account, fetch: mockFetch })
      await expect(manager.fetch('https://api.example.com/data')).rejects.toThrow('origin mismatch')
      expect(mockFetch.mock.calls[0]?.[1]).toMatchObject({ redirect: 'error' })
    })

    test('rejects a concurrent request while one is in flight', async () => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const mockFetch = vi.fn().mockImplementation(async () => {
        await gate
        return makeOkResponse('hello')
      })

      const s = sessionManager({
        account: '0x0000000000000000000000000000000000000001',
        fetch: mockFetch as typeof globalThis.fetch,
      })

      const first = s.fetch('https://api.example.com/data')
      await expect(s.fetch('https://api.example.com/data')).rejects.toThrow(
        'concurrent requests on one manager are not supported',
      )

      release()
      expect((await first).status).toBe(200)

      // The guard clears after the in-flight request settles.
      expect((await s.fetch('https://api.example.com/data')).status).toBe(200)
    })

    test('binds the default global fetch for browser runtimes', async () => {
      const originalFetch = globalThis.fetch
      const mockFetch = vi.fn(function (this: unknown) {
        expect(this).toBe(globalThis)
        return Promise.resolve(makeOkResponse('hello'))
      })
      globalThis.fetch = mockFetch as typeof globalThis.fetch
      try {
        const s = sessionManager({
          account: '0x0000000000000000000000000000000000000001',
        })

        const res = await s.fetch('https://api.example.com/data')

        expect(res.status).toBe(200)
        expect(mockFetch).toHaveBeenCalledOnce()
      } finally {
        globalThis.fetch = originalFetch
      }
    })

    test('resumes a seeded channel after a 402 without a first-request hint', async () => {
      const posted: SessionCredentialPayload[] = []
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (payload) posted.push(payload)
        if (!payload) return Promise.resolve(make402Response())
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        channelStore: makeChannelStore([channelEntry()]).store,
      })

      await s.fetch('https://api.example.com/data')

      // No persisted hint: the first request carries no Payment-Session header,
      // and the channel is resumed from the entry index with a voucher.
      expect(new Headers(mockFetch.mock.calls[0]?.[1]?.headers).get('Payment-Session')).toBeNull()
      expect(posted[0]).toMatchObject({ action: 'voucher', channelId: storedChannelId })
    })

    test('seeds a same-route HEAD snapshot and resolves the account when resuming it', async () => {
      const { store, set } = makeChannelStore()
      const posted: SessionCredentialPayload[] = []
      const highestVoucher = {
        channelId: storedChannelId,
        cumulativeAmount: '1000000',
        signature: await Voucher.signVoucher(
          client,
          account,
          { channelId: storedChannelId, cumulativeAmount: 1_000_000n },
          tip20ChannelEscrow,
          4217,
        ),
      }
      const resolveAccount = vi.fn(
        (info: Parameters<NonNullable<sessionManager.Parameters['resolveAccount']>>[0]) =>
          info.account,
      )
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        if (init?.method === 'HEAD' && !headers.get(Constants.Headers.authorization)) {
          expect(headers.get(Constants.Headers.acceptPayment)).toBe('tempo/charge')
          return Promise.resolve(make402Response(makeChargeChallenge()))
        }
        if (init?.method === 'HEAD') {
          const credential = Credential.deserialize(headers.get(Constants.Headers.authorization)!)
          expect(credential.payload).toMatchObject({ type: 'proof' })
          return Promise.resolve(
            new Response(null, {
              status: 204,
              headers: {
                [Constants.Headers.paymentSessionSnapshot]: sessionManager.serializeSnapshot({
                  acceptedCumulative: '1000000',
                  chainId: 4217,
                  channelId: storedChannelId,
                  deposit: '10000000',
                  descriptor: storedDescriptor,
                  escrow: tip20ChannelEscrow,
                  highestVoucher,
                  requiredCumulative: '1000000',
                  settled: '0',
                  spent: '0',
                  units: 0,
                }),
              },
            }),
          )
        }
        // A server-confirmed bootstrap snapshot is sent as a live hint on the
        // content request and remains available through the local entry index.
        const authorization = headers.get(Constants.Headers.authorization)
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (payload) posted.push(payload)
        if (!payload) {
          expect(s.channelId).toBe(storedChannelId)
          expect(s.cumulative).toBe(1_000_000n)
          return Promise.resolve(make402Response())
        }
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        bootstrap: true,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        channelStore: store,
        resolveAccount,
      })

      const response = await s.fetch('https://api.example.com/data')

      expect(response.status).toBe(200)
      expect(set).toHaveBeenCalledWith(expect.objectContaining({ channelId: storedChannelId }))
      expect(posted[0]).toMatchObject({ action: 'voucher', channelId: storedChannelId })
      expect(resolveAccount).toHaveBeenCalledTimes(3)
      expect(resolveAccount).toHaveBeenNthCalledWith(1, {
        account,
        chainId: 4217,
        operation: { kind: 'signPaymentProof' },
      })
      expect(resolveAccount).toHaveBeenNthCalledWith(2, {
        account,
        chainId: 4217,
        operation: { authority: account.address, kind: 'authorizePaymentChannel' },
      })
      const contentCall = mockFetch.mock.calls.find((call) => call[1]?.method !== 'HEAD')
      expect(new Headers(contentCall?.[1]?.headers).get('Payment-Session')).toBe(storedChannelId)
    })

    test('does not cache a server snapshot for a channel that is closed on-chain', async () => {
      const { store, set } = makeChannelStore()
      const highestVoucher = {
        channelId: storedChannelId,
        cumulativeAmount: '1000000',
        signature: await Voucher.signVoucher(
          client,
          account,
          { channelId: storedChannelId, cumulativeAmount: 1_000_000n },
          tip20ChannelEscrow,
          4217,
        ),
      }
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        if (init?.method === 'HEAD' && !headers.get(Constants.Headers.authorization))
          return Promise.resolve(make402Response(makeChargeChallenge()))
        if (init?.method === 'HEAD')
          return Promise.resolve(
            new Response(null, {
              status: 204,
              headers: {
                [Constants.Headers.paymentSessionSnapshot]: sessionManager.serializeSnapshot({
                  acceptedCumulative: '1000000',
                  chainId: 4217,
                  channelId: storedChannelId,
                  deposit: '10000000',
                  descriptor: storedDescriptor,
                  escrow: tip20ChannelEscrow,
                  highestVoucher,
                  requiredCumulative: '1000000',
                  settled: '0',
                  spent: '0',
                  units: 0,
                }),
              },
            }),
          )
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        bootstrap: true,
        client: channelStateClient({ closeRequestedAt: 0, deposit: 0n, settled: 0n }),
        fetch: mockFetch as typeof globalThis.fetch,
        channelStore: store,
      })

      expect((await s.fetch('https://api.example.com/data')).status).toBe(200)
      expect(set).not.toHaveBeenCalled()
    })

    test('does not cache a server snapshot with an invalid highest voucher signature', async () => {
      const { store, set } = makeChannelStore()
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        if (init?.method === 'HEAD' && !headers.get(Constants.Headers.authorization))
          return Promise.resolve(make402Response(makeChargeChallenge()))
        if (init?.method === 'HEAD')
          return Promise.resolve(
            new Response(null, {
              status: 204,
              headers: {
                [Constants.Headers.paymentSessionSnapshot]: sessionManager.serializeSnapshot({
                  acceptedCumulative: '1000000',
                  chainId: 4217,
                  channelId: storedChannelId,
                  deposit: '10000000',
                  descriptor: storedDescriptor,
                  escrow: tip20ChannelEscrow,
                  highestVoucher: {
                    channelId: storedChannelId,
                    cumulativeAmount: '1000000',
                    signature: `0x${'00'.repeat(64)}`,
                  },
                  requiredCumulative: '1000000',
                  settled: '0',
                  spent: '0',
                  units: 0,
                }),
              },
            }),
          )
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        bootstrap: true,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        channelStore: store,
      })

      expect((await s.fetch('https://api.example.com/data')).status).toBe(200)
      expect(set).not.toHaveBeenCalled()
    })

    test.each([
      { name: 'a relayed realm', trusted: undefined, signs: false },
      {
        name: 'a realm pinned to the origin',
        trusted: { 'https://api.example.com': 'target.example' },
        signs: true,
      },
    ])('bootstrap proofs for $name', async ({ trusted, signs }) => {
      const proofs: string[] = []
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        if (init?.method === 'HEAD' && !headers.get(Constants.Headers.authorization))
          return Promise.resolve(make402Response(makeChargeChallenge({}, 'target.example')))
        if (init?.method === 'HEAD') {
          proofs.push(headers.get(Constants.Headers.authorization)!)
          return Promise.resolve(new Response(null, { status: 204 }))
        }
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        bootstrap: true,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        ...(trusted && { trustedTempoProofRealms: trusted }),
      })

      expect((await s.fetch('https://api.example.com/data')).status).toBe(200)
      expect(proofs).toHaveLength(signs ? 1 : 0)
    })

    test('does not sign a bootstrap proof after a cross-origin redirect', async () => {
      const proofs: string[] = []
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        if (init?.method === 'HEAD' && !headers.get(Constants.Headers.authorization)) {
          // The relaying origin redirected to the target, which answered with its own challenge.
          const response = make402Response(makeChargeChallenge({}, 'target.example'))
          Object.defineProperty(response, 'url', { value: 'https://target.example/data' })
          return Promise.resolve(response)
        }
        if (init?.method === 'HEAD') {
          proofs.push(headers.get(Constants.Headers.authorization)!)
          return Promise.resolve(new Response(null, { status: 204 }))
        }
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        bootstrap: true,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
      })

      expect((await s.fetch('https://attacker.example/data')).status).toBe(200)
      expect(proofs).toEqual([])
    })

    test('does not answer non-zero bootstrap charge challenges', async () => {
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        if (init?.method === 'HEAD' && !headers.get(Constants.Headers.authorization)) {
          return Promise.resolve(make402Response(makeChargeChallenge({ amount: '1' })))
        }
        if (init?.method === 'HEAD') throw new Error('unexpected bootstrap authorization')
        expect(headers.get(Constants.Headers.paymentSession)).toBeNull()
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        bootstrap: true,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
      })

      const response = await s.fetch('https://api.example.com/data')

      expect(response.status).toBe(200)
      expect(mockFetch).toHaveBeenCalledTimes(2)
    })

    test('answers a bootstrap challenge in the credential header it selects', async () => {
      const challenge = {
        ...makeChargeChallenge(),
        header: Constants.Headers.paymentAuthorization,
      } as Challenge.Challenge
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        if (init?.method === 'HEAD' && !headers.get(Constants.Headers.paymentAuthorization))
          return Promise.resolve(make402Response(challenge))
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        bootstrap: true,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
      })

      await s.fetch('https://api.example.com/data', {
        headers: { Authorization: 'Bearer app-token' },
      })

      expect(mockFetch.mock.calls[1]?.[1]).toMatchObject({ method: 'HEAD' })
      const bootstrapHeaders = new Headers(mockFetch.mock.calls[1]?.[1]?.headers)
      expect(bootstrapHeaders.get(Constants.Headers.paymentAuthorization)).toEqual(
        expect.stringMatching(/^Payment /),
      )
      expect(bootstrapHeaders.get(Constants.Headers.authorization)).toBe('Bearer app-token')
    })

    test('falls back to normal fetch when bootstrap is unsupported', async () => {
      const mockFetch = vi
        .fn()
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
        .mockResolvedValueOnce(makeOkResponse())
      const s = sessionManager({
        account,
        bootstrap: true,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
      })

      const response = await s.fetch('https://api.example.com/data')

      expect(response.status).toBe(200)
      expect(s.channelId).toBeUndefined()
      expect(mockFetch).toHaveBeenCalledTimes(2)
      expect(mockFetch.mock.calls[0]?.[1]).toMatchObject({ method: 'HEAD' })
      expect(new Headers(mockFetch.mock.calls[1]?.[1]?.headers).get('Payment-Session')).toBeNull()
    })

    test('drops a stale stored channel the server rejects and retries with a fresh one', async () => {
      const { store, delete: remove } = makeChannelStore([channelEntry()])
      const postedPayloads: SessionCredentialPayload[] = []
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const headers = new Headers(init?.headers)
        const authorization = headers.get(Constants.Headers.authorization)
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (payload) postedPayloads.push(payload)

        if (!payload) return Promise.resolve(make402Response())
        // Reject any reuse of the stale stored channel; accept a freshly opened one.
        if (payload.channelId === storedChannelId)
          return Promise.resolve(new Response('gone', { status: 500 }))
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
        channelStore: store,
      })

      const response = await s.fetch('https://api.example.com/data')

      expect(response.status).toBe(200)
      expect(remove).toHaveBeenCalledOnce()
      expect(postedPayloads.map((payload) => payload.action)).toEqual(['voucher', 'open'])
      expect(s.opened).toBe(true)
      expect(s.channelId).not.toBe(storedChannelId)
    })

    test('keeps a persisted channel after its committed top-up when the paid retry fails', async () => {
      const seeded = channelEntry({ cumulativeAmount: 10_000_000n, deposit: 10_000_000n })
      const { store, delete: remove, map } = makeChannelStore([seeded])
      const postedPayloads: SessionCredentialPayload[] = []
      let probes = 0
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (!payload) {
          probes++
          if (probes > 1) throw new Error('unexpected fresh-channel retry')
          return Promise.resolve(make402Response())
        }

        postedPayloads.push(payload)
        if (payload.action === 'topUp') return Promise.resolve(new Response(null, { status: 204 }))
        if (payload.action === 'voucher')
          return Promise.resolve(new Response('upstream failed', { status: 500 }))
        throw new Error(`unexpected ${payload.action} credential`)
      })
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '20',
        channelStore: store,
      })

      const response = await s.fetch('https://api.example.com/data')

      expect(response.status).toBe(500)
      expect(postedPayloads.map((payload) => payload.action)).toEqual(['topUp', 'voucher'])
      expect(remove).not.toHaveBeenCalled()
      expect(map.get(entryKey(seeded))).toMatchObject({
        channelId: storedChannelId,
        cumulativeAmount: 10_000_000n,
        deposit: 11_000_000n,
      })
      expect(s.channelId).toBe(storedChannelId)
      expect(s.state).toMatchObject({
        status: 'active',
        channelId: storedChannelId,
        deposit: '11000000',
      })
    })

    test('rolls back optimistic opens across replacement challenges', async () => {
      const { store, delete: remove } = makeChannelStore()
      const postedPayloads: SessionCredentialPayload[] = []
      const challenge = (feePayer: boolean) =>
        makeChallenge({
          methodDetails: {
            escrowContract: tip20ChannelEscrow,
            chainId: 4217,
            sessionProtocol: Constants.SessionProtocols.v2,
            feePayer,
          },
        })
      const original = challenge(true)
      const replacement = challenge(false)
      let openCount = 0
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (payload) postedPayloads.push(payload)

        if (!payload) return Promise.resolve(make402Response(original))
        if (payload.action === 'open') {
          openCount++
          if (openCount === 1) return Promise.resolve(make402Response(replacement))
          if (openCount === 2) return Promise.resolve(make402Response(original))
          return Promise.resolve(makeOkResponse())
        }
        return Promise.resolve(new Response('unexpected voucher', { status: 500 }))
      })
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
        channelStore: store,
      })

      const response = await s.fetch('https://api.example.com/data')

      expect(response.status).toBe(200)
      expect(postedPayloads.map((payload) => payload.action)).toEqual(['open', 'open', 'open'])
      expect(new Set(postedPayloads.map((payload) => payload.channelId)).size).toBe(3)
      expect(remove).toHaveBeenCalledTimes(2)
      expect(s.channelId).toBe(postedPayloads[2]?.channelId)
    })

    test('reuses prepared voucher state when an identical challenge succeeds', async () => {
      const vouchers: Extract<SessionCredentialPayload, { action: 'voucher' }>[] = []
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization) return Promise.resolve(make402Response())
        const payload = Credential.deserialize<SessionCredentialPayload>(authorization).payload
        if (payload.action !== 'voucher') throw new Error('expected voucher')
        vouchers.push(payload)
        return Promise.resolve(vouchers.length === 1 ? make402Response() : makeOkResponse())
      })
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        channelStore: makeChannelStore([channelEntry()]).store,
      })

      expect((await s.fetch('https://api.example.com/data')).status).toBe(200)
      expect(vouchers.map((voucher) => voucher.cumulativeAmount)).toEqual(['2000000', '2000000'])
      expect(s.cumulative).toBe(2_000_000n)
      expect(s.state.status).toBe('active')
    })

    test('does not bootstrap when disabled', async () => {
      const mockFetch = vi.fn().mockResolvedValue(makeOkResponse())
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
      })

      await s.fetch('https://api.example.com/data')

      expect(mockFetch).toHaveBeenCalledOnce()
      expect(new Headers(mockFetch.mock.calls[0]?.[1]?.headers).get('Payment-Session')).toBeNull()
    })

    test.each([
      'app://trusted/data',
      'ipfs://content/data',
      'data:text/plain,hello',
      'file:///tmp/data',
    ])('rejects opaque payment origin %s before fetching', async (url) => {
      const fetch = vi.fn().mockResolvedValue(makeOkResponse())
      const manager = sessionManager({ account, client, fetch })
      await expect(manager.fetch(url)).rejects.toThrow('require an HTTP origin')
      expect(fetch).not.toHaveBeenCalled()
      await manager.fetch('https://api.example.com/data')
      expect(fetch).toHaveBeenCalledOnce()
    })

    test('rejects an originless legacy channel before signing or rebinding', async () => {
      const stored = channelEntry({ origin: undefined })
      const storage = makeChannelStore([stored])
      const fetch = vi.fn().mockResolvedValue(make402Response())
      const manager = sessionManager({ account, client, fetch, channelStore: storage.store })
      await expect(manager.fetch('https://api.example.com/data')).rejects.toThrow('origin mismatch')
      expect(storage.set).not.toHaveBeenCalled()
      expect(storage.delete).not.toHaveBeenCalled()
      const challenge = makeChallenge()
      if (!isTempoSessionChallenge(challenge)) throw new Error('Expected session challenge')
      expect(() =>
        getSessionManagerInternals(manager).rehydrate({
          channel: stored,
          challenge,
          input: 'https://api.example.com/data',
          spent: 0n,
        }),
      ).toThrow('origin mismatch')
      expect(stored.origin).toBeUndefined()
    })

    test('does not authorize a persisted channel for another origin', async () => {
      const stored = channelEntry({ origin: 'https://trusted.example' })
      const storage = makeChannelStore([stored])
      const fetch = vi.fn().mockResolvedValue(make402Response())
      const manager = sessionManager({ account, client, fetch, channelStore: storage.store })
      await expect(manager.fetch('https://api.example.com/data')).rejects.toThrow('origin mismatch')
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(storage.set).not.toHaveBeenCalled()
      expect(storage.delete).not.toHaveBeenCalled()
    })

    test('rejects foreign SSE before signing or disclosing an active channel', async () => {
      const fetch = vi.fn().mockResolvedValue(makeOkResponse())
      const manager = sessionManager({ account, client, fetch })
      const internals = getSessionManagerInternals(manager)
      const challenge = makeChallenge()
      if (!isTempoSessionChallenge(challenge)) throw new Error('expected session challenge')
      internals.rehydrate({
        channel: channelEntry({ origin: 'https://api.example.com' }),
        challenge,
        input: 'https://api.example.com/data',
        spent: 0n,
      })
      await expect(manager.sse('https://evil.example/stream')).rejects.toThrow('origin mismatch')
      expect(fetch).not.toHaveBeenCalled()
      expect(manager.cumulative).toBe(1_000_000n)
    })

    test('uses stored channel details when the server does not return a snapshot', async () => {
      const postedPayloads: SessionCredentialPayload[] = []
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get('Authorization')
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (payload) postedPayloads.push(payload)

        if (!payload) return Promise.resolve(make402Response())
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        channelStore: makeChannelStore([channelEntry()]).store,
      })

      await s.fetch('https://api.example.com/data')

      expect(postedPayloads[0]).toMatchObject({
        action: 'voucher',
        channelId: storedChannelId,
      })
    })

    test('resumes a persisted channel across a restart via the entry index', async () => {
      // A shared durable KV backing two manager instances simulates a restart:
      // the second manager shares only what survived to disk.
      const backend = new Map<string, string>()
      const durableStore = () =>
        createJsonChannelStore({
          get: (key) => backend.get(key),
          set: (key, value) => {
            backend.set(key, value)
          },
          delete: (key) => {
            backend.delete(key)
          },
        })

      const openFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization) return Promise.resolve(make402Response())
        return Promise.resolve(makeOkResponse())
      })
      const first = sessionManager({
        account,
        client,
        fetch: openFetch as typeof globalThis.fetch,
        maxDeposit: '10',
        channelStore: durableStore(),
      })
      await first.fetch('https://api.example.com/data')
      const channelId = first.channelId
      expect(channelId).toBeDefined()

      // The durable channel entry must have reached the KV.
      expect([...backend.keys()].some((key) => key.startsWith('chan:'))).toBe(true)
      // No persistent hints are written; only the durable channel entry survives.
      expect([...backend.keys()].some((key) => key.startsWith('hint:'))).toBe(false)

      const posted: SessionCredentialPayload[] = []
      const resumeFetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (payload) posted.push(payload)
        if (!payload) return Promise.resolve(make402Response())
        return Promise.resolve(makeOkResponse())
      })
      const restarted = sessionManager({
        account,
        client,
        fetch: resumeFetch as typeof globalThis.fetch,
        maxDeposit: '10',
        channelStore: durableStore(),
      })
      await restarted.fetch('https://api.example.com/data')

      // The first request carries no hint header; after the 402 the restarted
      // manager tops up and resumes the full persisted channel rather than
      // opening a new one.
      expect(new Headers(resumeFetch.mock.calls[0]?.[1]?.headers).get('Payment-Session')).toBeNull()
      expect(posted.map((payload) => payload.action)).toEqual(['topUp', 'voucher'])
      expect(posted[1]).toMatchObject({ channelId })
    })

    test('persists opened channels and deletes closed channels when supported', async () => {
      const { store, set, delete: remove } = makeChannelStore()
      let callCount = 0
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get('Authorization')
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        callCount++

        if (callCount === 1) return Promise.resolve(make402Response())
        if (payload?.action === 'open') {
          return Promise.resolve(
            new Response('ok', {
              headers: {
                'Payment-Receipt': serializeSessionReceipt(
                  createSessionReceipt({
                    acceptedCumulative: BigInt(payload.cumulativeAmount),
                    challengeId,
                    channelId: payload.channelId,
                    spent: 0n,
                  }),
                ),
              },
            }),
          )
        }
        if (payload?.action === 'close') {
          return Promise.resolve(
            new Response('ok', {
              headers: {
                'Payment-Receipt': serializeSessionReceipt(
                  createSessionReceipt({
                    acceptedCumulative: BigInt(payload.cumulativeAmount),
                    challengeId,
                    channelId: payload.channelId,
                    spent: BigInt(payload.cumulativeAmount),
                    txHash: `0x${'aa'.repeat(32)}`,
                  }),
                ),
              },
            }),
          )
        }
        return Promise.resolve(makeOkResponse())
      })
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
        channelStore: store,
      })

      await s.fetch('https://api.example.com/data')
      expect(set).toHaveBeenCalledWith(
        expect.objectContaining({
          channelId: s.channelId,
          opened: true,
        }),
      )

      await s.close()
      expect(remove).toHaveBeenCalledOnce()
    })

    test('rolls back state when opening a channel throws', async () => {
      const failingClient = createClient({
        account,
        chain: { id: 4217 } as never,
        transport: custom(
          {
            async request(args) {
              if (args.method === 'eth_chainId') return '0x1079'
              if (args.method === 'eth_getTransactionCount') return '0x0'
              if (args.method === 'eth_estimateGas') throw new Error('insufficient balance')
              if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
              if (args.method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
              throw new Error(`unexpected rpc request: ${args.method}`)
            },
          },
          { retryCount: 0 },
        ),
      })
      const mockFetch = vi.fn().mockResolvedValue(make402Response())
      const s = sessionManager({
        account,
        client: failingClient,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
      })

      await expect(s.fetch('https://api.example.com/data')).rejects.toThrow(/insufficient balance/)

      expect(s.state).toEqual({ status: 'idle' })
      expect(s.opened).toBe(false)
      expect(s.cumulative).toBe(0n)
    })

    test('automatically top-ups and retries when an HTTP session exceeds deposit', async () => {
      const postedPayloads: SessionCredentialPayload[] = []
      let callCount = 0
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        callCount++
        const authorization = new Headers(init?.headers).get('Authorization')
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (payload) postedPayloads.push(payload)

        if (callCount === 1)
          return Promise.resolve(make402Response(makeChallenge({ suggestedDeposit: '1000000' })))

        if (payload?.action === 'open') {
          return Promise.resolve(
            make402Response(
              makeChallenge({
                methodDetails: {
                  escrowContract: tip20ChannelEscrow,
                  chainId: 4217,
                  sessionProtocol: Constants.SessionProtocols.v2,
                  sessionSnapshot: {
                    acceptedCumulative: '2000000',
                    chainId: 4217,
                    channelId: payload.channelId,
                    deposit: '1000000',
                    descriptor: payload.descriptor,
                    escrow: tip20ChannelEscrow,
                    requiredCumulative: '2000000',
                    settled: '0',
                    spent: '1000000',
                    units: 1,
                  },
                },
              }),
            ),
          )
        }

        if (payload?.action === 'topUp') return Promise.resolve(makeOkResponse())

        if (payload?.action === 'voucher') {
          return Promise.resolve(
            new Response('paid', {
              status: 200,
              headers: {
                'Payment-Receipt': serializeSessionReceipt(
                  createSessionReceipt({
                    acceptedCumulative: 2_000_000n,
                    challengeId,
                    channelId: payload.channelId,
                    spent: 2_000_000n,
                    units: 2,
                  }),
                ),
              },
            }),
          )
        }

        return Promise.resolve(makeOkResponse())
      })

      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
      })

      const response = await s.fetch('https://api.example.com/data')

      expect(response.status).toBe(200)
      expect(await response.text()).toBe('paid')
      expect(postedPayloads.map((payload) => payload.action)).toEqual(['open', 'topUp', 'voucher'])
      expect(s.state).toMatchObject({
        status: 'active',
        acceptedCumulative: '2000000',
        deposit: '2000000',
        spent: '2000000',
        units: 2,
      })
    })

    test('refuses to sign an over-cap voucher during HTTP 402 retry on a channel funded above maxDeposit', async () => {
      const { store } = makeChannelStore([
        channelEntry({
          cumulativeAmount: 1_000_000n,
          deposit: 20_000_000n,
        }),
      ])

      const postedPayloads: SessionCredentialPayload[] = []
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get('Authorization')
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (payload) postedPayloads.push(payload)

        return Promise.resolve(
          make402Response(
            makeChallenge({
              methodDetails: {
                escrowContract: tip20ChannelEscrow,
                chainId: 4217,
                sessionProtocol: Constants.SessionProtocols.v2,
                sessionSnapshot: {
                  acceptedCumulative: '1000000',
                  chainId: 4217,
                  channelId: storedChannelId,
                  deposit: '20000000',
                  descriptor: storedDescriptor,
                  escrow: tip20ChannelEscrow,
                  requiredCumulative: '10000000',
                  settled: '0',
                  spent: '1000000',
                  units: 1,
                },
              },
            }),
          ),
        )
      })

      const s = sessionManager({
        account,
        channelStore: store,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '5',
      })

      await expect(s.fetch('https://api.example.com/data')).rejects.toThrow(
        'requested voucher amount 10000000 exceeds local maxDeposit 5000000',
      )

      const overCapVouchers = postedPayloads.filter(
        (payload) => payload.action === 'voucher' && BigInt(payload.cumulativeAmount) > 5_000_000n,
      )
      expect(overCapVouchers).toHaveLength(0)
    })

    test('preserves a snapshot-acknowledged open when its voucher fails', async () => {
      const { backend, store } = makeDurableChannelStore()
      const payloads: SessionCredentialPayload[] = []
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization)
          return Promise.resolve(make402Response(makeChallenge({ suggestedDeposit: '10000000' })))
        const payload = Credential.deserialize<SessionCredentialPayload>(authorization).payload
        payloads.push(payload)
        if (payload.action !== 'open')
          return Promise.resolve(new Response('failed', { status: 500 }))
        return Promise.resolve(
          make402Response(
            makeChallenge({
              methodDetails: {
                escrowContract: tip20ChannelEscrow,
                chainId: 4217,
                sessionProtocol: Constants.SessionProtocols.v2,
                sessionSnapshot: {
                  acceptedCumulative: '1000000',
                  chainId: 4217,
                  channelId: payload.channelId,
                  deposit: '10000000',
                  descriptor: payload.descriptor,
                  escrow: tip20ChannelEscrow,
                  requiredCumulative: '2000000',
                  settled: '0',
                  spent: '1000000',
                  units: 1,
                },
              },
            }),
          ),
        )
      })
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
        channelStore: store,
      })

      expect((await s.fetch('https://api.example.com/data')).status).toBe(500)
      expect(payloads.map((payload) => payload.action)).toEqual(['open', 'voucher'])
      expect(s.channelId).toBe(payloads[0]?.channelId)
      expect(s.cumulative).toBe(1_000_000n)
      expect(JSON.parse([...backend.values()][0]!)).toMatchObject({
        channelId: payloads[0]?.channelId,
        cumulativeAmount: '1000000',
        opened: true,
      })
    })

    test('preemptively top-ups before signing an HTTP voucher that exceeds deposit', async () => {
      const postedPayloads: SessionCredentialPayload[] = []
      let challengeCount = 0
      const receipt = (payload: Extract<SessionCredentialPayload, { channelId: Hex }>) =>
        new Response('paid', {
          status: 200,
          headers: {
            'Payment-Receipt': serializeSessionReceipt(
              createSessionReceipt({
                acceptedCumulative: BigInt(
                  'cumulativeAmount' in payload ? payload.cumulativeAmount : '1000000',
                ),
                challengeId,
                channelId: payload.channelId,
                spent: BigInt('cumulativeAmount' in payload ? payload.cumulativeAmount : '1000000'),
                units:
                  'cumulativeAmount' in payload && payload.cumulativeAmount === '2000000' ? 2 : 1,
              }),
            ),
          },
        })
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get('Authorization')
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (payload) postedPayloads.push(payload)

        if (!payload) {
          challengeCount++
          return Promise.resolve(
            make402Response(
              makeChallenge(challengeCount === 1 ? { suggestedDeposit: '1000000' } : {}),
            ),
          )
        }
        if (payload.action === 'topUp') return Promise.resolve(makeOkResponse())
        if (payload.action === 'open' || payload.action === 'voucher')
          return Promise.resolve(receipt(payload))
        return Promise.resolve(makeOkResponse())
      })

      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
        topUpAmount: '5',
      })

      await s.fetch('https://api.example.com/data')
      const response = await s.fetch('https://api.example.com/data')

      expect(response.status).toBe(200)
      expect(postedPayloads.map((payload) => payload.action)).toEqual(['open', 'topUp', 'voucher'])
      const topUp = postedPayloads[1]
      if (topUp?.action !== 'topUp') throw new Error('expected top-up payload')
      expect(topUp.additionalDeposit).toBe('5000000')
      expect(s.state).toMatchObject({
        status: 'active',
        acceptedCumulative: '2000000',
        deposit: '6000000',
        spent: '2000000',
        units: 2,
      })
    })

    test('preserves a successful automatic top-up when the paid retry fails', async () => {
      const { map, store } = makeChannelStore()
      const payloads: SessionCredentialPayload[] = []
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization)
          return Promise.resolve(make402Response(makeChallenge({ suggestedDeposit: '1000000' })))
        const payload = Credential.deserialize<SessionCredentialPayload>(authorization).payload
        payloads.push(payload)
        if (payload.action === 'open')
          return Promise.resolve(
            new Response('ok', {
              headers: {
                [Constants.Headers.paymentReceipt]: serializeSessionReceipt(
                  createSessionReceipt({
                    acceptedCumulative: 1_000_000n,
                    challengeId,
                    channelId: payload.channelId,
                    spent: 1_000_000n,
                    units: 3,
                  }),
                ),
              },
            }),
          )
        if (payload.action === 'topUp') return Promise.resolve(new Response(null, { status: 204 }))
        return Promise.resolve(make402Response(makeChallenge({ suggestedDeposit: '1000000' })))
      })
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '3',
        channelStore: store,
      })

      await s.fetch('https://api.example.com/data')
      expect((await s.fetch('https://api.example.com/data')).status).toBe(402)

      expect(payloads.map((payload) => payload.action)).toEqual([
        'open',
        'topUp',
        'voucher',
        'voucher',
        'voucher',
      ])
      expect(s.cumulative).toBe(1_000_000n)
      expect(s.state).toMatchObject({ status: 'active', deposit: '2000000', units: 3 })
      expect([...map.values()][0]).toMatchObject({
        cumulativeAmount: 1_000_000n,
        deposit: 2_000_000n,
      })
    })

    test('preserves a topped-up resumed channel in durable storage after payment fails', async () => {
      const { store } = makeDurableChannelStore()
      const seeded = channelEntry({ cumulativeAmount: 1_000_000n, deposit: 1_000_000n })
      await store.set(seeded)
      const payloads: SessionCredentialPayload[] = []
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization)
          return Promise.resolve(make402Response(makeChallenge({ suggestedDeposit: '1000000' })))
        const payload = Credential.deserialize<SessionCredentialPayload>(authorization).payload
        payloads.push(payload)
        return Promise.resolve(
          payload.action === 'topUp'
            ? new Response(null, { status: 204 })
            : new Response('failed', { status: 500 }),
        )
      })
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '3',
        channelStore: store,
      })

      expect((await s.fetch('https://api.example.com/data')).status).toBe(500)

      expect(payloads.map((payload) => payload.action)).toEqual(['topUp', 'voucher'])
      expect(s.cumulative).toBe(1_000_000n)
      expect(s.state).toMatchObject({ status: 'active', deposit: '2000000' })
      await expect(store.get(entryKey(seeded))).resolves.toMatchObject({
        cumulativeAmount: 1_000_000n,
        deposit: 2_000_000n,
        opened: true,
      })
    })

    test.each([
      ['new', false],
      ['replacement', true],
    ] as const)('removes a failed %s durable channel', async (_kind, seeded) => {
      const { backend, store } = makeDurableChannelStore()
      if (seeded) await store.set(channelEntry())
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        return Promise.resolve(
          authorization ? new Response('failed', { status: 500 }) : make402Response(),
        )
      })
      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        channelStore: store,
      })

      expect((await s.fetch('https://api.example.com/data')).status).toBe(500)
      expect(s.channelId).toBeUndefined()
      expect(backend.size).toBe(0)
    })
  })

  describe('concurrent automatic top-ups', () => {
    test.each([
      { count: 2, fails: false, manual: false, abort: false },
      { count: 8, fails: false, manual: false, abort: false },
      { count: 2, fails: true, manual: false, abort: false },
      { count: 8, fails: true, manual: false, abort: false },
      { count: 2, fails: false, manual: true, abort: false },
      { count: 2, fails: false, manual: true, abort: true },
    ])(
      'shares a top-up ($count requests, failure: $fails, manual: $manual, abort: $abort)',
      async ({ count, fails, manual, abort }) => {
        const entry = channelEntry({ deposit: 5_000_000n })
        const challenge = makeChallenge({ suggestedDeposit: '5000000' })
        if (!isTempoSessionChallenge(challenge)) throw new Error('expected session challenge')
        const posted: SessionCredentialPayload[] = []
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
          release = resolve
        })
        const mockFetch = vi.fn(async (_input, init?: RequestInit) => {
          const authorization = new Headers(init?.headers).get('Authorization')!
          const payload = Credential.deserialize<SessionCredentialPayload>(authorization).payload
          posted.push(payload)
          if (payload.action === 'topUp') {
            await gate
            if (fails) throw new Error('top-up outcome unknown')
          }
          return makeOkResponse()
        })
        const s = sessionManager({
          account,
          client,
          fetch: mockFetch as typeof globalThis.fetch,
          channelStore: makeChannelStore([entry]).store,
          maxDeposit: '10',
        })
        const internals = getSessionManagerInternals(s)
        const input = 'https://api.example.com/stream'
        internals.rehydrate({ channel: entry, challenge, input, spent: 0n })
        const controller = new AbortController()
        const consume = async () => {
          const response = Object.assign(
            makeSseResponse([
              formatNeedVoucherEvent({
                channelId: entry.channelId,
                deposit: '5000000',
                acceptedCumulative: '1000000',
                requiredCumulative: '6000000',
              }),
            ]),
            { challenge, channelId: entry.channelId, cumulative: 1_000_000n, receipt: null },
          )
          for await (const _chunk of internals.consumeSseResponse(input, response, {
            signal: controller.signal,
          })) {
            /* drain */
          }
        }
        const manualTopUp = manual ? s.topUp('5') : undefined
        const pending = Promise.allSettled([
          ...(manualTopUp ? [manualTopUp] : []),
          ...Array.from({ length: count }, consume),
        ])
        try {
          await vi.waitFor(() => expect(posted.some((p) => p.action === 'topUp')).toBe(true))
          if (abort) controller.abort()
        } finally {
          release()
        }
        const results = await pending
        expect(results.map((result) => result.status)).toEqual([
          ...(manual ? ['fulfilled'] : []),
          ...Array.from({ length: count }, () => (fails || abort ? 'rejected' : 'fulfilled')),
        ])
        expect(posted.filter((p) => p.action === 'topUp')).toHaveLength(1)
        expect(s.state).toMatchObject({ deposit: fails ? '5000000' : '10000000' })
      },
    )
  })

  describe('funding coordination', () => {
    function setup() {
      const entry = channelEntry({ deposit: 5_000_000n })
      const challenge = makeChallenge({ amount: '6000000', suggestedDeposit: '5000000' })
      if (!isTempoSessionChallenge(challenge)) throw new Error('expected session challenge')
      const posted: SessionCredentialPayload[] = []
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const storage = makeChannelStore([entry])
      const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get('Authorization')
        if (!authorization) return make402Response(challenge)
        const payload = Credential.deserialize<SessionCredentialPayload>(authorization).payload
        posted.push(payload)
        if (payload.action === 'topUp') await gate
        return makeOkResponse()
      })
      const manager = sessionManager({
        account,
        client,
        fetch,
        channelStore: storage.store,
        maxDeposit: '10',
      })
      const internals = getSessionManagerInternals(manager)
      const input = 'https://api.example.com/stream'
      internals.rehydrate({ channel: entry, challenge, input, spent: 0n })
      const consume = async (signal: AbortSignal) => {
        const response = Object.assign(
          makeSseResponse([
            formatNeedVoucherEvent({
              channelId: entry.channelId,
              deposit: '5000000',
              acceptedCumulative: '1000000',
              requiredCumulative: '6000000',
            }),
          ]),
          { challenge, channelId: entry.channelId, cumulative: 1_000_000n, receipt: null },
        )
        for await (const _chunk of internals.consumeSseResponse(input, response, { signal })) {
          /* drain */
        }
      }
      return {
        manager,
        internals,
        entry,
        challenge,
        input,
        storage,
        posted,
        release,
        consume,
        fetch,
      }
    }

    test('a stalled POST releases funding waiters with an unknown-outcome error', async () => {
      vi.useFakeTimers()
      const h = setup()
      try {
        const first = h.manager.topUp('5')
        await vi.waitFor(() => expect(h.posted).toHaveLength(1))
        const queued = h.manager.topUp('1')
        const results = Promise.allSettled([first, queued])
        await vi.advanceTimersByTimeAsync(30_000)
        const settled = await results
        expect(settled.map((result) => result.status)).toEqual(['rejected', 'rejected'])
        for (const result of settled)
          if (result.status === 'rejected')
            expect(result.reason.message).toContain('payment outcome unknown')
        await expect(h.manager.topUp('5')).rejects.toThrow('reconcile the pending payment')
        await expect(h.consume(new AbortController().signal)).rejects.toThrow(
          'reconcile the pending payment',
        )
        h.release()
        await vi.advanceTimersByTimeAsync(0)
        await expect(h.manager.topUp('5')).rejects.toThrow('reconcile the pending payment')
        expect(h.posted).toHaveLength(1)
        expect(h.manager.state).toMatchObject({ deposit: '5000000' })
        expect(await h.storage.store.get(entryKey(h.entry))).toMatchObject({ uncertainTopUp: true })
        const restarted = sessionManager({
          account,
          client,
          fetch: h.fetch,
          channelStore: h.storage.store,
          maxDeposit: '10',
        })
        getSessionManagerInternals(restarted).rehydrate({
          channel: (await h.storage.store.get(entryKey(h.entry)))!,
          challenge: h.challenge,
          input: h.input,
          spent: 0n,
        })
        await expect(restarted.topUp('5')).rejects.toThrow('reconcile the pending payment')
        expect(h.posted).toHaveLength(1)
        expect(await h.storage.store.get(entryKey(h.entry))).toMatchObject({ uncertainTopUp: true })
        h.fetch.mockRejectedValueOnce(new Error('close unavailable'))
        await expect(h.manager.close()).rejects.toThrow('close unavailable')
        expect(await h.storage.store.get(entryKey(h.entry))).toMatchObject({
          uncertainTopUp: true,
          channelId: h.entry.channelId,
        })
      } finally {
        h.release()
        vi.useRealTimers()
      }
    })

    test.each(['http', 'network'] as const)(
      'keeps uncertain channels when replacement fetch fails: %s',
      async (failure) => {
        const entry = channelEntry({ deposit: 5_000_000n, uncertainTopUp: true })
        const storage = makeChannelStore([entry])
        const actions: string[] = []
        const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
          const authorization = new Headers(init?.headers).get('Authorization')
          if (!authorization) return make402Response(makeChallenge({ amount: '1' }))
          actions.push(
            Credential.deserialize<SessionCredentialPayload>(authorization).payload.action,
          )
          if (failure === 'network') throw new Error('connection lost')
          return new Response('unavailable', { status: 503 })
        })
        const manager = sessionManager({
          account,
          client,
          fetch,
          channelStore: storage.store,
          maxDeposit: '10',
        })
        if (failure === 'network')
          await expect(manager.fetch('https://api.example.com/data')).rejects.toThrow(
            /connection lost|reconcile the pending payment/,
          )
        else expect((await manager.fetch('https://api.example.com/data')).status).toBe(503)
        expect(actions).toEqual(['voucher'])
        expect(storage.delete).not.toHaveBeenCalled()
        expect(await storage.store.get(entryKey(entry))).toMatchObject({
          uncertainTopUp: true,
          channelId: entry.channelId,
        })
      },
    )

    test('does not discard unresolved funding when a new authority tries to replace the channel', async () => {
      const foreignDescriptor = {
        ...storedDescriptor,
        payer: '0x0000000000000000000000000000000000000001' as Address,
        authorizedSigner: '0x0000000000000000000000000000000000000001' as Address,
      }
      const entry = channelEntry({
        uncertainTopUp: true,
        descriptor: foreignDescriptor,
        channelId: Channel.computeId({
          ...foreignDescriptor,
          chainId: 4217,
          escrow: tip20ChannelEscrow,
        }),
      })
      const storage = makeChannelStore([entry])
      const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (new Headers(init?.headers).has('Authorization'))
          throw new Error('unexpected payment dispatch')
        return make402Response()
      })
      const manager = sessionManager({
        account,
        client,
        fetch,
        channelStore: storage.store,
        maxDeposit: '10',
      })
      await expect(manager.fetch('https://api.example.com/data')).rejects.toThrow(
        'reconcile the pending payment',
      )
      expect(storage.delete).not.toHaveBeenCalled()
      expect(await storage.store.get(entryKey(entry))).toMatchObject({
        uncertainTopUp: true,
        channelId: entry.channelId,
      })
    })

    test('persists uncertainty when an in-flight automatic top-up is cancelled', async () => {
      const h = setup()
      const controller = new AbortController()
      const pending = h.consume(controller.signal)
      const rejected = expect(pending).rejects.toThrow('cancel funding')
      try {
        await vi.waitFor(() => expect(h.posted).toHaveLength(1))
        controller.abort(new Error('cancel funding'))
        await rejected
        await expect(h.manager.topUp('5')).rejects.toThrow('reconcile the pending payment')
        expect(await h.storage.store.get(entryKey(h.entry))).toMatchObject({ uncertainTopUp: true })
        expect(h.posted).toHaveLength(1)
      } finally {
        h.release()
      }
    })

    test('aborts a queued flow before the in-flight top-up completes', async () => {
      const h = setup()
      const first = h.manager.topUp('5')
      await vi.waitFor(() => expect(h.posted).toHaveLength(1))
      const controller = new AbortController()
      const listen = vi.spyOn(controller.signal, 'addEventListener')
      const queued = h.consume(controller.signal)
      const rejected = expect(queued).rejects.toThrow('stop waiting')
      try {
        await vi.waitFor(() => expect(listen).toHaveBeenCalled())
        controller.abort(new Error('stop waiting'))
        await rejected
        expect(h.posted).toHaveLength(1)
      } finally {
        h.release()
        await first
      }
    })

    test.each(['channel', 'url'] as const)(
      'rejects a queued manual top-up after its %s changes',
      async (change) => {
        const h = setup()
        const first = h.manager.topUp('5')
        await vi.waitFor(() => expect(h.posted).toHaveLength(1))
        const queued = h.manager.topUp('1')
        const rejected = expect(queued).rejects.toThrow('Session changed')
        h.internals.rehydrate({
          channel: change === 'channel' ? { ...h.entry, channelId } : h.entry,
          challenge: h.challenge,
          input: change === 'url' ? new URL('/other', h.input).href : h.input,
          spent: 0n,
        })
        h.release()
        await first
        await rejected
        expect(h.posted).toHaveLength(1)
      },
    )

    test.each([false, true])(
      'preserves a newer runtime during persistence (replacement: %s)',
      async (replacement) => {
        const h = setup()
        h.release()
        let persist!: () => void
        const gate = new Promise<void>((resolve) => {
          persist = resolve
        })
        const originalSet = h.storage.store.set
        h.storage.store.set = vi.fn(async (entry) => {
          await gate
          await originalSet(entry)
        })
        const topUp = h.manager.topUp('5')
        await vi.waitFor(() => expect(h.storage.store.set).toHaveBeenCalled())
        const newer = {
          ...h.entry,
          cumulativeAmount: 4_000_000n,
          ...(replacement ? { channelId } : {}),
        }
        h.internals.rehydrate({ channel: newer, challenge: h.challenge, input: h.input, spent: 0n })
        persist()
        await topUp
        expect(h.manager.channelId).toBe(newer.channelId)
        expect(h.manager.cumulative).toBe(4_000_000n)
        expect(await h.storage.store.get(entryKey(newer))).toMatchObject({
          channelId: newer.channelId,
          cumulativeAmount: 4_000_000n,
        })
        if (!replacement) {
          expect(h.manager.state).toMatchObject({ deposit: '10000000' })
          expect(await h.storage.store.get(entryKey(newer))).toMatchObject({
            deposit: 10_000_000n,
            cumulativeAmount: 4_000_000n,
          })
        }
      },
    )

    test('shares the funding lock with preemptive HTTP challenges', async () => {
      const h = setup()
      const first = h.manager.topUp('5')
      await vi.waitFor(() => expect(h.posted).toHaveLength(1))
      const request = h.manager.fetch(h.input)
      await vi.waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(2))
      h.release()
      await first
      await request
      expect(h.posted.filter((payload) => payload.action === 'topUp')).toHaveLength(1)
      expect(h.manager.state).toMatchObject({ deposit: '10000000' })
    })
  })

  describe('.topUp()', () => {
    test('posts a precompile top-up credential for the active channel', async () => {
      const postedPayloads: SessionCredentialPayload[] = []
      let callCount = 0
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        callCount++
        const authorization = new Headers(init?.headers).get('Authorization')
        if (authorization) {
          postedPayloads.push(
            Credential.deserialize<SessionCredentialPayload>(authorization).payload,
          )
        }
        if (callCount === 1)
          return Promise.resolve(make402Response(makeChallenge({ suggestedDeposit: '5000000' })))
        return Promise.resolve(makeOkResponse())
      })

      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
      })

      await s.fetch('https://api.example.com/data')
      expect(s.state).toMatchObject({
        status: 'active',
        acceptedCumulative: '1000000',
        deposit: '5000000',
      })
      const receipt = await s.topUp('1')

      expect(receipt).toBeUndefined()
      expect(s.state).toMatchObject({
        status: 'active',
        acceptedCumulative: '1000000',
        deposit: '6000000',
      })
      expect(postedPayloads[0]?.action).toBe('open')
      expect(postedPayloads[1]?.action).toBe('topUp')
      const openPayload = postedPayloads[0]
      const topUpPayload = postedPayloads[1]
      if (openPayload?.action !== 'open' || topUpPayload?.action !== 'topUp') {
        throw new Error('expected open then top-up payloads')
      }
      expect(topUpPayload.channelId).toBe(openPayload.channelId)
      expect(topUpPayload.descriptor).toEqual(openPayload.descriptor)
      expect(topUpPayload.additionalDeposit).toBe('1000000')
    })

    test('rejects top-up before a channel is open', async () => {
      const s = sessionManager({
        account,
        client,
        fetch: vi.fn() as typeof globalThis.fetch,
        maxDeposit: '10',
      })

      await expect(s.topUp('1')).rejects.toThrow('Cannot top up session: no open channel.')
    })

    test('rolls back optimistic vouchers when the paid retry fails', async () => {
      const postedPayloads: SessionCredentialPayload[] = []
      let callCount = 0
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        callCount++
        const authorization = new Headers(init?.headers).get('Authorization')
        if (authorization) {
          postedPayloads.push(
            Credential.deserialize<SessionCredentialPayload>(authorization).payload,
          )
        }
        if (callCount === 1)
          return Promise.resolve(make402Response(makeChallenge({ suggestedDeposit: '3000000' })))
        if (callCount >= 3 && callCount <= 6) return Promise.resolve(make402Response())
        return Promise.resolve(makeOkResponse())
      })

      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '3',
      })

      await s.fetch('https://api.example.com/data')
      expect(s.cumulative).toBe(1000000n)

      const failed = await s.fetch('https://api.example.com/data')
      expect(failed.status).toBe(402)
      expect(s.cumulative).toBe(1000000n)

      await s.topUp('1')
      expect(postedPayloads.map((payload) => payload.action)).toEqual([
        'open',
        'voucher',
        'voucher',
        'voucher',
        'topUp',
      ])
      const topUpPayload = postedPayloads[4]
      if (topUpPayload?.action !== 'topUp') throw new Error('expected top-up payload')
      expect(topUpPayload.additionalDeposit).toBe('1000000')
    })
  })

  describe('.sse() event parsing', () => {
    test('yields only message data from SSE stream', async () => {
      const events = [
        'event: message\ndata: chunk1\n\n',
        'event: message\ndata: chunk2\n\n',
        `event: payment-receipt\ndata: ${JSON.stringify({
          method: 'tempo',
          intent: 'session',
          status: 'success',
          timestamp: '2025-01-01T00:00:00.000Z',
          reference: channelId,
          challengeId,
          channelId,
          acceptedCumulative: '2000000',
          spent: '2000000',
          units: 2,
        } satisfies SessionReceipt)}\n\n`,
      ]

      let callCount = 0
      const mockFetch = vi.fn().mockImplementation(() => {
        callCount++
        if (callCount === 1) return Promise.resolve(makeSseResponse(events))
        return Promise.resolve(makeOkResponse())
      })

      const s = sessionManager({
        account: '0x0000000000000000000000000000000000000001',
        fetch: mockFetch as typeof globalThis.fetch,
      })

      // Manually set channel state to skip auto-open flow
      ;(s as any).__test_setChannel?.()

      const receiptCb = vi.fn()
      const iterable = await s.sse('https://api.example.com/stream', {
        onReceipt: receiptCb,
      })

      const messages: string[] = []
      for await (const msg of iterable) {
        messages.push(msg)
      }

      expect(messages).toEqual(['chunk1', 'chunk2'])
      expect(receiptCb).toHaveBeenCalledOnce()
      expect(receiptCb.mock.calls[0]![0].units).toBe(2)
    })

    test('posts precompile SSE top-up vouchers with the channel descriptor', async () => {
      const requestedUrls: string[] = []
      const postedPayloads: SessionCredentialPayload[] = []
      let callCount = 0
      const mockFetch = vi.fn().mockImplementation((input, init?: RequestInit) => {
        callCount++
        requestedUrls.push(input.toString())
        const authorization = new Headers(init?.headers).get('Authorization')
        if (authorization) {
          postedPayloads.push(
            Credential.deserialize<SessionCredentialPayload>(authorization).payload,
          )
        }
        if (callCount === 1) return Promise.resolve(make402Response())
        if (callCount === 2) {
          const openPayload = postedPayloads[0]
          if (openPayload?.action !== 'open') throw new Error('expected open payload')
          const needVoucher: NeedVoucherEvent = {
            channelId: openPayload.channelId,
            requiredCumulative: '2000000',
            acceptedCumulative: '1000000',
            deposit: '10000000',
          }
          return Promise.resolve(
            makeSseResponse([
              'event: message\ndata: chunk1\n\n',
              formatNeedVoucherEvent(needVoucher),
              'event: message\ndata: chunk2\n\n',
            ]),
          )
        }
        return Promise.resolve(makeOkResponse())
      })

      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
      })

      const iterable = await s.sse('https://api.example.com/stream?prompt=paid')
      const messages: string[] = []
      for await (const msg of iterable) messages.push(msg)

      expect(messages).toEqual(['chunk1', 'chunk2'])
      expect(postedPayloads[0]?.action).toBe('open')
      expect(postedPayloads[1]?.action).toBe('voucher')
      const openPayload = postedPayloads[0]
      const voucherPayload = postedPayloads[1]
      if (openPayload?.action !== 'open' || voucherPayload?.action !== 'voucher')
        throw new Error('expected open then voucher payloads')
      expect(voucherPayload.channelId).toBe(openPayload.channelId)
      expect(voucherPayload.descriptor).toEqual(openPayload.descriptor)
      expect(voucherPayload.cumulativeAmount).toBe('2000000')
      expect(requestedUrls[2]).toBe('https://api.example.com/stream?prompt=paid')
    })

    test('ignores precompile SSE voucher requests for a different channel', async () => {
      const mismatchedChannelId = `0x${'ff'.repeat(32)}` as Hex
      const needVoucher: NeedVoucherEvent = {
        channelId: mismatchedChannelId,
        requiredCumulative: '2000000',
        acceptedCumulative: '1000000',
        deposit: '10000000',
      }
      const events = [
        'event: message\ndata: chunk1\n\n',
        formatNeedVoucherEvent(needVoucher),
        'event: message\ndata: chunk2\n\n',
      ]
      const postedPayloads: SessionCredentialPayload[] = []
      let callCount = 0
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        callCount++
        const authorization = new Headers(init?.headers).get('Authorization')
        if (authorization) {
          postedPayloads.push(
            Credential.deserialize<SessionCredentialPayload>(authorization).payload,
          )
        }
        if (callCount === 1) return Promise.resolve(make402Response())
        if (callCount === 2) return Promise.resolve(makeSseResponse(events))
        return Promise.resolve(makeOkResponse())
      })

      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
      })

      const iterable = await s.sse('https://api.example.com/stream')
      const messages: string[] = []
      for await (const msg of iterable) messages.push(msg)

      expect(messages).toEqual(['chunk1', 'chunk2'])
      expect(postedPayloads.map((payload) => payload.action)).toEqual(['open'])
      expect(callCount).toBe(2)
    })

    test('retries for the event stream after an open management response', async () => {
      const postedPayloads: SessionCredentialPayload[] = []
      let callCount = 0
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        callCount++
        const authorization = new Headers(init?.headers).get('Authorization')
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (payload) postedPayloads.push(payload)

        if (!payload) {
          return Promise.resolve(make402Response(makeChallenge({ suggestedDeposit: '5000000' })))
        }

        if (payload.action === 'open') {
          return Promise.resolve(
            new Response(null, {
              status: 200,
              headers: {
                'Payment-Receipt': serializeSessionReceipt(
                  createSessionReceipt({
                    acceptedCumulative: 1_000_000n,
                    challengeId,
                    channelId: payload.channelId,
                    spent: 1_000_000n,
                    units: 1,
                  }),
                ),
              },
            }),
          )
        }

        if (payload.action === 'voucher') {
          return Promise.resolve(
            makeSseResponse([
              'event: message\ndata: chunk1\n\n',
              'event: message\ndata: chunk2\n\n',
              `event: payment-receipt\ndata: ${JSON.stringify(
                createSessionReceipt({
                  acceptedCumulative: BigInt(payload.cumulativeAmount),
                  challengeId,
                  channelId: payload.channelId,
                  spent: BigInt(payload.cumulativeAmount),
                  units: 2,
                }),
              )}\n\n`,
            ]),
          )
        }

        return Promise.resolve(makeOkResponse())
      })

      const s = sessionManager({
        account,
        client,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '10',
      })

      const iterable = await s.sse('https://api.example.com/stream')
      const messages: string[] = []
      for await (const msg of iterable) messages.push(msg)

      expect(messages).toEqual(['chunk1', 'chunk2'])
      expect(postedPayloads.map((payload) => payload.action)).toEqual(['open', 'voucher'])
      expect(callCount).toBe(4)
      expect(s.state).toMatchObject({
        status: 'active',
        acceptedCumulative: '2000000',
        deposit: '5000000',
        spent: '2000000',
        units: 2,
      })
    })
  })

  describe('error handling', () => {
    test('.sse() silently skips payment-need-voucher when no channel open', async () => {
      const needVoucher: NeedVoucherEvent = {
        channelId,
        requiredCumulative: '2000000',
        acceptedCumulative: '1000000',
        deposit: '10000000',
      }

      const events = [
        'event: message\ndata: chunk1\n\n',
        formatNeedVoucherEvent(needVoucher),
        'event: message\ndata: chunk2\n\n',
      ]

      const mockFetch = vi.fn().mockResolvedValue(makeSseResponse(events))

      const s = sessionManager({
        account: '0x0000000000000000000000000000000000000001',
        fetch: mockFetch as typeof globalThis.fetch,
      })

      const iterable = await s.sse('https://api.example.com/stream')

      const messages: string[] = []
      for await (const msg of iterable) {
        messages.push(msg)
      }

      expect(messages).toEqual(['chunk1', 'chunk2'])
      expect(mockFetch).toHaveBeenCalledOnce()
    })
  })

  describe('.sse() headers normalization', () => {
    test('preserves Headers instance properties when passed as headers', async () => {
      const mockFetch = vi.fn().mockResolvedValue(makeSseResponse(['event: message\ndata: ok\n\n']))

      const s = sessionManager({
        account: '0x0000000000000000000000000000000000000001',
        fetch: mockFetch as typeof globalThis.fetch,
      })

      const iterable = await s.sse('https://api.example.com/stream', {
        headers: new Headers({ 'Content-Type': 'application/json', 'X-Custom': 'value' }),
      })

      for await (const _ of iterable) {
        // drain
      }

      const calledHeaders = new Headers((mockFetch.mock.calls[0]![1] as RequestInit).headers)
      expect(calledHeaders.get('content-type')).toBe('application/json')
      expect(calledHeaders.get('x-custom')).toBe('value')
      expect(calledHeaders.get('accept')).toBe('text/event-stream')
    })
  })

  describe('.ws()', () => {
    test('tops up a full persisted channel before constructing the socket', async () => {
      const events: string[] = []
      const { map, set, store } = makeChannelStore([
        channelEntry({ cumulativeAmount: 1_000_000n, deposit: 1_000_000n }),
      ])
      set.mockImplementation((entry) => {
        map.set(entryKey(entry), entry)
        events.push(`set:${entry.deposit}:${entry.cumulativeAmount}`)
      })
      const fetch = vi.fn(async (_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization) {
          events.push('probe')
          return make402Response(makeChallenge({ suggestedDeposit: '1000000' }))
        }
        const payload = Credential.deserialize<SessionCredentialPayload>(authorization).payload
        if (payload.action !== 'topUp') throw new Error(`unexpected ${payload.action} fetch`)
        events.push('topUp')
        return new Response(null, { status: 204 })
      })
      function WebSocket() {
        events.push('socket')
        throw new Error('stop after preparation')
      }
      const s = sessionManager({
        account,
        client,
        fetch: fetch as typeof globalThis.fetch,
        maxDeposit: '3',
        channelStore: store,
        webSocket: WebSocket as never,
      })

      await expect(s.ws('wss://api.example.com/socket')).rejects.toThrow('stop after preparation')
      expect(events).toEqual([
        'probe',
        'topUp',
        'set:2000000:1000000',
        'set:2000000:2000000',
        'socket',
      ])
    })

    test('opens in the first offer in an allowed currency, not the first offer', async () => {
      const allowed = '0x20c0000000000000000000000000000000000001'
      const other = '0x20c0000000000000000000000000000000000002'
      const { store } = makeChannelStore([
        channelEntry({ cumulativeAmount: 1_000_000n, deposit: 1_000_000n }),
      ])
      const toppedUp: string[] = []
      const fetch = vi.fn(async (_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get(Constants.Headers.authorization)
        if (!authorization) {
          const headers = new Headers()
          headers.append(
            'WWW-Authenticate',
            Challenge.serialize(
              makeChallenge({ currency: other, suggestedDeposit: '1000000' }),
            ).replace(challengeId, 'other-currency'),
          )
          headers.append(
            'WWW-Authenticate',
            Challenge.serialize(makeChallenge({ suggestedDeposit: '1000000' })),
          )
          return new Response(null, { status: 402, headers })
        }
        const credential = Credential.deserialize<SessionCredentialPayload>(authorization)
        toppedUp.push(String(credential.challenge.request.currency))
        return new Response(null, { status: 204 })
      })
      function WebSocket() {
        throw new Error('stop after preparation')
      }
      const s = sessionManager({
        account,
        client,
        currencies: [allowed],
        fetch: fetch as typeof globalThis.fetch,
        maxDeposit: '3',
        channelStore: store,
        webSocket: WebSocket as never,
      })

      await expect(s.ws('wss://api.example.com/socket')).rejects.toThrow('stop after preparation')
      // The probe's first offer is in another currency; the allowed one tops up the stored channel.
      expect(toppedUp).toEqual([allowed])
    })

    test('requires token currencies to share the manager decimals', () => {
      const token = { address: '0x20c0000000000000000000000000000000000001', decimals: 18 } as never
      expect(() => sessionManager({ account, client, currencies: [token] })).toThrow(
        'sessionManager currencies must use `decimals` (6); a token has 18.',
      )
      expect(() =>
        sessionManager({ account, client, currencies: [token], decimals: 18 }),
      ).not.toThrow()
    })

    test('rejects a WebSocket whose offers are all in currencies the client does not allow', async () => {
      const s = sessionManager({
        account,
        client,
        currencies: ['0x20c0000000000000000000000000000000000009'],
        fetch: (async () => make402Response()) as typeof globalThis.fetch,
        webSocket: (() => {
          throw new Error('unexpected socket')
        }) as never,
      })

      await expect(s.ws('wss://api.example.com/socket')).rejects.toThrow(
        'No session challenge from this WebSocket URL is acceptable',
      )
    })
  })

  describe('.close()', () => {
    test.each(['aborted', 'consumed', 'locked', 'retry', 'options', 'string', 'URL'] as const)(
      'closes independently of the resource request (%s)',
      async (kind) => {
        const resourceUrl = 'https://api.example.com/jobs/task?model=test&stream=1'
        const controller = new AbortController()
        const transportOptions: RequestInit = {
          cache: 'no-store',
          credentials: 'include',
          integrity: 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=',
          keepalive: true,
          mode: 'same-origin',
          redirect: 'error',
          referrer: 'https://api.example.com/agent',
          referrerPolicy: 'origin',
        }
        const hasBody =
          kind === 'consumed' || kind === 'locked' || kind === 'retry' || kind === 'options'
        const input =
          kind === 'string'
            ? resourceUrl
            : kind === 'URL'
              ? new URL(resourceUrl)
              : new Request(resourceUrl, {
                  ...(kind === 'options' ? transportOptions : {}),
                  ...(hasBody ? { body: 'original prompt', method: 'POST' } : {}),
                  signal: controller.signal,
                })
        const challenge = makeChallenge({ amount: '1', suggestedDeposit: '2' })
        const refreshed = Challenge.from({ ...challenge, id: 'refreshed-close' })
        const refresh =
          kind === 'retry' || kind === 'options' || kind === 'string' || kind === 'URL'
        const closedRequests: Request[] = []
        const closeBodies: string[] = []
        const closeChallengeIds: string[] = []
        const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          // Construct and consume the effective request just as Fetch would.
          const request = new Request(input, init)
          request.signal.throwIfAborted()
          const body = await request.text()
          const authorization = request.headers.get(Constants.Headers.authorization)
          if (!authorization) return make402Response(challenge)
          const credential = Credential.deserialize<SessionCredentialPayload>(authorization)
          const payload = credential.payload
          if (payload.action === 'close') {
            closedRequests.push(request)
            closeBodies.push(body)
            closeChallengeIds.push(credential.challenge.id)
            if (refresh && closedRequests.length === 1) return make402Response(refreshed)
          } else if (payload.action !== 'open') {
            throw new Error(`unexpected ${payload.action} request`)
          }
          return new Response(null, {
            headers: {
              [Constants.Headers.paymentReceipt]: serializeSessionReceipt(
                createSessionReceipt({
                  acceptedCumulative: BigInt(payload.cumulativeAmount),
                  challengeId: credential.challenge.id,
                  channelId: payload.channelId,
                  spent: 1n,
                  ...(payload.action === 'close' ? { txHash: `0x${'aa'.repeat(32)}` as Hex } : {}),
                }),
              ),
            },
          })
        })
        const storage = makeChannelStore()
        const manager = sessionManager({
          account,
          client,
          decimals: 0,
          fetch,
          maxDeposit: '2',
          channelStore: storage.store,
        })
        // A body override leaves the original body available to lock, or to
        // expose accidental inheritance during the refreshed-close retry.
        const init =
          kind === 'locked' || kind === 'retry'
            ? { body: 'resource override', method: 'POST' }
            : undefined
        expect((await manager.fetch(input, init)).status).toBe(200)
        if (kind === 'aborted') controller.abort(new Error('cancelled inference'))
        if (kind === 'consumed') expect((input as Request).bodyUsed).toBe(true)
        const reader = kind === 'locked' ? (input as Request).body!.getReader() : undefined

        try {
          const receipt = await manager.close()
          expect(receipt?.spent).toBe('1')
          expect(manager.state).toMatchObject({ status: 'closed', channelId: receipt?.channelId })
          expect(storage.delete).toHaveBeenCalledOnce()
          expect(closeChallengeIds).toEqual(refresh ? [challenge.id, refreshed.id] : [challenge.id])
          expect(closeBodies).toEqual(refresh ? ['', ''] : [''])
          for (const request of closedRequests) {
            expect(request.method).toBe('POST')
            expect(request.url).toBe('https://api.example.com/jobs/task?model=test&stream=1')
            expect(request.signal.aborted).toBe(false)
            if (kind === 'options')
              for (const [key, value] of Object.entries(transportOptions))
                expect(Reflect.get(request, key), key).toBe(key === 'redirect' ? 'manual' : value)
          }
        } finally {
          reader?.releaseLock()
        }
      },
    )

    test('is no-op when not opened', async () => {
      const mockFetch = vi.fn()

      const s = sessionManager({
        account: '0x0000000000000000000000000000000000000001',
        fetch: mockFetch as typeof globalThis.fetch,
      })

      await s.close()
      expect(mockFetch).not.toHaveBeenCalled()
    })

    test('tracks spent from HTTP error receipts and closes at that amount', async () => {
      const postedPayloads: SessionCredentialPayload[] = []
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get('Authorization')
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined
        if (payload) postedPayloads.push(payload)

        if (!payload)
          return Promise.resolve(
            make402Response(makeChallenge({ amount: '1', suggestedDeposit: '2' })),
          )
        if (payload.action === 'open') {
          return Promise.resolve(
            new Response('upstream failed', {
              status: 500,
              headers: {
                'Payment-Receipt': serializeSessionReceipt(
                  createSessionReceipt({
                    acceptedCumulative: BigInt(payload.cumulativeAmount),
                    challengeId,
                    channelId: payload.channelId,
                    spent: 1n,
                    units: 1,
                  }),
                ),
              },
            }),
          )
        }
        if (payload.action === 'close') {
          return Promise.resolve(
            new Response(null, {
              status: 200,
              headers: {
                'Payment-Receipt': serializeSessionReceipt(
                  createSessionReceipt({
                    acceptedCumulative: BigInt(payload.cumulativeAmount),
                    challengeId,
                    channelId: payload.channelId,
                    spent: BigInt(payload.cumulativeAmount),
                    txHash: `0x${'aa'.repeat(32)}` as Hex,
                    units: 1,
                  }),
                ),
              },
            }),
          )
        }
        return Promise.resolve(makeOkResponse())
      })

      const s = sessionManager({
        account,
        client,
        decimals: 0,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '2',
      })

      const response = await s.fetch('https://api.example.com/resource')
      expect(response.status).toBe(500)
      expect(response.receipt?.spent).toBe('1')

      const closeReceipt = await s.close()
      expect(closeReceipt?.status).toBe('success')
      expect(closeReceipt?.spent).toBe('1')
      expect(s.state).toMatchObject({
        status: 'closed',
        channelId: closeReceipt?.channelId,
      })
      const closePayload = postedPayloads.find((payload) => payload.action === 'close')
      expect(closePayload?.cumulativeAmount).toBe('1')
    })

    test('rejects receipts that exceed the locally signed voucher', async () => {
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get('Authorization')
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined

        if (!payload)
          return Promise.resolve(
            make402Response(makeChallenge({ amount: '1', suggestedDeposit: '3' })),
          )
        if (payload.action === 'open') {
          return Promise.resolve(
            new Response('ok', {
              status: 200,
              headers: {
                'Payment-Receipt': serializeSessionReceipt(
                  createSessionReceipt({
                    acceptedCumulative: 3n,
                    challengeId,
                    channelId: payload.channelId,
                    spent: 3n,
                    units: 1,
                  }),
                ),
              },
            }),
          )
        }
        return Promise.resolve(makeOkResponse())
      })

      const s = sessionManager({
        account,
        client,
        decimals: 0,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '3',
      })

      await expect(s.fetch('https://api.example.com/resource')).rejects.toThrow(
        'receipt accepted cumulative exceeds local voucher state',
      )
    })

    test('surfaces close failure problem details', async () => {
      const mockFetch = vi.fn().mockImplementation((_input, init?: RequestInit) => {
        const authorization = new Headers(init?.headers).get('Authorization')
        const payload = authorization
          ? Credential.deserialize<SessionCredentialPayload>(authorization).payload
          : undefined

        if (!payload)
          return Promise.resolve(
            make402Response(makeChallenge({ amount: '1', suggestedDeposit: '2' })),
          )
        if (payload.action === 'open') {
          return Promise.resolve(
            new Response('ok', {
              status: 200,
              headers: {
                'Payment-Receipt': serializeSessionReceipt(
                  createSessionReceipt({
                    acceptedCumulative: BigInt(payload.cumulativeAmount),
                    challengeId,
                    channelId: payload.channelId,
                    spent: 1n,
                    units: 1,
                  }),
                ),
              },
            }),
          )
        }
        if (payload.action === 'close') {
          return Promise.resolve(
            new Response('close failed', {
              status: 500,
              headers: {
                'WWW-Authenticate': 'Payment error="close_failed"',
              },
            }),
          )
        }
        return Promise.resolve(makeOkResponse())
      })

      const s = sessionManager({
        account,
        client,
        decimals: 0,
        fetch: mockFetch as typeof globalThis.fetch,
        maxDeposit: '2',
      })

      const response = await s.fetch('https://api.example.com/resource')
      expect(response.status).toBe(200)
      expect(response.receipt?.spent).toBe('1')

      await expect(s.close()).rejects.toThrow(
        'Close request failed with status 500: close failed [WWW-Authenticate: Payment error="close_failed"]',
      )
    })
  })
})

describe('allowedChainIds', () => {
  test('rejects a fixed client on a different chain before any request', () => {
    const fetch = vi.fn()
    expect(() => sessionManager({ account, client, allowedChainIds: [42431], fetch })).toThrow(
      'Chain ID not allowed: 4217.',
    )
    expect(fetch).not.toHaveBeenCalled()
  })

  test.each([[4217], [42431, 4217], undefined])(
    'accepts a fixed client with compatible allowlist %s',
    (allowedChainIds) => {
      expect(() =>
        sessionManager({
          account,
          client,
          allowedChainIds,
        }),
      ).not.toThrow()
    },
  )

  test('rejects session challenges before resolving a client or signing', async () => {
    const getClient = vi.fn(() => client)
    const fetch = vi.fn(async () => make402Response())
    const manager = sessionManager({ account, allowedChainIds: [42431], getClient, fetch })
    await expect(manager.fetch('https://api.example.com')).rejects.toThrow(
      'Chain ID not allowed: 4217.',
    )
    expect(getClient).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  test.each(['challenge', 'snapshot', 'resolved client'] as const)(
    'rejects cross-chain bootstrap %s before hydration or signing',
    async (mode) => {
      const getClient = vi.fn(() =>
        mode === 'resolved client' ? { ...client, chain: { id: 42431 } as never } : client,
      )
      const store = makeChannelStore()
      const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method !== 'HEAD') return makeOkResponse()
        if (mode === 'challenge') return make402Response(makeChargeChallenge())
        return new Response(null, {
          status: 204,
          headers: {
            [Constants.Headers.paymentSessionSnapshot]: sessionManager.serializeSnapshot({
              acceptedCumulative: '0',
              chainId: 4217,
              channelId: storedChannelId,
              deposit: '10000000',
              descriptor: storedDescriptor,
              escrow: tip20ChannelEscrow,
              requiredCumulative: '0',
              settled: '0',
              spent: '0',
              units: 0,
            }),
          },
        })
      })
      const manager = sessionManager({
        account,
        bootstrap: true,
        allowedChainIds: mode === 'resolved client' ? [4217, 42431] : [42431, 1],
        getClient,
        fetch,
        channelStore: store.store,
      })
      expect((await manager.fetch('https://api.example.com')).status).toBe(200)
      expect(getClient).toHaveBeenCalledTimes(mode === 'resolved client' ? 1 : 0)
      expect(store.set).not.toHaveBeenCalled()
      expect(fetch).toHaveBeenCalledTimes(2)
    },
  )

  test.each<{
    name: string
    options: Pick<sessionManager.Parameters, 'allowCustomEscrow' | 'escrow'>
  }>([
    { name: 'default policy', options: {} },
    { name: 'escrow pin', options: { escrow: tip20ChannelEscrow, allowCustomEscrow: true } },
  ])('rejects a bootstrap snapshot from a noncanonical escrow ($name)', async ({ options }) => {
    const getClient = vi.fn(() => client)
    const store = makeChannelStore()
    const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method !== 'HEAD') return makeOkResponse()
      return new Response(null, {
        status: 204,
        headers: {
          [Constants.Headers.paymentSessionSnapshot]: sessionManager.serializeSnapshot({
            acceptedCumulative: '0',
            chainId: 4217,
            channelId: storedChannelId,
            deposit: '10000000',
            descriptor: storedDescriptor,
            escrow: '0x000000000000000000000000000000000000dEaD',
            requiredCumulative: '0',
            settled: '0',
            spent: '0',
            units: 0,
          }),
        },
      })
    })
    const manager = sessionManager({
      account,
      bootstrap: true,
      getClient,
      fetch,
      channelStore: store.store,
      ...options,
    })
    expect((await manager.fetch('https://api.example.com')).status).toBe(200)
    expect(getClient).not.toHaveBeenCalled()
    expect(store.set).not.toHaveBeenCalled()
  })

  test.each([4217, undefined])(
    'signs vouchers on the allowed chain when advertised chain is %s',
    async (chainId) => {
      const getClient = vi.fn(() => client)
      const store = makeChannelStore([channelEntry()])
      const challenge = makeChallenge({
        methodDetails: {
          chainId,
          escrowContract: tip20ChannelEscrow,
          sessionProtocol: Constants.SessionProtocols.v2,
        },
      })
      const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (!new Headers(init?.headers).has(Constants.Headers.authorization))
          return make402Response(challenge)
        return makeOkResponse()
      })
      const manager = sessionManager({
        account,
        allowedChainIds: [4217],
        getClient,
        fetch,
        channelStore: store.store,
      })
      expect((await manager.fetch('https://api.example.com')).status).toBe(200)
      expect(getClient).toHaveBeenCalledWith({ chainId: 4217 })
    },
  )
})

test('rejects an unchanged foreign session challenge before account resolution', async () => {
  const resolveAccount = vi.fn()
  const fetch = vi.fn().mockResolvedValue(make402Response())
  const manager = sessionManager({ account, client, fetch, resolveAccount })
  await expect(manager.fetch('https://relay.example/data')).rejects.toThrow('Refusing to sign')
  expect(resolveAccount).not.toHaveBeenCalled()
  expect(fetch).toHaveBeenCalledOnce()
})

test.each(['bootstrap', 'active-channel'] as const)(
  'payment opt-out bypasses session management: %s',
  async (mode) => {
    const entry = channelEntry()
    const challenge = makeChallenge({
      methodDetails: {
        escrowContract: tip20ChannelEscrow,
        chainId: 4217,
        sessionProtocol: Constants.SessionProtocols.v2,
        sessionSnapshot: {
          acceptedCumulative: '1000000',
          chainId: 4217,
          channelId: entry.channelId,
          deposit: '10000000',
          descriptor: entry.descriptor,
          escrow: tip20ChannelEscrow,
          requiredCumulative: '2000000',
          settled: '0',
          spent: '1000000',
          units: 1,
        },
      },
    })
    const fetch = vi
      .fn()
      .mockImplementation(async (_input, init?: RequestInit) =>
        new Headers(init?.headers).has('Authorization')
          ? makeOkResponse()
          : make402Response(challenge),
      )
    const manager = sessionManager({ account, fetch, client, bootstrap: mode === 'bootstrap' })
    if (mode === 'active-channel') {
      if (!isTempoSessionChallenge(challenge)) throw new Error('expected session challenge')
      getSessionManagerInternals(manager).rehydrate({
        channel: entry,
        challenge,
        input: 'https://api.example.com/data',
        spent: 0n,
      })
    }
    const before = {
      opened: manager.opened,
      channelId: manager.channelId,
      cumulative: manager.cumulative,
    }
    const response = await manager.fetch('https://api.example.com/otp', Fetch.withoutPayment())
    expect(response.status).toBe(402)
    expect(fetch).toHaveBeenCalledOnce()
    expect({
      opened: manager.opened,
      channelId: manager.channelId,
      cumulative: manager.cumulative,
    }).toEqual(before)
  },
)

test('an unpaid response cannot change shared session receipt accounting', async () => {
  const entry = channelEntry()
  const challenge = makeChallenge()
  if (!isTempoSessionChallenge(challenge)) throw new Error('expected session challenge')
  const fetch = vi.fn().mockResolvedValue(
    new Response(null, {
      headers: {
        'Payment-Receipt': serializeSessionReceipt(
          createSessionReceipt({
            channelId: entry.channelId,
            challengeId: challenge.id,
            acceptedCumulative: entry.cumulativeAmount,
            spent: 500_000n,
            units: 1,
          }),
        ),
      },
    }),
  )
  const manager = sessionManager({ account, client, fetch })
  getSessionManagerInternals(manager).rehydrate({
    channel: entry,
    challenge,
    input: 'https://api.example.com/data',
    spent: 0n,
  })
  const before = structuredClone(manager.state)
  await manager.fetch('https://api.example.com/issuer', Fetch.withoutPayment())
  expect(manager.state).toEqual(before)
})

test('refuses payment-driving SSE sessions when payment is disabled', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('event: payment-need-voucher\ndata: {}\n\n'))
  const manager = sessionManager({ account, client, fetch })
  await expect(
    manager.sse('https://api.example.com/events', {
      ...Fetch.withoutPayment(),
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow('requires payment')
  expect(fetch).not.toHaveBeenCalled()
})
