import { Hex } from 'ox'
import type { Address } from 'viem'
import { describe, expect, test, vi } from 'vp/test'

import * as Challenge from '../../../Challenge.js'
import * as Constants from '../../../Constants.js'
import * as Credential from '../../../Credential.js'
import * as IdentityClient from '../../../identity/Client.js'
import type { ChannelEntry } from '../client/ChannelOps.js'
import type { SessionContext } from '../client/CredentialState.js'
import {
  createSessionReceipt,
  formatNeedVoucherEvent,
  serializeSessionReceipt,
  tip20ChannelEscrow,
  type ChannelDescriptor,
} from '../precompile/Protocol.js'
import type { SessionSnapshot } from '../Snapshot.js'
import { initialState, type SessionState } from './Runtime.js'
import { mergeSessionCredentialContext } from './SessionManager.js'
import {
  applyTopUpResult,
  closeHttpSession,
  consumeSseSessionResponse,
  createActiveSocketSession,
  driveSseResponse,
  inCurrency,
  isExpectedSocketReceipt,
  managementInput,
  openSseSession,
  openWebSocketSession,
  postTopUp,
  prepareWebSocketSession,
  probeWebSocketSession,
  readNeedVoucherEventAmounts,
  resolveManualTopUp,
  resolveNeedVoucherContext,
  resolveRetryHttpPaymentContext,
  retryHttpPaymentRequired,
  selectSessionChallenge,
  validateSocketCloseReadyReceipt,
  validateSocketPaymentReceipt,
  webSocketProbeUrl,
  wrapSseResponse,
  type TempoSessionChallenge,
  type TopUpRequirement,
} from './Transports.js'

describe('HttpManagement', () => {
  const channelId = '0x0000000000000000000000000000000000000000000000000000000000000001' as Hex.Hex
  const salt = '0x0000000000000000000000000000000000000000000000000000000000000002' as Hex.Hex
  const expiringNonceHash =
    '0x0000000000000000000000000000000000000000000000000000000000000003' as Hex.Hex
  const token = '0x20c0000000000000000000000000000000000001' as Address
  const payee = '0x0000000000000000000000000000000000000002' as Address

  const descriptor: ChannelDescriptor = {
    payer: '0x0000000000000000000000000000000000000001',
    payee,
    operator: '0x0000000000000000000000000000000000000000',
    token,
    salt,
    authorizedSigner: '0x0000000000000000000000000000000000000001',
    expiringNonceHash,
  }

  function channel(overrides: Partial<ChannelEntry> = {}): ChannelEntry {
    return {
      channelId,
      cumulativeAmount: 5n,
      deposit: 10n,
      descriptor,
      escrow: '0x4D50500000000000000000000000000000000000',
      chainId: 4217,
      opened: true,
      ...overrides,
    }
  }

  function challenge(snapshot?: SessionSnapshot): TempoSessionChallenge {
    return Challenge.from({
      id: 'challenge-1',
      realm: 'example.test',
      method: Constants.Methods.tempo,
      intent: Constants.Intents.session,
      request: {
        amount: '1',
        currency: token,
        recipient: payee,
        decimals: 6,
        unitType: 'request',
        methodDetails: {
          chainId: 4217,
          escrowContract: undefined,
          sessionProtocol: Constants.SessionProtocols.v2,
          ...(snapshot && { [Constants.MethodDetailKeys.sessionSnapshot]: snapshot }),
        },
      },
    }) as TempoSessionChallenge
  }

  function snapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
    return {
      acceptedCumulative: '5',
      chainId: 4217,
      channelId,
      deposit: '6',
      descriptor,
      escrow: '0x4D50500000000000000000000000000000000000',
      requiredCumulative: '8',
      settled: '0',
      spent: '5',
      units: 5,
      ...overrides,
    }
  }

  function response402(challenge_: TempoSessionChallenge) {
    return new Response(null, {
      status: 402,
      headers: { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge_) },
    })
  }

  function receiptHeader(acceptedCumulative: bigint, spent: bigint, challengeId = 'challenge-1') {
    return serializeSessionReceipt(
      createSessionReceipt({
        acceptedCumulative,
        challengeId,
        channelId,
        spent,
        txHash: `0x${'aa'.repeat(32)}`,
      }),
    )
  }

  function authorizationHeader(init: RequestInit | undefined) {
    return new Headers(init?.headers).get(Constants.Headers.authorization)
  }

  describe('precompile session HTTP management helpers', () => {
    test('converts WebSocket URLs to HTTP probe URLs', () => {
      expect(webSocketProbeUrl('ws://example.test/socket?stream=1').toString()).toBe(
        'http://example.test/socket?stream=1',
      )
      expect(webSocketProbeUrl('wss://example.test/socket?stream=1').toString()).toBe(
        'https://example.test/socket?stream=1',
      )
    })

    test('leaves HTTP URLs unchanged for probe callers', () => {
      expect(webSocketProbeUrl('https://example.test/socket?stream=1').toString()).toBe(
        'https://example.test/socket?stream=1',
      )
    })

    test('preserves query state and strips fragments from management URLs', () => {
      expect(managementInput('https://example.test/resource?cursor=abc').toString()).toBe(
        'https://example.test/resource?cursor=abc',
      )
      expect(managementInput('https://example.test/resource?cursor=abc#result').toString()).toBe(
        'https://example.test/resource?cursor=abc',
      )
    })

    test('reads management URLs from Request objects of another realm', () => {
      const foreign = {
        clone() {
          return this
        },
        method: 'POST',
        url: 'https://example.test/resource?cursor=abc#result',
      } as unknown as Request
      expect(managementInput(foreign).toString()).toBe('https://example.test/resource?cursor=abc')
    })

    test('closeHttpSession turns a navigation Request into a same-origin close', async () => {
      const navigation = {
        cache: 'default',
        clone() {
          return this
        },
        credentials: 'include',
        integrity: '',
        keepalive: false,
        method: 'GET',
        mode: 'navigate',
        referrer: 'about:client',
        referrerPolicy: '',
        url: 'https://example.test/resource',
      } as unknown as Request
      const inits: RequestInit[] = []
      await closeHttpSession({
        createSessionCredential: vi.fn(async () => 'close-credential'),
        fetch: async (input, init) => {
          inits.push(init ?? {})
          // Native Fetch rejects init.mode 'navigate'; constructing the request proves it is valid.
          new Request(input, init)
          return new Response(null, {
            status: 200,
            headers: { [Constants.Headers.paymentReceipt]: receiptHeader(5n, 5n) },
          })
        },
        lastUrl: navigation,
        signedCloseAmount: '5',
        target: { challenge: challenge(), channel: channel(), channelId },
      })
      expect(inits[0]?.mode).toBe('same-origin')
    })

    test('closeHttpSession leaves relative string URLs for the configured fetch to resolve', async () => {
      // A document base or custom fetch may resolve this differently from location.href.
      vi.stubGlobal('location', { href: 'https://example.test/app/page' })
      const inputs: unknown[] = []
      try {
        await closeHttpSession({
          createSessionCredential: vi.fn(async () => 'close-credential'),
          fetch: async (input) => {
            inputs.push(input)
            return new Response(null, {
              status: 200,
              headers: { [Constants.Headers.paymentReceipt]: receiptHeader(5n, 5n) },
            })
          },
          lastUrl: 'resource?cursor=abc',
          signedCloseAmount: '5',
          target: { challenge: challenge(), channel: channel(), channelId },
        })
      } finally {
        vi.unstubAllGlobals()
      }
      expect(inputs).toEqual(['resource?cursor=abc'])
    })

    test('resolves retry context from a session challenge snapshot and matching channel', () => {
      const entry = channel()
      expect(
        resolveRetryHttpPaymentContext({
          channel: entry,
          response: response402(challenge(snapshot())),
        }),
      ).toMatchObject({
        channel: entry,
        challenge: { id: 'challenge-1' },
        snapshot: { channelId },
      })
    })

    test('does not resolve retry context without snapshot or matching channel', () => {
      expect(
        resolveRetryHttpPaymentContext({
          channel: channel(),
          response: response402(challenge()),
        }),
      ).toBeUndefined()
      expect(
        resolveRetryHttpPaymentContext({
          channel: channel({ channelId: `0x${'99'.repeat(32)}` as Hex.Hex }),
          response: response402(challenge(snapshot())),
        }),
      ).toBeUndefined()
    })

    describe('with one session challenge per currency', () => {
      const ousd = '0x20c0000000000000000000000000000000000002' as Address
      /** The same challenge in another currency, as a server offering several currencies sends. */
      function inOusd(challenge_: TempoSessionChallenge, id = 'challenge-ousd') {
        return {
          ...challenge_,
          id,
          request: { ...challenge_.request, currency: ousd },
        } as TempoSessionChallenge
      }
      function response402s(...challenges: TempoSessionChallenge[]) {
        const headers = new Headers()
        for (const challenge_ of challenges)
          headers.append(Constants.Headers.wwwAuthenticate, Challenge.serialize(challenge_))
        return new Response(null, { status: 402, headers })
      }

      test('selectSessionChallenge takes the first accepted session challenge', () => {
        const challenges = [inOusd(challenge()), challenge()]
        expect(selectSessionChallenge(challenges)?.id).toBe('challenge-ousd')
        expect(selectSessionChallenge(challenges, inCurrency(token))?.id).toBe('challenge-1')
        expect(selectSessionChallenge(challenges, inCurrency(token.toUpperCase()))?.id).toBe(
          'challenge-1',
        )
        expect(selectSessionChallenge(challenges, () => false)).toBeUndefined()
        expect(
          selectSessionChallenge([
            { ...challenge(), intent: Constants.Intents.charge } as never,
            challenge(),
          ])?.id,
        ).toBe('challenge-1')
      })

      test('resolves retry context from the challenge that snapshots the channel', () => {
        const entry = channel()
        expect(
          resolveRetryHttpPaymentContext({
            channel: entry,
            response: response402s(inOusd(challenge()), challenge(snapshot())),
          }),
        ).toMatchObject({ challenge: { id: 'challenge-1' }, snapshot: { channelId } })
      })

      test('postTopUp retries with the challenge in the channel currency', async () => {
        const createSessionCredential = vi.fn(async (challenge_) => `top-up-${challenge_.id}`)
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(
            response402s(inOusd(challenge()), { ...challenge(), id: 'challenge-usd' } as never),
          )
          .mockResolvedValueOnce(
            new Response(null, {
              status: 204,
              headers: {
                [Constants.Headers.paymentReceipt]: receiptHeader(8n, 5n, 'challenge-usd'),
              },
            }),
          )

        await postTopUp({
          additionalDeposit: 3n,
          challenge: challenge(),
          channel: channel(),
          channelId,
          createSessionCredential,
          fetch,
          input: 'https://example.test/resource',
        })

        expect(createSessionCredential.mock.calls[1]?.[0]).toMatchObject({ id: 'challenge-usd' })
      })

      test('closeHttpSession retries with the challenge in the channel currency', async () => {
        const createSessionCredential = vi.fn(async (challenge_) => `close-${challenge_.id}`)
        const fetch = vi
          .fn()
          .mockResolvedValueOnce(
            response402s(inOusd(challenge()), { ...challenge(), id: 'challenge-2' } as never),
          )
          .mockResolvedValueOnce(
            new Response(null, {
              status: 200,
              headers: { [Constants.Headers.paymentReceipt]: receiptHeader(5n, 5n, 'challenge-2') },
            }),
          )

        await closeHttpSession({
          createSessionCredential,
          fetch,
          lastUrl: 'https://example.test/resource',
          signedCloseAmount: '5',
          target: { challenge: challenge(), channel: channel(), channelId },
        })

        expect(createSessionCredential.mock.calls[1]?.[0]).toMatchObject({ id: 'challenge-2' })
      })

      test('probeWebSocketSession selects the challenge the client accepts', async () => {
        const fetch = async () => response402s(challenge(), inOusd(challenge()))

        const first = await probeWebSocketSession({ fetch, input: 'wss://example.test/socket' })
        const accepted = await probeWebSocketSession({
          acceptChallenge: inCurrency(ousd),
          fetch,
          input: 'wss://example.test/socket',
        })

        expect(first.challenge.id).toBe('challenge-1')
        expect(accepted.challenge.id).toBe('challenge-ousd')
        await expect(
          probeWebSocketSession({
            acceptChallenge: () => false,
            fetch,
            input: 'wss://example.test/socket',
          }),
        ).rejects.toThrow('No session challenge from this WebSocket URL is acceptable')
      })
    })

    test.each([undefined, false, { fallback: false, maxAmountIn: 5n }] as const)(
      'top-up preserves inherited policy and explicit override %s',
      async (autoSwap) => {
        const createSessionCredential = vi.fn(async (_challenge, context: SessionContext) => {
          expect(Object.hasOwn(context, 'autoSwap')).toBe(autoSwap !== undefined)
          expect(mergeSessionCredentialContext({ autoSwap: false }, context).autoSwap).toEqual(
            autoSwap ?? false,
          )
          return 'top-up-credential'
        })
        await postTopUp({
          additionalDeposit: 3n,
          challenge: challenge(),
          channel: channel(),
          channelId,
          autoSwap,
          createSessionCredential,
          fetch: async () => new Response(null, { status: 204 }),
          input: 'https://example.test/resource',
        })
        expect(createSessionCredential).toHaveBeenCalledOnce()
      },
    )

    test('postTopUp sends a top-up credential to the management URL', async () => {
      const createSessionCredential = vi.fn(async (_challenge, context: SessionContext) => {
        expect(context).toMatchObject({
          action: 'topUp',
          channelId,
          descriptor,
          additionalDepositRaw: '3',
        })
        return 'top-up-credential'
      })
      const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(input.toString()).toBe('https://example.test/resource?cursor=abc')
        expect(init?.method).toBe('POST')
        expect(authorizationHeader(init)).toBe('top-up-credential')
        return new Response(null, {
          status: 204,
          headers: { [Constants.Headers.paymentReceipt]: receiptHeader(8n, 5n) },
        })
      })

      const receipt = await postTopUp({
        additionalDeposit: 3n,
        challenge: challenge(),
        channel: channel(),
        channelId,
        createSessionCredential,
        fetch,
        input: 'https://example.test/resource?cursor=abc',
      })

      expect(receipt?.acceptedCumulative).toBe('8')
      expect(createSessionCredential).toHaveBeenCalledOnce()
      expect(fetch).toHaveBeenCalledOnce()
    })

    test('postTopUp retries once with the management route challenge', async () => {
      const routeChallenge = { ...challenge(), id: 'management-challenge' } as TempoSessionChallenge
      const createSessionCredential = vi.fn(async (challenge_) => `top-up-${challenge_.id}`)
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(response402(routeChallenge))
        .mockResolvedValueOnce(
          new Response(null, {
            status: 204,
            headers: {
              [Constants.Headers.paymentReceipt]: receiptHeader(8n, 5n, routeChallenge.id),
            },
          }),
        )

      const receipt = await postTopUp({
        additionalDeposit: 3n,
        challenge: challenge(),
        channel: channel(),
        channelId,
        createSessionCredential,
        fetch,
        input: 'https://example.test/resource',
      })

      expect(receipt?.challengeId).toBe(routeChallenge.id)
      expect(createSessionCredential).toHaveBeenCalledTimes(2)
      expect(authorizationHeader(fetch.mock.calls[1]?.[1])).toBe(`top-up-${routeChallenge.id}`)
    })

    test('postTopUp forwards cancellation to the management request', async () => {
      const controller = new AbortController()
      const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
        expect(init?.signal?.aborted).toBe(false)
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          })
        })
      })
      const pending = postTopUp({
        additionalDeposit: 3n,
        challenge: challenge(),
        channel: channel(),
        channelId,
        createSessionCredential: async () => 'top-up-credential',
        fetch,
        input: 'https://example.test/resource',
        signal: controller.signal,
      })

      await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
      controller.abort(new Error('cancelled'))

      await expect(pending).rejects.toThrow('cancelled')
    })

    test('times out a stalled management POST and ignores a late 402', async () => {
      vi.useFakeTimers()
      try {
        let finish!: (response: Response) => void
        let signal: AbortSignal | null | undefined
        const fetch = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
          signal = init?.signal
          return new Promise<Response>((resolve) => {
            finish = resolve
          })
        })
        const createSessionCredential = vi.fn(async () => 'top-up-credential')
        const pending = postTopUp({
          additionalDeposit: 3n,
          challenge: challenge(),
          channel: channel(),
          channelId,
          createSessionCredential,
          fetch,
          input: 'https://example.test/resource',
        })
        const rejected = expect(pending).rejects.toThrow('payment outcome unknown')
        await vi.advanceTimersByTimeAsync(30_000)
        await rejected
        expect(signal?.aborted).toBe(true)
        finish(new Response(null, { status: 402 }))
        await vi.advanceTimersByTimeAsync(0)
        expect(fetch).toHaveBeenCalledOnce()
        expect(createSessionCredential).toHaveBeenCalledOnce()
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    })

    /** How a forwarding layer passes init to its resend: as is, or with only its string keys. */
    const resendInits = [
      ['forwards the hook', (init: RequestInit): RequestInit => init],
      [
        'drops the hook',
        (init: RequestInit): RequestInit => Object.fromEntries(Object.entries(init)),
      ],
    ] as const

    /** A top-up through an identity-wrapped fetch whose Payment credential may be resent after a 401. */
    function identityTopUp(options: {
      fetch: typeof globalThis.fetch
      forward?: ((fetch: typeof globalThis.fetch) => typeof globalThis.fetch) | undefined
      prove?: ((request: Request) => Promise<Request>) | undefined
      retry?: (() => Promise<HeadersInit>) | undefined
    }) {
      const paid = {
        ...challenge(),
        expires: new Date(Date.now() + 600_000).toISOString(),
      } as TempoSessionChallenge
      const entry = channel()
      const onUncertainFunding = vi.fn()
      const identity = IdentityClient.from([
        {
          scope: '*',
          prove: options.prove ?? ((request) => request),
          retry: options.retry ?? (async () => ({})),
        },
      ])
      const pending = postTopUp({
        additionalDeposit: 3n,
        challenge: paid,
        channel: entry,
        channelId,
        createSessionCredential: async (challenge_) =>
          Credential.serialize({ challenge: challenge_, payload: { action: 'topUp' } }),
        fetch: (options.forward ?? ((fetch) => fetch))(
          IdentityClient.wrapFetch(options.fetch, identity),
        ),
        input: 'https://example.test/resource',
        onUncertainFunding,
      })
      return { entry, onUncertainFunding, pending }
    }

    test.each(['retry hook', 're-prove'] as const)(
      'returns the 401 when the identity %s stalls after a 401 on a top-up',
      async (stall) => {
        vi.useFakeTimers()
        try {
          let finish!: () => void
          const stalled = new Promise<void>((resolve) => {
            finish = resolve
          })
          let proofs = 0
          const fetch = vi.fn(async () => new Response(null, { status: 401 }))
          const { entry, onUncertainFunding, pending } = identityTopUp({
            fetch,
            prove: async (request) => {
              if (++proofs > 1 && stall === 're-prove') await stalled
              return request
            },
            retry: async () => {
              if (stall === 'retry hook') await stalled
              return {}
            },
          })
          const rejected = expect(pending).rejects.toThrow('Top-up POST failed with status 401')
          await vi.advanceTimersByTimeAsync(30_000)
          await rejected
          expect(entry.uncertainTopUp).toBeUndefined()
          expect(onUncertainFunding).not.toHaveBeenCalled()
          finish()
          await vi.advanceTimersByTimeAsync(5_000)
          expect(fetch).toHaveBeenCalledOnce()
        } finally {
          vi.useRealTimers()
        }
      },
    )

    test('times each identity wire send of a top-up, not the refresh between them', async () => {
      vi.useFakeTimers()
      try {
        const fetch = vi.fn(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20_000))
          return fetch.mock.calls.length === 1
            ? new Response(null, { status: 401 })
            : new Response(null, {
                status: 204,
                headers: { [Constants.Headers.paymentReceipt]: receiptHeader(8n, 5n) },
              })
        })
        const { entry, pending } = identityTopUp({
          fetch,
          retry: async () => {
            await new Promise((resolve) => setTimeout(resolve, 20_000))
            return {}
          },
        })
        const resolved = expect(pending).resolves.toMatchObject({ acceptedCumulative: '8' })
        await vi.advanceTimersByTimeAsync(60_000)
        await resolved
        expect(fetch).toHaveBeenCalledTimes(2)
        expect(entry.uncertainTopUp).toBeUndefined()
      } finally {
        vi.useRealTimers()
      }
    })

    test('marks a top-up uncertain when an identity wire send times out', async () => {
      vi.useFakeTimers()
      try {
        const fetch = vi.fn(() => new Promise<Response>(() => {}))
        const { entry, onUncertainFunding, pending } = identityTopUp({ fetch })
        const rejected = expect(pending).rejects.toThrow('payment outcome unknown')
        await vi.advanceTimersByTimeAsync(30_000)
        await rejected
        expect(entry.uncertainTopUp).toBe(true)
        expect(onUncertainFunding).toHaveBeenCalledWith(entry)
        expect(fetch).toHaveBeenCalledOnce()
      } finally {
        vi.useRealTimers()
      }
    })

    test.each(resendInits)(
      'marks a top-up uncertain when a layer that %s resends through the identity fetch and the resend fails',
      async (_, resendInit) => {
        const fetch = vi.fn(async () => {
          if (fetch.mock.calls.length > 2) throw new TypeError('network error')
          return new Response(null, { status: 401 })
        })
        const { entry, onUncertainFunding, pending } = identityTopUp({
          fetch,
          // Resends once when the identity fetch returns a 401.
          forward: (identity) => async (input, init) => {
            const response = await identity(input, init)
            if (response.status !== 401) return response
            return identity(input, resendInit({ ...init }))
          },
        })
        await expect(pending).rejects.toThrow('network error')
        expect(fetch).toHaveBeenCalledTimes(3)
        expect(entry.uncertainTopUp).toBe(true)
        expect(onUncertainFunding).toHaveBeenCalledWith(entry)
      },
    )

    test.each(resendInits)(
      'marks a top-up uncertain when a layer that %s resends through the identity fetch and the resend times out',
      async (_, resendInit) => {
        vi.useFakeTimers()
        try {
          const fetch = vi.fn(async () =>
            fetch.mock.calls.length > 2
              ? new Promise<Response>(() => {})
              : new Response(null, { status: 401 }),
          )
          const { entry, onUncertainFunding, pending } = identityTopUp({
            fetch,
            forward: (identity) => async (input, init) => {
              const response = await identity(input, init)
              if (response.status !== 401) return response
              return identity(input, resendInit({ ...init }))
            },
          })
          const rejected = expect(pending).rejects.toThrow('timed out')
          await vi.advanceTimersByTimeAsync(30_000)
          await rejected
          expect(fetch).toHaveBeenCalledTimes(3)
          expect(entry.uncertainTopUp).toBe(true)
          expect(onUncertainFunding).toHaveBeenCalledWith(entry)
        } finally {
          vi.useRealTimers()
        }
      },
    )

    test('keeps a top-up definite when an identity prover fails before any send', async () => {
      const fetch = vi.fn(async () => new Response(null, { status: 204 }))
      const { entry, onUncertainFunding, pending } = identityTopUp({
        fetch,
        prove: () => Promise.reject(new Error('prover failed')),
      })
      await expect(pending).rejects.toThrow('prover failed')
      expect(fetch).not.toHaveBeenCalled()
      expect(entry.uncertainTopUp).toBeUndefined()
      expect(onUncertainFunding).not.toHaveBeenCalled()
    })

    test('retryHttpPaymentRequired signs the server-required cumulative voucher', async () => {
      let entry = channel({ cumulativeAmount: 5n, deposit: 6n })
      const topUpIfNeeded = vi.fn(async () => {
        entry.deposit = 8n
      })
      const createSessionCredential = vi.fn(async (_challenge, context: SessionContext) => {
        expect(context).toMatchObject({
          action: 'voucher',
          channelId,
          descriptor,
          cumulativeAmountRaw: '8',
        })
        entry.cumulativeAmount = 8n
        return 'voucher-credential'
      })
      const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        expect(authorizationHeader(init)).toBe('voucher-credential')
        return new Response('ok', { status: 200 })
      })
      const setChallenge = vi.fn()
      const restoreCumulative = vi.fn()

      const retry = await retryHttpPaymentRequired({
        createSessionCredential,
        fetch,
        getChannel: () => entry,
        input: 'https://example.test/resource',
        response: response402(challenge(snapshot())),
        restoreCumulative,
        setChallenge,
        topUpIfNeeded,
      })

      expect(retry?.status).toBe(200)
      expect(setChallenge).toHaveBeenCalledOnce()
      expect(topUpIfNeeded).toHaveBeenCalledWith(
        expect.objectContaining({ channelId, deposit: 6n, requiredCumulative: 8n }),
      )
      expect(restoreCumulative).not.toHaveBeenCalled()
    })

    test('retryHttpPaymentRequired preserves a signal from a Request input', async () => {
      const controller = new AbortController()
      const input = new Request('https://example.test/resource', { signal: controller.signal })
      const entry = channel({ cumulativeAmount: 5n })
      const topUpIfNeeded = vi.fn(async (parameters: TopUpRequirement) => {
        expect(parameters.signal).toBe(input.signal)
        entry.cumulativeAmount = 8n
      })

      await retryHttpPaymentRequired({
        createSessionCredential: async () => 'voucher-credential',
        fetch: async () => new Response('ok', { status: 200 }),
        getChannel: () => entry,
        input,
        response: response402(challenge(snapshot())),
        restoreCumulative() {},
        setChallenge() {},
        topUpIfNeeded,
      })

      expect(topUpIfNeeded).toHaveBeenCalledOnce()
    })

    test('retryHttpPaymentRequired restores cumulative authorization when retry fails', async () => {
      const entry = channel({ cumulativeAmount: 5n })
      const restoreCumulative = vi.fn()

      await retryHttpPaymentRequired({
        createSessionCredential: async () => 'voucher-credential',
        fetch: async () => new Response('nope', { status: 500 }),
        getChannel: () => entry,
        input: 'https://example.test/resource',
        response: response402(challenge(snapshot())),
        restoreCumulative,
        setChallenge() {},
        topUpIfNeeded: async () => {},
      })

      expect(restoreCumulative).toHaveBeenCalledWith(channelId, 5n)
    })

    test('retryHttpPaymentRequired rejects over-cap requiredCumulative before topping up or signing', async () => {
      const entry = channel({ cumulativeAmount: 5n, deposit: 50n })
      const topUpIfNeeded = vi.fn(async () => {})
      const createSessionCredential = vi.fn(async () => 'voucher-credential')
      const fetch = vi.fn(async () => new Response('ok', { status: 200 }))

      await expect(
        retryHttpPaymentRequired({
          assertVoucherWithinLocalLimit(cumulativeAmount) {
            if (cumulativeAmount > 10n)
              throw new Error(
                `requested voucher amount ${cumulativeAmount} exceeds local maxDeposit 10`,
              )
          },
          createSessionCredential,
          fetch,
          getChannel: () => entry,
          input: 'https://example.test/resource',
          response: response402(challenge(snapshot({ deposit: '50', requiredCumulative: '20' }))),
          restoreCumulative() {},
          setChallenge() {},
          topUpIfNeeded,
        }),
      ).rejects.toThrow('requested voucher amount 20 exceeds local maxDeposit 10')

      expect(topUpIfNeeded).not.toHaveBeenCalled()
      expect(createSessionCredential).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
    })

    test('retryHttpPaymentRequired restores cumulative authorization when retry throws', async () => {
      const entry = channel({ cumulativeAmount: 5n })
      const restoreCumulative = vi.fn()

      await expect(
        retryHttpPaymentRequired({
          createSessionCredential: async () => 'voucher-credential',
          fetch: async () => {
            throw new Error('network failed')
          },
          getChannel: () => entry,
          input: 'https://example.test/resource',
          response: response402(challenge(snapshot())),
          restoreCumulative,
          setChallenge() {},
          topUpIfNeeded: async () => {},
        }),
      ).rejects.toThrow('network failed')

      expect(restoreCumulative).toHaveBeenCalledWith(channelId, 5n)
    })

    test('closeHttpSession posts a close credential and parses the receipt', async () => {
      const entry = channel()
      const createSessionCredential = vi.fn(async (_challenge, context: SessionContext) => {
        expect(context).toMatchObject({
          action: 'close',
          channelId,
          descriptor,
          cumulativeAmountRaw: '5',
        })
        return 'close-credential'
      })

      const receipt = await closeHttpSession({
        createSessionCredential,
        fetch: async (_input, init) => {
          expect(authorizationHeader(init)).toBe('close-credential')
          return new Response(null, {
            status: 200,
            headers: { [Constants.Headers.paymentReceipt]: receiptHeader(5n, 5n) },
          })
        },
        lastUrl: 'https://example.test/resource',
        signedCloseAmount: '5',
        target: { challenge: challenge(), channel: entry, channelId },
      })

      expect(receipt?.spent).toBe('5')
    })

    test('closeHttpSession retries once with a fresh session challenge after 402', async () => {
      const entry = channel()
      const retryChallenge = { ...challenge(), id: 'challenge-2' } as TempoSessionChallenge
      const setChallenge = vi.fn()
      const closeAmounts: string[] = []
      const createSessionCredential = vi.fn(async (challenge_, context: SessionContext) => {
        if (context.action !== 'close') throw new Error('expected close context')
        closeAmounts.push(context.cumulativeAmountRaw!)
        return `close-${challenge_.id}`
      })
      const resolveSignedCloseAmount = vi.fn(() => '6')
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(response402(retryChallenge))
        .mockResolvedValueOnce(
          new Response(null, {
            status: 200,
            headers: { [Constants.Headers.paymentReceipt]: receiptHeader(6n, 6n, 'challenge-2') },
          }),
        )

      const receipt = await closeHttpSession({
        createSessionCredential,
        fetch,
        lastUrl: 'https://example.test/resource',
        resolveSignedCloseAmount,
        signedCloseAmount: '5',
        setChallenge,
        target: { challenge: challenge(), channel: entry, channelId },
      })

      expect(receipt?.spent).toBe('6')
      expect(setChallenge).toHaveBeenCalledWith(retryChallenge)
      expect(resolveSignedCloseAmount).toHaveBeenCalledOnce()
      expect(resolveSignedCloseAmount).toHaveBeenCalledWith(retryChallenge)
      expect(closeAmounts).toEqual(['5', '6'])
      expect(createSessionCredential).toHaveBeenCalledTimes(2)
      expect(createSessionCredential.mock.calls[1]?.[0]).toMatchObject({ id: retryChallenge.id })
      expect(authorizationHeader(fetch.mock.calls[1]?.[1])).toBe('close-challenge-2')
    })

    test('closeHttpSession accepts a credited final spend below an earlier receipt', async () => {
      await expect(
        closeHttpSession({
          createSessionCredential: async () => 'close-credential',
          fetch: async () =>
            new Response(null, {
              headers: { [Constants.Headers.paymentReceipt]: receiptHeader(5n, 3n) },
            }),
          getMinimumSpent: () => 4n,
          lastUrl: 'https://example.test/resource',
          signedCloseAmount: '5',
          target: { challenge: challenge(), channel: channel(), channelId },
        }),
      ).resolves.toMatchObject({ spent: '3' })
    })

    describe('challenge with a Payment-Authorization credential header', () => {
      function headerChallenge(snapshot_?: SessionSnapshot) {
        return {
          ...challenge(snapshot_),
          header: Constants.Headers.paymentAuthorization,
        } as TempoSessionChallenge
      }

      function credentialHeaders(init: RequestInit | undefined) {
        const headers = new Headers(init?.headers)
        return {
          authorization: headers.get(Constants.Headers.authorization),
          paymentAuthorization: headers.get(Constants.Headers.paymentAuthorization),
        }
      }

      test('postTopUp sends the credential in the challenge header', async () => {
        const fetch = vi.fn(
          async (_input: RequestInfo | URL, _init?: RequestInit) =>
            new Response(null, { status: 204 }),
        )

        await postTopUp({
          additionalDeposit: 3n,
          challenge: headerChallenge(),
          channel: channel(),
          channelId,
          createSessionCredential: async () => 'top-up-credential',
          fetch,
          input: 'https://example.test/resource',
        })

        expect(credentialHeaders(fetch.mock.calls[0]?.[1])).toEqual({
          authorization: null,
          paymentAuthorization: 'top-up-credential',
        })
      })

      test('retryHttpPaymentRequired replaces the challenge header and keeps Authorization', async () => {
        const fetch = vi.fn(
          async (_input: RequestInfo | URL, _init?: RequestInit) =>
            new Response('ok', { status: 200 }),
        )

        await retryHttpPaymentRequired({
          createSessionCredential: async () => 'voucher-credential',
          fetch,
          getChannel: () => channel({ cumulativeAmount: 5n, deposit: 10n }),
          init: {
            headers: {
              Authorization: 'Bearer app-token',
              'payment-authorization': 'Payment stale-credential',
            },
          },
          input: 'https://example.test/resource',
          response: response402(headerChallenge(snapshot())),
          restoreCumulative: async () => {},
          setChallenge() {},
          topUpIfNeeded: async () => {},
        })

        expect(credentialHeaders(fetch.mock.calls[0]?.[1])).toEqual({
          authorization: 'Bearer app-token',
          paymentAuthorization: 'voucher-credential',
        })
      })

      test('postTopUp keeps the paid request Authorization', async () => {
        const fetch = vi.fn(
          async (_input: RequestInfo | URL, _init?: RequestInit) =>
            new Response(null, { status: 204 }),
        )

        await postTopUp({
          additionalDeposit: 3n,
          challenge: headerChallenge(),
          channel: channel(),
          channelId,
          createSessionCredential: async () => 'top-up-credential',
          fetch,
          headers: { Authorization: 'Bearer app-token' },
          input: 'https://example.test/resource',
        })

        expect(credentialHeaders(fetch.mock.calls[0]?.[1])).toEqual({
          authorization: 'Bearer app-token',
          paymentAuthorization: 'top-up-credential',
        })
      })

      test('closeHttpSession keeps the Request Authorization but not a stale credential', async () => {
        const fetch = vi.fn(
          async (_input: RequestInfo | URL, _init?: RequestInit) =>
            new Response(null, {
              status: 200,
              headers: { [Constants.Headers.paymentReceipt]: receiptHeader(5n, 5n) },
            }),
        )

        await closeHttpSession({
          createSessionCredential: async () => 'close-credential',
          fetch,
          lastUrl: new Request('https://example.test/resource', {
            headers: { Authorization: 'Bearer app-token' },
          }),
          signedCloseAmount: '5',
          target: { challenge: headerChallenge(), channel: channel(), channelId },
        })
        expect(credentialHeaders(fetch.mock.calls[0]?.[1])).toEqual({
          authorization: 'Bearer app-token',
          paymentAuthorization: 'close-credential',
        })

        await closeHttpSession({
          createSessionCredential: async () => 'close-credential',
          fetch,
          headers: { Authorization: 'Payment stale-credential' },
          lastUrl: 'https://example.test/resource',
          signedCloseAmount: '5',
          target: { challenge: headerChallenge(), channel: channel(), channelId },
        })
        expect(credentialHeaders(fetch.mock.calls[1]?.[1]).authorization).toBeNull()
      })

      test('closeHttpSession sends the credential in the challenge header', async () => {
        const fetch = vi.fn(
          async (_input: RequestInfo | URL, _init?: RequestInit) =>
            new Response(null, {
              status: 200,
              headers: { [Constants.Headers.paymentReceipt]: receiptHeader(5n, 5n) },
            }),
        )

        await closeHttpSession({
          createSessionCredential: async () => 'close-credential',
          fetch,
          lastUrl: 'https://example.test/resource',
          signedCloseAmount: '5',
          target: { challenge: headerChallenge(), channel: channel(), channelId },
        })

        expect(credentialHeaders(fetch.mock.calls[0]?.[1])).toEqual({
          authorization: null,
          paymentAuthorization: 'close-credential',
        })
      })
    })

    test('closeHttpSession rejects a receipt without settlement proof', async () => {
      const receipt = serializeSessionReceipt(
        createSessionReceipt({
          acceptedCumulative: 5n,
          challengeId: 'challenge-1',
          channelId,
          spent: 5n,
        }),
      )
      await expect(
        closeHttpSession({
          createSessionCredential: async () => 'close-credential',
          fetch: async () =>
            new Response(null, {
              headers: { [Constants.Headers.paymentReceipt]: receipt },
            }),
          lastUrl: 'https://example.test/resource',
          signedCloseAmount: '5',
          target: { challenge: challenge(), channel: channel(), channelId },
        }),
      ).rejects.toThrow('Session close response included a mismatched payment receipt.')
    })

    test('closeHttpSession rejects an invalid settlement transaction hash', async () => {
      for (const txHash of ['0x1234', `0x${'gg'.repeat(32)}`]) {
        const receipt = serializeSessionReceipt(
          createSessionReceipt({
            acceptedCumulative: 5n,
            challengeId: 'challenge-1',
            channelId,
            spent: 5n,
            txHash: txHash as Hex.Hex,
          }),
        )
        await expect(
          closeHttpSession({
            createSessionCredential: async () => 'close-credential',
            fetch: async () =>
              new Response(null, {
                headers: { [Constants.Headers.paymentReceipt]: receipt },
              }),
            lastUrl: 'https://example.test/resource',
            signedCloseAmount: '5',
            target: { challenge: challenge(), channel: channel(), channelId },
          }),
        ).rejects.toThrow('Session close response included a mismatched payment receipt.')
      }
    })

    test('closeHttpSession includes problem detail and challenge header on failure', async () => {
      await expect(
        closeHttpSession({
          createSessionCredential: async () => 'close-credential',
          fetch: async () =>
            new Response(JSON.stringify({ detail: 'invalid close' }), {
              status: 400,
              headers: {
                'Content-Type': 'application/problem+json',
                [Constants.Headers.wwwAuthenticate]: 'Payment id="next"',
              },
            }),
          lastUrl: 'https://example.test/resource',
          signedCloseAmount: '5',
          target: { challenge: challenge(), channel: channel(), channelId },
        }),
      ).rejects.toThrow(
        'Close request failed with status 400: invalid close [WWW-Authenticate: Payment id="next"]',
      )
    })
  })
})

describe('VoucherManagement', () => {
  const channelId = `0x${'11'.repeat(32)}` as Hex.Hex
  const challenge = Challenge.from({
    id: 'challenge-1',
    realm: 'example.test',
    method: 'tempo',
    intent: 'session',
    request: {
      amount: '1',
      currency: '0x20c0000000000000000000000000000000000001',
      recipient: '0x0000000000000000000000000000000000000002',
      decimals: 0,
      unitType: 'request',
      methodDetails: {
        chainId: 4217,
        escrowContract: tip20ChannelEscrow,
      },
    },
  }) as TempoSessionChallenge

  function channel(overrides: Partial<ChannelEntry> = {}): ChannelEntry {
    return {
      channelId,
      cumulativeAmount: 1n,
      deposit: 10n,
      descriptor: {
        payer: '0x0000000000000000000000000000000000000001' as Address,
        payee: '0x0000000000000000000000000000000000000002' as Address,
        operator: '0x0000000000000000000000000000000000000000' as Address,
        token: '0x20c0000000000000000000000000000000000001' as Address,
        salt: `0x${'22'.repeat(32)}` as Hex.Hex,
        authorizedSigner: '0x0000000000000000000000000000000000000001' as Address,
        expiringNonceHash: `0x${'33'.repeat(32)}` as Hex.Hex,
      },
      escrow: tip20ChannelEscrow,
      chainId: 4217,
      opened: true,
      ...overrides,
    }
  }

  describe('resolveNeedVoucherContext', () => {
    test('reads raw-unit amounts from need-voucher events', () => {
      expect(
        readNeedVoucherEventAmounts({
          channelId,
          acceptedCumulative: '1',
          deposit: '3',
          requiredCumulative: '5',
        }),
      ).toEqual({
        acceptedCumulative: 1n,
        deposit: 3n,
        requiredCumulative: 5n,
      })
    })

    test('tops up when required and returns voucher credential context', async () => {
      const entry = channel({ cumulativeAmount: 1n })
      const topUps: TopUpRequirement[] = []
      const controller = new AbortController()

      const resolution = await resolveNeedVoucherContext({
        assertVoucherWithinLocalLimit: vi.fn(),
        challenge,
        event: {
          channelId,
          requiredCumulative: '5',
          acceptedCumulative: '1',
          deposit: '3',
        },
        expectedChannelId: channelId,
        getChannel: () => entry,
        input: 'https://example.test/stream',
        signal: controller.signal,
        topUpIfNeeded: async (parameters) => {
          topUps.push(parameters)
        },
      })

      expect(topUps).toEqual([
        {
          challenge,
          input: 'https://example.test/stream',
          channelId,
          deposit: 3n,
          requiredCumulative: 5n,
          signal: controller.signal,
        },
      ])
      expect(resolution.status).toBe('ready')
      if (resolution.status !== 'ready') throw new Error('expected ready resolution')
      expect(entry.cumulativeAmount).toBe(1n)
      expect(resolution.context).toMatchObject({
        action: 'voucher',
        channelId,
        descriptor: entry.descriptor,
        cumulativeAmountRaw: '5',
      })
    })

    test('preserves higher local cumulative authorization', async () => {
      const entry = channel({ cumulativeAmount: 9n })

      const resolution = await resolveNeedVoucherContext({
        assertVoucherWithinLocalLimit: vi.fn(),
        challenge,
        event: {
          channelId,
          requiredCumulative: '5',
          acceptedCumulative: '1',
          deposit: '10',
        },
        expectedChannelId: channelId,
        getChannel: () => entry,
        input: 'https://example.test/stream',
        topUpIfNeeded: async () => {},
      })

      expect(entry.cumulativeAmount).toBe(9n)
      expect(resolution.status).toBe('ready')
      if (resolution.status !== 'ready') throw new Error('expected ready resolution')
      expect(resolution.context.cumulativeAmountRaw).toBe('9')
    })

    test('ignores need-voucher when the active channel disappears after top-up', async () => {
      const resolution = await resolveNeedVoucherContext({
        assertVoucherWithinLocalLimit: vi.fn(),
        challenge,
        event: {
          channelId,
          requiredCumulative: '5',
          acceptedCumulative: '1',
          deposit: '10',
        },
        expectedChannelId: channelId,
        getChannel: () => null,
        input: 'https://example.test/stream',
        topUpIfNeeded: async () => {},
      })

      expect(resolution).toEqual({ status: 'ignored', reason: 'missing-channel' })
    })

    test('ignores need-voucher events for another channel before top-up', async () => {
      const topUpIfNeeded = vi.fn()

      const resolution = await resolveNeedVoucherContext({
        assertVoucherWithinLocalLimit: vi.fn(),
        challenge,
        event: {
          channelId: `0x${'44'.repeat(32)}` as Hex.Hex,
          requiredCumulative: '5',
          acceptedCumulative: '1',
          deposit: '10',
        },
        expectedChannelId: channelId,
        getChannel: () => channel(),
        input: 'https://example.test/stream',
        topUpIfNeeded,
      })

      expect(resolution).toEqual({ status: 'ignored', reason: 'channel-mismatch' })
      expect(topUpIfNeeded).not.toHaveBeenCalled()
    })
  })

  describe('resolveManualTopUp', () => {
    test('returns a typed top-up target for an active manager session', () => {
      const assertLimit = vi.fn()

      const target = resolveManualTopUp({
        amount: '1',
        assertVoucherWithinLocalLimit: assertLimit,
        channel: channel({ cumulativeAmount: 1_000_000n, deposit: 1_000_000n }),
        decimals: 6,
        lastChallenge: challenge,
        lastUrl: 'https://api.example.com/data',
      })

      expect(target).toEqual({
        additionalDeposit: 1_000_000n,
        challenge,
        channelId,
        input: 'https://api.example.com/data',
      })
      expect(assertLimit).toHaveBeenCalledWith(2_000_000n)
    })

    test('rejects manual top-up when no channel is open or amount is non-positive', () => {
      expect(() =>
        resolveManualTopUp({
          amount: '1',
          assertVoucherWithinLocalLimit: vi.fn(),
          channel: channel({ opened: false }),
          decimals: 6,
          lastChallenge: challenge,
          lastUrl: 'https://api.example.com/data',
        }),
      ).toThrow('Cannot top up session: no open channel.')

      expect(() =>
        resolveManualTopUp({
          amount: 0n,
          assertVoucherWithinLocalLimit: vi.fn(),
          channel: channel(),
          decimals: 6,
          lastChallenge: challenge,
          lastUrl: 'https://api.example.com/data',
        }),
      ).toThrow('Top-up amount must be greater than zero.')
    })
  })

  function activeState(entry: ChannelEntry): SessionState {
    return {
      status: 'active',
      acceptedCumulative: entry.cumulativeAmount.toString(),
      challengeId: 'challenge-1',
      channelId: entry.channelId,
      deposit: entry.deposit.toString(),
      descriptor: entry.descriptor,
      spent: '40',
      units: 3,
    }
  }

  describe('applyTopUpResult', () => {
    test('adds top-up deposit without replacing it with accepted cumulative receipt value', () => {
      const entry = channel({ cumulativeAmount: 100n, deposit: 500n })
      const result = applyTopUpResult({
        additionalDeposit: 200n,
        channel: entry,
        channelId,
        currentState: activeState(entry),
        receipt: createSessionReceipt({
          acceptedCumulative: 100n,
          challengeId: 'challenge-1',
          channelId,
          spent: 80n,
          units: 4,
        }),
        spent: 40n,
      })

      expect(result?.channel.deposit).toBe(700n)
      expect(result?.state).toMatchObject({
        status: 'active',
        acceptedCumulative: '100',
        deposit: '700',
        spent: '80',
        units: 4,
      })
    })

    test('projects active state without a receipt and preserves active units', () => {
      const entry = channel({ cumulativeAmount: 100n, deposit: 500n })
      const result = applyTopUpResult({
        additionalDeposit: 50n,
        channel: entry,
        channelId,
        challengeId: 'challenge-2',
        currentState: activeState(entry),
        spent: 40n,
      })

      expect(result?.channel.deposit).toBe(550n)
      expect(result?.state).toMatchObject({
        status: 'active',
        challengeId: 'challenge-2',
        deposit: '550',
        spent: '40',
        units: 3,
      })
    })

    test('ignores top-ups for a different channel', () => {
      const entry = channel({ deposit: 500n })
      const result = applyTopUpResult({
        additionalDeposit: 50n,
        channel: entry,
        channelId: `0x${'55'.repeat(32)}` as Hex.Hex,
        currentState: initialState,
        spent: 0n,
      })

      expect(result).toBeUndefined()
      expect(entry.deposit).toBe(500n)
    })
  })
})

describe('SseDriver', () => {
  test('preserves application frames and consumes payment receipts', async () => {
    const receipt = createSessionReceipt({
      acceptedCumulative: 2n,
      challengeId: 'challenge-1',
      channelId: `0x${'01'.repeat(32)}`,
      spent: 2n,
    })
    const acceptReceipt = vi.fn()
    const response = new Response(
      [
        ': keepalive\n\n',
        'event: custom\ndata: hello\n\n',
        `event: payment-receipt\ndata: ${JSON.stringify(receipt)}\n\n`,
      ].join(''),
    )

    const frames = []
    for await (const frame of driveSseResponse({
      async onNeedVoucher() {},
      onReceipt: acceptReceipt,
      response,
    }))
      frames.push(frame)

    expect(frames).toEqual([
      { raw: ': keepalive\n\n' },
      { data: 'hello', raw: 'event: custom\ndata: hello\n\n' },
    ])
    expect(acceptReceipt).toHaveBeenCalledWith(receipt)
  })

  test('wraps standard CRLF streams and preserves response metadata', async () => {
    const receipt = createSessionReceipt({
      acceptedCumulative: 2n,
      challengeId: 'challenge-1',
      channelId: `0x${'01'.repeat(32)}`,
      spent: 2n,
    })
    const encoder = new TextEncoder()
    const source = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(': keepalive\r\n\r'))
          controller.enqueue(
            encoder.encode(
              [
                '\nevent: custom\r\ndata: hello\r\n\r\n',
                `event: payment-receipt\r\ndata: ${JSON.stringify(receipt)}\r\n\r\n`,
              ].join(''),
            ),
          )
          controller.close()
        },
      }),
      {
        headers: { 'content-length': '100', 'content-type': 'text/event-stream' },
        status: 201,
        statusText: 'Created',
      },
    )
    Object.defineProperty(source, 'url', { value: 'https://example.com/stream' })

    const response = wrapSseResponse({
      async onNeedVoucher() {},
      onReceipt() {},
      response: source,
    })

    expect(response.status).toBe(201)
    expect(response.statusText).toBe('Created')
    expect(response.url).toBe('https://example.com/stream')
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(response.headers.has('content-length')).toBe(false)
    expect(await response.text()).toBe(': keepalive\r\n\r\nevent: custom\r\ndata: hello\r\n\r\n')
  })

  test.each(['consumer', 'signal'] as const)(
    'cancels the source stream from %s',
    async (source) => {
      const abortController = new AbortController()
      const cancel = vi.fn()
      const sourceResponse = new Response(
        new ReadableStream({
          cancel,
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: first\n\n'))
          },
        }),
      )
      const response = wrapSseResponse({
        async onNeedVoucher() {},
        onReceipt() {},
        response: sourceResponse,
        signal: abortController.signal,
      })

      const reader = response.body!.getReader()
      await reader.read()
      if (source === 'signal') abortController.abort()
      else await reader.cancel()

      await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce())
    },
  )

  test('aborts an in-flight voucher handler when the wrapped response is canceled', async () => {
    let handlerSignal: AbortSignal | undefined
    const sourceResponse = new Response(
      formatNeedVoucherEvent({
        acceptedCumulative: '0',
        channelId: `0x${'01'.repeat(32)}`,
        deposit: '1',
        requiredCumulative: '1',
      }),
    )
    const response = wrapSseResponse({
      onNeedVoucher(_event, signal) {
        handlerSignal = signal
        return new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()))
      },
      onReceipt() {},
      response: sourceResponse,
    })
    const reader = response.body!.getReader()
    const read = reader.read()

    await vi.waitFor(() => expect(handlerSignal).toBeDefined())
    await reader.cancel()
    await read

    expect(handlerSignal?.aborted).toBe(true)
  })

  test('openSseSession preserves a signal carried by a Request input', async () => {
    const controller = new AbortController()
    const input = new Request('https://example.test/stream', { signal: controller.signal })
    const doFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.signal).toBe(input.signal)
      return new Response(new ReadableStream({ start: (stream) => stream.close() }), {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    })

    await openSseSession(input, undefined, {
      acceptReceipt() {},
      assertVoucherWithinLocalLimit() {},
      async createSessionCredential() {
        return 'credential'
      },
      doFetch,
      fetch: vi.fn(),
      getChallenge: () => null,
      getChannel: () => null,
      async topUpIfNeeded() {},
    })

    expect(doFetch).toHaveBeenCalledOnce()
  })

  test.each([false, true])(
    'keeps SSE voucher challenge binding and cancellation (abort %s)',
    async (cancel) => {
      const channelId = `0x${'01'.repeat(32)}` as Hex.Hex
      const token = '0x20c0000000000000000000000000000000000001' as Address
      const payee = '0x0000000000000000000000000000000000000002' as Address
      const descriptor: ChannelDescriptor = {
        authorizedSigner: '0x0000000000000000000000000000000000000001',
        expiringNonceHash: `0x${'03'.repeat(32)}` as Hex.Hex,
        operator: '0x0000000000000000000000000000000000000000',
        payee,
        payer: '0x0000000000000000000000000000000000000001',
        salt: `0x${'02'.repeat(32)}` as Hex.Hex,
        token,
      }
      const makeChallenge = (id: string) =>
        Challenge.from({
          id,
          intent: Constants.Intents.session,
          method: Constants.Methods.tempo,
          realm: 'example.test',
          request: {
            amount: '1',
            currency: token,
            methodDetails: { chainId: 4217, escrowContract: tip20ChannelEscrow },
            recipient: payee,
            unitType: 'request',
          },
        }) as TempoSessionChallenge
      const streamChallenge = makeChallenge('challenge-1')
      let currentChallenge = streamChallenge
      const controller = new AbortController()
      const createSessionCredential = vi.fn(async () => 'Payment credential')
      let postedSignal: AbortSignal | null | undefined
      const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        postedSignal = init?.signal
        expect(postedSignal?.aborted).toBe(false)
        if (cancel) return new Promise<Response>(() => {})
        return new Response(null, { status: 204 })
      })
      const channel: ChannelEntry = {
        chainId: 4217,
        channelId,
        cumulativeAmount: 1n,
        deposit: 10n,
        descriptor,
        escrow: tip20ChannelEscrow,
        opened: true,
      }
      const response = new Response(
        formatNeedVoucherEvent({
          acceptedCumulative: '1',
          channelId,
          deposit: '10',
          requiredCumulative: '2',
        }),
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
      const stream = consumeSseSessionResponse(
        'https://example.test/stream',
        response,
        { signal: controller.signal },
        {
          acceptReceipt() {},
          assertVoucherWithinLocalLimit() {},
          createSessionCredential,
          async doFetch() {
            throw new Error('unexpected resource fetch')
          },
          fetch,
          getChallenge: () => currentChallenge,
          getChannel: () => channel,
          async topUpIfNeeded() {},
        },
      )

      currentChallenge = makeChallenge('challenge-2')
      const frames: string[] = []
      const consume = (async () => {
        for await (const frame of stream) frames.push(frame)
      })()
      if (cancel) {
        const rejected = expect(consume).rejects.toThrow('cancel SSE voucher')
        await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
        controller.abort(new Error('cancel SSE voucher'))
        await rejected
        expect(postedSignal?.aborted).toBe(true)
      } else await consume

      expect(frames).toEqual([])
      expect(fetch).toHaveBeenCalledOnce()
      expect(createSessionCredential).toHaveBeenCalledOnce()
      expect(createSessionCredential).toHaveBeenCalledWith(
        streamChallenge,
        expect.objectContaining({ action: 'voucher', cumulativeAmountRaw: '2' }),
      )
    },
  )
})

describe('WsDriver', () => {
  const channelId = '0x0000000000000000000000000000000000000000000000000000000000000001' as Hex.Hex
  const challenge: TempoSessionChallenge = {
    id: 'challenge-1',
    realm: 'test',
    method: 'tempo',
    intent: 'session',
    request: {
      amount: '25',
      currency: 'pathUSD',
      methodDetails: { escrowContract: undefined },
      recipient: 'payee',
      unitType: 'chunk',
    },
  }

  function receipt(overrides: Partial<Parameters<typeof createSessionReceipt>[0]> = {}) {
    const parameters = {
      acceptedCumulative: 80n,
      challengeId: 'challenge-1',
      channelId,
      spent: 80n,
      ...overrides,
    }
    return createSessionReceipt(parameters)
  }

  describe('WsDriver socket state', () => {
    test.each(['before creation', 'connecting', 'after open', 'close', 'error'])(
      'does not authorize when interrupted %s',
      async (when) => {
        const controller = new AbortController()
        class Socket extends EventTarget {
          readyState = 0
          send = vi.fn()
          close = vi.fn()
        }
        const socket = new Socket()
        const WebSocketImpl = vi.fn(function () {
          return socket
        })
        const waitForReceipt = vi.fn()
        const removeListener = vi.spyOn(controller.signal, 'removeEventListener')
        if (when === 'before creation') controller.abort()
        const pending = openWebSocketSession({
          challenge,
          credential: Credential.serialize({ challenge, payload: { action: 'open', channelId } }),
          httpUrl: new URL('https://example.test/socket'),
          wsUrl: new URL('wss://example.test/socket'),
          WebSocket: WebSocketImpl as unknown as typeof WebSocket,
          options: { signal: controller.signal },
          createSessionCredential: vi.fn(),
          getChannel: () => null,
          setSocketSession: vi.fn(),
          refreshChallenge: vi.fn(),
          assertVoucherWithinLocalLimit: vi.fn(),
          acceptReceipt: vi.fn(),
          rejectCloseReady: vi.fn(),
          rejectReceipt: vi.fn(),
          settleCloseReady: vi.fn(),
          settleReceipt: vi.fn(),
          topUpIfNeeded: vi.fn(),
          waitForReceipt,
        })
        const rejected = expect(pending).rejects.toThrow()
        if (when === 'after open') socket.dispatchEvent(new Event('open'))
        if (when === 'connecting' || when === 'after open') controller.abort()
        if (when === 'close' || when === 'error') socket.dispatchEvent(new Event(when))
        await rejected
        socket.dispatchEvent(new Event('open'))
        expect(socket.send).not.toHaveBeenCalled()
        expect(waitForReceipt).not.toHaveBeenCalled()
        if (when === 'before creation') expect(WebSocketImpl).not.toHaveBeenCalled()
        else {
          expect(socket.close).toHaveBeenCalled()
          expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function))
        }
      },
    )

    test('hydrates socket runtime state from the opening credential', () => {
      const socket = {} as WebSocket
      const credential = Credential.serialize({
        challenge,
        payload: { action: 'open', channelId },
      })

      expect(createActiveSocketSession({ challenge, credential, socket })).toEqual({
        challenge,
        channelId,
        closeReadyReceipt: null,
        deliveredChunks: 0n,
        expectedCloseAmount: null,
        socket,
        tickCost: 25n,
      })
    })
  })

  describe('WsDriver receipt validation', () => {
    test('matches receipts to active socket challenge and channel', () => {
      expect(
        isExpectedSocketReceipt({
          challengeId: 'challenge-1',
          channelId,
          receipt: receipt(),
        }),
      ).toBe(true)

      expect(
        isExpectedSocketReceipt({
          challengeId: 'challenge-2',
          channelId,
          receipt: receipt(),
        }),
      ).toBe(false)
    })

    test('validates close-ready receipts against local cumulative authorization', () => {
      expect(
        validateSocketCloseReadyReceipt({
          challengeId: 'challenge-1',
          channelId,
          cumulativeAmount: 80n,
          receipt: receipt(),
        }),
      ).toBeUndefined()

      expect(
        validateSocketCloseReadyReceipt({
          challengeId: 'challenge-1',
          channelId,
          cumulativeAmount: 79n,
          receipt: receipt(),
        }),
      ).toBe('received payment-close-ready beyond local voucher state')

      expect(
        validateSocketCloseReadyReceipt({
          challengeId: 'challenge-1',
          channelId,
          cumulativeAmount: 80n,
          receipt: receipt({ spent: -1n }),
        }),
      ).toBe('received invalid payment-close-ready spend')
    })

    test('validates final close receipts when a close amount is expected', () => {
      expect(
        validateSocketPaymentReceipt({
          challengeId: 'challenge-1',
          channelId,
          expectedCloseAmount: '80',
          receipt: receipt({ txHash: '0x1234' }),
        }),
      ).toBeUndefined()

      expect(
        validateSocketPaymentReceipt({
          challengeId: 'challenge-1',
          channelId,
          expectedCloseAmount: '81',
          receipt: receipt({ txHash: '0x1234' }),
        }),
      ).toBe('received mismatched payment-close receipt frame')

      expect(
        validateSocketPaymentReceipt({
          challengeId: 'challenge-1',
          channelId,
          expectedCloseAmount: '80',
          receipt: receipt({ spent: 79n, txHash: '0x1234' }),
        }),
      ).toBe('received mismatched payment-close receipt frame')
    })
  })

  function makeChallenge(overrides: Partial<Challenge.Challenge> = {}): Challenge.Challenge {
    return Challenge.from({
      id: 'test-challenge',
      realm: 'test.example.com',
      method: 'tempo',
      intent: 'session',
      request: {
        amount: '1000000',
        currency: '0x20c0000000000000000000000000000000000001',
        decimals: 6,
        methodDetails: {
          chainId: 4217,
          escrowContract: tip20ChannelEscrow,
          sessionProtocol: Constants.SessionProtocols.v2,
        },
        recipient: '0x742d35cc6634c0532925a3b844bc9e7595f8fe00',
      },
      ...overrides,
    })
  }

  function make402Response(challenge: Challenge.Challenge): Response {
    return new Response(null, {
      status: 402,
      headers: { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) },
    })
  }

  describe('prepareWebSocketSession', () => {
    test('probes the HTTP URL, selects the tempo session challenge, and creates the opening credential', async () => {
      const challenge = makeChallenge()
      const events: string[] = []
      const fetch = async (input: RequestInfo | URL) => {
        events.push(`fetch:${input.toString()}`)
        return make402Response(challenge)
      }

      const prepared = await prepareWebSocketSession({
        async createSessionCredential(selected, context) {
          events.push(`credential:${selected.id}:${Object.keys(context).length}`)
          expect(selected).toEqual(challenge)
          expect(context).toEqual({})
          return 'Payment credential'
        },
        fetch,
        input: 'wss://example.test/socket?stream=1',
        onProbeUrl(url) {
          events.push(`probe:${url.toString()}`)
        },
      })

      expect(prepared).toEqual({
        challenge,
        credential: 'Payment credential',
        httpUrl: new URL('https://example.test/socket?stream=1'),
        wsUrl: new URL('wss://example.test/socket?stream=1'),
      })
      expect(events).toEqual([
        'probe:https://example.test/socket?stream=1',
        'fetch:https://example.test/socket?stream=1',
        'credential:test-challenge:0',
      ])
    })

    test('rejects cancellation while the opening credential is being signed', async () => {
      const controller = new AbortController()
      await expect(
        prepareWebSocketSession({
          async createSessionCredential() {
            controller.abort()
            return 'Payment credential'
          },
          fetch: async () => make402Response(makeChallenge()),
          input: 'wss://example.test/socket',
          signal: controller.signal,
        }),
      ).rejects.toThrow()
    })

    test('throws when the HTTP probe does not return a payment challenge', async () => {
      await expect(
        prepareWebSocketSession({
          createSessionCredential: async () => 'unused',
          fetch: async () => new Response(null, { status: 200 }),
          input: 'ws://example.test/socket',
        }),
      ).rejects.toThrow(
        'Expected a 402 payment challenge from http://example.test/socket, received 200 instead.',
      )
    })

    test('throws when the probe does not advertise a tempo session challenge', async () => {
      await expect(
        prepareWebSocketSession({
          createSessionCredential: async () => 'unused',
          fetch: async () => make402Response(makeChallenge({ intent: 'charge' })),
          input: 'ws://example.test/socket',
        }),
      ).rejects.toThrow(
        'No payment challenge received from HTTP endpoint for this WebSocket URL. The server may not require payment or did not advertise a challenge.',
      )
    })
  })
})
