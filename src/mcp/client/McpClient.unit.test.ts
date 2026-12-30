import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { Challenge, Credential, Mcp as core_Mcp, Method } from 'mppx'
import { Methods } from 'mppx/tempo'
import { describe, expect, test, vi } from 'vp/test'

import * as Budget from '../../client/Budget.js'
import * as MethodResponse from '../../client/internal/MethodResponse.js'
import {
  PaymentExpiredError,
  PaymentLimitExceededError,
  PaymentOutcomeUnknownError,
  ZoneSettlementPendingError,
} from '../../Errors.js'
import * as McpClient from './McpClient.js'

describe('MCP client spending options', () => {
  const pathUsd = '0x20c0000000000000000000000000000000000000'
  const offer = (amount: string, intent = 'charge', expires?: string) =>
    Challenge.from({
      id: `${intent}-${amount}`,
      intent,
      method: 'tempo',
      realm: 'api.example.com',
      ...(expires ? { expires } : {}),
      request: {
        amount,
        currency: pathUsd,
        recipient: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        methodDetails: { chainId: 4217 },
      },
    })
  /** A server asking for `challenge` until a call carries a credential. */
  const server = (challenge: Challenge.Challenge) =>
    vi.fn(async (params: { _meta?: Record<string, unknown> }) => {
      if (!params._meta?.[core_Mcp.credentialMetaKey])
        throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          challenges: [challenge],
          httpStatus: 402,
        })
      return { content: [{ type: 'text', text: 'ok' }] }
    })
  const setup = (
    challenge: Challenge.Challenge,
    options: Pick<
      McpClient.wrap.Config,
      'authorize' | 'funders' | 'maxPayment' | 'trustedTempoProofRealms'
    > = {},
  ) => {
    const callTool = server(challenge)
    const createCredential = vi.fn(async ({ challenge }: { challenge: Challenge.Challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )
    const mcp = McpClient.wrap({ callTool } as unknown as Pick<Client, 'callTool'>, {
      ...options,
      methods: [
        Method.toClient(
          Method.from({ name: 'tempo', intent: challenge.intent, schema: Methods.charge.schema }),
          { createCredential },
        ),
      ],
    })
    return { callTool, createCredential, mcp }
  }

  test('error: refuses a payment over maxPayment before signing', async () => {
    const { callTool, createCredential, mcp } = setup(offer('2000000'), {
      maxPayment: { value: '1', currency: 'USD' },
    })

    const error = await mcp.callTool({ name: 'paid_tool' }).catch((error) => error)

    expect(error).toBeInstanceOf(PaymentLimitExceededError)
    expect(error).toMatchObject({ limit: 'maxPayment', reason: 'amount' })
    expect(createCredential).not.toHaveBeenCalled()
    expect(callTool).toHaveBeenCalledOnce()
  })

  test('behavior: counts payments against a budget and funds them before signing', async () => {
    const steps: string[] = []
    const budget = Budget.create({ total: { value: '1.5', currency: 'USD' } })
    const { createCredential, mcp } = setup(offer('1000000'), {
      authorize: budget,
      funders: [{ fund: async () => void steps.push('fund') }],
    })
    createCredential.mockImplementation(async ({ challenge }) => {
      steps.push('sign')
      return Credential.serialize({ challenge, payload: { signature: '0x', type: 'transaction' } })
    })

    expect((await mcp.callTool({ name: 'paid_tool' })).content).toEqual([
      { type: 'text', text: 'ok' },
    ])
    await expect(mcp.callTool({ name: 'paid_tool' })).rejects.toMatchObject({
      limit: 'budget',
      reason: 'amount',
    })

    expect(steps).toEqual(['fund', 'sign'])
    expect(budget.spent()).toEqual({ value: '1', currency: 'USD' })
    expect(budget.reserved()).toEqual({ value: '0', currency: 'USD' })
  })

  test('error: refuses sessions and a challenge that expires while authorize runs', async () => {
    const authorize = vi.fn()
    const session = setup(offer('1', 'session'), {
      authorize,
      trustedTempoProofRealms: ['api.example.com'],
    })
    await expect(session.mcp.callTool({ name: 'paid_tool' })).rejects.toMatchObject({
      reason: 'intent',
    })
    expect(session.createCredential).not.toHaveBeenCalled()
    expect(authorize).not.toHaveBeenCalled()

    const expires = new Date(Date.now() + 60_000).toISOString()
    const release = vi.fn()
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
    try {
      const expiring = setup(offer('1', 'charge', expires), {
        authorize: async () => {
          vi.setSystemTime(new Date(expires).getTime() + 1)
          return { commit: vi.fn(), release }
        },
      })
      await expect(expiring.mcp.callTool({ name: 'paid_tool' })).rejects.toBeInstanceOf(
        PaymentExpiredError,
      )
      expect(expiring.createCredential).not.toHaveBeenCalled()
      expect(release).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  test('default: without spending options, any amount is paid as before', async () => {
    const { callTool, createCredential, mcp } = setup(offer('5000000000'))

    await mcp.callTool({ name: 'paid_tool' })

    expect(createCredential).toHaveBeenCalledOnce()
    expect(callTool).toHaveBeenCalledTimes(2)
  })

  test('error: rejects invalid spending options at wrap()', () => {
    expect(() =>
      setup(offer('1'), { maxPayment: { value: 'one', currency: 'USD' } as never }),
    ).toThrow(TypeError)
  })
})

describe('MCP client payment approval', () => {
  test('stops resuming a pending Zone settlement once the call is aborted', async () => {
    const challenge = Challenge.from({
      id: 'abort-test',
      intent: 'charge',
      method: 'tempo',
      realm: 'api.example.com',
      request: {},
    })
    const client = {
      async callTool() {
        throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          challenges: [challenge],
          httpStatus: 402,
        })
      },
    }
    const controller = new AbortController()
    const reason = new Error('aborted by caller')
    const createCredential = vi.fn(async (): Promise<string> => {
      controller.abort(reason)
      throw new ZoneSettlementPendingError({ challengeId: challenge.id, zoneId: 3 })
    })
    const mcp = McpClient.wrap(client as unknown as Pick<Client, 'callTool'>, {
      methods: [Method.toClient(Methods.charge, { createCredential })],
    })

    await expect(
      mcp.callTool({ name: 'paid_tool', arguments: {} }, undefined, {
        signal: controller.signal,
      }),
    ).rejects.toBe(reason)
    expect(createCredential).toHaveBeenCalledOnce()
  })

  test('does not create a credential after cancellation during approval', async () => {
    const challenge = Challenge.from({
      id: 'cancel-approval',
      intent: 'charge',
      method: 'tempo',
      realm: 'api.example.com',
      request: {},
    })
    const callTool = vi.fn(async () => {
      throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
        challenges: [challenge],
        httpStatus: 402,
      })
    })
    const controller = new AbortController()
    const reason = new Error('cancelled during approval')
    const createCredential = vi.fn(async () => 'unexpected credential')
    const mcp = McpClient.wrap({ callTool } as unknown as Pick<Client, 'callTool'>, {
      methods: [Method.toClient(Methods.charge, { createCredential })],
    })
    await expect(
      mcp.callTool({ name: 'paid_tool' }, undefined, {
        signal: controller.signal,
        onChallenge: async () => {
          await Promise.resolve()
          controller.abort(reason)
          return undefined
        },
      }),
    ).rejects.toBe(reason)
    expect(createCredential).not.toHaveBeenCalled()
    expect(callTool).toHaveBeenCalledOnce()
  })
})

describe('MCP client zero-amount Tempo proofs', () => {
  function setup(trustedTempoProofRealms?: readonly string[]) {
    const challenge = Challenge.from({
      id: 'proof-test',
      intent: 'charge',
      method: 'tempo',
      realm: 'api.example.com',
      request: { amount: '0' },
    })
    let calls = 0
    const client = {
      async callTool() {
        calls++
        if (calls === 1)
          throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
            challenges: [challenge],
            httpStatus: 402,
          })
        return { content: [{ type: 'text', text: 'ok' }] }
      },
    }
    const createCredential = vi.fn(async ({ challenge }: { challenge: Challenge.Challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'proof' },
      }),
    )
    const mcp = McpClient.wrap(client as unknown as Pick<Client, 'callTool'>, {
      methods: [Method.toClient(Methods.charge, { createCredential })],
      ...(trustedTempoProofRealms && { trustedTempoProofRealms }),
    })
    return { createCredential, mcp }
  }

  test('refuses a realm that is not trusted', async () => {
    const { createCredential, mcp } = setup()

    await expect(mcp.callTool({ name: 'auth_tool' })).rejects.toThrow(
      'Refusing to sign Tempo proof for untrusted realm "api.example.com"',
    )
    expect(createCredential).not.toHaveBeenCalled()
  })

  test('signs for a trusted realm', async () => {
    const { createCredential, mcp } = setup(['api.example.com'])

    const result = await mcp.callTool({ name: 'auth_tool' })
    expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
    expect(createCredential).toHaveBeenCalledOnce()
  })
})

describe('MCP client challenge credential header', () => {
  const challenge = (id: string) =>
    Challenge.from({ id, intent: 'charge', method: 'tempo', realm: 'api.example.com', request: {} })

  function setup(challenges: readonly unknown[]) {
    const calls: { _meta?: Record<string, unknown> }[] = []
    const client = {
      async callTool(params: { _meta?: Record<string, unknown> }) {
        calls.push(params)
        if (calls.length === 1)
          throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
            challenges,
            httpStatus: 402,
          })
        return { content: [{ type: 'text', text: 'ok' }] }
      },
    }
    const createCredential = vi.fn(async ({ challenge }: { challenge: Challenge.Challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )
    const mcp = McpClient.wrap(client as unknown as Pick<Client, 'callTool'>, {
      methods: [Method.toClient(Methods.charge, { createCredential })],
    })
    return { calls, createCredential, mcp }
  }

  test.each(['Authorization', 'X-Payment'])(
    'pays the valid challenge when another selects the credential header "%s"',
    async (header) => {
      const { calls, createCredential, mcp } = setup([
        { ...challenge('unsupported'), header },
        challenge('valid'),
      ])

      const result = await mcp.callTool({ name: 'paid_tool', arguments: {} })

      expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
      expect(createCredential).toHaveBeenCalledOnce()
      expect(createCredential.mock.calls[0]![0].challenge.id).toBe('valid')
      expect(calls).toHaveLength(2)
    },
  )

  test.each(['Authorization', 'X-Payment'])(
    'creates no credential when the only challenge selects the credential header "%s"',
    async (header) => {
      const { calls, createCredential, mcp } = setup([{ ...challenge('unsupported'), header }])

      await expect(mcp.callTool({ name: 'paid_tool', arguments: {} })).rejects.toThrow(
        'No compatible payment method. Server offers: . Client has: tempo.charge. Skipped 1 challenge that selects a credential header other than Payment-Authorization',
      )
      expect(createCredential).not.toHaveBeenCalled()
      expect(calls).toHaveLength(1)
    },
  )

  test('does not treat a malformed challenge with another credential header as payment required', async () => {
    const { id: _, ...malformed } = challenge('malformed')
    const { calls, createCredential, mcp } = setup([
      { ...malformed, header: 'X-Payment' },
      challenge('valid'),
    ])

    const error = await mcp.callTool({ name: 'paid_tool', arguments: {} }).catch((e) => e)

    expect(error).toBeInstanceOf(McpError)
    expect(error.code).toBe(core_Mcp.paymentRequiredCode)
    expect(createCredential).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })
})

describe('MCP client replayed credentials', () => {
  const challenge = Challenge.from({
    id: 'replay-test',
    intent: 'charge',
    method: 'tempo',
    realm: 'api.example.com',
    request: {},
  })
  const fresh = Challenge.from({
    id: 'replay-test-fresh',
    intent: 'charge',
    method: 'tempo',
    realm: 'api.example.com',
    request: {},
  })
  const invalidChallenge = {
    challenges: [fresh],
    httpStatus: 402,
    problem: {
      detail: 'Challenge replay-test has already been used.',
      status: 402,
      title: 'Invalid Challenge',
      type: 'https://paymentauth.org/problems/invalid-challenge',
    },
  }

  function setup(respond: (call: number, params: any) => unknown) {
    const calls: any[] = []
    const client = {
      async callTool(params: unknown) {
        calls.push(params)
        return respond(calls.length, params)
      },
    }
    const createCredential = vi.fn(async ({ challenge }: { challenge: Challenge.Challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )
    const mcp = McpClient.wrap(client as unknown as Pick<Client, 'callTool'>, {
      methods: [Method.toClient(Methods.charge, { createCredential })],
    })
    return { calls, createCredential, mcp }
  }

  test('does not pay again when the paid call gets an invalid-challenge error', async () => {
    const { calls, createCredential, mcp } = setup((call) => {
      if (call === 1)
        throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          challenges: [challenge],
          httpStatus: 402,
        })
      throw new McpError(
        core_Mcp.paymentVerificationFailedCode,
        'Invalid Challenge',
        invalidChallenge,
      )
    })

    await expect(mcp.callTool({ name: 'paid_tool' })).rejects.toThrow('Invalid Challenge')
    expect(createCredential).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(2)
  })

  test('does not pay again when the paid call gets an invalid-challenge result', async () => {
    const { calls, createCredential, mcp } = setup((call) => {
      if (call === 1)
        throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          challenges: [challenge],
          httpStatus: 402,
        })
      return {
        _meta: { [core_Mcp.paymentRequiredMetaKey]: invalidChallenge },
        content: [],
        isError: true,
      }
    })

    const result = await mcp.callTool({ name: 'paid_tool' })
    expect(result.isError).toBe(true)
    expect(result.receipt).toBeUndefined()
    expect(createCredential).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(2)
  })

  // A paid call sent again after its Challenge expired gets the same answer, so it doesn't say
  // whether the Credential settled: paying the fresh Challenge could pay twice.
  const paymentExpired = (challenges: readonly Challenge.Challenge[]) => ({
    challenges,
    httpStatus: 402,
    problem: {
      status: 402,
      title: 'Payment Expired',
      type: 'https://paymentauth.org/problems/payment-expired',
    },
  })

  test.each([
    { name: 'a fresh Challenge', offers: [fresh] },
    { name: 'a fresh Challenge before the same one', offers: [fresh, challenge] },
  ])('does not pay $name when the paid call gets a payment-expired error', async ({ offers }) => {
    const { calls, createCredential, mcp } = setup((call) => {
      if (call === 1)
        throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          challenges: [challenge],
          httpStatus: 402,
        })
      throw new McpError(
        core_Mcp.paymentVerificationFailedCode,
        'Payment Expired',
        paymentExpired(offers),
      )
    })

    await expect(mcp.callTool({ name: 'paid_tool' })).rejects.toThrow('Payment Expired')
    expect(createCredential).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(2)
  })

  test('does not pay a fresh Challenge when the paid call gets a payment-expired result', async () => {
    const { calls, createCredential, mcp } = setup((call) => {
      if (call === 1)
        throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          challenges: [challenge],
          httpStatus: 402,
        })
      return {
        _meta: { [core_Mcp.paymentRequiredMetaKey]: paymentExpired([fresh]) },
        content: [],
        isError: true,
      }
    })

    const result = await mcp.callTool({ name: 'paid_tool' })
    expect(result.isError).toBe(true)
    expect(result.receipt).toBeUndefined()
    expect(createCredential).toHaveBeenCalledOnce()
    expect(calls).toHaveLength(2)
  })

  test.each(['error', 'result'] as const)(
    'sends the same Credential again when a payment-expired %s offers its Challenge again',
    async (answer) => {
      const { calls, createCredential, mcp } = setup((call) => {
        if (call === 1)
          throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
            challenges: [challenge],
            httpStatus: 402,
          })
        if (call === 2) {
          const data = paymentExpired([challenge, fresh])
          if (answer === 'error')
            throw new McpError(core_Mcp.paymentVerificationFailedCode, 'Payment Expired', data)
          return { _meta: { [core_Mcp.paymentRequiredMetaKey]: data }, content: [], isError: true }
        }
        return { content: [{ type: 'text', text: 'ok' }] }
      })

      const result = await mcp.callTool({ name: 'paid_tool' })
      expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
      expect(createCredential).toHaveBeenCalledOnce()
      expect(calls).toHaveLength(3)
      expect(calls[2]._meta[core_Mcp.credentialMetaKey]).toEqual(
        calls[1]._meta[core_Mcp.credentialMetaKey],
      )
    },
  )

  test('sends the same Credential again after its Challenge has expired', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const expiring = Challenge.from({
        expires: new Date(Date.now() + 60_000).toISOString(),
        id: 'replay-test-expiring',
        intent: 'charge',
        method: 'tempo',
        realm: 'api.example.com',
        request: {},
      })
      const { calls, createCredential, mcp } = setup((call) => {
        if (call === 1)
          throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
            challenges: [expiring],
            httpStatus: 402,
          })
        if (call === 2) {
          vi.setSystemTime(Date.now() + 120_000)
          throw new McpError(
            core_Mcp.paymentVerificationFailedCode,
            'Payment Expired',
            paymentExpired([expiring]),
          )
        }
        return { content: [{ type: 'text', text: 'ok' }] }
      })

      const result = await mcp.callTool({ name: 'paid_tool' })
      expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
      expect(createCredential).toHaveBeenCalledOnce()
      expect(calls).toHaveLength(3)
      expect(calls[2]._meta[core_Mcp.credentialMetaKey]).toEqual(
        calls[1]._meta[core_Mcp.credentialMetaKey],
      )
    } finally {
      vi.useRealTimers()
    }
  })

  test.each(['error', 'result'] as const)(
    'does not pay a fresh Challenge a later payment-required %s offers after the Credential is sent again',
    async (answer) => {
      const { calls, createCredential, mcp } = setup((call) => {
        if (call === 1)
          throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
            challenges: [challenge],
            httpStatus: 402,
          })
        if (call === 2)
          throw new McpError(
            core_Mcp.paymentVerificationFailedCode,
            'Payment Expired',
            paymentExpired([challenge]),
          )
        if (call === 3) {
          const data = { challenges: [fresh], httpStatus: 402 }
          if (answer === 'error')
            throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', data)
          return { _meta: { [core_Mcp.paymentRequiredMetaKey]: data }, content: [], isError: true }
        }
        return { content: [{ type: 'text', text: 'ok' }] }
      })

      const result = await mcp.callTool({ name: 'paid_tool' }).catch((error) => error)
      if (answer === 'error') expect(result).toBeInstanceOf(McpError)
      else expect(result.isError).toBe(true)
      expect(createCredential).toHaveBeenCalledOnce()
      expect(calls).toHaveLength(3)
      expect(calls[2]._meta[core_Mcp.credentialMetaKey]).toEqual(
        calls[1]._meta[core_Mcp.credentialMetaKey],
      )
    },
  )

  test.each(['error', 'result'] as const)(
    'does not pay again when a push payment gets a payment-required %s',
    async (answer) => {
      const calls: unknown[] = []
      const client = {
        async callTool() {
          calls.push(undefined)
          const challenges = {
            challenges: [calls.length === 1 ? challenge : fresh],
            httpStatus: 402,
          }
          if (calls.length === 1 || answer === 'error')
            throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', challenges)
          return {
            _meta: { [core_Mcp.paymentRequiredMetaKey]: challenges },
            content: [],
            isError: true,
          }
        },
      }
      const createCredential = vi.fn(async ({ challenge }: { challenge: Challenge.Challenge }) =>
        Credential.serialize({ challenge, payload: { hash: '0xpushed', type: 'hash' } }),
      )
      const mcp = McpClient.wrap(client as unknown as Pick<Client, 'callTool'>, {
        methods: [
          MethodResponse.registerBroadcastHash(
            Method.toClient(Methods.charge, { createCredential }),
            (credential) => Credential.deserialize<{ hash: string }>(credential).payload.hash,
          ),
        ],
      })

      const error = await mcp.callTool({ name: 'paid_tool' }).catch((error) => error)

      expect(error).toBeInstanceOf(PaymentOutcomeUnknownError)
      expect(error).toMatchObject({ challenge: { id: 'replay-test' }, transactionHash: '0xpushed' })
      expect(createCredential).toHaveBeenCalledOnce()
      expect(calls).toHaveLength(2)
    },
  )

  test('does not pay when a credential the caller attached gets invalid-challenge', async () => {
    const attached = Credential.from({
      challenge,
      payload: { signature: '0xsignature', type: 'transaction' },
    })
    const { calls, createCredential, mcp } = setup(() => {
      throw new McpError(
        core_Mcp.paymentVerificationFailedCode,
        'Invalid Challenge',
        invalidChallenge,
      )
    })

    await expect(
      mcp.callTool({ name: 'paid_tool', _meta: { [core_Mcp.credentialMetaKey]: attached } }),
    ).rejects.toThrow('Invalid Challenge')
    expect(createCredential).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  test.each(['error', 'result'] as const)(
    'throws PaymentOutcomeUnknownError instead of paying again when a caller-attached broadcast credential gets a plain payment-required %s',
    async (mode) => {
      const priorChallenge = Challenge.from({
        id: 'prior-mcp-push',
        intent: 'charge',
        method: 'tempo',
        realm: 'api.example.com',
        request: { amount: '1000', currency: '0x0000000000000000000000000000000000000001' },
      })
      const attached = Credential.from({
        challenge: priorChallenge,
        payload: { hash: '0xmcp-broadcast', type: 'hash' },
      })
      const plainPaymentRequired = {
        challenges: [challenge],
        httpStatus: 402,
      }
      const { calls, createCredential, mcp } = setup(() => {
        if (mode === 'error')
          throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', plainPaymentRequired)
        return {
          _meta: { [core_Mcp.paymentRequiredMetaKey]: plainPaymentRequired },
          content: [{ type: 'text', text: 'payment required' }],
          isError: true,
        }
      })

      const error = await mcp
        .callTool({
          name: 'paid_tool',
          _meta: { [core_Mcp.credentialMetaKey]: attached },
        })
        .catch((e) => e)

      expect(error).toBeInstanceOf(PaymentOutcomeUnknownError)
      expect(error).toMatchObject({
        challenge: { id: 'prior-mcp-push' },
        transactionHash: '0xmcp-broadcast',
      })
      expect(createCredential).not.toHaveBeenCalled()
      expect(calls).toHaveLength(1)
    },
  )

  test.each([
    {
      label: 'Tempo hash with large description',
      mode: 'error' as const,
      attached: {
        challenge: Challenge.from({
          description: 'a'.repeat(70 * 1024),
          id: 'oversized-mcp-hash',
          intent: 'charge',
          method: 'tempo',
          realm: 'api.example.com',
          request: { amount: '100', currency: '0x0000000000000000000000000000000000000001' },
        }),
        payload: { hash: `0x${'ab'.repeat(32)}`, type: 'hash' },
      },
      expectedHash: `0x${'ab'.repeat(32)}`,
    },
    {
      label: 'Tempo zone with large opaque and request metadata',
      mode: 'result' as const,
      attached: {
        challenge: Challenge.from({
          id: 'oversized-mcp-zone',
          intent: 'charge',
          method: 'tempo',
          opaque: 'b'.repeat(40 * 1024),
          realm: 'api.example.com',
          request: {
            amount: '100',
            currency: '0x0000000000000000000000000000000000000001',
            metadata: 'c'.repeat(40 * 1024),
          },
        }),
        payload: {
          hash: `0x${'cd'.repeat(32)}`,
          senderTag: `0x${'ef'.repeat(32)}`,
          type: 'zone',
          zoneId: 1,
        },
      },
      expectedHash: `0x${'cd'.repeat(32)}`,
    },
  ])(
    'throws PaymentOutcomeUnknownError when caller-attached decoded MCP broadcast credential exceeds 64 KiB ($label)',
    async ({ attached, expectedHash, mode }) => {
      expect(Credential.serialize(attached).length).toBeGreaterThan(64 * 1024)
      const plainPaymentRequired = {
        challenges: [challenge],
        httpStatus: 402,
      }
      const { calls, createCredential, mcp } = setup(() => {
        if (mode === 'error')
          throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', plainPaymentRequired)
        return {
          _meta: { [core_Mcp.paymentRequiredMetaKey]: plainPaymentRequired },
          content: [{ type: 'text', text: 'payment required' }],
          isError: true,
        }
      })

      const error = await mcp
        .callTool({
          name: 'paid_tool',
          _meta: { [core_Mcp.credentialMetaKey]: attached },
        })
        .catch((e) => e)

      expect(error).toBeInstanceOf(PaymentOutcomeUnknownError)
      expect(error).toMatchObject({
        challenge: { id: attached.challenge.id },
        transactionHash: expectedHash,
      })
      expect(createCredential).not.toHaveBeenCalled()
      expect(calls).toHaveLength(1)
    },
  )

  test('uses a method decoded broadcast extractor for oversized MCP credentials', async () => {
    const createCredential = vi.fn(async () =>
      Credential.serialize({ challenge, payload: { hash: '0xsecond' } }),
    )
    const method = MethodResponse.registerBroadcastHash(
      Method.toClient(
        Method.from({
          intent: 'charge',
          name: 'test',
          schema: {
            credential: { payload: Methods.charge.schema.credential.payload },
            request: Methods.charge.schema.request,
          },
        }),
        { createCredential: createCredential as never },
      ),
      (credential) => Credential.deserialize<{ hash?: string }>(credential).payload.hash,
      (credential) => (credential.payload as { hash?: string }).hash,
    )
    const calls: unknown[] = []
    const client = {
      callTool: vi.fn(async (params: unknown) => {
        calls.push(params)
        throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          challenges: [challenge],
          httpStatus: 402,
        })
      }),
    }
    const mcp = McpClient.wrap(client as unknown as Client, {
      methods: [method],
      requireHttps: false,
    })
    const attached = {
      challenge: Challenge.from({
        description: 'd'.repeat(70 * 1024),
        id: 'oversized-custom-push',
        intent: 'charge',
        method: 'test',
        realm: 'api.example.com',
        request: {},
      }),
      payload: { hash: '0xcustom-oversized-broadcast' },
    }
    expect(Credential.serialize(attached).length).toBeGreaterThan(64 * 1024)

    const error = await mcp
      .callTool({
        name: 'paid_tool',
        _meta: { [core_Mcp.credentialMetaKey]: attached },
      })
      .catch((e) => e)

    expect(error).toBeInstanceOf(PaymentOutcomeUnknownError)
    expect(error).toMatchObject({
      challenge: { id: 'oversized-custom-push' },
      transactionHash: '0xcustom-oversized-broadcast',
    })
    expect(createCredential).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  test('does not repay when attached decoded broadcast credential has null opaque', async () => {
    const { calls, createCredential, mcp } = setup(() => {
      throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
        challenges: [challenge],
        httpStatus: 402,
      })
    })
    const attached = {
      challenge: {
        ...Challenge.from({
          id: 'null-opaque-tempo-push',
          intent: 'charge',
          method: 'tempo',
          realm: 'api.example.com',
          request: {
            amount: '1000',
            currency: '0x20c0000000000000000000000000000000000000',
            recipient: '0x0000000000000000000000000000000000000001',
          },
        }),
        opaque: null,
      },
      payload: { hash: '0xnullopaquehash', type: 'hash' },
    }

    const error = await mcp
      .callTool({
        name: 'paid_tool',
        _meta: { [core_Mcp.credentialMetaKey]: attached },
      })
      .catch((e) => e)

    expect(error).toBeInstanceOf(PaymentOutcomeUnknownError)
    expect(error).toMatchObject({
      challenge: { id: 'null-opaque-tempo-push' },
      transactionHash: '0xnullopaquehash',
    })
    expect(createCredential).not.toHaveBeenCalled()
    expect(calls).toHaveLength(1)
  })

  test('still pays a fresh Challenge after another verification failure', async () => {
    const { calls, createCredential, mcp } = setup((call) => {
      if (call === 1)
        throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          challenges: [challenge],
          httpStatus: 402,
        })
      if (call === 2)
        throw new McpError(core_Mcp.paymentVerificationFailedCode, 'Verification Failed', {
          ...invalidChallenge,
          problem: {
            ...invalidChallenge.problem,
            title: 'Verification Failed',
            type: 'https://paymentauth.org/problems/verification-failed',
          },
        })
      return { content: [{ type: 'text', text: 'ok' }] }
    })

    const result = await mcp.callTool({ name: 'paid_tool' })
    expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
    expect(createCredential).toHaveBeenCalledTimes(2)
    expect(calls).toHaveLength(3)
  })
})

describe('MCP client per-call limits', () => {
  const offer = (id: string, amount = '1') =>
    Challenge.from({
      id,
      intent: 'charge',
      method: 'tempo',
      realm: 'api.example.com',
      request: { amount },
    })
  const problem = (type: string) => ({
    status: 402,
    title: type,
    type: `https://paymentauth.org/problems/${type}`,
  })
  type Answer = { challenges?: readonly Challenge.Challenge[]; code?: number; problem?: object }

  /** A server that gives each call the next answer, and content once they run out. */
  function setup(answers: readonly Answer[], config: Partial<McpClient.wrap.Config> = {}) {
    const sent: any[] = []
    let calls = 0
    const client = {
      async callTool(params: { _meta?: Record<string, unknown> }) {
        const credential = params._meta?.[core_Mcp.credentialMetaKey]
        if (credential) sent.push(credential)
        const answer = answers[calls++]
        if (answer) {
          const { code = core_Mcp.paymentRequiredCode, ...data } = answer
          throw new McpError(code, 'Payment Required', { httpStatus: 402, ...data })
        }
        return { content: [{ type: 'text', text: 'ok' }] }
      },
    }
    let created = 0
    const createCredential = vi.fn(async ({ challenge }: { challenge: Challenge.Challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: `0x${++created}`, type: 'transaction' },
      }),
    )
    const mcp = McpClient.wrap(client as unknown as Pick<Client, 'callTool'>, {
      methods: [Method.toClient(Methods.charge, { createCredential })],
      ...config,
    })
    return { createCredential, mcp, sent }
  }
  const a = offer('a')
  const b = offer('b')

  test('default: pays again for the same Challenge and for a new one', async () => {
    for (const second of [a, b]) {
      const { createCredential, mcp, sent } = setup([{ challenges: [a] }, { challenges: [second] }])

      await mcp.callTool({ name: 'paid_tool' })

      expect(createCredential).toHaveBeenCalledTimes(2)
      expect(sent.map(({ payload }) => payload.signature)).toEqual(['0x1', '0x2'])
    }
  })

  test('behavior: sends the same Credential again for the same Challenge, counted as a resend', async () => {
    const answers = [{ challenges: [a] }, { challenges: [a] }]
    for (const limits of [{ maxPayments: 1 }, { maxResends: 1 }]) {
      const { createCredential, mcp, sent } = setup(answers, limits)

      const result = await mcp.callTool({ name: 'paid_tool' })

      expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
      expect(createCredential).toHaveBeenCalledOnce()
      expect(sent).toHaveLength(2)
      expect(sent[1]).toEqual(sent[0])
    }
  })

  test('error: ends the call at maxResends without sending the Credential again', async () => {
    const { createCredential, mcp, sent } = setup(
      [{ challenges: [a] }, { challenges: [a] }, { challenges: [a] }],
      { maxResends: 1 },
    )

    const error = await mcp.callTool({ name: 'paid_tool' }).catch((error) => error)

    expect(error).toBeInstanceOf(PaymentLimitExceededError)
    expect(error).toMatchObject({ limit: 'maxResends', reason: 'count' })
    expect(error.cause).toBeInstanceOf(McpError)
    expect(Credential.deserialize(error.credential)).toEqual(sent[0])
    expect(createCredential).toHaveBeenCalledOnce()
    expect(sent).toHaveLength(2)
  })

  test('error: ends the call at maxPayments when a new Challenge asks for another payment', async () => {
    const onChallenge = vi.fn(async () => undefined)
    const { createCredential, mcp, sent } = setup([{ challenges: [a] }, { challenges: [b] }], {
      maxPayments: 1,
      onChallenge,
    })

    const error = await mcp.callTool({ name: 'paid_tool' }).catch((error) => error)

    expect(error).toBeInstanceOf(PaymentLimitExceededError)
    expect(error).toMatchObject({ limit: 'maxPayments', reason: 'count' })
    expect(error.cause).toBeInstanceOf(McpError)
    expect(Credential.deserialize(error.credential)).toEqual(sent[0])
    expect(onChallenge).toHaveBeenCalledOnce()
    expect(createCredential).toHaveBeenCalledOnce()
    expect(sent).toHaveLength(1)
  })

  test('behavior: the same ID with other terms counts as a new payment', async () => {
    const answers = [{ challenges: [a] }, { challenges: [offer('a', '2')] }]
    const blocked = setup(answers, { maxPayments: 1 })
    await expect(blocked.mcp.callTool({ name: 'paid_tool' })).rejects.toMatchObject({
      limit: 'maxPayments',
    })
    expect(blocked.sent).toHaveLength(1)

    const paid = setup(answers, { maxPayments: 2, maxResends: 0 })
    await paid.mcp.callTool({ name: 'paid_tool' })
    expect(paid.createCredential).toHaveBeenCalledTimes(2)
  })

  test.each([
    { problem: problem('verification-failed') },
    { code: core_Mcp.paymentVerificationFailedCode },
  ])('behavior: a refused Credential is replaced, not sent again (%j)', async (refusal) => {
    const answers = [{ challenges: [a] }, { challenges: [a], ...refusal }]
    const blocked = setup(answers, { maxPayments: 1 })
    await expect(blocked.mcp.callTool({ name: 'paid_tool' })).rejects.toMatchObject({
      limit: 'maxPayments',
    })
    expect(blocked.sent).toHaveLength(1)

    const { createCredential, mcp, sent } = setup(answers, { maxPayments: 2, maxResends: 0 })
    await mcp.callTool({ name: 'paid_tool' })
    expect(createCredential).toHaveBeenCalledTimes(2)
    expect(sent.map(({ payload }) => payload.signature)).toEqual(['0x1', '0x2'])
  })

  test('behavior: a payment-required problem for the same Challenge is a resend', async () => {
    const { createCredential, mcp, sent } = setup(
      [{ challenges: [a] }, { challenges: [a], problem: problem('payment-required') }],
      { maxPayments: 1 },
    )

    await mcp.callTool({ name: 'paid_tool' })

    expect(createCredential).toHaveBeenCalledOnce()
    expect(sent).toHaveLength(2)
  })

  test('behavior: a Credential onChallenge returns is sent again only for the offer it pays', async () => {
    const other = offer('a', '2')
    const pay = (challenge: Challenge.Challenge) =>
      Credential.serialize({ challenge, payload: { signature: '0x', type: 'transaction' } })
    const onChallenge = vi.fn(async () => pay(other))
    const { mcp, sent } = setup([{ challenges: [a, other] }, { challenges: [a] }], {
      maxPayments: 1,
      onChallenge,
    })
    await expect(mcp.callTool({ name: 'paid_tool' })).rejects.toMatchObject({
      limit: 'maxPayments',
    })
    expect(sent).toHaveLength(1)

    const again = setup([{ challenges: [a, other] }, { challenges: [other] }], {
      maxPayments: 1,
      onChallenge,
    })
    await again.mcp.callTool({ name: 'paid_tool' })
    expect(again.sent).toHaveLength(2)
    expect(again.sent[1]).toEqual(again.sent[0])
  })

  test('behavior: sends an earlier Credential again when its Challenge comes back', async () => {
    const { createCredential, mcp, sent } = setup(
      [{ challenges: [a] }, { challenges: [b] }, { challenges: [a] }],
      { maxPayments: 2 },
    )

    await mcp.callTool({ name: 'paid_tool' })

    expect(createCredential).toHaveBeenCalledTimes(2)
    expect(sent.map(({ payload }) => payload.signature)).toEqual(['0x1', '0x2', '0x1'])
  })

  test('behavior: a new Challenge is still paid when only maxResends is set', async () => {
    const { createCredential, mcp } = setup([{ challenges: [a] }, { challenges: [b] }], {
      maxResends: 0,
    })

    await mcp.callTool({ name: 'paid_tool' })

    expect(createCredential).toHaveBeenCalledTimes(2)
  })

  test('error: maxPayments 0 creates and sends nothing', async () => {
    const { createCredential, mcp, sent } = setup([{ challenges: [a] }], { maxPayments: 0 })

    const error = await mcp.callTool({ name: 'paid_tool' }).catch((error) => error)

    expect(error).toMatchObject({ credential: undefined, limit: 'maxPayments' })
    expect(createCredential).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  test('error: maxResends stops the resend after payment-expired', async () => {
    const { mcp, sent } = setup(
      [{ challenges: [a] }, { challenges: [a], problem: problem('payment-expired') }],
      { maxResends: 0 },
    )

    await expect(mcp.callTool({ name: 'paid_tool' })).rejects.toMatchObject({
      limit: 'maxResends',
    })
    expect(sent).toHaveLength(1)
  })

  test('error: maxResends keeps an unknown payment outcome as the cause', async () => {
    const { mcp, sent } = setup(
      [{ challenges: [a] }, { problem: problem('payment-outcome-unknown') }],
      { maxResends: 0 },
    )

    const error = await mcp.callTool({ name: 'paid_tool' }).catch((error) => error)

    expect(error).toMatchObject({ limit: 'maxResends' })
    expect(error.cause).toBeInstanceOf(PaymentOutcomeUnknownError)
    expect(error.cause).toMatchObject({ challenge: { id: 'a' }, credential: error.credential })
    expect(sent).toHaveLength(1)
  })

  test('behavior: counts a Credential onChallenge returns', async () => {
    const onChallenge = vi.fn(async (challenge: Challenge.Challenge) =>
      Credential.serialize({ challenge, payload: { signature: '0x', type: 'transaction' } }),
    )
    const { createCredential, mcp, sent } = setup([{ challenges: [a] }, { challenges: [b] }], {
      maxPayments: 1,
      onChallenge,
    })

    await expect(mcp.callTool({ name: 'paid_tool' })).rejects.toMatchObject({
      limit: 'maxPayments',
    })
    expect(onChallenge).toHaveBeenCalledOnce()
    expect(createCredential).not.toHaveBeenCalled()
    expect(sent).toHaveLength(1)
  })

  test('behavior: a Credential that could not be created counts only if funds may have moved', async () => {
    const replacement = Credential.serialize({
      challenge: a,
      payload: { signature: '0x', type: 'transaction' },
    })
    for (const { error, sends } of [
      { error: new Error('insufficient balance'), sends: 1 },
      { error: new ZoneSettlementPendingError({ challengeId: 'a', zoneId: 3 }), sends: 0 },
    ]) {
      const { createCredential, mcp, sent } = setup([{ challenges: [a] }], {
        maxPayments: 1,
        onChallenge: async (_challenge, { createCredential }) =>
          createCredential().catch(() => replacement),
      })
      createCredential.mockRejectedValue(error)

      const result = await mcp.callTool({ name: 'paid_tool' }).catch((error) => error)

      expect(sent).toHaveLength(sends)
      if (sends === 0) expect(result).toMatchObject({ cause: error, limit: 'maxPayments' })
    }
  })

  test('behavior: a created Credential onChallenge encodes again counts once', async () => {
    const metered = Challenge.from({ ...a, meta: { order: '1' } })
    const { mcp, sent } = setup([{ challenges: [metered] }], {
      maxPayments: 1,
      onChallenge: async (_challenge, { createCredential }) => {
        const encoded = (await createCredential()).replace(/^Payment /, '')
        const { payload, ...rest } = JSON.parse(Buffer.from(encoded, 'base64url').toString())
        // Earlier releases sent `opaque` as an object.
        rest.challenge.opaque = { order: '1' }
        const json = JSON.stringify({ payload, ...rest }, null, 2)
        return `Payment ${Buffer.from(json).toString('base64url')}`
      },
    })

    const result = await mcp.callTool({ name: 'paid_tool' })

    expect(result.content).toEqual([{ type: 'text', text: 'ok' }])
    expect(sent).toHaveLength(1)
  })

  test('error: a Credential created and one onChallenge returns instead count as two', async () => {
    const { createCredential, mcp, sent } = setup([{ challenges: [a] }], {
      maxPayments: 1,
      onChallenge: async (challenge, { createCredential }) => {
        await createCredential()
        return Credential.serialize({
          challenge,
          payload: { signature: '0x', type: 'transaction' },
        })
      },
    })

    const error = await mcp.callTool({ name: 'paid_tool' }).catch((error) => error)

    expect(error).toMatchObject({ limit: 'maxPayments' })
    expect(error.credential).toBe(await createCredential.mock.results[0]!.value)
    expect(createCredential).toHaveBeenCalledOnce()
    expect(sent).toHaveLength(0)
  })

  test('behavior: a refused Credential is not sent again in a later round', async () => {
    const answers = [
      { challenges: [a] },
      { challenges: [b], problem: problem('verification-failed') },
      { challenges: [a] },
    ]
    const { mcp, sent } = setup(answers, { maxPayments: 2 })
    await expect(mcp.callTool({ name: 'paid_tool' })).rejects.toMatchObject({
      limit: 'maxPayments',
    })
    expect(sent.map(({ payload }) => payload.signature)).toEqual(['0x1', '0x2'])
  })

  test('error: createCredential creates nothing once onChallenge returned another Credential', async () => {
    const challenge = Challenge.from({
      id: 'late-helper',
      intent: 'charge',
      method: 'tempo',
      realm: 'api.example.com',
      request: {
        amount: '1',
        currency: '0x20c0000000000000000000000000000000000000',
        recipient: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        methodDetails: { chainId: 4217 },
      },
    })
    let helper: (() => Promise<string>) | undefined
    let late: unknown
    const { createCredential, mcp, sent } = setup([{ challenges: [challenge] }], {
      // Runs after the hook returned and before its Credential is sent.
      authorize: async () => {
        late = await helper?.().catch((error) => error)
        return undefined
      },
      maxPayments: 1,
      onChallenge: async (challenge, { createCredential }) => {
        helper = createCredential
        return Credential.serialize({
          challenge,
          payload: { signature: '0x', type: 'transaction' },
        })
      },
    })

    await mcp.callTool({ name: 'paid_tool' })

    expect(late).toMatchObject({ limit: 'maxPayments' })
    expect(createCredential).not.toHaveBeenCalled()
    expect(sent).toHaveLength(1)
  })

  test('error: a Credential still being created counts in later rounds', async () => {
    const paid = (id: string) =>
      Challenge.from({
        id,
        intent: 'charge',
        method: 'tempo',
        realm: 'api.example.com',
        request: {
          amount: '1',
          currency: '0x20c0000000000000000000000000000000000000',
          recipient: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
          methodDetails: { chainId: 4217 },
        },
      })
    let helper: (() => Promise<string>) | undefined
    let late: Promise<string> | undefined
    let finish = () => {}
    const onChallenge = vi.fn(
      async (
        challenge: Challenge.Challenge,
        { createCredential }: { createCredential: () => Promise<string> },
      ) => {
        helper = createCredential
        return Credential.serialize({
          challenge,
          payload: { signature: '0x', type: 'transaction' },
        })
      },
    )
    let authorized = 0
    const { createCredential, mcp, sent } = setup(
      [{ challenges: [paid('first')] }, { challenges: [paid('second')] }],
      {
        // The first call authorizes the Credential the hook returned, the second the late one.
        authorize: async () => {
          if (++authorized === 1) late = helper?.()
          return undefined
        },
        maxPayments: 2,
        onChallenge,
      },
    )
    createCredential.mockImplementation(async ({ challenge }) => {
      await new Promise<void>((resolve) => (finish = resolve))
      return Credential.serialize({ challenge, payload: { signature: '0x', type: 'transaction' } })
    })

    await expect(mcp.callTool({ name: 'paid_tool' })).rejects.toMatchObject({
      limit: 'maxPayments',
    })

    finish()
    await late
    expect(createCredential).toHaveBeenCalledOnce()
    expect(onChallenge).toHaveBeenCalledOnce()
    expect(sent).toHaveLength(1)
  })

  test('behavior: refusing one Credential still allows resending another', async () => {
    const { createCredential, mcp, sent } = setup(
      [
        { challenges: [a] },
        { challenges: [b] },
        { challenges: [a], problem: problem('verification-failed') },
      ],
      { maxPayments: 2, maxResends: 1 },
    )

    await mcp.callTool({ name: 'paid_tool' })

    expect(createCredential).toHaveBeenCalledTimes(2)
    expect(sent.map(({ payload }) => payload.signature)).toEqual(['0x1', '0x2', '0x1'])
  })

  test('behavior: per-call limits override configured ones, and each call counts afresh', async () => {
    const { createCredential, mcp, sent } = setup(
      [{ challenges: [a] }, { challenges: [b] }, { challenges: [a] }, { challenges: [b] }],
      { maxPayments: 1 },
    )

    await mcp
      .callTool({ name: 'paid_tool' })
      .then(() => expect.unreachable())
      .catch((error) => expect(error).toMatchObject({ limit: 'maxPayments' }))
    expect(sent).toHaveLength(1)

    await mcp.callTool({ name: 'paid_tool' }, undefined, { maxPayments: 2 })
    expect(createCredential).toHaveBeenCalledTimes(3)
    expect(sent).toHaveLength(3)
  })

  test('error: rejects invalid limits before calling the tool', async () => {
    for (const value of [-1, 1.5, Number.NaN]) {
      expect(() => setup([], { maxPayments: value })).toThrow(TypeError)
      const { mcp } = setup([])
      expect(() => mcp.callTool({ name: 'paid_tool' }, undefined, { maxResends: value })).toThrow(
        'maxResends must be a non-negative integer.',
      )
    }
  })
})

describe('MCP client onChallenge', () => {
  const challenge = Challenge.from({
    id: 'on-challenge-test',
    intent: 'charge',
    method: 'tempo',
    realm: 'api.example.com',
    request: {},
  })
  const setup = (config: Partial<McpClient.wrap.Config> = {}) => {
    const sent: unknown[] = []
    const client = {
      async callTool(params: { _meta?: Record<string, unknown> }) {
        const credential = params._meta?.[core_Mcp.credentialMetaKey]
        if (!credential)
          throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
            challenges: [challenge],
            httpStatus: 402,
          })
        sent.push(credential)
        return { content: [{ type: 'text', text: 'ok' }] }
      },
    }
    const createCredential = vi.fn(async ({ challenge }: { challenge: Challenge.Challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )
    const mcp = McpClient.wrap(client as unknown as Pick<Client, 'callTool'>, {
      methods: [Method.toClient(Methods.charge, { createCredential })],
      ...config,
    })
    return { createCredential, mcp, sent }
  }

  test('rejects the removed onPaymentRequired hook instead of paying without it', async () => {
    const onPaymentRequired = vi.fn(async () => false)
    expect(() => setup({ onPaymentRequired } as never)).toThrow(/onPaymentRequired` was removed/)

    const { createCredential, mcp, sent } = setup()
    await expect(async () =>
      mcp.callTool({ name: 'paid_tool' }, undefined, { onPaymentRequired } as never),
    ).rejects.toThrow(/onPaymentRequired` was removed/)
    expect(onPaymentRequired).not.toHaveBeenCalled()
    expect(createCredential).not.toHaveBeenCalled()
    expect(sent).toHaveLength(0)
  })

  test('pays with the default credential when it returns undefined', async () => {
    const onChallenge = vi.fn(async () => undefined)
    const { createCredential, mcp, sent } = setup({ onChallenge })

    await mcp.callTool({ name: 'paid_tool' })

    expect(onChallenge).toHaveBeenCalledWith(challenge, expect.anything())
    expect(createCredential).toHaveBeenCalledOnce()
    expect(sent).toHaveLength(1)
  })

  test('sends the credential it returns from createCredential, created once', async () => {
    const { createCredential, mcp, sent } = setup({
      onChallenge: async (_challenge, { createCredential }) => createCredential(),
    })

    await mcp.callTool({ name: 'paid_tool' })

    expect(createCredential).toHaveBeenCalledOnce()
    expect(sent).toHaveLength(1)
  })

  test('declines when it returns false, without creating a credential', async () => {
    const { createCredential, mcp, sent } = setup({ onChallenge: async () => false })

    await expect(mcp.callTool({ name: 'paid_tool' })).rejects.toThrow('Payment declined.')
    expect(createCredential).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  test('a per-call hook overrides the configured one, and null bypasses it', async () => {
    const configured = vi.fn(async () => false as const)
    const { createCredential, mcp } = setup({ onChallenge: configured })
    const perCall = vi.fn(async () => undefined)

    await mcp.callTool({ name: 'paid_tool' }, undefined, { onChallenge: perCall })
    await mcp.callTool({ name: 'paid_tool' }, undefined, { onChallenge: null })

    expect(configured).not.toHaveBeenCalled()
    expect(perCall).toHaveBeenCalledOnce()
    expect(createCredential).toHaveBeenCalledTimes(2)
  })
  test('error: checks a credential it builds itself against maxPayment', async () => {
    const expensive = Challenge.from({
      id: 'on-challenge-expensive',
      intent: 'charge',
      method: 'tempo',
      realm: 'api.example.com',
      request: {
        amount: '2000000',
        currency: '0x20c0000000000000000000000000000000000000',
        recipient: '0x209693Bc6afc0C5328bA36FaF03C514EF312287C',
        methodDetails: { chainId: 4217 },
      },
    })
    const callTool = vi.fn(async () => {
      throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
        challenges: [expensive],
        httpStatus: 402,
      })
    })
    const createCredential = vi.fn()
    const mcp = McpClient.wrap({ callTool } as unknown as Pick<Client, 'callTool'>, {
      maxPayment: { value: '1', currency: 'USD' },
      methods: [Method.toClient(Methods.charge, { createCredential })],
      onChallenge: async (challenge) =>
        Credential.serialize({
          challenge,
          payload: { signature: '0xsignature', type: 'transaction' },
        }),
    })

    const error = await mcp.callTool({ name: 'paid_tool' }).catch((error) => error)

    expect(error).toBeInstanceOf(PaymentLimitExceededError)
    expect(createCredential).not.toHaveBeenCalled()
    expect(callTool).toHaveBeenCalledOnce()
  })
  test('reuses a credential it created with its own context when it returns undefined', async () => {
    const { createCredential, mcp, sent } = setup({
      onChallenge: async (_challenge, { createCredential }) => {
        await createCredential()
        return undefined
      },
    })

    await mcp.callTool({ name: 'paid_tool' })

    expect(createCredential).toHaveBeenCalledOnce()
    expect(sent).toHaveLength(1)
  })

  test('error: does not pay again after sending a broadcast credential it returned', async () => {
    const hash = `0x${'ab'.repeat(32)}`
    const callTool = vi.fn(async () => {
      throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
        challenges: [challenge],
        httpStatus: 402,
      })
    })
    const onChallenge = vi.fn(async (challenge: Challenge.Challenge) =>
      Credential.serialize({ challenge, payload: { hash, type: 'hash' } }),
    )
    const createCredential = vi.fn()
    const mcp = McpClient.wrap({ callTool } as unknown as Pick<Client, 'callTool'>, {
      methods: [Method.toClient(Methods.charge, { createCredential })],
      onChallenge,
    })

    const error = await mcp.callTool({ name: 'paid_tool' }).catch((error) => error)

    expect(error).toBeInstanceOf(PaymentOutcomeUnknownError)
    expect(error).toMatchObject({ challenge: { id: challenge.id }, transactionHash: hash })
    expect(onChallenge).toHaveBeenCalledOnce()
    expect(callTool).toHaveBeenCalledTimes(2)
  })
})
