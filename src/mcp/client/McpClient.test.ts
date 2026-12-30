import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { Challenge, Credential, Errors, Mcp as core_Mcp, Method } from 'mppx'
import { tempo as tempo_client } from 'mppx/client'
import { Mppx as Mppx_server, tempo as tempo_server } from 'mppx/server'
import { Methods } from 'mppx/tempo'
import { createClient } from 'viem'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vp/test'
import { accounts, asset, chain, http, client as testClient } from '~test/tempo/viem.js'

import { adapterPaymentMetaKey } from '../../client/internal/protocols/Mcp.js'
import * as McpServer_transport from '../../server/internal/mcpSdk.js'
import * as Store from '../../Store.js'
import * as McpClient from './McpClient.js'

const realm = 'api.example.com'
const secretKey = 'test-secret-key-test-secret-key-32'

function createChallenge(amount = '1') {
  return Challenge.fromMethod(Methods.charge, {
    realm,
    secretKey,
    expires: new Date(Date.now() + 60_000).toISOString(),
    request: {
      amount,
      currency: asset,
      decimals: 6,
      recipient: accounts[0].address,
    },
  })
}

function createReceipt(challenge: Challenge.Challenge): core_Mcp.Receipt {
  return {
    challengeId: challenge.id,
    method: 'tempo',
    reference: 'test',
    status: 'success',
    timestamp: new Date().toISOString(),
  }
}

describe('McpClient.wrap', () => {
  let client: Client
  let server: McpServer
  let clientTransport: InstanceType<typeof InMemoryTransport>
  let serverTransport: InstanceType<typeof InMemoryTransport>

  const mppxServer = Mppx_server.create({
    methods: [
      tempo_server.charge({
        store: Store.memory(),
        chainId: testClient.chain.id,
        getClient: () => testClient,
      }),
    ],
    realm,
    secretKey,
    transport: McpServer_transport.mcpSdk(),
  })

  beforeEach(async () => {
    ;[clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()

    client = new Client({ name: 'test-client', version: '1.0.0' })
    server = new McpServer({ name: 'test-server', version: '1.0.0' })

    server.registerTool(
      'premium_tool',
      { description: 'A tool that requires payment' },
      async (extra) => {
        const result = await mppxServer.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        })(extra)

        if (result.status === 402) throw result.challenge

        return result.withReceipt({
          content: [{ type: 'text' as const, text: 'Premium tool executed' }],
        })
      },
    )

    server.registerTool('free_tool', { description: 'A free tool' }, async () => {
      return { content: [{ type: 'text' as const, text: 'Free tool executed' }] }
    })

    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)])
  })

  afterEach(async () => {
    await Promise.all([client.close(), server.close()])
  })

  test('default: handles payment and returns result with receipt', async () => {
    const mcp = McpClient.wrap(client, {
      methods: [
        tempo_client.charge({
          account: accounts[1],
          getClient: () => testClient,
        }),
      ],
    })

    const result = await mcp.callTool({ name: 'premium_tool', arguments: {} })

    expect(result.content).toEqual([{ type: 'text', text: 'Premium tool executed' }])
    expect(result.isError).toBeUndefined()
    expect(result.receipt).toBeDefined()
    expect(result.receipt?.status).toBe('success')
    expect(result.receipt?.method).toBe('tempo')
  })

  test('default: account via context', async () => {
    const mcp = McpClient.wrap(client, {
      methods: [
        tempo_client.charge({
          getClient: () => testClient,
        }),
      ],
    })

    const result = await mcp.callTool({ name: 'premium_tool', arguments: {} }, undefined, {
      context: { account: accounts[1] },
    })

    expect(result.content).toEqual([{ type: 'text', text: 'Premium tool executed' }])
    expect(result.receipt?.status).toBe('success')
  })

  test('behavior: passes through when no payment required', async () => {
    const mcp = McpClient.wrap(client, {
      methods: [
        tempo_client.charge({
          account: accounts[1],
          getClient: () => testClient,
        }),
      ],
    })

    const result = await mcp.callTool({ name: 'free_tool', arguments: {} })

    expect(result.content).toEqual([{ type: 'text', text: 'Free tool executed' }])
    expect(result.receipt).toBeUndefined()
  })

  test('behavior: does not forward empty options', async () => {
    const rawCallTool = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'Free tool executed' }],
    }))
    const mcp = McpClient.wrap(
      { callTool: rawCallTool as Client['callTool'] },
      { methods: [Method.toClient(Methods.charge, { createCredential: vi.fn() })] },
    )

    const result = await mcp.callTool({ name: 'free_tool', arguments: {} }, undefined, {})

    expect(result.content).toEqual([{ type: 'text', text: 'Free tool executed' }])
    expect(rawCallTool).toHaveBeenCalledWith(
      { name: 'free_tool', arguments: {}, _meta: { [adapterPaymentMetaKey]: true } },
      undefined,
      undefined,
    )
  })

  test('behavior: throws when no account provided', async () => {
    const mcp = McpClient.wrap(client, {
      methods: [
        tempo_client.charge({
          getClient: () => createClient({ chain, transport: http() }),
        }),
      ],
    })

    await expect(mcp.callTool({ name: 'premium_tool', arguments: {} })).rejects.toThrow(
      'No `account` provided',
    )
  })

  test('error: returns isError for non-payment errors', async () => {
    server.registerTool('broken_tool', { description: 'Broken' }, async () => {
      throw new Error('Internal server error')
    })

    const mcp = McpClient.wrap(client, {
      methods: [
        tempo_client.charge({
          account: accounts[1],
          getClient: () => testClient,
        }),
      ],
    })

    const result = await mcp.callTool({ name: 'broken_tool', arguments: {} })
    expect(result.isError).toBe(true)
    expect(result.content).toEqual([{ type: 'text', text: 'Internal server error' }])
  })

  test('error: throws when method not found', async () => {
    const challenge = Challenge.fromMethod(
      tempo_server.charge({
        store: Store.memory(),
        chainId: testClient.chain.id,
        getClient: () => testClient,
      })[0],
      {
        realm,
        secretKey,
        expires: new Date(Date.now() + 60_000).toISOString(),
        request: {
          amount: '1',
          currency: asset,
          decimals: 6,
          recipient: accounts[0].address,
        },
      },
    )

    server.registerTool('tool_unknown_method', { description: 'Tool' }, async () => {
      throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
        httpStatus: 402,
        challenges: [{ ...challenge, method: 'unknown_method' }],
      })
    })

    const mcp = McpClient.wrap(client, {
      methods: [
        tempo_client.charge({
          account: accounts[1],
          getClient: () => testClient,
        }),
      ],
    })

    await expect(mcp.callTool({ name: 'tool_unknown_method', arguments: {} })).rejects.toThrow(
      'No compatible payment method. Server offers: unknown_method.charge. Client has: tempo.charge',
    )
  })

  test('behavior: rejects expired challenges before creating credential', async () => {
    const challenge = Challenge.fromMethod(Methods.charge, {
      realm,
      secretKey,
      expires: new Date(Date.now() - 60_000).toISOString(),
      request: {
        amount: '1',
        currency: asset,
        decimals: 6,
        recipient: accounts[0].address,
      },
    })

    server.registerTool('expired_tool', { description: 'Tool' }, async () => {
      throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
        httpStatus: 402,
        challenges: [challenge],
      })
    })

    const createCredential = vi.fn(async ({ challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )
    const mcp = McpClient.wrap(client, {
      methods: [Method.toClient(Methods.charge, { createCredential })],
    })

    await expect(mcp.callTool({ name: 'expired_tool', arguments: {} })).rejects.toThrow(
      Errors.PaymentExpiredError,
    )
    expect(createCredential).not.toHaveBeenCalled()
  })
})

describe('McpClient.wrap (in-place)', () => {
  test('default: mutates the existing client and handles payment', async () => {
    const challenge = createChallenge()
    const createCredential = vi.fn(async ({ challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )
    const rawCallTool = vi
      .fn()
      .mockRejectedValueOnce(
        new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          httpStatus: 402,
          challenges: [challenge],
        }),
      )
      .mockResolvedValueOnce({
        _meta: { [core_Mcp.receiptMetaKey]: createReceipt(challenge) },
        content: [{ type: 'text', text: 'Premium tool executed' }],
      })
    const fakeClient = { callTool: rawCallTool as Client['callTool'] }

    const wrapped = McpClient.wrap(fakeClient, {
      methods: [Method.toClient(Methods.charge, { createCredential })],
    })

    expect(wrapped).toBe(fakeClient)

    const result = await wrapped.callTool({ name: 'premium_tool', arguments: {} })

    expect(result.content).toEqual([{ type: 'text', text: 'Premium tool executed' }])
    expect(result.isError).toBeUndefined()
    expect(result.receipt).toBeDefined()
    expect(result.receipt?.status).toBe('success')
    expect(rawCallTool).toHaveBeenCalledTimes(2)
    expect(createCredential).toHaveBeenCalledOnce()
  })

  test('behavior: retries a verification challenge from a credential-bearing call', async () => {
    const challenge = createChallenge()
    const createCredential = vi.fn(async ({ challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )
    const rawCallTool = vi
      .fn()
      .mockRejectedValueOnce(
        new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          httpStatus: 402,
          challenges: [challenge],
        }),
      )
      .mockRejectedValueOnce(
        new McpError(core_Mcp.paymentVerificationFailedCode, 'Verification Failed', {
          httpStatus: 402,
          challenges: [challenge],
        }),
      )
      .mockResolvedValueOnce({
        _meta: { [core_Mcp.receiptMetaKey]: createReceipt(challenge) },
        content: [{ type: 'text', text: 'Premium tool executed' }],
      })
    const wrapped = McpClient.wrap(
      { callTool: rawCallTool as Client['callTool'] },
      { methods: [Method.toClient(Methods.charge, { createCredential })] },
    )

    const result = await wrapped.callTool({ name: 'premium_tool', arguments: {} })

    expect(result.content).toEqual([{ type: 'text', text: 'Premium tool executed' }])
    expect(result.receipt?.status).toBe('success')
    expect(rawCallTool).toHaveBeenCalledTimes(3)
    expect(createCredential).toHaveBeenCalledTimes(2)
  })

  test('behavior: limits repeated payment verification attempts', async () => {
    const challenge = createChallenge()
    const createCredential = vi.fn(async ({ challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )
    const verificationError = new McpError(
      core_Mcp.paymentVerificationFailedCode,
      'Verification Failed',
      { httpStatus: 402, challenges: [challenge] },
    )
    const rawCallTool = vi
      .fn()
      .mockRejectedValueOnce(
        new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          httpStatus: 402,
          challenges: [challenge],
        }),
      )
      .mockRejectedValue(verificationError)
    const wrapped = McpClient.wrap(
      { callTool: rawCallTool as Client['callTool'] },
      { methods: [Method.toClient(Methods.charge, { createCredential })] },
    )

    await expect(wrapped.callTool({ name: 'premium_tool', arguments: {} })).rejects.toBe(
      verificationError,
    )
    expect(rawCallTool).toHaveBeenCalledTimes(4)
    expect(createCredential).toHaveBeenCalledTimes(3)
  })

  test('behavior: preserves the MCP SDK callTool argument shape', async () => {
    const rawCallTool = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'Free tool executed' }],
    }))
    const createCredential = vi.fn()
    const fakeClient = { callTool: rawCallTool as Client['callTool'] }

    const wrapped = McpClient.wrap(fakeClient, {
      methods: [Method.toClient(Methods.charge, { createCredential })],
    })

    const result = await wrapped.callTool({ name: 'free_tool', arguments: {} }, undefined, {
      timeout: 30_000,
    })

    expect(result.content).toEqual([{ type: 'text', text: 'Free tool executed' }])
    expect(result.receipt).toBeUndefined()
    expect(rawCallTool).toHaveBeenCalledWith(
      { name: 'free_tool', arguments: {}, _meta: { [adapterPaymentMetaKey]: true } },
      undefined,
      {
        timeout: 30_000,
      },
    )
    expect(createCredential).not.toHaveBeenCalled()
  })

  test('behavior: strips payment context from MCP SDK request options', async () => {
    const rawCallTool = vi.fn(async () => ({
      content: [{ type: 'text' as const, text: 'Free tool executed' }],
    }))
    const fakeClient = { callTool: rawCallTool as Client['callTool'] }

    const wrapped = McpClient.wrap(fakeClient, {
      methods: [tempo_client({})],
    })

    await wrapped.callTool({ name: 'free_tool', arguments: {} }, undefined, {
      context: { account: accounts[1] },
      timeout: 30_000,
    })

    expect(rawCallTool).toHaveBeenCalledWith(
      { name: 'free_tool', arguments: {}, _meta: { [adapterPaymentMetaKey]: true } },
      undefined,
      {
        timeout: 30_000,
      },
    )
  })

  test('behavior: re-wrapping replaces config without stacking wrappers', async () => {
    const challenge = createChallenge()

    const rawCallTool = vi
      .fn()
      .mockRejectedValueOnce(
        new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          httpStatus: 402,
          challenges: [challenge],
        }),
      )
      .mockResolvedValueOnce({
        _meta: { [core_Mcp.receiptMetaKey]: createReceipt(challenge) },
        content: [{ type: 'text', text: 'paid' }],
      })

    const fakeClient = { callTool: rawCallTool as Client['callTool'] }
    const staleCreateCredential = vi.fn(async () => {
      throw new Error('stale config used')
    })
    const freshCreateCredential = vi.fn(async ({ challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )

    McpClient.wrap(fakeClient, {
      methods: [Method.toClient(Methods.charge, { createCredential: staleCreateCredential })],
    })
    const wrapped = McpClient.wrap(fakeClient, {
      methods: [Method.toClient(Methods.charge, { createCredential: freshCreateCredential })],
    })

    const result = await wrapped.callTool({ name: 'premium_tool', arguments: {} })

    expect(result.content).toEqual([{ type: 'text', text: 'paid' }])
    expect(result.receipt?.status).toBe('success')
    expect(staleCreateCredential).not.toHaveBeenCalled()
    expect(freshCreateCredential).toHaveBeenCalledOnce()
    expect(rawCallTool).toHaveBeenCalledTimes(2)
  })

  test('behavior: handles payment challenge metadata returned as a tool result', async () => {
    const challenge = createChallenge()
    const createCredential = vi.fn(async ({ challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )
    const rawCallTool = vi
      .fn()
      .mockResolvedValueOnce({
        _meta: {
          [core_Mcp.paymentRequiredMetaKey]: {
            challenges: [challenge],
            httpStatus: 402,
          },
        },
        content: [{ type: 'text', text: 'Payment Required' }],
        isError: true,
      })
      .mockResolvedValueOnce({
        _meta: { [core_Mcp.receiptMetaKey]: createReceipt(challenge) },
        content: [{ type: 'text', text: 'Premium tool executed' }],
      })

    const wrapped = McpClient.wrap(
      { callTool: rawCallTool as Client['callTool'] },
      { methods: [Method.toClient(Methods.charge, { createCredential })] },
    )

    const result = await wrapped.callTool({ name: 'premium_tool', arguments: {} })

    expect(result.content).toEqual([{ type: 'text', text: 'Premium tool executed' }])
    expect(result.receipt?.status).toBe('success')
    expect(createCredential).toHaveBeenCalledOnce()
    expect(rawCallTool).toHaveBeenCalledTimes(2)
  })

  test('behavior: creates credentials with the selected same-key method', async () => {
    const challenge = createChallenge()
    const firstCreateCredential = vi.fn(async () => {
      throw new Error('unselected method used')
    })
    const selectedCreateCredential = vi.fn(async ({ challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )
    const rawCallTool = vi
      .fn()
      .mockRejectedValueOnce(
        new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
          httpStatus: 402,
          challenges: [challenge],
        }),
      )
      .mockResolvedValueOnce({
        _meta: { [core_Mcp.receiptMetaKey]: createReceipt(challenge) },
        content: [{ type: 'text', text: 'paid' }],
      })
    const first = Method.toClient(Methods.charge, {
      createCredential: firstCreateCredential,
    })
    const selected = Method.toClient(Methods.charge, {
      createCredential: selectedCreateCredential,
    })
    const wrapped = McpClient.wrap(
      { callTool: rawCallTool as Client['callTool'] },
      {
        methods: [first, selected],
        orderChallenges: (candidates) => [candidates[1]!, candidates[0]!],
      },
    )

    await wrapped.callTool({ name: 'premium_tool', arguments: {} })

    expect(firstCreateCredential).not.toHaveBeenCalled()
    expect(selectedCreateCredential).toHaveBeenCalledOnce()
  })
})

describe('McpClient.wrap: payment-outcome-unknown', () => {
  const outcomeUnknownType = 'https://paymentauth.org/problems/payment-outcome-unknown'
  /** payment-outcome-unknown answering a Credential: the problem and no Challenge. */
  const unknownError = () =>
    new McpError(core_Mcp.paymentVerificationFailedCode, 'Payment Outcome Unknown', {
      httpStatus: 402,
      challenges: [],
      problem: { status: 402, title: 'Payment Outcome Unknown', type: outcomeUnknownType },
    })
  const required = (challenge: Challenge.Challenge) =>
    new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
      httpStatus: 402,
      challenges: [challenge],
    })

  function setup(
    answers: ((call: number) => unknown)[],
    config: { onChallenge?: any; orderChallenges?: any } = {},
  ) {
    const createCredential = vi.fn(async ({ challenge }) =>
      Credential.serialize({
        challenge,
        payload: { signature: '0xsignature', type: 'transaction' },
      }),
    )
    const credentials: unknown[] = []
    const rawCallTool = vi.fn(async (params: { _meta?: Record<string, unknown> }) => {
      credentials.push(params._meta?.[core_Mcp.credentialMetaKey])
      const call = credentials.length
      const answer = (answers[call - 1] ?? answers.at(-1)!)(call)
      if (answer instanceof Error) throw answer
      return answer
    })
    const wrapped = McpClient.wrap(
      { callTool: rawCallTool as unknown as Client['callTool'] },
      { methods: [Method.toClient(Methods.charge, { createCredential })], ...config },
    )
    return { createCredential, credentials, wrapped }
  }

  test.each([
    { name: 'an error', unknown: unknownError },
    {
      name: 'result metadata',
      unknown: () => ({ _meta: { [core_Mcp.paymentRequiredMetaKey]: unknownError().data } }),
    },
  ])('sends the same Credential again after $name without a Challenge', async ({ unknown }) => {
    const challenge = createChallenge()
    const { createCredential, credentials, wrapped } = setup([
      () => required(challenge),
      unknown,
      () => ({
        _meta: { [core_Mcp.receiptMetaKey]: createReceipt(challenge) },
        content: [{ type: 'text', text: 'paid' }],
      }),
    ])

    const result = await wrapped.callTool({ name: 'premium_tool', arguments: {} })

    expect(result.content).toEqual([{ type: 'text', text: 'paid' }])
    expect(createCredential).toHaveBeenCalledOnce()
    expect(credentials).toHaveLength(3)
    expect(credentials[2]).toEqual(credentials[1])
  })

  // A Receipt settles the payment, whatever payment-outcome-unknown metadata comes with it.
  test.each([
    { name: 'a result', isError: false, unknownFirst: false },
    { name: 'a tool error', isError: true, unknownFirst: false },
    { name: 'a result after payment-outcome-unknown', isError: false, unknownFirst: true },
  ])(
    'returns $name carrying a Receipt and payment-outcome-unknown metadata without sending the Credential again',
    async ({ isError, unknownFirst }) => {
      const challenge = createChallenge()
      const settled = () => ({
        _meta: {
          [core_Mcp.paymentRequiredMetaKey]: unknownError().data,
          [core_Mcp.receiptMetaKey]: createReceipt(challenge),
        },
        content: [{ type: 'text', text: 'paid' }],
        ...(isError && { isError }),
      })
      const { createCredential, credentials, wrapped } = setup([
        () => required(challenge),
        ...(unknownFirst ? [unknownError] : []),
        settled,
      ])

      const result = await wrapped.callTool({ name: 'premium_tool', arguments: {} })

      expect(result.content).toEqual([{ type: 'text', text: 'paid' }])
      expect(result.receipt).toBeDefined()
      expect(createCredential).toHaveBeenCalledOnce()
      expect(credentials).toHaveLength(unknownFirst ? 3 : 2)
    },
  )

  // `onChallenge` returns a Credential for the second offer while mppx selected the first: that
  // Credential is the one sent again, and the one reported.
  test.each([
    {
      name: 'sends it again',
      later: (challenge: Challenge.Challenge) => ({
        _meta: { [core_Mcp.receiptMetaKey]: createReceipt(challenge) },
        content: [{ type: 'text', text: 'paid' }],
      }),
      calls: 3,
    },
    { name: 'reports it when the resends run out', later: unknownError, calls: 4 },
  ])('a Credential onChallenge returns for another offer: $name', async ({ later, calls }) => {
    const first = createChallenge()
    const second = createChallenge('2')
    expect(second.id).not.toBe(first.id)
    const hookCredential = Credential.serialize({
      challenge: second,
      payload: { signature: '0xhook', type: 'transaction' },
    })
    const onChallenge = vi.fn(async () => hookCredential)
    const { createCredential, credentials, wrapped } = setup(
      [
        () =>
          new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
            httpStatus: 402,
            challenges: [first, second],
          }),
        unknownError,
        () => later(second),
      ],
      { onChallenge },
    )

    const outcome = await wrapped
      .callTool({ name: 'premium_tool', arguments: {} })
      .catch((error: unknown) => error)

    expect(onChallenge).toHaveBeenCalledOnce()
    expect((onChallenge.mock.calls[0] as unknown[])[0]).toMatchObject({ id: first.id })
    expect(createCredential).not.toHaveBeenCalled()
    expect(credentials).toHaveLength(calls)
    expect(credentials[1]).toMatchObject({ challenge: { id: second.id } })
    expect(new Set(credentials.slice(1).map((credential) => JSON.stringify(credential))).size).toBe(
      1,
    )
    if (calls === 3) expect(outcome).toMatchObject({ content: [{ type: 'text', text: 'paid' }] })
    else {
      expect(outcome).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
      expect((outcome as Errors.PaymentOutcomeUnknownError).credential).toBe(hookCredential)
      expect((outcome as Errors.PaymentOutcomeUnknownError).challenge.id).toBe(second.id)
    }
  })

  test('a client that pays only an offered Challenge does not take it for a payment request', () => {
    expect(McpClient.isPaymentRequiredError(unknownError())).toBe(false)
  })

  // The payment may still settle, so a call that stops without it throws the Credential to reconcile.
  test.each([
    { name: 'the resends run out', later: unknownError, calls: 4 },
    {
      name: 'orderChallenges declines a later offer',
      later: () => required(createChallenge()),
      declines: true,
      calls: 3,
    },
    {
      name: 'a later payment-expired offers a fresh Challenge',
      later: () =>
        new McpError(core_Mcp.paymentVerificationFailedCode, 'Payment Expired', {
          httpStatus: 402,
          // A different amount keeps its ID distinct when created in the same millisecond.
          challenges: [createChallenge('2')],
          problem: {
            status: 402,
            title: 'Payment Expired',
            type: 'https://paymentauth.org/problems/payment-expired',
          },
        }),
      calls: 3,
    },
    { name: 'a later call fails', later: () => new Error('connection reset'), calls: 3 },
    {
      name: 'a later tool error carries no Receipt',
      later: () => ({ content: [{ type: 'text', text: 'failed' }], isError: true }),
      calls: 3,
    },
  ])('throws PaymentOutcomeUnknownError when $name', async ({ later, declines, calls }) => {
    const challenge = createChallenge()
    let offered = 0
    const { createCredential, credentials, wrapped } = setup(
      [() => required(challenge), unknownError, later],
      declines
        ? // Declines every offer after the first.
          { orderChallenges: (candidates: any) => (offered++ === 0 ? candidates : []) }
        : {},
    )

    const error = await wrapped
      .callTool({ name: 'premium_tool', arguments: {} })
      .catch((error: unknown) => error)

    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect((error as Errors.PaymentOutcomeUnknownError).challenge.id).toBe(challenge.id)
    expect(createCredential).toHaveBeenCalledOnce()
    expect(credentials).toHaveLength(calls)
    expect(new Set(credentials.slice(1).map((credential) => JSON.stringify(credential))).size).toBe(
      1,
    )
    expect(Credential.deserialize((error as Errors.PaymentOutcomeUnknownError).credential)).toEqual(
      credentials[1],
    )
  })
})

describe('isPaymentRequiredError', () => {
  test.each([core_Mcp.paymentRequiredCode, core_Mcp.paymentVerificationFailedCode])(
    'returns true for MCP payment error code %s with challenges',
    (code) => {
      const error = new McpError(code, 'Payment Required', {
        httpStatus: 402,
        challenges: [{ id: 'test', method: 'tempo', intent: 'charge', realm: 'test', request: {} }],
      })
      expect(McpClient.isPaymentRequiredError(error)).toBe(true)
    },
  )

  test('returns false for McpError with wrong code', () => {
    const error = new McpError(-32600, 'Invalid Request', {
      httpStatus: 402,
      challenges: [{ id: 'test', method: 'tempo', intent: 'charge', realm: 'test', request: {} }],
    })
    expect(McpClient.isPaymentRequiredError(error)).toBe(false)
  })

  test('returns false for McpError without challenges', () => {
    const error = new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
      httpStatus: 402,
    })
    expect(McpClient.isPaymentRequiredError(error)).toBe(false)
  })

  test('returns false for non-McpError', () => {
    expect(McpClient.isPaymentRequiredError(null)).toBe(false)
    expect(McpClient.isPaymentRequiredError(new Error('test'))).toBe(false)
    expect(McpClient.isPaymentRequiredError('error')).toBe(false)
  })
})
