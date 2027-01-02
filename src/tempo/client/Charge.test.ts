import { Challenge, Credential } from 'mppx'
import { Mppx } from 'mppx/client'
import { TempoAddress, TxEnvelopeTempo } from 'ox/tempo'
import {
  type Address,
  createClient,
  custom,
  encodeErrorResult,
  http,
  isAddressEqual,
  keccak256,
  zeroAddress,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { tempoLocalnet } from 'viem/chains'
import { Abis, Account, Addresses, Secp256k1 } from 'viem/tempo'
import { defineToken } from 'viem/tokens'
import { afterEach, describe, expect, test, vi } from 'vp/test'

import * as MethodResponse from '../../client/internal/MethodResponse.js'
import * as Errors from '../../Errors.js'
import * as defaults from '../internal/defaults.js'
import * as Methods from '../Methods.js'
import { charge } from './Charge.js'

const account = privateKeyToAccount(
  '0x0000000000000000000000000000000000000000000000000000000000000001',
)
const currency = '0x20c0000000000000000000003333333333333333'
const recipient = '0x2222222222222222222222222222222222222222'
const otherCurrency = '0x20c0000000000000000000004444444444444444'

type ChargeRequest = ReturnType<typeof Methods.charge.schema.request.parse>

function createChallenge(
  overrides: Partial<Parameters<typeof Methods.charge.schema.request.parse>[0]> = {},
): Challenge.Challenge<ChargeRequest, 'charge', 'tempo'> {
  const request = Methods.charge.schema.request.parse({
    amount: '0',
    currency,
    decimals: 6,
    recipient,
    ...overrides,
  })
  return Challenge.from({
    id: 'test-challenge-id',
    intent: 'charge',
    method: 'tempo',
    realm: 'api.example.com',
    request,
  }) as Challenge.Challenge<ChargeRequest, 'charge', 'tempo'>
}

function mockMachFeeSelection() {
  const getBalance = vi.fn(async (_client: unknown, parameters: { token: Address }) => ({
    amount: isAddressEqual(parameters.token, Addresses.pathUsd) ? 1n : 0n,
  }))
  const getUserToken = vi.fn(async () => ({ address: defaults.machineToken[42431].token }))

  vi.doMock('viem/tempo', async (importOriginal) => {
    const original = await importOriginal<typeof import('viem/tempo')>()
    return {
      ...original,
      Actions: {
        ...original.Actions,
        fee: { ...original.Actions.fee, getUserToken },
        token: { ...original.Actions.token, getBalance },
      },
    }
  })

  return { getBalance, getUserToken }
}

describe('tempo.charge client', () => {
  test('keeps legacy direct MACH challenges payable with a stablecoin fee token', async () => {
    vi.resetModules()
    mockMachFeeSelection()
    const chainId = 42431
    const prepareTransactionRequest = vi.fn(async (_client: unknown, parameters: object) => ({
      ...parameters,
      gas: 100n,
    }))
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      sendTransactionSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))

    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedActions({ account, getClient: () => client })

      await method.createCredential({
        challenge: createChallenge({
          amount: '1',
          chainId,
          currency: defaults.machineToken[chainId].token,
          supportedModes: ['pull'],
        }),
        context: {},
      })

      expect(prepareTransactionRequest).toHaveBeenCalledWith(
        client,
        expect.objectContaining({ feeToken: Addresses.pathUsd }),
      )
      expect(signTransaction).toHaveBeenCalledWith(
        client,
        expect.objectContaining({ feeToken: Addresses.pathUsd }),
      )
    } finally {
      vi.doUnmock('viem/actions')
      vi.doUnmock('viem/tempo')
      vi.resetModules()
    }
  })

  test('pays an unsponsored pull charge with the configured fee token', async () => {
    vi.resetModules()
    const chainId = 42431
    const prepareTransactionRequest = vi.fn(async (_client: unknown, parameters: object) => ({
      ...parameters,
      gas: 100n,
    }))
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      sendTransactionSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))

    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedActions({
        account,
        feeToken: otherCurrency,
        getClient: () => client,
      })

      await method.createCredential({
        challenge: createChallenge({ amount: '1', chainId, supportedModes: ['pull'] }),
        context: {},
      })

      expect(signTransaction).toHaveBeenCalledWith(
        client,
        expect.objectContaining({ feeToken: otherCurrency }),
      )
    } finally {
      vi.doUnmock('viem/actions')
      vi.resetModules()
    }
  })

  describe('fee token of an unsponsored transaction', () => {
    const chainId = 42431
    const feeCurrency = Addresses.pathUsd

    async function pay(options: {
      account?: typeof account | Account.AccessKeyAccount | Address
      autoSwap?: boolean
      chainFeeToken?: Address
      challenge: Parameters<typeof createChallenge>[0]
      feeToken?: Address
      userToken?: Address
    }) {
      vi.resetModules()
      const hash = `0x${'ab'.repeat(32)}`
      const prepareTransactionRequest = vi.fn(async (_client: unknown, parameters: object) => ({
        ...parameters,
        gas: 100n,
      }))
      const sendCallsSync = vi.fn(async () => ({ receipts: [{ transactionHash: hash }] }))
      const sendTransactionSync = vi.fn(async () => ({ transactionHash: hash }))
      const signTransaction = vi.fn(async (_client: unknown, _parameters: object) => '0xdeadbeef')
      vi.doMock('viem/actions', () => ({
        prepareTransactionRequest,
        sendCallsSync,
        sendTransactionSync,
        signTransaction,
        signTypedData: vi.fn(),
      }))
      if (options.autoSwap)
        vi.doMock('../internal/auto-swap.js', () => ({
          defaultCurrencies: [feeCurrency],
          findCalls: vi.fn(async () => [
            { data: '0x5678', to: '0x5555555555555555555555555555555555555555' },
          ]),
          resolve: vi.fn(() => ({ slippage: 1, tokenIn: [feeCurrency] })),
        }))
      try {
        const { charge: chargeWithMockedActions } = await import('./Charge.js')
        const payer = options.account ?? account
        const client = createClient({
          account: payer,
          chain: {
            ...tempoLocalnet,
            id: chainId,
            ...(options.chainFeeToken ? { feeToken: options.chainFeeToken } : {}),
          },
          // Answers the payer's fee-token preference read (none by default).
          transport: custom({
            async request({ method }) {
              if (method === 'eth_call')
                return `0x${(options.userToken ?? zeroAddress).slice(2).padStart(64, '0')}`
              throw new Error(`unexpected ${method}`)
            },
          }),
        })
        await chargeWithMockedActions({
          account: payer,
          ...(options.autoSwap ? { autoSwap: true } : {}),
          ...(options.feeToken ? { feeToken: options.feeToken } : {}),
          getClient: () => client,
        }).createCredential({
          challenge: createChallenge({
            amount: '1',
            chainId,
            currency: feeCurrency,
            ...options.challenge,
          }),
          context: {},
        })
        return { client, sendCallsSync, sendTransactionSync, signTransaction }
      } finally {
        vi.doUnmock('viem/actions')
        vi.doUnmock('../internal/auto-swap.js')
        vi.resetModules()
      }
    }

    test('sets the payment currency when it is a fee token on a pull transaction', async () => {
      const { client, signTransaction } = await pay({ challenge: { supportedModes: ['pull'] } })

      expect(signTransaction).toHaveBeenCalledWith(
        client,
        expect.objectContaining({ feeToken: feeCurrency }),
      )
    })

    test('sets the payment currency on a push transaction', async () => {
      const { client, sendTransactionSync } = await pay({
        challenge: { supportedModes: ['push'] },
      })

      expect(sendTransactionSync).toHaveBeenCalledWith(
        client,
        expect.objectContaining({ feeToken: feeCurrency }),
      )
    })

    test("sets the payer's fee-token preference", async () => {
      const userToken = '0x20C0000000000000000000000000000000000001'
      const { signTransaction } = await pay({
        challenge: { supportedModes: ['pull'] },
        userToken,
      })

      expect(signTransaction).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ feeToken: userToken }),
      )
    })

    test('leaves the fee token to the chain when the payment currency is not a fee token', async () => {
      const { signTransaction } = await pay({
        challenge: { currency: otherCurrency, supportedModes: ['pull'] },
      })

      expect(signTransaction.mock.calls[0]?.[1]).not.toHaveProperty('feeToken')
    })

    test("prefers the chain's fee token", async () => {
      const { signTransaction } = await pay({
        chainFeeToken: otherCurrency,
        challenge: { supportedModes: ['pull'] },
      })

      expect(signTransaction).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ feeToken: otherCurrency }),
      )
    })

    test('prefers the configured fee token', async () => {
      const { signTransaction } = await pay({
        challenge: { supportedModes: ['pull'] },
        feeToken: otherCurrency,
      })

      expect(signTransaction).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ feeToken: otherCurrency }),
      )
    })

    test('leaves the fee token of an access key to the chain', async () => {
      const accessKey = Account.fromSecp256k1(Secp256k1.randomPrivateKey(), { access: account })
      const { signTransaction } = await pay({
        account: accessKey,
        challenge: { supportedModes: ['pull'] },
      })

      expect(signTransaction.mock.calls[0]?.[1]).not.toHaveProperty('feeToken')
    })

    test('leaves the fee token of an auto-swap to the chain', async () => {
      const { signTransaction } = await pay({
        autoSwap: true,
        challenge: { supportedModes: ['pull'] },
      })

      expect(signTransaction.mock.calls[0]?.[1]).not.toHaveProperty('feeToken')
    })

    test('leaves the fee token to a wallet that sends the calls', async () => {
      const { sendCallsSync } = await pay({
        account: account.address,
        challenge: { supportedModes: ['push'] },
      })

      expect(sendCallsSync).toHaveBeenCalledOnce()
      expect(sendCallsSync).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ capabilities: expect.anything() }),
      )
    })

    test('leaves the fee token of a sponsored transaction empty', async () => {
      const { signTransaction } = await pay({
        challenge: { feePayer: true, supportedModes: ['pull'] },
      })

      expect(signTransaction.mock.calls[0]?.[1]).not.toHaveProperty('feeToken')
    })
  })

  test('uses client chain ID when the challenge omits chainId', async () => {
    const client = createClient({
      account,
      chain: tempoLocalnet,
      transport: http('http://127.0.0.1'),
    })
    const method = charge({
      account,
      getClient: () => client,
    })

    const credential = Credential.deserialize(
      await method.createCredential({
        challenge: createChallenge(),
        context: {},
      }),
    )

    expect(credential.source).toBe(`did:pkh:eip155:${tempoLocalnet.id}:${account.address}`)
  })

  test('uses challenge chainId for client resolution and proof source', async () => {
    let requestedChainId: number | undefined
    const chainId = 42431
    const client = createClient({
      account,
      chain: { ...tempoLocalnet, id: 42431 },
      transport: http('http://127.0.0.1'),
    })
    const method = charge({
      account,
      getClient: (parameters) => {
        requestedChainId = parameters.chainId
        return client
      },
    })

    const credential = Credential.deserialize(
      await method.createCredential({
        challenge: createChallenge({ chainId }),
        context: {},
      }),
    )

    expect(requestedChainId).toBe(chainId)
    expect(credential.source).toBe(`did:pkh:eip155:${chainId}:${account.address}`)
  })

  test('passes the client to viem 2.54 Tempo transfer call builders', async () => {
    vi.resetModules()
    const chainId = 42431
    const transferCalls: { client: unknown; parameters: Record<string, unknown> }[] = []
    function transferCall(client: unknown, parameters: Record<string, unknown>) {
      transferCalls.push({ client, parameters })
      return { data: '0x', to: parameters.token }
    }
    const prepareTransactionRequest = vi.fn(async () => ({}))
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))
    vi.doMock('viem/tempo', async (importOriginal) => {
      const original = await importOriginal<typeof import('viem/tempo')>()
      return {
        ...original,
        Actions: {
          ...original.Actions,
          token: { ...original.Actions.token, transfer: { call: transferCall } },
        },
      }
    })

    try {
      const { charge: chargeWithMockedTempo } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: 42431 },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedTempo({
        account,
        getClient: () => client,
      })

      const credential = Credential.deserialize(
        await method.createCredential({
          challenge: createChallenge({ amount: '1', chainId, supportedModes: ['pull'] }),
          context: {},
        }),
      )

      expect(transferCalls).toHaveLength(1)
      expect(transferCalls[0]!.client).toBe(client)
      expect(transferCalls[0]!.parameters).toMatchObject({
        amount: 1_000_000n,
        to: recipient,
        token: currency,
      })
      expect(prepareTransactionRequest).toHaveBeenCalledOnce()
      expect(signTransaction).toHaveBeenCalledOnce()
      expect(credential.payload).toEqual({ signature: '0xdeadbeef', type: 'transaction' })
    } finally {
      vi.doUnmock('viem/actions')
      vi.doUnmock('viem/tempo')
      vi.resetModules()
    }
  })

  test('uses a stablecoin fee token for unsponsored machine-token pull charges', async () => {
    vi.resetModules()
    mockMachFeeSelection()
    const chainId = 42431
    const machineTokenCalls = [
      { data: '0x1234', to: '0x4444444444444444444444444444444444444444' },
      { data: '0x5678', to: '0x5555555555555555555555555555555555555555' },
    ]
    const prepareTransactionRequest = vi.fn(async (_client: unknown, parameters: object) => ({
      ...parameters,
      gas: 100n,
    }))
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      sendTransactionSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))
    vi.doMock('../internal/machine-token-charge.js', () => ({
      findRoute: vi.fn(async () => ({ calls: machineTokenCalls })),
      getRoute: vi.fn(() => ({ calls: machineTokenCalls })),
      isMachineToken: vi.fn(() => false),
    }))

    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedActions({
        account,
        getClient: () => client,
      })

      await method.createCredential({
        challenge: createChallenge({
          amount: '1',
          chainId,
          machineTokenEnabled: true,
          supportedModes: ['pull'],
        }),
        context: {},
      })

      expect(prepareTransactionRequest).toHaveBeenCalledWith(
        client,
        expect.objectContaining({ feeToken: Addresses.pathUsd }),
      )
      expect(signTransaction).toHaveBeenCalledWith(
        client,
        expect.objectContaining({ feeToken: Addresses.pathUsd }),
      )
    } finally {
      vi.doUnmock('viem/actions')
      vi.doUnmock('viem/tempo')
      vi.doUnmock('../internal/machine-token-charge.js')
      vi.resetModules()
    }
  })

  test('uses a stablecoin fee token for unsponsored machine-token push charges', async () => {
    vi.resetModules()
    mockMachFeeSelection()
    const chainId = 42431
    const hash = `0x${'ab'.repeat(32)}`
    const machineTokenCalls = [
      { data: '0x1234', to: '0x4444444444444444444444444444444444444444' },
      { data: '0x5678', to: '0x5555555555555555555555555555555555555555' },
    ]
    const sendCallsSync = vi.fn(async () => ({ receipts: [{ transactionHash: hash }] }))
    const sendTransactionSync = vi.fn(async () => ({ transactionHash: hash }))
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest: vi.fn(),
      sendCallsSync,
      sendTransactionSync,
      signTransaction: vi.fn(),
      signTypedData: vi.fn(),
    }))
    vi.doMock('../internal/machine-token-charge.js', () => ({
      findRoute: vi.fn(async () => ({ calls: machineTokenCalls })),
      getRoute: vi.fn(() => ({ calls: machineTokenCalls })),
      isMachineToken: vi.fn(() => false),
    }))

    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const localClient = createClient({
        account,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const rpcClient = createClient({
        account: account.address,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const challenge = createChallenge({
        amount: '1',
        chainId,
        machineTokenEnabled: true,
        supportedModes: ['push'],
      })

      await chargeWithMockedActions({
        account,
        getClient: () => localClient,
      }).createCredential({ challenge, context: {} })
      await chargeWithMockedActions({
        account: account.address,
        getClient: () => rpcClient,
      }).createCredential({ challenge, context: {} })

      expect(sendTransactionSync).toHaveBeenCalledWith(
        localClient,
        expect.objectContaining({ feeToken: Addresses.pathUsd }),
      )
      expect(sendCallsSync).toHaveBeenCalledWith(
        rpcClient,
        expect.objectContaining({ capabilities: { feeToken: Addresses.pathUsd } }),
      )
    } finally {
      vi.doUnmock('viem/actions')
      vi.doUnmock('viem/tempo')
      vi.doUnmock('../internal/machine-token-charge.js')
      vi.resetModules()
    }
  })

  test('keeps push calls without a receipt counted by spending limits', async () => {
    vi.resetModules()
    // The wallet accepts the calls but reports no receipt for them.
    vi.doMock('viem/actions', async (importOriginal) => ({
      ...(await importOriginal<typeof import('viem/actions')>()),
      sendCallsSync: vi.fn(async () => ({ receipts: [] })),
    }))
    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const SpendGate = await import('../../client/internal/SpendGate.js')
      const chainId = 42431
      const rpcClient = createClient({
        account: account.address,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const settlement = { commit: vi.fn(), release: vi.fn() }
      const credential = chargeWithMockedActions({
        account: account.address,
        getClient: () => rpcClient,
      }).createCredential({
        challenge: createChallenge({ amount: '1', chainId, supportedModes: ['push'] }),
        context: {},
      })

      await expect(SpendGate.track(credential, settlement)).rejects.toThrow(
        'No transaction receipt returned.',
      )
      expect(settlement.commit).toHaveBeenCalledTimes(1)
      expect(settlement.release).not.toHaveBeenCalled()
    } finally {
      vi.doUnmock('viem/actions')
      vi.resetModules()
    }
  })

  test('refuses to push a payment whose credential would be too large to send', async () => {
    vi.resetModules()
    const sendCallsSync = vi.fn(async () => ({ receipts: [] }))
    vi.doMock('viem/actions', async (importOriginal) => ({
      ...(await importOriginal<typeof import('viem/actions')>()),
      sendCallsSync,
    }))
    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const chainId = 42431
      const rpcClient = createClient({
        account: account.address,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const challenge = {
        ...createChallenge({ amount: '1', chainId, supportedModes: ['push'] }),
        description: 'x'.repeat(70 * 1024),
      }

      await expect(
        chargeWithMockedActions({
          account: account.address,
          getClient: () => rpcClient,
        }).createCredential({ challenge, context: {} }),
      ).rejects.toThrow('would be too large to send, so it was not paid.')
      expect(sendCallsSync).not.toHaveBeenCalled()
    } finally {
      vi.doUnmock('viem/actions')
      vi.resetModules()
    }
  })

  describe('a challenge whose request sets a memo', () => {
    const memo = `0x${'11'.repeat(32)}` as const

    function memoChallenge(supportedModes: readonly ('pull' | 'push')[]) {
      const challenge = createChallenge({ amount: '1', chainId: 42431, supportedModes })
      return {
        ...challenge,
        request: {
          ...challenge.request,
          methodDetails: { ...challenge.request.methodDetails, memo },
        },
      } as typeof challenge
    }

    async function pay(parameters: {
      mode?: 'pull' | 'push' | undefined
      supportedModes: readonly ('pull' | 'push')[]
    }) {
      vi.resetModules()
      const sendCallsSync = vi.fn(async () => ({
        receipts: [{ transactionHash: `0x${'ab'.repeat(32)}` }],
      }))
      const signTransaction = vi.fn(async () => '0xdeadbeef')
      vi.doMock('viem/actions', async (importOriginal) => ({
        ...(await importOriginal<typeof import('viem/actions')>()),
        prepareTransactionRequest: vi.fn(async () => ({})),
        sendCallsSync,
        sendTransactionSync: vi.fn(),
        signTransaction,
      }))
      try {
        const { charge: chargeWithMockedActions } = await import('./Charge.js')
        const rpcClient = createClient({
          account: account.address,
          chain: { ...tempoLocalnet, id: 42431 },
          transport: http('http://127.0.0.1'),
        })
        const result = await chargeWithMockedActions({
          account: account.address,
          getClient: () => rpcClient,
          ...(parameters.mode ? { mode: parameters.mode } : {}),
        })
          .createCredential({ challenge: memoChallenge(parameters.supportedModes), context: {} })
          .then(
            (credential) => Credential.deserialize(credential),
            (error: Error) => error,
          )
        return { result, sendCallsSync }
      } finally {
        vi.doUnmock('viem/actions')
        vi.resetModules()
      }
    }

    test('refuses an explicit push', async () => {
      const { result, sendCallsSync } = await pay({
        mode: 'push',
        supportedModes: ['pull', 'push'],
      })
      expect(result).toBeInstanceOf(Error)
      expect((result as Error).message).toBe(
        'Push mode is not supported for a challenge with a memo.',
      )
      expect(sendCallsSync).not.toHaveBeenCalled()
    })

    test('refuses a push-only challenge without paying', async () => {
      const { result, sendCallsSync } = await pay({ supportedModes: ['push'] })
      expect(result).toBeInstanceOf(Error)
      expect((result as Error).message).toBe('Challenge has a memo but does not support pull mode.')
      expect(sendCallsSync).not.toHaveBeenCalled()
    })

    test('pays a JSON-RPC account by pull instead of its preferred push', async () => {
      const { result, sendCallsSync } = await pay({ supportedModes: ['pull', 'push'] })
      expect(sendCallsSync).not.toHaveBeenCalled()
      expect(result).not.toBeInstanceOf(Error)
      expect((result as Credential.Credential).payload).toMatchObject({ type: 'transaction' })
    })
  })

  test('treats a null memo as no memo', () => {
    const challenge = createChallenge({ amount: '1', chainId: 42431, supportedModes: ['push'] })
    const nullMemo = {
      ...challenge,
      request: {
        ...challenge.request,
        methodDetails: { ...challenge.request.methodDetails, memo: null },
      },
    } as unknown as typeof challenge
    expect(charge({ account }).canHandleChallenge!({ challenge: nullMemo } as never)).toBe(true)
  })

  describe('a challenge that offers a fee payer', () => {
    async function pay(parameters: {
      account: 'json-rpc' | 'local'
      mode?: 'pull' | 'push' | undefined
      supportedModes: readonly ('pull' | 'push')[]
    }) {
      vi.resetModules()
      const sendCallsSync = vi.fn(async () => ({
        receipts: [{ transactionHash: `0x${'ab'.repeat(32)}` }],
      }))
      const sendTransactionSync = vi.fn(async () => ({
        transactionHash: `0x${'ab'.repeat(32)}`,
      }))
      const signTransaction = vi.fn(async () => '0xdeadbeef')
      vi.doMock('viem/actions', async (importOriginal) => ({
        ...(await importOriginal<typeof import('viem/actions')>()),
        prepareTransactionRequest: vi.fn(async () => ({})),
        sendCallsSync,
        sendTransactionSync,
        signTransaction,
      }))
      try {
        const { charge: chargeWithMockedActions } = await import('./Charge.js')
        const payer = parameters.account === 'local' ? account : account.address
        const client = createClient({
          account: payer,
          chain: { ...tempoLocalnet, id: 42431 },
          transport: http('http://127.0.0.1'),
        })
        const result = await chargeWithMockedActions({
          account: payer,
          getClient: () => client,
          ...(parameters.mode ? { mode: parameters.mode } : {}),
        })
          .createCredential({
            challenge: createChallenge({
              amount: '1',
              chainId: 42431,
              feePayer: true,
              supportedModes: parameters.supportedModes,
            }),
            context: {},
          })
          .then(
            (credential) => Credential.deserialize(credential),
            (error: Error) => error,
          )
        return { result, sendCallsSync, sendTransactionSync, signTransaction }
      } finally {
        vi.doUnmock('viem/actions')
        vi.resetModules()
      }
    }

    test.each(['json-rpc', 'local'] as const)(
      'refuses a push-only challenge without paying (%s account)',
      async (kind) => {
        const { result, sendCallsSync, sendTransactionSync, signTransaction } = await pay({
          account: kind,
          supportedModes: ['push'],
        })
        expect(result).toBeInstanceOf(Error)
        expect((result as Error).message).toBe(
          'Challenge has a fee payer but does not support pull mode.',
        )
        expect(sendCallsSync).not.toHaveBeenCalled()
        expect(sendTransactionSync).not.toHaveBeenCalled()
        expect(signTransaction).not.toHaveBeenCalled()
      },
    )

    test('refuses an explicit push', async () => {
      const { result, sendTransactionSync } = await pay({
        account: 'local',
        mode: 'push',
        supportedModes: ['pull', 'push'],
      })
      expect(result).toBeInstanceOf(Error)
      expect((result as Error).message).toBe(
        'Push mode is not supported for a challenge with a fee payer.',
      )
      expect(sendTransactionSync).not.toHaveBeenCalled()
    })

    test('pays a JSON-RPC account by pull instead of its preferred push', async () => {
      const { result, sendCallsSync } = await pay({
        account: 'json-rpc',
        supportedModes: ['pull', 'push'],
      })
      expect(sendCallsSync).not.toHaveBeenCalled()
      expect(result).not.toBeInstanceOf(Error)
      expect((result as Credential.Credential).payload).toMatchObject({ type: 'transaction' })
    })

    test('skips a push-only offer', () => {
      const method = charge({ account })
      const offer = (supportedModes: readonly ('pull' | 'push')[]) =>
        createChallenge({ amount: '1', chainId: 42431, feePayer: true, supportedModes })
      expect(method.canHandleChallenge!({ challenge: offer(['push']) } as never)).toBe(false)
      expect(method.canHandleChallenge!({ challenge: offer(['pull', 'push']) } as never)).toBe(true)
    })
  })

  test('under spending options, never broadcasts or signs a challenge that expired meanwhile', async () => {
    vi.resetModules()
    const sendCallsSync = vi.fn(async () => ({
      receipts: [{ transactionHash: `0x${'ab'.repeat(32)}` }],
    }))
    const signTransaction = vi.fn(async () => '0x76')
    vi.doMock('viem/actions', async (importOriginal) => ({
      ...(await importOriginal<typeof import('viem/actions')>()),
      prepareTransactionRequest: vi.fn(async () => ({})),
      sendCallsSync,
      signTransaction,
    }))
    const start = Date.now()
    const expires = new Date(start + 60_000).toISOString()
    vi.useFakeTimers({ now: start, toFake: ['Date'] })
    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const SpendHooks = await import('../../client/internal/SpendHooks.js')
      const chainId = 42431
      for (const mode of ['push', 'pull'] as const) {
        // A JSON-RPC account pushes the payment; a local one signs it for the server.
        const payer = mode === 'push' ? account.address : account
        const client = createClient({
          account: payer,
          chain: { ...tempoLocalnet, id: chainId },
          transport: http('http://127.0.0.1'),
        })
        const method = chargeWithMockedActions({
          account: payer,
          getClient: () => client,
          // The challenge expires while the account is resolved.
          resolveAccount: () => {
            vi.setSystemTime(new Date(expires).getTime() + 1)
            return undefined
          },
        })
        const pay = (constrained: boolean) => {
          vi.setSystemTime(start)
          const parameters = {
            challenge: {
              ...createChallenge({ amount: '1', chainId, supportedModes: [mode] }),
              expires,
            },
            context: {},
          }
          if (constrained) SpendHooks.constrain(parameters, { limit: 'budget', resume: false })
          return method.createCredential(parameters)
        }

        await expect(pay(true)).rejects.toMatchObject({ name: 'PaymentExpiredError' })
        expect(sendCallsSync).not.toHaveBeenCalled()
        expect(signTransaction).not.toHaveBeenCalled()

        // Without spending options, the method sends or signs as before.
        await pay(false)
        expect(mode === 'push' ? sendCallsSync : signTransaction).toHaveBeenCalledOnce()
        sendCallsSync.mockClear()
        signTransaction.mockClear()
      }
    } finally {
      vi.useRealTimers()
      vi.doUnmock('viem/actions')
      vi.resetModules()
    }
  })

  test('resolveAccount selects the transaction account from executable calls', async () => {
    vi.resetModules()
    const selectedAccount = privateKeyToAccount(
      '0x0000000000000000000000000000000000000000000000000000000000000002',
    )
    const chainId = 42431
    const calls: charge.ResolveAccountInfo[] = []
    const prepareTransactionRequest = vi.fn(async () => ({}))
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))

    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: 42431 },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedActions({
        account,
        getClient: () => client,
        resolveAccount(info) {
          calls.push(info)
          return selectedAccount
        },
      })

      const credential = Credential.deserialize(
        await method.createCredential({
          challenge: createChallenge({ amount: '1', chainId, supportedModes: ['pull'] }),
          context: {},
        }),
      )

      expect(calls).toHaveLength(1)
      expect(calls[0]!.account.address).toBe(account.address)
      expect(calls[0]!.chainId).toBe(chainId)
      expect(calls[0]!.operation.kind).toBe('executeCalls')
      if (calls[0]!.operation.kind !== 'executeCalls') throw new Error('expected executeCalls')
      expect(calls[0]!.operation.calls).toHaveLength(1)
      expect(calls[0]!.operation.calls?.[0]?.to.toLowerCase()).toBe(currency.toLowerCase())
      expect(prepareTransactionRequest).toHaveBeenCalledOnce()
      expect(signTransaction).toHaveBeenCalledOnce()
      expect(credential.payload).toEqual({ signature: '0xdeadbeef', type: 'transaction' })
      expect(credential.source).toBe(`did:pkh:eip155:${chainId}:${selectedAccount.address}`)
    } finally {
      vi.doUnmock('viem/actions')
      vi.resetModules()
    }
  })

  test('resolveAccount omits executable calls when auto-swap routing is account-dependent', async () => {
    vi.resetModules()
    const selectedAccount = privateKeyToAccount(
      '0x0000000000000000000000000000000000000000000000000000000000000002',
    )
    const chainId = 42431
    const calls: charge.ResolveAccountInfo[] = []
    const prepareTransactionRequest = vi.fn(async () => ({}))
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    const findCalls = vi.fn(async (_client: unknown, _parameters: { account: string }) => undefined)
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))
    vi.doMock('../internal/auto-swap.js', () => ({
      defaultCurrencies: [currency],
      findCalls,
      resolve: vi.fn(() => ({ tokenIn: [currency], slippage: 1 })),
    }))

    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: 42431 },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedActions({
        account,
        autoSwap: true,
        getClient: () => client,
        resolveAccount(info) {
          calls.push(info)
          return selectedAccount
        },
      })

      const credential = Credential.deserialize(
        await method.createCredential({
          challenge: createChallenge({ amount: '1', chainId, supportedModes: ['pull'] }),
          context: {},
        }),
      )

      expect(calls).toHaveLength(1)
      expect(calls[0]!.operation.kind).toBe('executeCalls')
      if (calls[0]!.operation.kind !== 'executeCalls') throw new Error('expected executeCalls')
      expect(calls[0]!.operation.calls).toBeUndefined()
      expect(findCalls).toHaveBeenCalledOnce()
      expect(findCalls.mock.calls[0]?.[1].account).toBe(selectedAccount.address)
      expect(credential.payload).toEqual({ signature: '0xdeadbeef', type: 'transaction' })
    } finally {
      vi.doUnmock('viem/actions')
      vi.doUnmock('../internal/auto-swap.js')
      vi.resetModules()
    }
  })

  test('tries the enabled machine token before direct balance and auto-swap', async () => {
    vi.resetModules()
    mockMachFeeSelection()
    const chainId = 42431
    const machineTokenCalls = [{ data: '0x1234', to: '0x4444444444444444444444444444444444444444' }]
    const autoSwapCalls = [{ data: '0x5678', to: '0x5555555555555555555555555555555555555555' }]
    let hasMachineTokens = true
    const findMachineTokenRoute = vi.fn(async (_client: unknown, _parameters: unknown) =>
      hasMachineTokens ? { calls: machineTokenCalls } : undefined,
    )
    const findAutoSwapCalls = vi.fn(async () => autoSwapCalls)
    const prepareTransactionRequest = vi.fn(
      async (_client: unknown, _parameters: { calls: readonly unknown[] }) => ({}),
    )
    const signTransaction = vi.fn(
      async (_client: unknown, _parameters: Record<string, unknown>) => '0xdeadbeef',
    )
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))
    vi.doMock('../internal/machine-token-charge.js', () => ({
      findRoute: findMachineTokenRoute,
      getRoute: vi.fn(() => ({ calls: machineTokenCalls })),
      isMachineToken: vi.fn(() => false),
    }))
    vi.doMock('../internal/auto-swap.js', () => ({
      defaultCurrencies: [currency],
      findCalls: findAutoSwapCalls,
      resolve: vi.fn(() => ({ tokenIn: [currency], slippage: 1 })),
    }))

    try {
      const { charge: chargeWithMockedFunding } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedFunding({
        account,
        autoSwap: true,
        getClient: () => client,
      })

      const credential = Credential.deserialize(
        await method.createCredential({
          challenge: createChallenge({
            amount: '1',
            chainId,
            feePayer: true,
            machineTokenEnabled: true,
            supportedModes: ['pull', 'push'],
          }),
          context: {},
        }),
      )

      expect(findMachineTokenRoute).toHaveBeenCalledOnce()
      expect(findMachineTokenRoute.mock.calls[0]?.[1]).toMatchObject({
        account: account.address,
        chainId,
        currency,
      })
      expect(findAutoSwapCalls).not.toHaveBeenCalled()
      expect(prepareTransactionRequest.mock.calls[0]?.[1]).toMatchObject({
        calls: machineTokenCalls,
        feeToken: Addresses.pathUsd,
      })
      expect(signTransaction).toHaveBeenCalledWith(
        client,
        expect.objectContaining({ feePayer: true }),
      )
      expect(signTransaction.mock.calls[0]?.[1]).not.toHaveProperty('feeToken')
      expect(credential.payload).toEqual({ signature: '0xdeadbeef', type: 'transaction' })

      hasMachineTokens = false
      await method.createCredential({
        challenge: createChallenge({
          amount: '1',
          chainId,
          feePayer: true,
          machineTokenEnabled: true,
          supportedModes: ['pull', 'push'],
        }),
        context: {},
      })
      expect(findAutoSwapCalls).toHaveBeenCalledOnce()
      expect(prepareTransactionRequest.mock.calls[1]?.[1].calls).toEqual([
        ...autoSwapCalls,
        expect.objectContaining({ address: currency, functionName: 'transferWithMemo' }),
      ])
    } finally {
      vi.doUnmock('viem/actions')
      vi.doUnmock('viem/tempo')
      vi.doUnmock('../internal/machine-token-charge.js')
      vi.doUnmock('../internal/auto-swap.js')
      vi.resetModules()
    }
  })

  test('pays only the charge currency under spending options, never MACH or a swap', async () => {
    vi.resetModules()
    mockMachFeeSelection()
    const chainId = 42431
    const machineTokenCalls = [{ data: '0x1234', to: '0x4444444444444444444444444444444444444444' }]
    let swapCalls: readonly object[] | undefined = [
      { data: '0x5678', to: '0x5555555555555555555555555555555555555555' },
    ]
    const findMachineTokenRoute = vi.fn(async () => ({ calls: machineTokenCalls }))
    const prepareTransactionRequest = vi.fn(
      async (_client: unknown, _parameters: { calls: readonly unknown[] }) => ({}),
    )
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))
    vi.doMock('../internal/machine-token-charge.js', () => ({
      findRoute: findMachineTokenRoute,
      getRoute: vi.fn(() => ({ calls: machineTokenCalls })),
      isMachineToken: vi.fn(() => false),
    }))
    vi.doMock('../internal/auto-swap.js', () => ({
      defaultCurrencies: [currency],
      findCalls: vi.fn(async () => swapCalls),
      resolve: vi.fn(() => ({ tokenIn: [otherCurrency], slippage: 1 })),
    }))

    try {
      // Imported after the mocks, so the client and the method share one module graph.
      const { charge: chargeWithMockedFunding } = await import('./Charge.js')
      const { create } = await import('../../client/Mppx.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedFunding({ account, autoSwap: true, getClient: () => client })
      const offer = createChallenge({
        amount: '1',
        chainId,
        feePayer: true,
        machineTokenEnabled: true,
        supportedModes: ['pull', 'push'],
      })
      const response = () =>
        new Response(null, {
          headers: { 'WWW-Authenticate': Challenge.serialize(offer) },
          status: 402,
        })
      const limited = create({
        fetch: vi.fn() as never,
        maxPayment: [{ network: `eip155:${chainId}`, asset: currency, amount: 1_000_000n }],
        methods: [method],
        polyfill: false,
      })

      // A swap would debit another token, which the limit never checked.
      await expect(limited.createCredential(response())).rejects.toMatchObject({
        name: 'PaymentLimitExceededError',
        reason: 'asset',
      })
      expect(signTransaction).not.toHaveBeenCalled()

      // With the currency held, it pays in that currency.
      swapCalls = undefined
      await limited.createCredential(response())
      expect(findMachineTokenRoute).not.toHaveBeenCalled()
      expect(prepareTransactionRequest.mock.calls[0]?.[1].calls).toEqual([
        expect.objectContaining({ address: currency, functionName: 'transferWithMemo' }),
      ])

      // Without spending options, the MACH route comes first as before.
      await create({
        fetch: vi.fn() as never,
        methods: [method],
        polyfill: false,
      }).createCredential(response())
      expect(findMachineTokenRoute).toHaveBeenCalledOnce()
      expect(prepareTransactionRequest.mock.calls[1]?.[1].calls).toEqual(machineTokenCalls)
    } finally {
      vi.doUnmock('viem/actions')
      vi.doUnmock('viem/tempo')
      vi.doUnmock('../internal/machine-token-charge.js')
      vi.doUnmock('../internal/auto-swap.js')
      vi.resetModules()
    }
  })

  test('passes machine-token calls to a scoped account resolver', async () => {
    vi.resetModules()
    const chainId = 42431
    const selectedAccount = privateKeyToAccount(
      '0x0000000000000000000000000000000000000000000000000000000000000002',
    )
    const machineTokenCalls = [
      { data: '0x1234', to: '0x4444444444444444444444444444444444444444' },
      { data: '0x5678', to: '0x5555555555555555555555555555555555555555' },
    ]
    const findRoute = vi.fn(async () => ({ calls: machineTokenCalls }))
    const prepareTransactionRequest = vi.fn(async () => ({}))
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))
    vi.doMock('../internal/machine-token-charge.js', () => ({
      findRoute,
      getRoute: vi.fn(() => ({ calls: machineTokenCalls })),
      isMachineToken: vi.fn(() => false),
    }))

    try {
      const { charge: chargeWithMockedRoute } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const resolveAccount = vi.fn((info: charge.ResolveAccountInfo) => {
        if (info.operation.kind !== 'executeCalls' || !info.operation.calls)
          throw new Error('scoped account requires calls')
        return selectedAccount
      })
      const method = chargeWithMockedRoute({
        account,
        getClient: () => client,
        resolveAccount,
      })

      const credential = Credential.deserialize(
        await method.createCredential({
          challenge: createChallenge({
            amount: '1',
            chainId,
            machineTokenEnabled: true,
            supportedModes: ['pull'],
          }),
          context: {},
        }),
      )

      expect(resolveAccount).toHaveBeenCalledOnce()
      expect(resolveAccount.mock.calls[0]?.[0].operation).toEqual({
        calls: machineTokenCalls,
        kind: 'executeCalls',
      })
      expect(findRoute).toHaveBeenCalledWith(
        client,
        expect.objectContaining({ account: selectedAccount.address }),
      )
      expect(prepareTransactionRequest).toHaveBeenCalledWith(
        client,
        expect.objectContaining({ account: selectedAccount, calls: machineTokenCalls }),
      )
      expect(credential.source).toBe(`did:pkh:eip155:${chainId}:${selectedAccount.address}`)
    } finally {
      vi.doUnmock('viem/actions')
      vi.doUnmock('../internal/machine-token-charge.js')
      vi.resetModules()
    }
  })

  test('links to the MACH onramp when the payer lacks MACH and the charge currency', async () => {
    vi.resetModules()
    const chainId = defaults.chainId.mainnet
    let balances: Record<string, bigint> = {}
    const readContract = vi.fn(async (_client: unknown, parameters: { address: Address }) => {
      return balances[parameters.address.toLowerCase()] ?? 0n
    })
    const prepareTransactionRequest = vi.fn(async () => ({}))
    vi.doMock('viem/actions', () => ({
      call: vi.fn(),
      prepareTransactionRequest,
      readContract,
      sendCallsSync: vi.fn(),
      signTransaction: vi.fn(async () => '0xdeadbeef'),
      signTypedData: vi.fn(),
    }))

    try {
      const { charge: chargeWithMockedBalances } = await import('./Charge.js')
      const Errors = await import('../../Errors.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedBalances({ account, getClient: () => client })
      const challenge = createChallenge({
        amount: '1.5',
        chainId,
        machineTokenEnabled: true,
        supportedModes: ['pull'],
      })
      balances = { [defaults.machineToken[chainId].token.toLowerCase()]: 250_000n }

      const error = await method.createCredential({ challenge, context: {} }).catch((e) => e)
      expect(error).toBeInstanceOf(Errors.InsufficientBalanceError)
      expect(error.fundingUrl).toBe(
        `${defaults.machineTokenFundingBaseUrl}&address=${account.address}&amount=1.25`,
      )
      expect(error.message).toBe(
        `Insufficient balance: requested 1.5 MACH, available 0.25 MACH. Add funds at ${error.fundingUrl}`,
      )
      expect(prepareTransactionRequest).not.toHaveBeenCalled()

      // A payer that holds the charge currency pays it directly.
      balances[currency.toLowerCase()] = 1_500_000n
      await method.createCredential({ challenge, context: {} })
      expect(prepareTransactionRequest).toHaveBeenCalledOnce()
    } finally {
      vi.doUnmock('viem/actions')
      vi.resetModules()
    }
  })

  test('uses direct calls when a scoped account rejects the machine route', async () => {
    vi.resetModules()
    const chainId = 42431
    const selectedAccount = privateKeyToAccount(
      '0x0000000000000000000000000000000000000000000000000000000000000002',
    )
    const machineTokenCalls = [
      { data: '0x1234', to: '0x4444444444444444444444444444444444444444' },
      { data: '0x5678', to: '0x5555555555555555555555555555555555555555' },
    ]
    const findRoute = vi.fn()
    const prepareTransactionRequest = vi.fn(
      async (_client: unknown, _parameters: { calls: readonly unknown[] }) => ({}),
    )
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))
    vi.doMock('../internal/machine-token-charge.js', () => ({
      findRoute,
      getRoute: vi.fn(() => ({ calls: machineTokenCalls })),
      isMachineToken: vi.fn(() => false),
    }))

    try {
      const { charge: chargeWithMockedRoute } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const resolveAccount = vi.fn((info: charge.ResolveAccountInfo) => {
        if (info.operation.kind !== 'executeCalls') throw new Error('expected executeCalls')
        if (info.operation.calls === machineTokenCalls)
          throw new Error('machine route is outside this key scope')
        return selectedAccount
      })
      const method = chargeWithMockedRoute({
        account,
        getClient: () => client,
        resolveAccount,
      })

      const credential = Credential.deserialize(
        await method.createCredential({
          challenge: createChallenge({
            amount: '1',
            chainId,
            machineTokenEnabled: true,
            supportedModes: ['pull'],
          }),
          context: {},
        }),
      )

      expect(resolveAccount).toHaveBeenCalledTimes(2)
      expect(resolveAccount.mock.calls[0]?.[0].operation).toEqual({
        calls: machineTokenCalls,
        kind: 'executeCalls',
      })
      expect(resolveAccount.mock.calls[1]?.[0].operation).toMatchObject({
        calls: [expect.objectContaining({ to: currency })],
        kind: 'executeCalls',
      })
      expect(findRoute).not.toHaveBeenCalled()
      expect(prepareTransactionRequest.mock.calls[0]?.[1].calls).toEqual([
        expect.objectContaining({ address: currency, functionName: 'transferWithMemo' }),
      ])
      expect(credential.source).toBe(`did:pkh:eip155:${chainId}:${selectedAccount.address}`)
    } finally {
      vi.doUnmock('viem/actions')
      vi.doUnmock('../internal/machine-token-charge.js')
      vi.resetModules()
    }
  })

  test('broadcasts local machine-token calls as one Tempo transaction', async () => {
    vi.resetModules()
    mockMachFeeSelection()
    const chainId = 4217
    const hash = `0x${'ab'.repeat(32)}`
    const machineTokenCalls = [
      { data: '0x1234', to: '0x4444444444444444444444444444444444444444' },
      { data: '0x5678', to: '0x5555555555555555555555555555555555555555' },
    ]
    const sendCallsSync = vi.fn()
    const sendTransactionSync = vi.fn(async () => ({ transactionHash: hash }))
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest: vi.fn(),
      sendCallsSync,
      sendTransactionSync,
      signTransaction: vi.fn(),
      signTypedData: vi.fn(),
    }))
    vi.doMock('../internal/machine-token-charge.js', () => ({
      findRoute: vi.fn(async () => ({ calls: machineTokenCalls })),
      getRoute: vi.fn(() => ({ calls: machineTokenCalls })),
      isMachineToken: vi.fn(() => false),
    }))

    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedActions({
        account,
        getClient: () => client,
        mode: 'push',
      })

      const credential = Credential.deserialize(
        await method.createCredential({
          challenge: createChallenge({
            amount: '1',
            chainId,
            machineTokenEnabled: true,
            supportedModes: ['push'],
          }),
          context: {},
        }),
      )

      expect(sendTransactionSync).toHaveBeenCalledWith(
        client,
        expect.objectContaining({
          account,
          calls: machineTokenCalls,
          feeToken: Addresses.pathUsd,
          nonceKey: 'expiring',
        }),
      )
      expect(sendCallsSync).not.toHaveBeenCalled()
      expect(credential.payload).toEqual({ hash, type: 'hash' })
    } finally {
      vi.doUnmock('viem/actions')
      vi.doUnmock('viem/tempo')
      vi.doUnmock('../internal/machine-token-charge.js')
      vi.resetModules()
    }
  })

  test('zero-amount proof binds to the root payer for an access-key account', async () => {
    vi.resetModules()
    // Capture the typed data so we can assert what the proof commits to.
    let signedTypedData: { message: { account: string } } | undefined
    const signTypedData = vi.fn(async (_client: unknown, parameters: typeof signedTypedData) => {
      signedTypedData = parameters
      return '0xdeadbeef'
    })
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest: vi.fn(),
      sendCallsSync: vi.fn(),
      signTransaction: vi.fn(),
      signTypedData,
    }))

    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const chainId = 42431
      // An access-key account signs with its own key but reports the root
      // account as `address`; the proof must bind to that root payer.
      const accessKey = Account.fromSecp256k1(Secp256k1.randomPrivateKey(), {
        access: account,
      })
      const selectedRoot = privateKeyToAccount(
        '0x0000000000000000000000000000000000000000000000000000000000000002',
      )
      const selectedAccessKey = Account.fromSecp256k1(Secp256k1.randomPrivateKey(), {
        access: selectedRoot,
      })
      expect(accessKey.address).toBe(account.address)
      expect(accessKey.accessKeyAddress).not.toBe(account.address)

      const client = createClient({
        account: accessKey,
        chain: { ...tempoLocalnet, id: 42431 },
        transport: http('http://127.0.0.1'),
      })
      const resolveAccount = vi.fn(() => selectedAccessKey)
      const method = chargeWithMockedActions({
        account: accessKey,
        getClient: () => client,
        resolveAccount,
      })

      const credential = Credential.deserialize(
        await method.createCredential({
          challenge: createChallenge({ chainId }),
          context: {},
        }),
      )

      expect(signTypedData).toHaveBeenCalledOnce()
      expect(resolveAccount).toHaveBeenCalledWith({
        account: accessKey,
        chainId,
        operation: { kind: 'signPaymentProof' },
      })
      expect(signedTypedData?.message.account).toBe(selectedRoot.address)
      expect(credential.payload).toEqual({ signature: '0xdeadbeef', type: 'proof' })
      expect(credential.source).toBe(`did:pkh:eip155:${chainId}:${selectedRoot.address}`)
    } finally {
      vi.doUnmock('viem/actions')
      vi.resetModules()
    }
  })

  test('uses challenge chainId for non-zero transaction source', async () => {
    vi.resetModules()
    const prepareTransactionRequest = vi.fn(async () => ({}))
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))

    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const chainId = 42431
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: 42431 },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedActions({
        account,
        getClient: () => client,
      })

      const credential = Credential.deserialize(
        await method.createCredential({
          challenge: createChallenge({ amount: '1', chainId, supportedModes: ['pull'] }),
          context: {},
        }),
      )

      expect(prepareTransactionRequest).toHaveBeenCalledOnce()
      expect(signTransaction).toHaveBeenCalledOnce()
      expect(credential.payload).toEqual({ signature: '0xdeadbeef', type: 'transaction' })
      expect(credential.source).toBe(`did:pkh:eip155:${chainId}:${account.address}`)
    } finally {
      vi.doUnmock('viem/actions')
      vi.resetModules()
    }
  })

  test('normalizes sponsored pull transactions before signing', async () => {
    vi.resetModules()
    const prepared = {
      feePayerSignature: { r: '0x1', s: '0x2', yParity: 0 },
      feeToken: currency,
      gas: 100n,
    }
    const prepareTransactionRequest = vi.fn(async () => prepared)
    const signTransaction = vi.fn(
      async (_client: unknown, _transaction: Record<string, unknown>) => '0xdeadbeef',
    )
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      sendCallsSync: vi.fn(),
      signTransaction,
      signTypedData: vi.fn(),
    }))

    try {
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const chainId = 42431
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: 42431 },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedActions({
        account,
        getClient: () => client,
      })

      await method.createCredential({
        challenge: createChallenge({
          amount: '1',
          chainId,
          feePayer: true,
          supportedModes: ['pull'],
        }),
        context: {},
      })

      expect(prepareTransactionRequest).toHaveBeenCalledWith(
        client,
        expect.not.objectContaining({ feePayer: true }),
      )
      expect(signTransaction).toHaveBeenCalledWith(
        client,
        expect.objectContaining({
          feePayer: true,
          gas: 5_100n,
        }),
      )
      const signed = signTransaction.mock.calls[0]?.[1] as Record<string, unknown>
      expect(signed).not.toHaveProperty('feePayerSignature')
      expect(signed).not.toHaveProperty('feeToken')
    } finally {
      vi.doUnmock('viem/actions')
      vi.resetModules()
    }
  })

  describe('validBefore', () => {
    const base = 1_800_000_000
    const at = (seconds: number) => new Date(seconds * 1000).toISOString()

    test.each([
      { label: 'no challenge expiry', now: base, expires: undefined, expected: base + 25 },
      { label: 'expiry after the window', now: base, expires: at(base + 120), expected: base + 25 },
      { label: 'expiry at the window', now: base, expires: at(base + 25), expected: base + 25 },
      {
        label: 'expiry just inside the window',
        now: base,
        expires: at(base + 20),
        expected: base + 21,
      },
      { label: 'expiry inside the window', now: base, expires: at(base + 10), expected: base + 11 },
      { label: 'fractional expiry', now: base, expires: at(base + 10.5), expected: base + 11 },
      { label: 'sub-second expiry', now: base + 0.2, expires: at(base + 0.5), expected: base + 1 },
      { label: 'expiry is now', now: base + 0.5, expires: at(base + 0.5), expected: base + 1 },
      { label: 'whole-second expiry is now', now: base, expires: at(base), expected: base + 1 },
      {
        label: 'millisecond expiry',
        now: base + 0.998,
        expires: at(base + 0.999),
        expected: base + 1,
      },
    ])('caps at the challenge expiry: $label', async ({ now, expires, expected }) => {
      vi.resetModules()
      vi.useFakeTimers({ now: now * 1000, toFake: ['Date'] })
      const prepareTransactionRequest = vi.fn(
        async (_client: unknown, _parameters: Record<string, unknown>) => ({}),
      )
      vi.doMock('viem/actions', () => ({
        prepareTransactionRequest,
        sendCallsSync: vi.fn(),
        signTransaction: vi.fn(async () => '0xdeadbeef'),
        signTypedData: vi.fn(),
      }))

      try {
        const { charge: chargeWithMockedActions } = await import('./Charge.js')
        const client = createClient({
          account,
          chain: { ...tempoLocalnet, id: 42431 },
          transport: http('http://127.0.0.1'),
        })
        const method = chargeWithMockedActions({ account, getClient: () => client })

        await method.createCredential({
          challenge: {
            ...createChallenge({ amount: '1', chainId: 42431, supportedModes: ['pull'] }),
            ...(expires ? { expires } : {}),
          },
          context: {},
        })

        const parameters = prepareTransactionRequest.mock.calls[0]?.[1]
        expect(parameters).toMatchObject({ nonceKey: 'expiring', validBefore: expected })
        // Still valid at signing time, even when the challenge expires this second.
        expect(parameters?.validBefore).toBeGreaterThan(now)
      } finally {
        vi.useRealTimers()
        vi.doUnmock('viem/actions')
        vi.resetModules()
      }
    })
  })

  describe('sponsored challenge expiry', () => {
    const base = 1_800_000_000
    const at = (seconds: number) => new Date(seconds * 1000).toISOString()

    async function sign(parameters: {
      expires: string
      feePayer?: boolean | undefined
      prepareSeconds?: number | undefined
      supportedModes?: readonly ('pull' | 'push')[] | undefined
    }) {
      vi.resetModules()
      vi.useFakeTimers({ now: base * 1000, toFake: ['Date'] })
      const prepareTransactionRequest = vi.fn(
        async (_client: unknown, _parameters: Record<string, unknown>) => {
          if (parameters.prepareSeconds) vi.setSystemTime((base + parameters.prepareSeconds) * 1000)
          return {}
        },
      )
      const sendTransactionSync = vi.fn(async () => ({ transactionHash: `0x${'ab'.repeat(32)}` }))
      const signTransaction = vi.fn(async () => '0xdeadbeef')
      vi.doMock('viem/actions', () => ({
        prepareTransactionRequest,
        sendCallsSync: vi.fn(),
        sendTransactionSync,
        signTransaction,
        signTypedData: vi.fn(),
      }))

      try {
        const { charge: chargeWithMockedActions } = await import('./Charge.js')
        const client = createClient({
          account,
          chain: { ...tempoLocalnet, id: 42431 },
          transport: http('http://127.0.0.1'),
        })
        const method = chargeWithMockedActions({ account, getClient: () => client })
        const result = await method
          .createCredential({
            challenge: {
              ...createChallenge({
                amount: '1',
                chainId: 42431,
                feePayer: parameters.feePayer,
                supportedModes: parameters.supportedModes ?? ['pull'],
              }),
              expires: parameters.expires,
            },
            context: {},
          })
          .then(
            () => undefined,
            (error: Error) => error,
          )
        return { prepareTransactionRequest, result, sendTransactionSync, signTransaction }
      } finally {
        vi.useRealTimers()
        vi.doUnmock('viem/actions')
        vi.resetModules()
      }
    }

    test('refuses a sponsored challenge expiring in under 15 seconds', async () => {
      const { prepareTransactionRequest, result, sendTransactionSync, signTransaction } =
        await sign({ expires: at(base + 14.999), feePayer: true })
      expect(result?.message).toContain('Sponsored challenge expires in less than 15 seconds')
      expect(prepareTransactionRequest).not.toHaveBeenCalled()
      expect(signTransaction).not.toHaveBeenCalled()
      expect(sendTransactionSync).not.toHaveBeenCalled()
    })

    test('signs a sponsored challenge expiring in exactly 15 seconds', async () => {
      const { prepareTransactionRequest, result, signTransaction } = await sign({
        expires: at(base + 15),
        feePayer: true,
      })
      expect(result).toBeUndefined()
      expect(prepareTransactionRequest.mock.calls[0]?.[1]).toMatchObject({
        nonceKey: 'expiring',
        validBefore: base + 16,
      })
      expect(signTransaction).toHaveBeenCalledOnce()
    })

    test('refuses to sign when preparation leaves validBefore under 15 seconds', async () => {
      const { result, signTransaction } = await sign({
        expires: at(base + 300),
        feePayer: true,
        prepareSeconds: 11,
      })
      expect(result?.message).toContain('Sponsored transaction preparation took too long')
      expect(signTransaction).not.toHaveBeenCalled()
    })

    test('refuses a sponsored push-only challenge without broadcasting', async () => {
      const { result, sendTransactionSync, signTransaction } = await sign({
        expires: at(base + 300),
        feePayer: true,
        supportedModes: ['push'],
      })
      expect(result?.message).toBe('Challenge has a fee payer but does not support pull mode.')
      expect(signTransaction).not.toHaveBeenCalled()
      expect(sendTransactionSync).not.toHaveBeenCalled()
    })

    test('signs an unsponsored challenge expiring in under 15 seconds', async () => {
      const { prepareTransactionRequest, result } = await sign({ expires: at(base + 5) })
      expect(result).toBeUndefined()
      expect(prepareTransactionRequest.mock.calls[0]?.[1]).toMatchObject({ validBefore: base + 6 })
    })
  })

  describe('in-flight signing', () => {
    const challenge = (id = 'shared', recipient?: Address) => {
      const base = createChallenge({ amount: '1', chainId: 42431, supportedModes: ['pull'] })
      return { ...base, id, request: { ...base.request, ...(recipient ? { recipient } : {}) } }
    }

    async function setup(options: Partial<Parameters<typeof charge>[0]> = {}) {
      vi.resetModules()
      let signings = 0
      const signTransaction = vi.fn(async () => `0x76${(signings++).toString(16).padStart(4, '0')}`)
      vi.doMock('viem/actions', () => ({
        prepareTransactionRequest: vi.fn(async () => ({})),
        sendCallsSync: vi.fn(),
        signTransaction,
        signTypedData: vi.fn(),
      }))
      const { charge: chargeWithMockedActions } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: 42431 },
        transport: http('http://127.0.0.1'),
      })
      const method = chargeWithMockedActions({ account, getClient: () => client, ...options })
      return { method, signTransaction }
    }

    afterEach(() => {
      vi.doUnmock('viem/actions')
      vi.resetModules()
    })

    test.each([
      { label: 'concurrent, same challenge', concurrent: true, otherId: 'shared', signings: 1 },
      { label: 'sequential, same challenge', concurrent: false, otherId: 'shared', signings: 2 },
      { label: 'concurrent, other challenge', concurrent: true, otherId: 'other', signings: 2 },
    ])('signings: $label', async ({ concurrent, otherId, signings }) => {
      const { method, signTransaction } = await setup()
      const create = (id: string) =>
        method.createCredential({ challenge: challenge(id), context: {} })

      const [first, second] = concurrent
        ? await Promise.all([create('shared'), create(otherId)])
        : [await create('shared'), await create(otherId)]

      expect(signTransaction).toHaveBeenCalledTimes(signings)
      expect(first === second).toBe(signings === 1)
    })

    test('counts a signing that concurrent paid requests share once', async () => {
      const { method, signTransaction } = await setup()
      // Imported after the reset, so they share the method's spending hooks.
      const Budget = await import('../../client/Budget.js')
      const Fetch = await import('../../client/internal/Fetch.js')
      // The first signing waits until the second request has joined it.
      let joined!: () => void
      const ready = new Promise<void>((resolve) => {
        joined = resolve
      })
      signTransaction.mockImplementationOnce(async () => {
        await ready
        return '0x760000'
      })
      let calls = 0
      const counted = {
        ...method,
        createCredential: (options: Parameters<typeof method.createCredential>[0]) => {
          const promise = method.createCredential(options)
          if (++calls === 2) joined()
          return promise
        },
      }
      const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        new Request(input, init).headers.has('Authorization')
          ? new Response('OK')
          : new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(challenge()) },
              status: 402,
            }),
      )
      const budget = Budget.create({
        total: { network: 'eip155:42431', asset: currency, amount: 5_000_000n },
      })
      const fetch = Fetch.from({ authorize: budget, fetch: upstream as never, methods: [counted] })

      const responses = await Promise.all([
        fetch('https://api.example.com/resource'),
        fetch('https://api.example.com/resource'),
      ])

      expect(responses.map((response) => response.status)).toEqual([200, 200])
      expect(signTransaction).toHaveBeenCalledOnce()
      expect(budget.spent().amount).toBe(1_000_000n)
      expect(budget.reserved().amount).toBe(0n)
    })

    test('counts a retry that signs itself after sharing a signing whose payment was released', async () => {
      const { method, signTransaction } = await setup()
      // Imported after the reset, so they share the method's spending hooks and error classes.
      const Budget = await import('../../client/Budget.js')
      const Errors = await import('../../Errors.js')
      const Fetch = await import('../../client/internal/Fetch.js')
      const canceled = new AbortController()
      // The first signing waits until the second request has joined it, then reports a Zone
      // payment still settling, after the request that started it was canceled.
      let joined!: () => void
      const ready = new Promise<void>((resolve) => {
        joined = resolve
      })
      signTransaction.mockImplementationOnce(async () => {
        await ready
        canceled.abort()
        throw new Errors.ZoneSettlementPendingError({ challengeId: 'shared', zoneId: 1 })
      })
      let calls = 0
      const counted = {
        ...method,
        createCredential: (options: Parameters<typeof method.createCredential>[0]) => {
          const promise = method.createCredential(options)
          if (++calls === 2) joined()
          return promise
        },
      }
      const upstream = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        new Request(input, init).headers.has('Authorization')
          ? new Response('OK')
          : new Response(null, {
              headers: { 'WWW-Authenticate': Challenge.serialize(challenge()) },
              status: 402,
            }),
      )
      const budget = Budget.create({
        total: { network: 'eip155:42431', asset: currency, amount: 5_000_000n },
      })
      const fetch = Fetch.from({ authorize: budget, fetch: upstream as never, methods: [counted] })

      const [first, second] = await Promise.allSettled([
        fetch('https://api.example.com/resource', { signal: canceled.signal }),
        fetch('https://api.example.com/resource'),
      ])

      // The canceled request released its reservation; the retry that signed the payment itself
      // is counted, not released as a share of the first signing.
      expect(first.status).toBe('rejected')
      expect(second.status === 'fulfilled' && second.value.status).toBe(200)
      expect(signTransaction).toHaveBeenCalledTimes(2)
      expect(calls).toBe(3)
      expect(budget.spent().amount).toBe(1_000_000n)
      expect(budget.reserved().amount).toBe(0n)
    })

    test('does not share a failed signing with a later call', async () => {
      const { method, signTransaction } = await setup()
      signTransaction.mockRejectedValueOnce(new Error('rpc down'))

      await expect(
        method.createCredential({ challenge: challenge(), context: {} }),
      ).rejects.toThrow('rpc down')
      await method.createCredential({ challenge: challenge(), context: {} })

      expect(signTransaction).toHaveBeenCalledTimes(2)
    })

    test('enforces client policy when joining a signing', async () => {
      const { method, signTransaction } = await setup({ expectedRecipients: [recipient] })

      const [first, second] = await Promise.allSettled([
        method.createCredential({ challenge: challenge(), context: {} }),
        method.createCredential({
          challenge: challenge('shared', '0x4444444444444444444444444444444444444444'),
          context: {},
        }),
      ])

      expect(first.status).toBe('fulfilled')
      expect(second).toMatchObject({
        reason: expect.objectContaining({ message: expect.stringContaining('recipient') }),
        status: 'rejected',
      })
      expect(signTransaction).toHaveBeenCalledOnce()
    })
  })

  describe('transaction hash', () => {
    const envelope = TxEnvelopeTempo.from({
      calls: [{ data: '0x', to: recipient }],
      chainId: 42431,
      gas: 100_000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
      nonce: 0n,
    })
    const signature = Secp256k1.sign({
      payload: TxEnvelopeTempo.getSignPayload(envelope),
      privateKey: '0x0000000000000000000000000000000000000000000000000000000000000001',
    })
    const unsponsored = TxEnvelopeTempo.serialize(envelope, { signature })
    const cosigned = TxEnvelopeTempo.serialize(
      TxEnvelopeTempo.from({ ...envelope, feePayerSignature: signature }),
      { signature },
    )
    const awaitingFeePayer = TxEnvelopeTempo.from({ ...envelope, feePayerSignature: null })

    test.each([
      ['unsponsored', { signature: unsponsored, type: 'transaction' }, keccak256(unsponsored)],
      ['fee payer co-signed', { signature: cosigned, type: 'transaction' }, keccak256(cosigned)],
      [
        'sponsored envelope',
        {
          signature: TxEnvelopeTempo.serialize(awaitingFeePayer, { format: 'feePayer', signature }),
          type: 'transaction',
        },
        undefined,
      ],
      [
        'awaiting fee payer',
        {
          signature: TxEnvelopeTempo.serialize(awaitingFeePayer, { signature }),
          type: 'transaction',
        },
        undefined,
      ],
      [
        'unsigned',
        { signature: TxEnvelopeTempo.serialize(envelope), type: 'transaction' },
        undefined,
      ],
      ['trailing bytes', { signature: `${unsponsored}00`, type: 'transaction' }, undefined],
      ['malformed', { signature: '0x76ff', type: 'transaction' }, undefined],
      ['non-Tempo', { signature: '0x02c0', type: 'transaction' }, undefined],
      [
        'push',
        {
          hash: '0xabababababababababababababababababababababababababababababababab',
          type: 'hash',
        },
        '0xabababababababababababababababababababababababababababababababab',
      ],
      ['malformed push', { hash: '0xabc', type: 'hash' }, undefined],
      ['proof', { signature: '0x01', type: 'proof' }, undefined],
    ])('derives %s credentials', (_name, payload, expected) => {
      const credential = Credential.serialize({ challenge: createChallenge(), payload })

      expect(MethodResponse.getTransactionHash(charge(), credential)).toBe(expected)
    })

    test('reports only push and Zone credentials as already broadcast', () => {
      const hash = `0x${'ab'.repeat(32)}` as const
      const push = Credential.serialize({
        challenge: createChallenge(),
        payload: { hash, type: 'hash' },
      })
      const zone = Credential.serialize({
        challenge: createChallenge(),
        payload: { hash, senderTag: `0x${'cd'.repeat(32)}`, type: 'zone', zoneId: 1 },
      })
      const pull = Credential.serialize({
        challenge: createChallenge(),
        payload: { signature: unsponsored, type: 'transaction' },
      })

      expect(MethodResponse.getBroadcastHash(charge(), push)).toBe(hash)
      expect(MethodResponse.getBroadcastHash(charge(), zone)).toBe(hash)
      expect(MethodResponse.getBroadcastHash(charge(), pull)).toBeUndefined()
    })

    test('extracts broadcast hashes directly from oversized decoded credentials', () => {
      const hash = `0x${'ab'.repeat(32)}` as const
      const method = charge()
      const oversizedChallenge = Challenge.from({
        ...createChallenge(),
        description: 'z'.repeat(70 * 1024),
      })
      const push = { challenge: oversizedChallenge, payload: { hash, type: 'hash' } }
      const zone = {
        challenge: oversizedChallenge,
        payload: { hash, senderTag: `0x${'cd'.repeat(32)}`, type: 'zone', zoneId: 1 },
      }
      const pull = {
        challenge: oversizedChallenge,
        payload: { signature: unsponsored, type: 'transaction' },
      }

      expect(Credential.serialize(push).length).toBeGreaterThan(64 * 1024)
      expect(MethodResponse.getBroadcastHash(method, push)).toBe(hash)
      expect(MethodResponse.getBroadcastHash(method, zone)).toBe(hash)
      expect(MethodResponse.getBroadcastHash(method, pull)).toBeUndefined()

      expect(MethodResponse.getDecodedAttachedBroadcastPayment([method], push)).toMatchObject({
        challenge: { id: oversizedChallenge.id },
        transactionHash: hash,
      })
      expect(MethodResponse.getDecodedAttachedBroadcastPayment([method], zone)).toMatchObject({
        challenge: { id: oversizedChallenge.id },
        transactionHash: hash,
      })
      expect(MethodResponse.getDecodedAttachedBroadcastPayment([method], pull)).toBeUndefined()
      expect(
        MethodResponse.getDecodedAttachedBroadcastPayment([method], {
          challenge: { id: '' },
          payload: { hash, type: 'hash' },
        }),
      ).toBeUndefined()
      expect(
        MethodResponse.getDecodedAttachedBroadcastPayment([method], {
          challenge: oversizedChallenge,
          payload: null,
        }),
      ).toBeUndefined()
    })
  })

  describe('chain pinning', () => {
    test('rejects a resolved client whose chain conflicts with the pin', async () => {
      const method = charge({ account, expectedChainId: 4217, getClient: () => client })
      await expect(
        method.createCredential({ challenge: createChallenge(), context: {} }),
      ).rejects.toThrow('Chain ID mismatch: expected 4217, got 42431.')
    })

    const client = createClient({
      account,
      chain: { ...tempoLocalnet, id: 42431 },
      transport: http('http://127.0.0.1'),
    })

    test('rejects a challenge whose chainId conflicts with the pin', async () => {
      const getClient = vi.fn(() => client)
      const method = charge({
        account,
        expectedChainId: 42431,
        getClient,
      })

      await expect(
        method.createCredential({
          challenge: createChallenge({ chainId: 1 }),
          context: {},
        }),
      ).rejects.toThrow('Chain ID mismatch: expected 42431, got 1.')

      // The mismatch is rejected before resolving a client or signing.
      expect(getClient).not.toHaveBeenCalled()
    })

    test('accepts a challenge whose chainId matches the pin', async () => {
      const chainId = 42431
      const method = charge({
        account,
        expectedChainId: chainId,
        getClient: () => client,
      })

      const credential = Credential.deserialize(
        await method.createCredential({
          challenge: createChallenge({ chainId }),
          context: {},
        }),
      )

      expect(credential.source).toBe(`did:pkh:eip155:${chainId}:${account.address}`)
    })

    test('signs on the pin when the challenge omits chainId', async () => {
      let requestedChainId: number | undefined
      const chainId = 42431
      const method = charge({
        account,
        expectedChainId: chainId,
        getClient: (parameters) => {
          requestedChainId = parameters.chainId
          return client
        },
      })

      const credential = Credential.deserialize(
        await method.createCredential({
          challenge: createChallenge(),
          context: {},
        }),
      )

      expect(requestedChainId).toBe(chainId)
      expect(credential.source).toBe(`did:pkh:eip155:${chainId}:${account.address}`)
    })

    test('unpinned client rejects a resolved client on another chain', async () => {
      const method = charge({ account, getClient: () => client })
      await expect(
        method.createCredential({ challenge: createChallenge({ chainId: 1 }), context: {} }),
      ).rejects.toThrow('Chain ID mismatch: expected 1, got 42431.')
    })

    test('checks the currency on the resolved chain when the challenge chainId is null', async () => {
      const mainnetClient = createClient({
        account,
        chain: { ...tempoLocalnet, id: 4217 },
        transport: http('http://127.0.0.1'),
      })
      const method = charge({
        account,
        currencies: [defineToken({ addresses: { 42431: currency }, decimals: 6 })],
        getClient: () => mainnetClient,
      })
      const challenge = createChallenge({ amount: '1000000' })
      const request = {
        ...challenge.request,
        methodDetails: { ...challenge.request.methodDetails, chainId: null },
      } as unknown as ChargeRequest

      await expect(
        method.createCredential({ challenge: { ...challenge, request }, context: {} }),
      ).rejects.toThrow(`Tempo charge currency is not allowed: ${currency}.`)
    })
  })
})

describe('charge chain allowlists', () => {
  test.each([
    { allowed: [4217, 42431], advertised: 4217, resolved: 4217, pin: undefined, accepted: true },
    { allowed: [4217, 42431], advertised: 42431, resolved: 42431, pin: undefined, accepted: true },
    {
      allowed: [4217, 42431],
      advertised: undefined,
      resolved: 42431,
      pin: undefined,
      accepted: true,
    },
    { allowed: [42431], advertised: undefined, resolved: 42431, pin: undefined, accepted: true },
    { allowed: [4217, 42431], advertised: undefined, resolved: 1, pin: undefined, accepted: false },
    { allowed: [], advertised: undefined, resolved: 42431, pin: undefined, accepted: false },
    { allowed: [], advertised: 42431, resolved: 42431, pin: undefined, accepted: false },
    { allowed: [4217], advertised: undefined, resolved: 42431, pin: 42431, accepted: false },
    { allowed: [4217, 42431], advertised: 1, resolved: 1, pin: undefined, accepted: false },
  ])(
    'enforces $allowed for challenge $advertised, client $resolved, and pin $pin',
    async ({ allowed, advertised, resolved, pin, accepted }) => {
      const getClient = vi.fn(() =>
        createClient({
          account,
          chain: { ...tempoLocalnet, id: resolved },
          transport: http('http://127.0.0.1'),
        }),
      )
      const signTypedData = vi.spyOn(account, 'signTypedData')
      const method = charge({ account, allowedChainIds: allowed, expectedChainId: pin, getClient })
      try {
        const result = method.createCredential({
          challenge: createChallenge({ chainId: advertised }),
          context: {},
        })
        if (accepted) {
          expect(Credential.deserialize(await result).source).toBe(
            `did:pkh:eip155:${resolved}:${account.address}`,
          )
        } else {
          await expect(result).rejects.toThrow('Chain ID not allowed')
          expect(signTypedData).not.toHaveBeenCalled()
          if (advertised !== undefined || allowed.length === 0)
            expect(getClient).not.toHaveBeenCalled()
        }
      } finally {
        signTypedData.mockRestore()
      }
    },
  )
})

describe('recipient allowlist', () => {
  test.each([
    { name: 'no splits', splits: undefined },
    { name: 'allowed split', splits: [{ recipient: currency, amount: '0.1' }] },
  ])('rejects an unlisted primary recipient with $name', async ({ splits }) => {
    const resolveAccount = vi.fn(() => account)
    const client = createClient({
      account,
      chain: { ...tempoLocalnet, id: 42431 },
      transport: http('http://127.0.0.1'),
    })
    const method = charge({
      account,
      getClient: () => client,
      expectedRecipients: [currency],
      resolveAccount,
    })
    await expect(
      method.createCredential({
        challenge: createChallenge({ amount: '1', splits }),
        context: {},
      }),
    ).rejects.toThrow(`Unexpected primary recipient: ${recipient}`)
    expect(resolveAccount).not.toHaveBeenCalled()
  })

  test.each([
    {
      name: 'matching recipients',
      allowed: [recipient, currency],
      splits: [{ recipient: currency, amount: '0.1' }],
      error: undefined,
    },
    {
      name: 'Tempo-formatted recipients of allowed addresses',
      allowed: [recipient, TempoAddress.format(currency)],
      splits: [{ recipient: TempoAddress.format(currency), amount: '0.1' }],
      error: undefined,
    },
    {
      name: 'unlisted split',
      allowed: [recipient],
      splits: [{ recipient: currency, amount: '0.1' }],
      error: `Unexpected split recipient: ${currency}`,
    },
    {
      name: 'empty allowlist',
      allowed: [],
      splits: undefined,
      error: `Unexpected primary recipient: ${recipient}`,
    },
    { name: 'no allowlist', allowed: undefined, splits: undefined, error: undefined },
  ])('$name', async ({ allowed, splits, error }) => {
    vi.resetModules()
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest: vi.fn(async () => ({})),
      signTransaction,
      sendCallsSync: vi.fn(),
      signTypedData: vi.fn(),
    }))
    try {
      const { charge: mockedCharge } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: 42431 },
        transport: http('http://127.0.0.1'),
      })
      const method = mockedCharge({
        account,
        getClient: () => client,
        expectedRecipients: allowed as readonly Address[] | undefined,
      })
      const result = method.createCredential({
        challenge: createChallenge({ amount: '1', splits, supportedModes: ['pull'] }),
        context: {},
      })
      if (error) {
        await expect(result).rejects.toThrow(error)
        expect(signTransaction).not.toHaveBeenCalled()
      } else {
        expect(Credential.deserialize(await result).payload).toEqual({
          signature: '0xdeadbeef',
          type: 'transaction',
        })
        expect(signTransaction).toHaveBeenCalledOnce()
      }
    } finally {
      vi.doUnmock('viem/actions')
      vi.resetModules()
    }
  })
})

describe('amount cap', () => {
  const atomicError = 'Tempo charge amount exceeds maxAtomicAmount.'
  const displayError = 'Tempo charge amount exceeds maxAmount.'
  const decimalsError = 'Tempo charge maxAmount requires currency decimals.'
  const currenciesError = 'Tempo charge maxAmount and maxAtomicAmount require currencies.'

  // The challenge charges 1 token (1_000_000 base units at 6 decimals).
  test.each([
    { name: 'atomic below cap', options: { maxAtomicAmount: '1000001' }, error: undefined },
    { name: 'atomic equal to cap', options: { maxAtomicAmount: '1000000' }, error: undefined },
    { name: 'atomic above cap', options: { maxAtomicAmount: '999999' }, error: atomicError },
    { name: 'atomic zero cap', options: { maxAtomicAmount: '0' }, error: atomicError },
    {
      name: 'display below cap',
      options: { decimals: 6, maxAmount: '1.000001' },
      error: undefined,
    },
    { name: 'display equal to cap', options: { decimals: 6, maxAmount: '1' }, error: undefined },
    {
      name: 'display above cap',
      options: { decimals: 6, maxAmount: '0.999999' },
      error: displayError,
    },
    {
      name: 'atomic cap with passing display cap',
      options: { decimals: 6, maxAmount: '2', maxAtomicAmount: '999999' },
      error: atomicError,
    },
    { name: 'no cap', options: {}, error: undefined },
    {
      name: 'unlisted currency',
      options: { currencies: [otherCurrency] },
      error: `Tempo charge currency is not allowed: ${currency}.`,
    },
    {
      name: 'token currency with its own decimals',
      options: {
        currencies: [defineToken({ addresses: { 42431: currency }, decimals: 7 })],
        maxAmount: '0.1',
      },
      error: undefined,
    },
    {
      name: 'token currency above its decimals cap',
      options: {
        currencies: [defineToken({ addresses: { 42431: currency }, decimals: 7 })],
        maxAmount: '0.0999999',
      },
      error: displayError,
    },
    {
      name: 'token currency without the challenge currency',
      options: { currencies: [defineToken({ addresses: { 42431: otherCurrency }, decimals: 6 })] },
      error: `Tempo charge currency is not allowed: ${currency}.`,
    },
    // The challenge names no chain, so the client signs on its own chain, 42431.
    {
      name: 'token currency only on another chain than the signing chain',
      options: { currencies: [defineToken({ addresses: { 4217: currency }, decimals: 6 })] },
      error: `Tempo charge currency is not allowed: ${currency}.`,
    },
    {
      name: 'resolved token currency bound to another chain than the signing chain',
      options: { currencies: [defineToken({ addresses: { 4217: currency }, decimals: 6 })(4217)] },
      error: `Tempo charge currency is not allowed: ${currency}.`,
    },
  ])('$name', async ({ options, error }) => {
    vi.resetModules()
    const prepareTransactionRequest = vi.fn(async () => ({}))
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest,
      signTransaction,
      sendCallsSync: vi.fn(),
      signTypedData: vi.fn(),
    }))
    try {
      const { charge: mockedCharge } = await import('./Charge.js')
      const client = createClient({
        account,
        chain: { ...tempoLocalnet, id: 42431 },
        transport: http('http://127.0.0.1'),
      })
      const resolveAccount = vi.fn(() => account)
      const method = mockedCharge({
        account,
        getClient: () => client,
        resolveAccount,
        currencies: [currency],
        ...(options as charge.Parameters),
      })
      const result = method.createCredential({
        challenge: createChallenge({
          amount: '1',
          splits: [{ recipient: currency, amount: '0.4' }],
          supportedModes: ['pull'],
        }),
        context: {},
      })
      if (error) {
        await expect(result).rejects.toThrow(error)
        expect(resolveAccount).not.toHaveBeenCalled()
        expect(prepareTransactionRequest).not.toHaveBeenCalled()
        expect(signTransaction).not.toHaveBeenCalled()
      } else {
        expect(Credential.deserialize(await result).payload).toEqual({
          signature: '0xdeadbeef',
          type: 'transaction',
        })
        expect(signTransaction).toHaveBeenCalledOnce()
      }
    } finally {
      vi.doUnmock('viem/actions')
      vi.resetModules()
    }
  })

  test.each([
    {
      name: 'atomic cap without currencies',
      options: { currencies: undefined, maxAtomicAmount: '1' },
      error: currenciesError,
    },
    {
      name: 'display cap without currencies',
      options: { currencies: undefined, decimals: 6, maxAmount: '1' },
      error: currenciesError,
    },
    { name: 'display cap without decimals', options: { maxAmount: '2' }, error: decimalsError },
    {
      name: 'display cap finer than decimals',
      options: { decimals: 6, maxAmount: '1.0000005' },
      error: 'Tempo charge maxAmount 1.0000005 has more fractional digits than 6 decimals allow.',
    },
    {
      name: 'display cap with trailing zeros',
      options: { decimals: 6, maxAmount: '1.0000000' },
      error: undefined,
    },
  ])('$name at config time', ({ options, error }) => {
    const create = () => charge({ account, currencies: [currency], ...options })
    if (error) expect(create).toThrow(error)
    else expect(create).not.toThrow()
  })

  test('display cap finer than decimals keeps the parse error as its cause', () => {
    try {
      charge({ account, currencies: [currency], decimals: 6, maxAmount: '1.0000005' })
      expect.unreachable()
    } catch (error) {
      expect((error as { cause?: unknown }).cause).toBeInstanceOf(RangeError)
    }
  })

  test('accepts zero-amount proofs under a zero cap', async () => {
    const signer = { ...account }
    const signTypedData = vi.spyOn(signer, 'signTypedData')
    const client = createClient({
      account: signer,
      chain: { ...tempoLocalnet, id: 42431 },
      transport: http('http://127.0.0.1'),
    })
    const method = charge({
      account: signer,
      currencies: [currency],
      getClient: () => client,
      maxAtomicAmount: '0',
    })
    const credential = await method.createCredential({ challenge: createChallenge(), context: {} })
    expect(Credential.deserialize(credential).payload).toMatchObject({ type: 'proof' })
    expect(signTypedData).toHaveBeenCalledOnce()
  })
})

describe('challenge selection policy', () => {
  test.each([
    {
      name: 'atomic cap skips an over-cap offer',
      options: { currencies: [currency], maxAtomicAmount: '1000000' },
      offers: [{ amount: '2' }, { amount: '0.5' }],
      selected: 1,
    },
    {
      name: 'atomic cap rejects all over-cap offers',
      options: { currencies: [currency], maxAtomicAmount: '1000000' },
      offers: [{ amount: '2' }, { amount: '3' }],
      selected: undefined,
    },
    {
      name: 'display cap skips an over-cap offer',
      options: { currencies: [currency], decimals: 6, maxAmount: '1' },
      offers: [{ amount: '2' }, { amount: '0.5' }],
      selected: 1,
    },
    {
      name: 'display cap rejects all over-cap offers',
      options: { currencies: [currency], decimals: 6, maxAmount: '1' },
      offers: [{ amount: '2' }, { amount: '3' }],
      selected: undefined,
    },
    {
      name: 'currency allowlist skips a wrong-currency offer',
      options: { currencies: [currency], maxAtomicAmount: '1000000' },
      offers: [
        { amount: '0.5', currency: otherCurrency },
        { amount: '0.5', currency },
      ],
      selected: 1,
    },
    {
      name: 'currency allowlist rejects all wrong-currency offers',
      options: { currencies: [currency], maxAtomicAmount: '1000000' },
      offers: [
        { amount: '0.5', currency: otherCurrency },
        { amount: '0.5', currency: otherCurrency },
      ],
      selected: undefined,
    },
    {
      name: 'recipient allowlist skips a disallowed primary recipient',
      options: { expectedRecipients: [recipient] },
      offers: [{ recipient: currency }, { recipient }],
      selected: 1,
    },
    {
      name: 'recipient allowlist skips a disallowed split recipient',
      options: { expectedRecipients: [recipient] },
      offers: [{ amount: '1', splits: [{ recipient: currency, amount: '0.1' }] }, { amount: '1' }],
      selected: 1,
    },
    {
      name: 'recipient allowlist rejects all disallowed offers',
      options: { expectedRecipients: [recipient] },
      offers: [{ recipient: currency }, { recipient: currency }],
      selected: undefined,
    },
    {
      name: 'chain pin skips a mismatched chain',
      options: { expectedChainId: 42431 },
      offers: [{ chainId: 4217 }, { chainId: 42431 }],
      selected: 1,
    },
    {
      name: 'chain allowlist rejects all disallowed chains',
      options: { allowedChainIds: [4217] },
      offers: [{ chainId: 42431 }, { chainId: 1 }],
      selected: undefined,
    },
  ])('$name', async ({ options, offers, selected }) => {
    const mppx = Mppx.create({
      methods: [charge({ account, ...(options as charge.Parameters) })],
      polyfill: false,
    })
    const challenges = offers.map((offer, index) => ({
      ...createChallenge(offer),
      id: `offer-${index}`,
    }))
    const prepared = mppx.preparePayment(
      new Response(null, {
        headers: { 'WWW-Authenticate': challenges.map(Challenge.serialize).join(', ') },
        status: 402,
      }),
    )
    if (selected === undefined)
      await expect(prepared).rejects.toThrow('No method found for challenges')
    else expect((await prepared).challenge.id).toBe(`offer-${selected}`)
  })

  test('names each rejected offer and why when none is payable', async () => {
    const mppx = Mppx.create({
      methods: [charge({ account, currencies: [currency], decimals: 6, maxAmount: '1' })],
      polyfill: false,
    })
    const challenges = [
      { ...createChallenge({ amount: '0.5', currency: defaults.tokens.ousd }), id: 'offer-0' },
      { ...createChallenge({ amount: '2' }), id: 'offer-1' },
    ]
    await expect(
      mppx.preparePayment(
        new Response(null, {
          headers: { 'WWW-Authenticate': challenges.map(Challenge.serialize).join(', ') },
          status: 402,
        }),
      ),
    ).rejects.toThrow(
      `No method found for challenges: tempo.charge, tempo.charge. Available: tempo.charge. Rejected: tempo.charge: currency ${defaults.tokens.ousd} (OUSD) is not one of the client's currencies: ${currency}; tempo.charge: Tempo charge amount exceeds maxAmount`,
    )
  })

  test('names a rejected currency with a token from viem/tokens', () => {
    const method = charge({
      account,
      currencies: [defineToken({ addresses: { 4217: currency }, decimals: 6, symbol: 'TEST' })],
    })
    expect(
      method.rejectionReason!({ challenge: createChallenge({ currency: otherCurrency }) }),
    ).toBe(`currency ${otherCurrency} is not one of the client's currencies: TEST`)
  })

  describe('an offer with an oversized amount', () => {
    const amount = '9'.repeat(100_000)

    test.each([
      {
        name: 'is skipped for its currency without parsing the amount',
        options: { currencies: [otherCurrency], maxAtomicAmount: '1' },
        accepted: false,
        parsed: false,
      },
      {
        name: 'is skipped for its recipient without parsing the amount',
        options: { currencies: [currency], expectedRecipients: [currency], maxAtomicAmount: '1' },
        accepted: false,
        parsed: false,
      },
      {
        name: 'is accepted without a cap and without parsing the amount',
        options: { currencies: [currency] },
        accepted: true,
        parsed: false,
      },
      {
        name: 'is skipped when it exceeds a cap',
        options: { currencies: [currency], maxAtomicAmount: '1' },
        accepted: false,
        parsed: true,
      },
    ])('$name', ({ accepted, options, parsed }) => {
      const method = charge({ account, ...(options as charge.Parameters) })
      const challenge = createChallenge()
      const offer = { ...challenge, request: { ...challenge.request, amount } }
      const bigInt = vi.spyOn(globalThis, 'BigInt')
      try {
        expect(method.canHandleChallenge!({ challenge: offer } as never)).toBe(accepted)
        expect(bigInt.mock.calls.some(([value]) => value === amount)).toBe(parsed)
      } finally {
        bigInt.mockRestore()
      }
    })
  })
})

describe('zero-amount recipient policy', () => {
  test.each([{ allowed: [] }, { allowed: [currency] }, { allowed: [recipient] }])(
    'enforces allowlist %j before proof signing',
    async ({ allowed }) => {
      const signer = { ...account }
      const signTypedData = vi.spyOn(signer, 'signTypedData')
      const client = createClient({
        account: signer,
        chain: { ...tempoLocalnet, id: 42431 },
        transport: http('http://127.0.0.1'),
      })
      const method = charge({
        account: signer,
        getClient: () => client,
        expectedRecipients: allowed as Address[],
      })
      const pending = method.createCredential({ challenge: createChallenge(), context: {} })
      if (allowed.includes(recipient)) {
        expect(Credential.deserialize(await pending).payload).toMatchObject({ type: 'proof' })
        expect(signTypedData).toHaveBeenCalledOnce()
      } else {
        await expect(pending).rejects.toThrow('Unexpected primary recipient')
        expect(signTypedData).not.toHaveBeenCalled()
      }
    },
  )
})

describe('pre-signing simulation', () => {
  function createRevertingClient(data: `0x${string}`) {
    return createClient({
      account,
      chain: { ...tempoLocalnet, id: 42431 },
      transport: custom(
        {
          async request(args) {
            if (args.method === 'eth_chainId') return '0xa5bf'
            if (args.method === 'eth_getTransactionCount') return '0x0'
            if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
            if (args.method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
            if (args.method === 'eth_estimateGas')
              throw Object.assign(new Error('execution reverted'), { code: 3, data })
            throw new Error(`unexpected rpc request: ${args.method}`)
          },
        },
        { retryCount: 0 },
      ),
    })
  }

  async function createCredential(data: `0x${string}`) {
    const client = createRevertingClient(data)
    return charge({ account, getClient: () => client }).createCredential({
      challenge: createChallenge({
        amount: '1',
        chainId: 42431,
        feePayer: true,
        supportedModes: ['pull'],
      }),
      context: {},
    })
  }

  test('throws SpendingLimitExceededError instead of signing a sponsored charge', async () => {
    await expect(
      createCredential(
        encodeErrorResult({ abi: Abis.accountKeychain, errorName: 'SpendingLimitExceeded' }),
      ),
    ).rejects.toBeInstanceOf(Errors.SpendingLimitExceededError)
  })

  test('throws InsufficientBalanceError instead of signing a sponsored charge', async () => {
    await expect(
      createCredential(
        encodeErrorResult({
          abi: Abis.tip20,
          args: [0n, 1n, currency],
          errorName: 'InsufficientBalance',
        }),
      ),
    ).rejects.toBeInstanceOf(Errors.InsufficientBalanceError)
  })
})

describe('machine-token route refused by an access key', () => {
  const chainId = 42431
  const machineTokenCalls = [
    { data: '0x1234', to: '0x4444444444444444444444444444444444444444' },
    { data: '0x5678', to: '0x5555555555555555555555555555555555555555' },
  ]
  const directCalls = [
    expect.objectContaining({ address: currency, functionName: 'transferWithMemo' }),
  ]

  /** Pays a charge whose MACH route passes the account's simulation but fails with `refusal`. */
  async function pay(options: { mode: 'pull' | 'push'; refusal: Error }) {
    vi.resetModules()
    mockMachFeeSelection()
    const accessKey = Account.fromSecp256k1(Secp256k1.randomPrivateKey(), { access: account })
    const send = vi.fn(async (_client: unknown, parameters: { calls: readonly unknown[] }) => {
      if (parameters.calls === machineTokenCalls) throw options.refusal
      return { transactionHash: `0x${'ab'.repeat(32)}` }
    })
    const signTransaction = vi.fn(async () => '0xdeadbeef')
    vi.doMock('viem/actions', () => ({
      prepareTransactionRequest: send,
      sendCallsSync: vi.fn(),
      sendTransactionSync: send,
      signTransaction,
      signTypedData: vi.fn(),
    }))
    vi.doMock('../internal/machine-token-charge.js', () => ({
      findRoute: vi.fn(async () => ({ calls: machineTokenCalls })),
      getRoute: vi.fn(() => ({ calls: machineTokenCalls })),
      isMachineToken: vi.fn(() => false),
    }))
    try {
      const { charge: chargeWithMockedRoute } = await import('./Charge.js')
      const client = createClient({
        account: accessKey,
        chain: { ...tempoLocalnet, id: chainId },
        transport: http('http://127.0.0.1'),
      })
      const result = await chargeWithMockedRoute({
        account: accessKey,
        getClient: () => client,
        mode: options.mode,
      })
        .createCredential({
          challenge: createChallenge({
            amount: '1',
            chainId,
            feePayer: options.mode === 'pull',
            machineTokenEnabled: true,
          }),
          context: {},
        })
        .then(
          (credential) => ({ credential: Credential.deserialize(credential) }),
          (error: unknown) => ({ error }),
        )
      return { ...result, send, signTransaction }
    } finally {
      vi.doUnmock('viem/actions')
      vi.doUnmock('viem/tempo')
      vi.doUnmock('../internal/machine-token-charge.js')
      vi.resetModules()
    }
  }

  function reverted(errorName: 'CallNotAllowed' | 'SpendingLimitExceeded') {
    const data = encodeErrorResult({ abi: Abis.accountKeychain, errorName })
    return Object.assign(new Error('execution reverted'), { cause: { data } })
  }

  test.each([
    { errorName: 'CallNotAllowed', mode: 'pull' },
    { errorName: 'SpendingLimitExceeded', mode: 'pull' },
    { errorName: 'CallNotAllowed', mode: 'push' },
  ] as const)('pays directly after $errorName in $mode mode', async ({ errorName, mode }) => {
    const result = await pay({ mode, refusal: reverted(errorName) })

    expect(result).not.toHaveProperty('error')
    expect(result.send).toHaveBeenCalledTimes(2)
    expect(result.send.mock.calls[0]![1].calls).toBe(machineTokenCalls)
    expect(result.send.mock.calls[1]![1].calls).toEqual(directCalls)
    // The MACH route's fee token may be outside the access key's limits.
    expect(result.send.mock.calls[1]![1]).not.toHaveProperty('feeToken')
    expect(result.signTransaction).toHaveBeenCalledTimes(mode === 'pull' ? 1 : 0)
  })

  test('keeps any other failure of the route', async () => {
    const refusal = new Error('request timed out')
    const result = await pay({ mode: 'push', refusal })

    expect(result).toHaveProperty('error', refusal)
    expect(result.send).toHaveBeenCalledOnce()
  })
})

describe('TIP-20 currency', () => {
  const nonTip20Currency = '0x1111111111111111111111111111111111111111'

  /** A charge method whose client fails, and counts, every RPC request. */
  function setup(options: Partial<charge.Parameters> = {}) {
    const rpc = vi.fn(async () => {
      throw new Error('unexpected RPC request')
    })
    const client = createClient({
      account,
      chain: { ...tempoLocalnet, id: 42431 },
      transport: custom({ request: rpc }),
    })
    return { method: charge({ account, getClient: () => client, ...options }), rpc }
  }

  test.each([
    { name: 'pull', mode: 'pull', feePayer: false },
    { name: 'push', mode: 'push', feePayer: false },
    { name: 'sponsored pull', mode: 'pull', feePayer: true },
  ] as const)(
    'refuses a paid $name charge whose currency is not a TIP-20 token address',
    async ({ feePayer, mode }) => {
      const { method, rpc } = setup({ mode })
      const challenge = createChallenge({
        amount: '0.5',
        chainId: 42431,
        currency: nonTip20Currency,
        feePayer,
      })
      expect(method.canHandleChallenge!({ challenge } as never)).toBe(false)
      await expect(method.createCredential({ challenge, context: {} })).rejects.toThrow(
        `Tempo charge currency is not a TIP-20 token address: ${nonTip20Currency}.`,
      )
      expect(rpc).not.toHaveBeenCalled()

      const tip20 = createChallenge({ amount: '0.5', chainId: 42431, feePayer })
      expect(method.canHandleChallenge!({ challenge: tip20 } as never)).toBe(true)
    },
  )

  test('reads neither an amount nor a currency that is not a string', () => {
    const { method } = setup()
    const amount = { toString: vi.fn(() => '1') }
    const currency = { toString: vi.fn(() => defaults.tokens.pathUsd) }
    const challenge = createChallenge({ amount: '0.5' })
    const offer = { ...challenge, request: { ...challenge.request, amount, currency } }
    expect(method.canHandleChallenge!({ challenge: offer } as never)).toBe(false)
    expect(method.rejectionReason!({ challenge: offer } as never)).toBe(
      'Tempo charge currency is not a TIP-20 token address.',
    )
    expect(amount.toString).not.toHaveBeenCalled()
    expect(currency.toString).not.toHaveBeenCalled()
  })

  test('names only the start of a long currency', () => {
    const { method } = setup()
    const challenge = createChallenge({ amount: '0.5' })
    const offer = {
      ...challenge,
      request: { ...challenge.request, currency: `0x${'1'.repeat(1_000_000)}` },
    }
    expect(method.rejectionReason!({ challenge: offer } as never)).toBe(
      `Tempo charge currency is not a TIP-20 token address: 0x${'1'.repeat(61)}....`,
    )
  })

  test('accepts a TIP-20 currency in any case', () => {
    const { method } = setup()
    const challenge = createChallenge({
      amount: '0.5',
      currency: currency.toUpperCase().replace('0X', '0x'),
    })
    expect(method.canHandleChallenge!({ challenge } as never)).toBe(true)
  })

  test('signs a zero-amount proof whatever its currency', async () => {
    const { method, rpc } = setup()
    const challenge = createChallenge({ chainId: 42431, currency: nonTip20Currency })
    expect(method.canHandleChallenge!({ challenge } as never)).toBe(true)
    const credential = await method.createCredential({ challenge, context: {} })
    expect(Credential.deserialize(credential).payload).toMatchObject({ type: 'proof' })
    expect(rpc).not.toHaveBeenCalled()
  })

  test('selects a later offer in a TIP-20 currency', async () => {
    const mppx = Mppx.create({ methods: [setup().method], polyfill: false })
    const challenges = [
      { ...createChallenge({ amount: '0.5', currency: nonTip20Currency }), id: 'offer-0' },
      { ...createChallenge({ amount: '0.5' }), id: 'offer-1' },
    ]
    const prepared = await mppx.preparePayment(
      new Response(null, {
        headers: { 'WWW-Authenticate': challenges.map(Challenge.serialize).join(', ') },
        status: 402,
      }),
    )
    expect(prepared.challenge.id).toBe('offer-1')
  })

  test('refuses the offer before spending options authorize it', async () => {
    const { method, rpc } = setup()
    const authorize = vi.fn(async () => undefined)
    const upstream = vi.fn(
      async () =>
        new Response(null, {
          headers: {
            'WWW-Authenticate': Challenge.serialize(
              createChallenge({ amount: '0.5', chainId: 42431, currency: nonTip20Currency }),
            ),
          },
          status: 402,
        }),
    )
    const Fetch = await import('../../client/internal/Fetch.js')
    const fetch = Fetch.from({ authorize, fetch: upstream as never, methods: [method] })
    await expect(fetch('https://api.example.com/resource')).rejects.toThrow(
      'No method found for challenges',
    )
    expect(authorize).not.toHaveBeenCalled()
    expect(upstream).toHaveBeenCalledOnce()
    expect(rpc).not.toHaveBeenCalled()
  })
})
