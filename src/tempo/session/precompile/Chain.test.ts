import {
  createClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  erc20Abi,
  maxUint256,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { prepareTransactionRequest } from 'viem/actions'
import { Abis, Addresses, Transaction } from 'viem/tempo'
import { tempo } from 'viem/tempo/chains'
import { describe, expect, test, vi } from 'vp/test'

import { VerificationFailedError } from '../../../Errors.js'
import * as FeeToken from '../../internal/fee-token.js'
import * as ServerChannelOps from '../server/ChannelOps.js'
import * as Chain from './Chain.js'
import * as Channel from './Channel.js'
import { escrowAbi } from './escrow.abi.js'
import { tip20ChannelEscrow } from './Protocol.js'
import * as Types from './Protocol.js'

const descriptor = {
  payer: '0x1111111111111111111111111111111111111111',
  payee: '0x2222222222222222222222222222222222222222',
  operator: '0x3333333333333333333333333333333333333333',
  token: '0x4444444444444444444444444444444444444444',
  salt: '0x0000000000000000000000000000000000000000000000000000000000000001',
  authorizedSigner: '0x5555555555555555555555555555555555555555',
  expiringNonceHash: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
} as const

const deposit = Types.uint96(1_000_000n)
const chainId = 42431
const txHash = `0x${'ab'.repeat(32)}` as const
const sourceToken = '0x6666666666666666666666666666666666666666' as const
const feePayer = privateKeyToAccount(
  '0x59c6995e998f97a5a0044966f0945389d1fc6e60e7346d6c36c49d32f75b9a1b',
)
// The mock client has no Tempo serializer, so the fee payer signs with it directly.
const mockFeePayer = {
  ...feePayer,
  signTransaction: (transaction: Parameters<typeof feePayer.signTransaction>[0]) =>
    feePayer.signTransaction(transaction, { serializer: Transaction.serialize } as never),
}

function createMockClient(
  parameters: {
    channel?: { descriptor: Channel.ChannelDescriptor; state: Chain.ChannelState } | undefined
    receipt?: Record<string, unknown> | null | undefined
    rpcMethods?: string[] | undefined
    onRequest?: ((method: string, params: unknown) => void) | undefined
  } = {},
) {
  return createClient({
    account: feePayer,
    chain: { id: chainId } as never,
    transport: custom({
      async request(args) {
        parameters.rpcMethods?.push(args.method)
        parameters.onRequest?.(args.method, args.params)
        if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
        if (args.method === 'eth_sendTransaction') return txHash
        if (args.method === 'eth_sendRawTransaction') return txHash
        if (args.method === 'eth_sendRawTransactionSync') return parameters.receipt ?? receipt([])
        if (args.method === 'eth_getTransactionReceipt') return parameters.receipt ?? null
        if (args.method === 'eth_call') {
          const data = (args.params as [{ data?: `0x${string}` }])[0].data
          const channel = parameters.channel
          if (!channel || !data) return '0x'
          const selector = data.slice(0, 10)
          const getChannelSelector = encodeFunctionData({
            abi: escrowAbi,
            functionName: 'getChannel',
            args: [channel.descriptor],
          }).slice(0, 10)
          if (selector === getChannelSelector)
            return encodeFunctionResult({
              abi: escrowAbi,
              functionName: 'getChannel',
              result: { descriptor: channel.descriptor, state: channel.state },
            })
          return encodeFunctionResult({
            abi: escrowAbi,
            functionName: 'getChannelState',
            result: channel.state,
          })
        }
        throw new Error(`unexpected rpc request: ${args.method}`)
      },
    }),
  })
}

function receipt(logs: readonly Record<string, unknown>[], transactionHash: Hex = txHash) {
  return {
    blockHash: `0x${'01'.repeat(32)}`,
    blockNumber: '0x1',
    contractAddress: null,
    cumulativeGasUsed: '0x1',
    effectiveGasPrice: '0x1',
    from: descriptor.payer,
    gasUsed: '0x1',
    logs,
    logsBloom: `0x${'00'.repeat(256)}`,
    status: '0x1',
    to: tip20ChannelEscrow,
    transactionHash,
    transactionIndex: '0x0',
    type: '0x76',
  }
}

function openedLog(parameters: {
  channelId: `0x${string}`
  expiringNonceHash: `0x${string}`
  deposit?: bigint | undefined
}) {
  return {
    address: tip20ChannelEscrow,
    data: encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'address' },
        { type: 'address' },
        { type: 'bytes32' },
        { type: 'bytes32' },
        { type: 'uint96' },
      ],
      [
        descriptor.operator,
        descriptor.token,
        descriptor.authorizedSigner,
        descriptor.salt,
        parameters.expiringNonceHash,
        parameters.deposit ?? deposit,
      ],
    ),
    topics: encodeEventTopics({
      abi: escrowAbi,
      eventName: 'ChannelOpened',
      args: { channelId: parameters.channelId, payer: descriptor.payer, payee: descriptor.payee },
    }),
  }
}

function openingCommitmentLog(parameters: {
  channelId: `0x${string}`
  commitment?: `0x${string}` | undefined
  signer?: Address | undefined
}) {
  return {
    address: tip20ChannelEscrow,
    data: encodeAbiParameters([{ type: 'bytes32' }], [parameters.commitment ?? descriptor.salt]),
    topics: encodeEventTopics({
      abi: escrowAbi,
      eventName: 'OpeningCommitmentRecorded',
      args: {
        channelId: parameters.channelId,
        signer: parameters.signer ?? descriptor.authorizedSigner,
      },
    }),
  }
}

function topUpLog(parameters: { channelId: `0x${string}`; newDeposit: bigint }) {
  return {
    address: tip20ChannelEscrow,
    data: encodeAbiParameters(
      [{ type: 'uint96' }, { type: 'uint96' }],
      [deposit, parameters.newDeposit],
    ),
    topics: encodeEventTopics({
      abi: escrowAbi,
      eventName: 'TopUp',
      args: { channelId: parameters.channelId, payer: descriptor.payer, payee: descriptor.payee },
    }),
  }
}

async function createSerializedTransaction(parameters: {
  calls: {
    to?: `0x${string}` | undefined
    data?: `0x${string}` | undefined
    value?: bigint | undefined
  }[]
  gas?: bigint | undefined
  signed?: boolean | undefined
  validBefore?: number | undefined
}) {
  return (await Transaction.serialize({
    chainId,
    calls: parameters.calls,
    feeToken: descriptor.token,
    nonce: 0,
    ...(parameters.gas !== undefined ? { gas: parameters.gas } : {}),
    ...(parameters.signed
      ? {
          maxFeePerGas: 1n,
          maxPriorityFeePerGas: 1n,
          nonceKey: maxUint256,
          validBefore: parameters.validBefore ?? Math.floor(Date.now() / 1_000) + 600,
        }
      : {}),
    ...(parameters.signed
      ? {
          signature: {
            r: `0x${'01'.repeat(32)}` as `0x${string}`,
            s: `0x${'02'.repeat(32)}` as `0x${string}`,
            yParity: 0,
          },
        }
      : {}),
  } as never)) as `0x${string}`
}

function autoSwapCalls(amountOut: bigint = deposit) {
  const maxAmountIn = amountOut + 1_000n
  return [
    {
      to: sourceToken,
      data: encodeFunctionData({
        abi: Abis.tip20,
        functionName: 'approve',
        args: [Addresses.stablecoinDex, maxAmountIn],
      }),
    },
    {
      to: Addresses.stablecoinDex,
      data: encodeFunctionData({
        abi: Abis.stablecoinDex,
        functionName: 'swapExactAmountOut',
        args: [sourceToken, descriptor.token, amountOut, maxAmountIn],
      }),
    },
  ] as const
}

async function createOpenTransaction(
  parameters: {
    authorizedSigner?: `0x${string}` | undefined
    gas?: bigint | undefined
    operator?: `0x${string}` | undefined
    payee?: `0x${string}` | undefined
    signed?: boolean | undefined
    token?: `0x${string}` | undefined
    validBefore?: number | undefined
    to?: `0x${string}` | undefined
    prefixCalls?:
      | readonly {
          to?: `0x${string}` | undefined
          data?: `0x${string}` | undefined
          value?: bigint | undefined
        }[]
      | undefined
  } = {},
) {
  const data = encodeFunctionData({
    abi: escrowAbi,
    functionName: 'open',
    args: [
      parameters.payee ?? descriptor.payee,
      parameters.operator ?? descriptor.operator,
      parameters.token ?? descriptor.token,
      deposit,
      descriptor.salt,
      parameters.authorizedSigner ?? descriptor.authorizedSigner,
    ],
  })
  return createSerializedTransaction({
    calls: [...(parameters.prefixCalls ?? []), { to: parameters.to ?? tip20ChannelEscrow, data }],
    gas: parameters.gas,
    signed: parameters.signed,
    validBefore: parameters.validBefore,
  })
}

async function createTopUpTransaction(
  parameters: {
    additionalDeposit?: bigint | undefined
    descriptor_?: Channel.ChannelDescriptor | undefined
    gas?: bigint | undefined
    signed?: boolean | undefined
    to?: `0x${string}` | undefined
    prefixCalls?:
      | readonly {
          to?: `0x${string}` | undefined
          data?: `0x${string}` | undefined
          value?: bigint | undefined
        }[]
      | undefined
  } = {},
) {
  const data = encodeFunctionData({
    abi: escrowAbi,
    functionName: 'topUp',
    args: [
      parameters.descriptor_ ?? descriptor,
      Types.uint96(parameters.additionalDeposit ?? deposit),
    ],
  })
  return createSerializedTransaction({
    calls: [...(parameters.prefixCalls ?? []), { to: parameters.to ?? tip20ChannelEscrow, data }],
    gas: parameters.gas,
    signed: parameters.signed,
  })
}

function expectedExpiringNonceHash(serializedTransaction: `0x${string}`) {
  const transaction = Transaction.deserialize(
    serializedTransaction as Transaction.TransactionSerializedTempo,
  )
  return Channel.computeExpiringNonceHash(
    Channel.transactionForExpiringNonceHash({ transaction }),
    { sender: descriptor.payer },
  )
}

describe('precompile receipt wait', () => {
  test('does not run replacement detection while waiting for Tempo receipts', async () => {
    const requestedHash = `0x${'12'.repeat(32)}` as Hex
    const rpcMethods: string[] = []
    let receiptReads = 0
    let blockNumber = 0n
    const client = createClient({
      chain: { id: chainId } as never,
      pollingInterval: 1,
      transport: custom({
        async request(args) {
          rpcMethods.push(args.method)
          if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
          if (args.method === 'eth_blockNumber') {
            blockNumber += 1n
            return `0x${blockNumber.toString(16)}`
          }
          if (args.method === 'eth_getTransactionReceipt') {
            receiptReads += 1
            if (receiptReads === 1) return null
            return receipt([], requestedHash)
          }
          throw new Error(`unexpected rpc request: ${args.method}`)
        },
      }),
    })

    const result = await Chain.waitForSuccessfulReceipt(client, requestedHash)

    expect(result.transactionHash).toBe(requestedHash)
    expect(rpcMethods).not.toContain('eth_getTransactionByHash')
    expect(rpcMethods).not.toContain('eth_getBlockByNumber')
  })
})

describe('precompile server transactions', () => {
  test.each(['settle', 'topUp', 'requestClose', 'withdraw', 'close'] as const)(
    'uses expiring nonces for %s without concurrent requests',
    async (operation) => {
      const rpcMethods: string[] = []
      const transactions: Hex[] = []
      const client = createClient({
        account: feePayer,
        chain: tempo,
        transport: custom({
          async request({ method, params }) {
            rpcMethods.push(method)
            if (method === 'eth_getTransactionCount') return '0x7'
            if (method === 'eth_sendRawTransaction') {
              transactions.push((params as [Hex])[0])
              return txHash
            }
            throw new Error(`unexpected rpc request: ${method}`)
          },
        }),
      }).extend((client) => ({
        prepareTransactionRequest: ((parameters: Record<string, unknown>) =>
          prepareTransactionRequest(client, {
            ...parameters,
            chainId: tempo.id,
            gas: 100_000n,
            maxFeePerGas: 1n,
            maxPriorityFeePerGas: 1n,
          } as never)) as never,
      }))
      const options = { feeToken: descriptor.token }
      const signature = `0x${'11'.repeat(65)}` as const
      if (operation === 'settle')
        await Chain.settleOnChain(client, descriptor, 1n, signature, tip20ChannelEscrow, options)
      if (operation === 'topUp')
        await Chain.topUpOnChain(client, descriptor, 1n, tip20ChannelEscrow, options)
      if (operation === 'requestClose')
        await Chain.requestCloseOnChain(client, descriptor, tip20ChannelEscrow, options)
      if (operation === 'withdraw')
        await Chain.withdrawOnChain(client, descriptor, tip20ChannelEscrow, options)
      if (operation === 'close')
        await Chain.closeOnChain(client, descriptor, 1n, 1n, signature, tip20ChannelEscrow, options)

      expect(transactions).toHaveLength(1)
      const transaction = Transaction.deserialize(
        transactions[0] as Transaction.TransactionSerializedTempo,
      )
      // Expiring nonces carry a random 48-bit discriminator in `nonce`.
      expect(transaction.nonce).toBeGreaterThanOrEqual(0)
      expect(transaction.nonce).toBeLessThan(2 ** 48)
      expect(transaction.nonceKey).toBe(maxUint256)
      expect(transaction.validBefore).toBeDefined()
      expect(rpcMethods).toEqual(['eth_sendRawTransaction'])
    },
  )

  test('marks server transactions for hosted sponsorship and preserves their fee token', async () => {
    const rpcMethods: string[] = []
    const preparedRequests: Record<string, unknown>[] = []
    const signedRequests: Record<string, unknown>[] = []
    const sender = {
      ...feePayer,
      async signTransaction(transaction: Record<string, unknown>) {
        signedRequests.push(transaction)
        return `0x76${'00'.repeat(32)}` as `0x${string}`
      },
    }
    const prepare = async (parameters: Record<string, unknown>) => {
      preparedRequests.push(parameters)
      return parameters
    }
    const client = createMockClient({ rpcMethods }).extend(() => ({
      prepareTransactionRequest: prepare as never,
    }))

    await Chain.closeOnChain(
      client,
      descriptor,
      1n,
      1n,
      `0x${'11'.repeat(65)}`,
      tip20ChannelEscrow,
      {
        account: sender,
        feePayer: true,
        feeToken: sourceToken,
      },
    )
    await Chain.settleOnChain(client, descriptor, 1n, `0x${'11'.repeat(65)}`, tip20ChannelEscrow, {
      account: sender,
      feePayer: true,
      feeToken: sourceToken,
    })
    expect(preparedRequests.map(({ feePayer }) => feePayer)).toEqual([true, true])
    expect(preparedRequests.map(({ feeToken }) => feeToken)).toEqual([sourceToken, sourceToken])
    expect(preparedRequests.map(({ nonceKey }) => nonceKey)).toEqual(['expiring', 'expiring'])
    expect(signedRequests.map(({ feePayer }) => feePayer)).toEqual([true, true])
    expect(signedRequests.map(({ feeToken }) => feeToken)).toEqual([sourceToken, sourceToken])
    expect(signedRequests.map(({ nonceKey }) => nonceKey)).toEqual(['expiring', 'expiring'])
    expect(rpcMethods.filter((method) => method === 'eth_sendRawTransaction')).toHaveLength(2)
    expect(rpcMethods).not.toContain('eth_sendTransaction')
    expect(rpcMethods).not.toContain('eth_call')
  })

  test('does not add a fee-payer signature when the sender and fee payer are the same account', async () => {
    const rpcMethods: string[] = []
    const client = createMockClient({ rpcMethods })
    const sender = { address: feePayer.address, type: 'json-rpc' } as const

    await Chain.closeOnChain(
      client,
      descriptor,
      1n,
      1n,
      `0x${'11'.repeat(65)}`,
      tip20ChannelEscrow,
      {
        account: sender,
        candidateFeeTokens: [descriptor.token],
        feePayer,
      },
    )

    expect(rpcMethods).toContain('eth_sendTransaction')
    expect(rpcMethods).not.toContain('eth_sendRawTransactionSync')
  })

  test('pays the fee in a funded candidate rather than one holding only dust', async () => {
    const dust = '0x20c0000000000000000000000000000000000002' as const
    const funded = '0x20c0000000000000000000000000000000000000' as const
    const sent: { feeToken?: string }[] = []
    const client = createClient({
      account: feePayer,
      chain: tempo,
      transport: custom({
        async request(args) {
          if (args.method === 'eth_chainId') return `0x${tempo.id.toString(16)}`
          if (args.method === 'eth_sendTransaction') {
            sent.push((args.params as [{ feeToken?: string }])[0])
            return txHash
          }
          if (args.method === 'eth_call') {
            const { data, to } = (args.params as [{ data: string; to: string }])[0]
            const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`
            // `decimals()`: every token has 6.
            if (data.startsWith('0x313ce567')) return word(6n)
            // Token balances by contract; the fee manager reports no fee-token preference.
            const balance =
              to.toLowerCase() === dust ? 1n : to.toLowerCase() === funded ? 1_000_000n : 0n
            return word(balance)
          }
          throw new Error(`unexpected rpc request: ${args.method}`)
        },
      }),
    })
    const sender = { address: feePayer.address, type: 'json-rpc' } as const

    await Chain.closeOnChain(
      client,
      descriptor,
      1n,
      1n,
      `0x${'11'.repeat(65)}`,
      tip20ChannelEscrow,
      {
        account: sender,
        candidateFeeTokens: [dust, funded],
        feePayer,
      },
    )

    expect(FeeToken.defaultFeeBudget).toBeGreaterThan(1n)
    expect(sent.map(({ feeToken }) => feeToken?.toLowerCase())).toEqual([funded])
  })

  test('pays the fee in a funded candidate when the account pays it', async () => {
    const dust = '0x20c0000000000000000000000000000000000002' as const
    const funded = '0x20c0000000000000000000000000000000000000' as const
    const sent: { feeToken?: string }[] = []
    const client = createClient({
      chain: tempo,
      transport: custom({
        async request(args) {
          if (args.method === 'eth_chainId') return `0x${tempo.id.toString(16)}`
          if (args.method === 'eth_sendTransaction') {
            sent.push((args.params as [{ feeToken?: string }])[0])
            return txHash
          }
          if (args.method === 'eth_call') {
            const { data, to } = (args.params as [{ data: string; to: string }])[0]
            const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`
            if (data.startsWith('0x313ce567')) return word(6n)
            const balance =
              to.toLowerCase() === dust ? 1n : to.toLowerCase() === funded ? 1_000_000n : 0n
            return word(balance)
          }
          throw new Error(`unexpected rpc request: ${args.method}`)
        },
      }),
    })
    const sender = { address: feePayer.address, type: 'json-rpc' } as const

    await Chain.closeOnChain(
      client,
      descriptor,
      1n,
      1n,
      `0x${'11'.repeat(65)}`,
      tip20ChannelEscrow,
      { account: sender, candidateFeeTokens: [dust, funded] },
    )

    expect(sent.map(({ feeToken }) => feeToken?.toLowerCase())).toEqual([funded])
  })

  test('leaves the fee token to the chain when an account paying its own fee holds only dust', async () => {
    const dust = '0x20c0000000000000000000000000000000000002' as const
    const sent: { feeToken?: string }[] = []
    const client = createClient({
      chain: tempo,
      transport: custom({
        async request(args) {
          if (args.method === 'eth_chainId') return `0x${tempo.id.toString(16)}`
          if (args.method === 'eth_sendTransaction') {
            sent.push((args.params as [{ feeToken?: string }])[0])
            return txHash
          }
          if (args.method === 'eth_call') {
            const { data } = (args.params as [{ data: string }])[0]
            const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`
            if (data.startsWith('0x313ce567')) return word(6n)
            const { to } = (args.params as [{ to: string }])[0]
            return word(to.toLowerCase() === dust ? 1n : 0n)
          }
          throw new Error(`unexpected rpc request: ${args.method}`)
        },
      }),
    })
    const sender = { address: feePayer.address, type: 'json-rpc' } as const

    await Chain.closeOnChain(
      client,
      descriptor,
      1n,
      1n,
      `0x${'11'.repeat(65)}`,
      tip20ChannelEscrow,
      { account: sender, candidateFeeTokens: [dust] },
    )

    expect(sent).toHaveLength(1)
    expect(sent[0]!.feeToken).toBeUndefined()
  })

  test('leaves the fee token to the chain for an account paying its own fee in a channel token that is not a fee stablecoin', async () => {
    const eurc = '0x20c0000000000000000000000000000000000007' as const
    const sent: { feeToken?: string }[] = []
    const reads: string[] = []
    const client = createClient({
      chain: tempo,
      transport: custom({
        async request(args) {
          if (args.method === 'eth_chainId') return `0x${tempo.id.toString(16)}`
          if (args.method === 'eth_sendTransaction') {
            sent.push((args.params as [{ feeToken?: string }])[0])
            return txHash
          }
          if (args.method === 'eth_call') {
            const { data, to } = (args.params as [{ data: string; to: string }])[0]
            const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`
            if (data.startsWith('0x313ce567')) return word(6n)
            reads.push(to.toLowerCase())
            // Only the channel token is funded; the fee manager reports no fee-token preference.
            return word(to.toLowerCase() === eurc ? 1_000_000n : 0n)
          }
          throw new Error(`unexpected rpc request: ${args.method}`)
        },
      }),
    })
    const sender = { address: feePayer.address, type: 'json-rpc' } as const

    await Chain.closeOnChain(
      client,
      descriptor,
      1n,
      1n,
      `0x${'11'.repeat(65)}`,
      tip20ChannelEscrow,
      { account: sender, candidateFeeTokens: [eurc] },
    )

    expect(reads).not.toContain(eurc)
    expect(sent).toHaveLength(1)
    expect(sent[0]!.feeToken).toBeUndefined()
  })

  test('leaves the fee token to the chain when an account paying its own fee cannot read its fee tokens in time', async () => {
    const sent: { feeToken?: string }[] = []
    let stalled!: () => void
    const reading = new Promise<void>((resolve) => {
      stalled = resolve
    })
    const client = createClient({
      chain: tempo,
      transport: custom({
        async request(args) {
          if (args.method === 'eth_chainId') return `0x${tempo.id.toString(16)}`
          if (args.method === 'eth_sendTransaction') {
            sent.push((args.params as [{ feeToken?: string }])[0])
            return txHash
          }
          if (args.method === 'eth_call') {
            stalled()
            return new Promise(() => {})
          }
          throw new Error(`unexpected rpc request: ${args.method}`)
        },
      }),
    })
    const sender = { address: feePayer.address, type: 'json-rpc' } as const

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const closed = Chain.closeOnChain(
        client,
        descriptor,
        1n,
        1n,
        `0x${'11'.repeat(65)}`,
        tip20ChannelEscrow,
        { account: sender, candidateFeeTokens: [FeeToken.defaultFeeTokens(tempo.id)[0]!] },
      )
      await reading
      await vi.advanceTimersByTimeAsync(5_000)
      await closed
    } finally {
      vi.useRealTimers()
    }

    expect(sent).toHaveLength(1)
    expect(sent[0]!.feeToken).toBeUndefined()
  })
})

describe('precompile open calldata parsing', () => {
  test('parseOpenCall accepts TIP-1034 open calldata', () => {
    const data = encodeFunctionData({
      abi: escrowAbi,
      functionName: 'open',
      args: [
        descriptor.payee,
        descriptor.operator,
        descriptor.token,
        deposit,
        descriptor.salt,
        descriptor.authorizedSigner,
      ],
    })
    const open = ServerChannelOps.parseOpenCall({
      data,
      expected: {
        authorizedSigner: descriptor.authorizedSigner,
        deposit,
        operator: descriptor.operator,
        payee: descriptor.payee,
        token: descriptor.token,
      },
    })
    expect(open).toEqual({
      authorizedSigner: descriptor.authorizedSigner,
      deposit,
      operator: descriptor.operator,
      payee: descriptor.payee,
      salt: descriptor.salt,
      token: descriptor.token,
    })
  })

  test('parseOpenCall rejects non-open calldata and expected mismatches', () => {
    const approve = encodeFunctionData({
      abi: erc20Abi,
      functionName: 'approve',
      args: [descriptor.payee, deposit],
    })
    expect(() => ServerChannelOps.parseOpenCall({ data: approve })).toThrow(
      'Expected TIP-1034 open calldata',
    )

    const data = encodeFunctionData({
      abi: escrowAbi,
      functionName: 'open',
      args: [
        descriptor.payee,
        descriptor.operator,
        descriptor.token,
        deposit,
        descriptor.salt,
        descriptor.authorizedSigner,
      ],
    })
    expect(() =>
      ServerChannelOps.parseOpenCall({
        data,
        expected: { payee: '0xffffffffffffffffffffffffffffffffffffffff' },
      }),
    ).toThrow('payee does not match')
    expect(() =>
      ServerChannelOps.parseOpenCall({
        data,
        expected: { operator: '0xffffffffffffffffffffffffffffffffffffffff' },
      }),
    ).toThrow('operator does not match')
    expect(() =>
      ServerChannelOps.parseOpenCall({
        data,
        expected: { token: '0xffffffffffffffffffffffffffffffffffffffff' },
      }),
    ).toThrow('token does not match')
    expect(() =>
      ServerChannelOps.parseOpenCall({
        data,
        expected: { authorizedSigner: '0xffffffffffffffffffffffffffffffffffffffff' },
      }),
    ).toThrow('authorizedSigner does not match')
    expect(() =>
      ServerChannelOps.parseOpenCall({ data, expected: { deposit: Types.uint96(1n) } }),
    ).toThrow('deposit does not match')
  })
})

describe('precompile broadcastOpenTransaction', () => {
  test('rejects transactions with extra calls', async () => {
    const serializedTransaction = await createSerializedTransaction({
      calls: [
        {
          to: tip20ChannelEscrow,
          data: encodeFunctionData({
            abi: escrowAbi,
            functionName: 'open',
            args: [
              descriptor.payee,
              descriptor.operator,
              descriptor.token,
              deposit,
              descriptor.salt,
              descriptor.authorizedSigner,
            ],
          }),
        },
        {
          to: descriptor.token,
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: 'approve',
            args: [tip20ChannelEscrow, deposit],
          }),
        },
      ],
    })

    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient(),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: `0x${'11'.repeat(32)}`,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: `0x${'aa'.repeat(32)}`,
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: descriptor.payer,
        serializedTransaction,
      }),
    ).rejects.toThrow(
      'TIP-1034 open transaction must contain one management call, optionally preceded by an auto-swap',
    )
  })

  const [validApprove, validSwap] = autoSwapCalls()
  const wrongToken = '0x7777777777777777777777777777777777777777' as const
  const maxAmountIn = deposit + 1_000n
  const approve = (parameters: {
    amount?: bigint | undefined
    spender?: Address | undefined
    token?: Address | undefined
  }) => ({
    to: parameters.token ?? sourceToken,
    data: encodeFunctionData({
      abi: Abis.tip20,
      functionName: 'approve',
      args: [parameters.spender ?? Addresses.stablecoinDex, parameters.amount ?? maxAmountIn],
    }),
  })
  const swap = (parameters: {
    amountOut?: bigint | undefined
    maxAmount?: bigint | undefined
    tokenIn?: Address | undefined
    tokenOut?: Address | undefined
  }) => ({
    to: Addresses.stablecoinDex as Address,
    data: encodeFunctionData({
      abi: Abis.stablecoinDex,
      functionName: 'swapExactAmountOut',
      args: [
        parameters.tokenIn ?? sourceToken,
        parameters.tokenOut ?? descriptor.token,
        parameters.amountOut ?? deposit,
        parameters.maxAmount ?? maxAmountIn,
      ],
    }),
  })
  const invalidAutoSwapPrefixes = [
    {
      name: 'missing call target',
      prefixCalls: [{ data: validApprove.data }, validSwap],
      reason: 'call is missing a target or calldata',
    },
    {
      name: 'native value',
      prefixCalls: [{ ...validApprove, value: 1n }, validSwap],
      reason: 'calls must not transfer native value',
    },
    {
      name: 'wrong DEX target',
      prefixCalls: [validApprove, { ...validSwap, to: wrongToken }],
      reason: 'targets the wrong DEX',
    },
    {
      name: 'invalid approval calldata',
      prefixCalls: [{ ...validApprove, data: '0x12345678' as const }, validSwap],
      reason: 'approval calldata is invalid',
    },
    {
      name: 'invalid swap calldata',
      prefixCalls: [validApprove, { ...validSwap, data: '0x12345678' as const }],
      reason: 'swap calldata is invalid',
    },
    {
      name: 'wrong approval function',
      prefixCalls: [
        {
          to: sourceToken,
          data: encodeFunctionData({
            abi: Abis.tip20,
            functionName: 'transfer',
            args: [Addresses.stablecoinDex, maxAmountIn],
          }),
        },
        validSwap,
      ],
      reason: 'must contain approve followed by swapExactAmountOut',
    },
    {
      name: 'approval token mismatch',
      prefixCalls: [approve({ token: wrongToken }), validSwap],
      reason: 'approval token does not match swap input',
    },
    {
      name: 'approval spender mismatch',
      prefixCalls: [approve({ spender: wrongToken }), validSwap],
      reason: 'approval spender is not the DEX',
    },
    {
      name: 'approval amount mismatch',
      prefixCalls: [approve({ amount: maxAmountIn + 1n }), validSwap],
      reason: 'approval amount does not match swap maximum input',
    },
    {
      name: 'output token mismatch',
      prefixCalls: [validApprove, swap({ tokenOut: wrongToken })],
      reason: 'output token does not match channel currency',
    },
    {
      name: 'zero output amount',
      prefixCalls: [validApprove, swap({ amountOut: 0n })],
      reason: 'output amount must be positive and not exceed channel deposit',
    },
    {
      name: 'output amount mismatch',
      prefixCalls: [
        approve({ amount: maxAmountIn + 1n }),
        swap({ amountOut: deposit + 1n, maxAmount: maxAmountIn + 1n }),
      ],
      reason: 'output amount must be positive and not exceed channel deposit',
    },
    {
      name: 'identical input and output tokens',
      prefixCalls: [approve({ token: descriptor.token }), swap({ tokenIn: descriptor.token })],
      reason: 'input and output tokens must differ',
    },
    {
      name: 'non-canonical approval calldata',
      prefixCalls: [{ ...validApprove, data: `${validApprove.data}00` as Hex }, validSwap],
      reason: 'approval calldata is not canonical',
    },
    {
      name: 'non-canonical swap calldata',
      prefixCalls: [validApprove, { ...validSwap, data: `${validSwap.data}00` as Hex }],
      reason: 'swap calldata is not canonical',
    },
  ] as const

  test.each(invalidAutoSwapPrefixes)(
    'rejects an auto-swap with $name',
    async ({ prefixCalls, reason }) => {
      const serializedTransaction = await createOpenTransaction({ prefixCalls })

      await expect(
        Chain.broadcastOpenTransaction({
          chainId,
          client: createMockClient(),
          escrowContract: tip20ChannelEscrow,
          expectedAuthorizedSigner: descriptor.authorizedSigner,
          expectedChannelId: `0x${'11'.repeat(32)}`,
          expectedCurrency: descriptor.token,
          expectedExpiringNonceHash: expectedExpiringNonceHash(serializedTransaction),
          expectedOperator: descriptor.operator,
          expectedPayee: descriptor.payee,
          expectedPayer: descriptor.payer,
          serializedTransaction,
        }),
      ).rejects.toThrow(`TIP-1034 open auto-swap ${reason}`)
    },
  )

  test('rejects open transactions targeting the wrong escrow contract', async () => {
    const serializedTransaction = await createOpenTransaction({ to: descriptor.token })

    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient(),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: `0x${'11'.repeat(32)}`,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: expectedExpiringNonceHash(serializedTransaction),
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: descriptor.payer,
        serializedTransaction,
      }),
    ).rejects.toThrow('TIP-1034 open transaction targets the wrong address')
  })

  test('rejects open transactions missing calldata', async () => {
    const serializedTransaction = await createSerializedTransaction({
      calls: [{ to: tip20ChannelEscrow }],
    })

    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient(),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: `0x${'11'.repeat(32)}`,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: expectedExpiringNonceHash(serializedTransaction),
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: descriptor.payer,
        serializedTransaction,
      }),
    ).rejects.toThrow('TIP-1034 open transaction is missing calldata')
  })

  test('rejects open calldata mismatches before broadcasting', async () => {
    const serializedTransaction = await createOpenTransaction({ payee: zeroAddress })

    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient(),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: `0x${'11'.repeat(32)}`,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: expectedExpiringNonceHash(serializedTransaction),
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: descriptor.payer,
        serializedTransaction,
      }),
    ).rejects.toThrow('payee does not match')
  })

  test('fee-payer rejects non-Tempo open transactions', async () => {
    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient(),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: `0x${'11'.repeat(32)}`,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: `0x${'aa'.repeat(32)}`,
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: descriptor.payer,
        feePayer: { address: descriptor.payee } as never,
        serializedTransaction: '0x1234',
      }),
    ).rejects.toThrow('Only Tempo (0x76/0x78) transactions are supported')
  })

  test('fee-payer rejects unsigned open transactions', async () => {
    const serializedTransaction = await createOpenTransaction()
    const expiringNonceHash = expectedExpiringNonceHash(serializedTransaction)
    const expectedDescriptor = { ...descriptor, expiringNonceHash }
    const channelId = Channel.computeId({
      ...expectedDescriptor,
      chainId,
      escrow: tip20ChannelEscrow,
    })

    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient(),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: channelId,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: expiringNonceHash,
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: descriptor.payer,
        feePayer: { address: descriptor.payee } as never,
        serializedTransaction,
      }),
    ).rejects.toThrow('Transaction must be signed by the sender before fee payer co-signing')
  })

  test('fee-payer rejects open transactions whose gas budget exceeds sponsor policy', async () => {
    const serializedTransaction = await createOpenTransaction({ gas: 2_000_001n, signed: true })
    const transaction = Transaction.deserialize(
      serializedTransaction as Transaction.TransactionSerializedTempo,
    )
    const payer = transaction.from!
    const expiringNonceHash = Channel.computeExpiringNonceHash(
      Channel.transactionForExpiringNonceHash({ feePayer, transaction }),
      { sender: payer },
    )
    const expectedDescriptor = { ...descriptor, payer, expiringNonceHash }
    const channelId = Channel.computeId({
      ...expectedDescriptor,
      chainId,
      escrow: tip20ChannelEscrow,
    })

    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient(),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: channelId,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: expiringNonceHash,
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: payer,
        feePayer,
        feePayerPolicy: { maxGas: 2_000_000n },
        serializedTransaction,
      }),
    ).rejects.toThrow('fee-sponsored transaction gas exceeds sponsor policy')
  })

  test('fee-payer simulates open before raw broadcast', async () => {
    const rpcMethods: string[] = []
    const serializedTransaction = await createOpenTransaction({ gas: 100_000n, signed: true })
    const transaction = Transaction.deserialize(
      serializedTransaction as Transaction.TransactionSerializedTempo,
    )
    const payer = transaction.from!
    const expiringNonceHash = Channel.computeExpiringNonceHash(
      Channel.transactionForExpiringNonceHash({ feePayer, transaction }),
      { sender: payer },
    )
    const expectedDescriptor = { ...descriptor, payer, expiringNonceHash }
    const channelId = Channel.computeId({
      ...expectedDescriptor,
      chainId,
      escrow: tip20ChannelEscrow,
    })
    const state = { settled: 0n, deposit, closeRequestedAt: 0 }

    await Chain.broadcastOpenTransaction({
      chainId,
      client: createMockClient({
        channel: { descriptor: expectedDescriptor, state },
        receipt: receipt([openedLog({ channelId, expiringNonceHash })]),
        rpcMethods,
      }),
      escrowContract: tip20ChannelEscrow,
      expectedAuthorizedSigner: descriptor.authorizedSigner,
      expectedChannelId: channelId,
      expectedCurrency: descriptor.token,
      expectedExpiringNonceHash: expiringNonceHash,
      expectedOperator: descriptor.operator,
      expectedPayee: descriptor.payee,
      expectedPayer: payer,
      feePayer: mockFeePayer,
      serializedTransaction,
    })

    const broadcastIndex = rpcMethods.indexOf('eth_sendRawTransactionSync')
    const simulationIndex = rpcMethods.indexOf('eth_call')
    expect(broadcastIndex).toBeGreaterThan(-1)
    expect(simulationIndex).toBeGreaterThan(-1)
    expect(simulationIndex).toBeLessThan(broadcastIndex)
    expect(
      rpcMethods.slice(0, broadcastIndex).filter((method) => method === 'eth_call'),
    ).toHaveLength(2)
  })

  test.each(['simulation', 'signing'])('rejects a deadline consumed during %s', async (stage) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const serializedTransaction = await createOpenTransaction({ gas: 100_000n, signed: true })
      const transaction = Transaction.deserialize(
        serializedTransaction as Transaction.TransactionSerializedTempo,
      )
      const rpcMethods: string[] = []
      let simulations = 0
      const expire = () => vi.setSystemTime((Number(transaction.validBefore) - 14) * 1_000)
      const sign = vi.fn(async (transaction: Parameters<typeof feePayer.signTransaction>[0]) => {
        if (stage === 'signing') expire()
        return mockFeePayer.signTransaction(transaction)
      })
      await expect(
        Chain.sendCredentialTransaction({
          chainId,
          client: createMockClient({
            rpcMethods,
            onRequest(method) {
              if (method === 'eth_call' && ++simulations === 2 && stage === 'simulation') expire()
            },
          }),
          details: {},
          feePayer: { ...feePayer, signTransaction: sign },
          label: 'open',
          serializedTransaction,
          transaction,
        }),
      ).rejects.toThrow('at least 15 seconds')
      expect(sign).toHaveBeenCalledTimes(stage === 'signing' ? 1 : 0)
      expect(rpcMethods).not.toContain('eth_sendRawTransactionSync')
      expect(rpcMethods).not.toContain('eth_sendRawTransaction')
    } finally {
      vi.useRealTimers()
    }
  })

  test('rejects hosted sponsorship when simulation consumes the deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const serializedTransaction = await createOpenTransaction({ gas: 100_000n, signed: true })
      const transaction = Transaction.deserialize(
        serializedTransaction as Transaction.TransactionSerializedTempo,
      )
      const rpcMethods: string[] = []
      await expect(
        Chain.sendCredentialTransaction({
          chainId,
          client: createMockClient({
            rpcMethods,
            onRequest(method) {
              if (method === 'eth_call')
                vi.setSystemTime((Number(transaction.validBefore) - 14) * 1_000)
            },
          }),
          details: {},
          feePayer: true,
          label: 'open',
          serializedTransaction,
          transaction,
        }),
      ).rejects.toThrow('at least 15 seconds')
      expect(rpcMethods).not.toContain('eth_sendRawTransaction')
      expect(rpcMethods).not.toContain('eth_sendRawTransactionSync')
    } finally {
      vi.useRealTimers()
    }
  })

  test('hosted fee-payer relays a sender-signed open without local co-signing', async () => {
    const rpcMethods: string[] = []
    const serializedTransaction = await createOpenTransaction({ gas: 100_000n, signed: true })
    const transaction = Transaction.deserialize(
      serializedTransaction as Transaction.TransactionSerializedTempo,
    )
    const payer = transaction.from!
    const expiringNonceHash = Channel.computeExpiringNonceHash(
      Channel.transactionForExpiringNonceHash({ feePayer: true, transaction }),
      { sender: payer },
    )
    const expectedDescriptor = { ...descriptor, payer, expiringNonceHash }
    const channelId = Channel.computeId({
      ...expectedDescriptor,
      chainId,
      escrow: tip20ChannelEscrow,
    })
    const state = { settled: 0n, deposit, closeRequestedAt: 0 }

    await Chain.broadcastOpenTransaction({
      chainId,
      client: createMockClient({
        channel: { descriptor: expectedDescriptor, state },
        receipt: receipt([openedLog({ channelId, expiringNonceHash })]),
        rpcMethods,
      }),
      escrowContract: tip20ChannelEscrow,
      expectedAuthorizedSigner: descriptor.authorizedSigner,
      expectedChannelId: channelId,
      expectedCurrency: descriptor.token,
      expectedExpiringNonceHash: expiringNonceHash,
      expectedOperator: descriptor.operator,
      expectedPayee: descriptor.payee,
      expectedPayer: payer,
      feePayer: true,
      serializedTransaction,
    })

    expect(rpcMethods).toContain('eth_sendRawTransaction')
    expect(rpcMethods).not.toContain('eth_sendRawTransactionSync')
    expect(rpcMethods.indexOf('eth_call')).toBeLessThan(
      rpcMethods.indexOf('eth_sendRawTransaction'),
    )
  })

  test('hosted fee-payer enforces local sponsor policy before relay', async () => {
    const serializedTransaction = await createOpenTransaction({ gas: 2_000_001n, signed: true })
    const transaction = Transaction.deserialize(
      serializedTransaction as Transaction.TransactionSerializedTempo,
    )
    const payer = transaction.from!
    const expiringNonceHash = Channel.computeExpiringNonceHash(
      Channel.transactionForExpiringNonceHash({ feePayer: true, transaction }),
      { sender: payer },
    )
    const expectedDescriptor = { ...descriptor, payer, expiringNonceHash }
    const channelId = Channel.computeId({
      ...expectedDescriptor,
      chainId,
      escrow: tip20ChannelEscrow,
    })
    const rpcMethods: string[] = []

    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient({ rpcMethods }),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: channelId,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: expiringNonceHash,
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: payer,
        feePayer: true,
        feePayerPolicy: { maxGas: 2_000_000n },
        serializedTransaction,
      }),
    ).rejects.toThrow('fee-payer policy maxGas exceeded')

    expect(rpcMethods).not.toContain('eth_sendRawTransaction')
  })

  test('hosted fee-payer rejects relay-completed fee limits', async () => {
    const serializedTransaction = await createOpenTransaction({ signed: true })
    const transaction = Transaction.deserialize(
      serializedTransaction as Transaction.TransactionSerializedTempo,
    )
    const payer = transaction.from!
    const expiringNonceHash = Channel.computeExpiringNonceHash(
      Channel.transactionForExpiringNonceHash({ feePayer: true, transaction }),
      { sender: payer },
    )
    const expectedDescriptor = { ...descriptor, payer, expiringNonceHash }
    const channelId = Channel.computeId({
      ...expectedDescriptor,
      chainId,
      escrow: tip20ChannelEscrow,
    })
    const rpcMethods: string[] = []

    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient({ rpcMethods }),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: channelId,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: expiringNonceHash,
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: payer,
        feePayer: true,
        serializedTransaction,
      }),
    ).rejects.toThrow('must declare gas')

    expect(rpcMethods).not.toContain('eth_sendRawTransaction')
  })

  test('hosted fee-payer enforces transaction validity windows before relay', async () => {
    const serializedTransaction = await createOpenTransaction({
      gas: 100_000n,
      signed: true,
      validBefore: Math.floor(Date.now() / 1_000) + 3_600,
    })
    const transaction = Transaction.deserialize(
      serializedTransaction as Transaction.TransactionSerializedTempo,
    )
    const payer = transaction.from!
    const expiringNonceHash = Channel.computeExpiringNonceHash(
      Channel.transactionForExpiringNonceHash({ feePayer: true, transaction }),
      { sender: payer },
    )
    const expectedDescriptor = { ...descriptor, payer, expiringNonceHash }
    const channelId = Channel.computeId({
      ...expectedDescriptor,
      chainId,
      escrow: tip20ChannelEscrow,
    })
    const rpcMethods: string[] = []

    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient({ rpcMethods }),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: channelId,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: expiringNonceHash,
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: payer,
        feePayer: true,
        feePayerPolicy: { maxValidityWindowSeconds: 60 },
        serializedTransaction,
      }),
    ).rejects.toThrow('validity window exceeds sponsor policy')

    expect(rpcMethods).not.toContain('eth_sendRawTransaction')
  })

  test('rejects expiring nonce hash mismatches before broadcasting', async () => {
    const serializedTransaction = await createOpenTransaction()

    const wrongExpiringNonceHash = `0x${'bb'.repeat(32)}` as const
    const expectedChannelId = Channel.computeId({
      ...descriptor,
      chainId,
      escrow: tip20ChannelEscrow,
      expiringNonceHash: wrongExpiringNonceHash,
    })

    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient(),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: wrongExpiringNonceHash,
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: descriptor.payer,
        serializedTransaction,
      }),
    ).rejects.toThrow('credential expiringNonceHash does not match transaction')
  })

  test.each([deposit, deposit / 2n, 1n])(
    'accepts an auto-swap of %s before open',
    async (amountOut) => {
      const serializedTransaction = await createOpenTransaction({
        prefixCalls: autoSwapCalls(amountOut),
      })
      const expiringNonceHash = expectedExpiringNonceHash(serializedTransaction)
      const expectedDescriptor = { ...descriptor, expiringNonceHash }
      const channelId = Channel.computeId({
        ...expectedDescriptor,
        chainId,
        escrow: tip20ChannelEscrow,
      })
      const state = { settled: 0n, deposit, closeRequestedAt: 0 }

      const result = await Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient({
          channel: { descriptor: expectedDescriptor, state },
          receipt: receipt([openedLog({ channelId, expiringNonceHash })]),
        }),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: channelId,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: expiringNonceHash,
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: descriptor.payer,
        serializedTransaction,
      })

      expect(result).toEqual({
        txHash,
        descriptor: expectedDescriptor,
        state,
        expiringNonceHash,
        openDeposit: deposit,
      })
    },
  )

  test('pins the read-back to the block that included the open transaction', async () => {
    const serializedTransaction = await createOpenTransaction()
    const expiringNonceHash = expectedExpiringNonceHash(serializedTransaction)
    const expectedDescriptor = { ...descriptor, expiringNonceHash }
    const channelId = Channel.computeId({
      ...expectedDescriptor,
      chainId,
      escrow: tip20ChannelEscrow,
    })
    const state = { settled: 0n, deposit, closeRequestedAt: 0 }
    // The open tx is mined in block 0x1 (see `receipt`). The read-back must be
    // pinned to that block, not `latest`, so a lagging RPC replica cannot
    // answer with stale/empty state.
    const ethCallBlockTags: unknown[] = []

    await Chain.broadcastOpenTransaction({
      chainId,
      client: createMockClient({
        channel: { descriptor: expectedDescriptor, state },
        receipt: receipt([openedLog({ channelId, expiringNonceHash })]),
        onRequest: (method, params) => {
          if (method === 'eth_call') ethCallBlockTags.push((params as unknown[])[1])
        },
      }),
      escrowContract: tip20ChannelEscrow,
      expectedAuthorizedSigner: descriptor.authorizedSigner,
      expectedChannelId: channelId,
      expectedCurrency: descriptor.token,
      expectedExpiringNonceHash: expiringNonceHash,
      expectedOperator: descriptor.operator,
      expectedPayee: descriptor.payee,
      expectedPayer: descriptor.payer,
      serializedTransaction,
    })

    expect(ethCallBlockTags).toEqual(['0x1'])
  })

  describe('TIP-1166 opening commitment', () => {
    async function open(
      logs: (channelId: Hex, expiringNonceHash: Hex) => Record<string, unknown>[],
    ) {
      const serializedTransaction = await createOpenTransaction()
      const expiringNonceHash = expectedExpiringNonceHash(serializedTransaction)
      const expectedDescriptor = { ...descriptor, expiringNonceHash }
      const channelId = Channel.computeId({
        ...expectedDescriptor,
        chainId,
        escrow: tip20ChannelEscrow,
      })
      return Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient({
          channel: {
            descriptor: expectedDescriptor,
            state: { settled: 0n, deposit, closeRequestedAt: 0 },
          },
          receipt: receipt([
            openedLog({ channelId, expiringNonceHash }),
            ...logs(channelId, expiringNonceHash),
          ]),
        }),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: channelId,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: expiringNonceHash,
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: descriptor.payer,
        serializedTransaction,
      })
    }

    test('omits the opening commitment when the receipt has no OpeningCommitmentRecorded event', async () => {
      const result = await open(() => [])
      expect(result.openingCommitment).toBeUndefined()
      expect('openingCommitment' in result).toBe(false)
    })

    test('returns the opening commitment from OpeningCommitmentRecorded', async () => {
      const result = await open((channelId) => [openingCommitmentLog({ channelId })])
      expect(result.openingCommitment).toBe(descriptor.salt)
    })

    test('ignores OpeningCommitmentRecorded events for other channels', async () => {
      const result = await open(() => [openingCommitmentLog({ channelId: `0x${'99'.repeat(32)}` })])
      expect(result.openingCommitment).toBeUndefined()
    })

    test('rejects an opening commitment that differs from the channel salt', async () => {
      await expect(
        open((channelId) => [
          openingCommitmentLog({ channelId, commitment: `0x${'77'.repeat(32)}` }),
        ]),
      ).rejects.toThrow('OpeningCommitmentRecorded commitment does not match descriptor salt')
    })

    test('rejects an opening commitment for another signer', async () => {
      await expect(
        open((channelId) => [openingCommitmentLog({ channelId, signer: descriptor.payee })]),
      ).rejects.toThrow('OpeningCommitmentRecorded signer does not match descriptor')
    })
  })

  test('rejects ChannelOpened receipt deposit mismatches', async () => {
    const serializedTransaction = await createOpenTransaction()
    const expiringNonceHash = expectedExpiringNonceHash(serializedTransaction)
    const expectedDescriptor = { ...descriptor, expiringNonceHash }
    const channelId = Channel.computeId({
      ...expectedDescriptor,
      chainId,
      escrow: tip20ChannelEscrow,
    })

    await expect(
      Chain.broadcastOpenTransaction({
        chainId,
        client: createMockClient({
          channel: {
            descriptor: expectedDescriptor,
            state: { settled: 0n, deposit, closeRequestedAt: 0 },
          },
          receipt: receipt([openedLog({ channelId, expiringNonceHash, deposit: deposit + 1n })]),
        }),
        escrowContract: tip20ChannelEscrow,
        expectedAuthorizedSigner: descriptor.authorizedSigner,
        expectedChannelId: channelId,
        expectedCurrency: descriptor.token,
        expectedExpiringNonceHash: expiringNonceHash,
        expectedOperator: descriptor.operator,
        expectedPayee: descriptor.payee,
        expectedPayer: descriptor.payer,
        serializedTransaction,
      }),
    ).rejects.toThrow('ChannelOpened deposit does not match calldata')
  })
})

describe('precompile broadcastTopUpTransaction', () => {
  test('rejects transactions with extra calls', async () => {
    const serializedTransaction = await createSerializedTransaction({
      calls: [
        {
          to: tip20ChannelEscrow,
          data: encodeFunctionData({
            abi: escrowAbi,
            functionName: 'topUp',
            args: [descriptor, deposit],
          }),
        },
        {
          to: descriptor.token,
          data: encodeFunctionData({
            abi: erc20Abi,
            functionName: 'approve',
            args: [tip20ChannelEscrow, deposit],
          }),
        },
      ],
    })

    await expect(
      Chain.broadcastTopUpTransaction({
        additionalDeposit: deposit,
        chainId,
        client: createMockClient(),
        descriptor,
        escrowContract: tip20ChannelEscrow,
        expectedChannelId: `0x${'11'.repeat(32)}`,
        expectedCurrency: descriptor.token,
        serializedTransaction,
      }),
    ).rejects.toThrow(
      'TIP-1034 topUp transaction must contain one management call, optionally preceded by an auto-swap',
    )
  })

  test('rejects top-up transactions targeting the wrong escrow contract', async () => {
    const serializedTransaction = await createTopUpTransaction({ to: descriptor.token })

    await expect(
      Chain.broadcastTopUpTransaction({
        additionalDeposit: deposit,
        chainId,
        client: createMockClient(),
        descriptor,
        escrowContract: tip20ChannelEscrow,
        expectedChannelId: `0x${'11'.repeat(32)}`,
        expectedCurrency: descriptor.token,
        serializedTransaction,
      }),
    ).rejects.toThrow('TIP-1034 topUp transaction targets the wrong address')
  })

  test('rejects top-up transactions missing calldata', async () => {
    const serializedTransaction = await createSerializedTransaction({
      calls: [{ to: tip20ChannelEscrow }],
    })

    await expect(
      Chain.broadcastTopUpTransaction({
        additionalDeposit: deposit,
        chainId,
        client: createMockClient(),
        descriptor,
        escrowContract: tip20ChannelEscrow,
        expectedChannelId: `0x${'11'.repeat(32)}`,
        expectedCurrency: descriptor.token,
        serializedTransaction,
      }),
    ).rejects.toThrow('TIP-1034 topUp transaction is missing calldata')
  })

  test('rejects top-up calldata descriptor mismatches before broadcasting', async () => {
    const serializedTransaction = await createTopUpTransaction({
      descriptor_: { ...descriptor, payee: zeroAddress },
    })

    await expect(
      Chain.broadcastTopUpTransaction({
        additionalDeposit: deposit,
        chainId,
        client: createMockClient(),
        descriptor,
        escrowContract: tip20ChannelEscrow,
        expectedChannelId: `0x${'11'.repeat(32)}`,
        expectedCurrency: descriptor.token,
        serializedTransaction,
      }),
    ).rejects.toThrow('descriptor does not match')
  })

  test('fee-payer rejects non-Tempo top-up transactions', async () => {
    await expect(
      Chain.broadcastTopUpTransaction({
        additionalDeposit: deposit,
        chainId,
        client: createMockClient(),
        descriptor,
        escrowContract: tip20ChannelEscrow,
        expectedChannelId: `0x${'11'.repeat(32)}`,
        expectedCurrency: descriptor.token,
        feePayer: { address: descriptor.payee } as never,
        serializedTransaction: '0x1234',
      }),
    ).rejects.toThrow('Only Tempo (0x76/0x78) transactions are supported')
  })

  test('fee-payer rejects unsigned top-up transactions', async () => {
    const serializedTransaction = await createTopUpTransaction()

    await expect(
      Chain.broadcastTopUpTransaction({
        additionalDeposit: deposit,
        chainId,
        client: createMockClient(),
        descriptor,
        escrowContract: tip20ChannelEscrow,
        expectedChannelId: Channel.computeId({
          ...descriptor,
          chainId,
          escrow: tip20ChannelEscrow,
        }),
        expectedCurrency: descriptor.token,
        feePayer: { address: descriptor.payee } as never,
        serializedTransaction,
      }),
    ).rejects.toThrow('Transaction must be signed by the sender before fee payer co-signing')
  })

  test('fee-payer rejects top-up transactions whose gas budget exceeds sponsor policy', async () => {
    const serializedTransaction = await createTopUpTransaction({ gas: 2_000_001n, signed: true })

    await expect(
      Chain.broadcastTopUpTransaction({
        additionalDeposit: deposit,
        chainId,
        client: createMockClient(),
        descriptor,
        escrowContract: tip20ChannelEscrow,
        expectedChannelId: Channel.computeId({
          ...descriptor,
          chainId,
          escrow: tip20ChannelEscrow,
        }),
        expectedCurrency: descriptor.token,
        feePayer,
        feePayerPolicy: { maxGas: 2_000_000n },
        serializedTransaction,
      }),
    ).rejects.toThrow('fee-sponsored transaction gas exceeds sponsor policy')
  })

  test('fee-payer simulates top-up before raw broadcast', async () => {
    const rpcMethods: string[] = []
    const serializedTransaction = await createTopUpTransaction({ gas: 100_000n, signed: true })
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
    const newDeposit = deposit * 2n
    await Chain.broadcastTopUpTransaction({
      additionalDeposit: deposit,
      chainId,
      client: createMockClient({
        channel: { descriptor, state: { settled: 0n, deposit: newDeposit, closeRequestedAt: 0 } },
        receipt: receipt([topUpLog({ channelId, newDeposit })]),
        rpcMethods,
      }),
      descriptor,
      escrowContract: tip20ChannelEscrow,
      expectedChannelId: channelId,
      expectedCurrency: descriptor.token,
      feePayer: mockFeePayer,
      serializedTransaction,
    })

    const broadcastIndex = rpcMethods.indexOf('eth_sendRawTransactionSync')
    const simulationIndex = rpcMethods.indexOf('eth_call')
    expect(broadcastIndex).toBeGreaterThan(-1)
    expect(simulationIndex).toBeGreaterThan(-1)
    expect(simulationIndex).toBeLessThan(broadcastIndex)
    expect(
      rpcMethods.slice(0, broadcastIndex).filter((method) => method === 'eth_call'),
    ).toHaveLength(2)
  })

  test('rejects top-up calldata amount mismatches before broadcasting', async () => {
    const serializedTransaction = await createTopUpTransaction({ additionalDeposit: 1n })

    await expect(
      Chain.broadcastTopUpTransaction({
        additionalDeposit: deposit,
        chainId,
        client: createMockClient(),
        descriptor,
        escrowContract: tip20ChannelEscrow,
        expectedChannelId: `0x${'11'.repeat(32)}`,
        expectedCurrency: descriptor.token,
        serializedTransaction,
      }),
    ).rejects.toThrow('topUp deposit does not match credential')
  })

  test.each([deposit, deposit / 2n, 1n])(
    'accepts an auto-swap of %s before top-up',
    async (amountOut) => {
      const serializedTransaction = await createTopUpTransaction({
        prefixCalls: autoSwapCalls(amountOut),
      })
      const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
      const newDeposit = deposit * 2n
      const state = { settled: 0n, deposit: newDeposit, closeRequestedAt: 0 }

      const result = await Chain.broadcastTopUpTransaction({
        additionalDeposit: deposit,
        chainId,
        client: createMockClient({
          channel: { descriptor, state },
          receipt: receipt([topUpLog({ channelId, newDeposit })]),
        }),
        descriptor,
        escrowContract: tip20ChannelEscrow,
        expectedChannelId: channelId,
        expectedCurrency: descriptor.token,
        serializedTransaction,
      })

      expect(result).toEqual({ txHash, newDeposit, state })
    },
  )

  test('rejects top-up receipt/readback deposit mismatches', async () => {
    const serializedTransaction = await createTopUpTransaction()
    const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })

    await expect(
      Chain.broadcastTopUpTransaction({
        additionalDeposit: deposit,
        chainId,
        client: createMockClient({
          channel: { descriptor, state: { settled: 0n, deposit: deposit, closeRequestedAt: 0 } },
          receipt: receipt([topUpLog({ channelId, newDeposit: deposit * 2n })]),
        }),
        descriptor,
        escrowContract: tip20ChannelEscrow,
        expectedChannelId: channelId,
        expectedCurrency: descriptor.token,
        serializedTransaction,
      }),
    ).rejects.toThrow('on-chain channel state does not match topUp receipt')
  })
})

describe('precompile escrowAbi parity', () => {
  test('contains all TIP-1034 functions and events', () => {
    const functions = escrowAbi.filter((item) => item.type === 'function').map((item) => item.name)
    expect(functions).toEqual([
      'CLOSE_GRACE_PERIOD',
      'VOUCHER_TYPEHASH',
      'open',
      'settle',
      'topUp',
      'close',
      'requestClose',
      'withdraw',
      'getChannel',
      'getChannelState',
      'getChannelStatesBatch',
      'computeChannelId',
      'getVoucherDigest',
      'verifyVoucher',
      'domainSeparator',
    ])

    const events = escrowAbi.filter((item) => item.type === 'event').map((item) => item.name)
    expect(events).toEqual([
      'ChannelOpened',
      'OpeningCommitmentRecorded',
      'Settled',
      'TopUp',
      'CloseRequested',
      'ChannelClosed',
      'CloseRequestCancelled',
    ])
  })

  test('keeps ChannelDescriptor component order and ChannelOpened expiringNonceHash', () => {
    const settle = escrowAbi.find((item) => item.type === 'function' && item.name === 'settle')!
    const descriptorInput = settle.inputs[0]
    expect(descriptorInput.components.map((component) => component.name)).toEqual([
      'payer',
      'payee',
      'operator',
      'token',
      'salt',
      'authorizedSigner',
      'expiringNonceHash',
    ])

    const opened = escrowAbi.find((item) => item.type === 'event' && item.name === 'ChannelOpened')!
    expect(opened.inputs.map((input) => input.name)).toContain('expiringNonceHash')
  })
})

const receiptValidationChainId = 42431
const receiptValidationEscrow = '0x4D50500000000000000000000000000000000000' as Address
const receiptValidationDescriptor = {
  payer: '0x0000000000000000000000000000000000000001' as Address,
  payee: '0x0000000000000000000000000000000000000002' as Address,
  operator: '0x0000000000000000000000000000000000000000' as Address,
  token: '0x20c0000000000000000000000000000000000001' as Address,
  salt: `0x${'11'.repeat(32)}` as Hex,
  authorizedSigner: '0x0000000000000000000000000000000000000001' as Address,
  expiringNonceHash: `0x${'22'.repeat(32)}` as Hex,
} satisfies Channel.ChannelDescriptor
const receiptValidationChannelId = Channel.computeId({
  ...receiptValidationDescriptor,
  chainId: receiptValidationChainId,
  escrow: receiptValidationEscrow,
})

describe('ChainReceiptValidation', () => {
  test('reads typed ChannelOpened receipt fields', () => {
    expect(
      Chain.readChannelOpenedReceiptFields({
        args: {
          channelId: receiptValidationChannelId,
          deposit: 100n,
          expiringNonceHash: receiptValidationDescriptor.expiringNonceHash,
        },
      }),
    ).toEqual({
      channelId: receiptValidationChannelId,
      deposit: 100n,
      expiringNonceHash: receiptValidationDescriptor.expiringNonceHash,
    })
  })

  test('reads typed TopUp receipt fields', () => {
    expect(
      Chain.readTopUpReceiptFields({
        args: { channelId: receiptValidationChannelId, newDeposit: 200n },
      }),
    ).toEqual({
      channelId: receiptValidationChannelId,
      newDeposit: 200n,
    })
  })

  test('reads typed settlement receipt fields', () => {
    expect(Chain.readSettledReceiptFields({ args: { deltaPaid: 100n, newSettled: 300n } })).toEqual(
      {
        deltaPaid: 100n,
        newSettled: 300n,
      },
    )
  })

  test('reads typed ChannelClosed receipt fields', () => {
    expect(
      Chain.readChannelClosedReceiptFields({
        args: {
          settledToPayee: 250n,
          refundedToPayer: 50n,
        },
      }),
    ).toEqual({
      settledToPayee: 250n,
      refundedToPayer: 50n,
    })
  })

  test('rejects malformed receipt event fields', () => {
    expect(() =>
      Chain.readChannelOpenedReceiptFields({
        args: {
          channelId: receiptValidationChannelId,
          deposit: '100',
          expiringNonceHash: receiptValidationDescriptor.expiringNonceHash,
        },
      }),
    ).toThrow('ChannelOpened deposit missing from receipt event')

    expect(() =>
      Chain.readChannelOpenedReceiptFields({
        args: {
          channelId: '0x1234',
          deposit: 100n,
          expiringNonceHash: receiptValidationDescriptor.expiringNonceHash,
        },
      }),
    ).toThrow('ChannelOpened channelId missing from receipt event')

    expect(() =>
      Chain.readChannelOpenedReceiptFields({
        args: {
          channelId: receiptValidationChannelId,
          deposit: 100n,
          expiringNonceHash: `0x${'zz'.repeat(32)}`,
        },
      }),
    ).toThrow('ChannelOpened expiringNonceHash missing from receipt event')

    expect(() =>
      Chain.readTopUpReceiptFields({
        args: {
          channelId: '0x1234',
          newDeposit: 200n,
        },
      }),
    ).toThrow('TopUp channelId missing from receipt event')

    expect(() =>
      Chain.readTopUpReceiptFields({
        args: {
          channelId: receiptValidationChannelId,
          newDeposit: 2n ** 96n,
        },
      }),
    ).toThrow('TopUp newDeposit exceeds uint96 range')

    expect(() =>
      Chain.readSettledReceiptFields({ args: { deltaPaid: 100n, newSettled: '300' } }),
    ).toThrow('Settled newSettled missing from receipt event')

    expect(() =>
      Chain.readChannelClosedReceiptFields({
        args: {
          settledToPayee: 250n,
          refundedToPayer: 2n ** 96n,
        },
      }),
    ).toThrow('ChannelClosed refundedToPayer exceeds uint96 range')
  })

  test('accepts a matching ChannelOpened receipt and read-back state', () => {
    expect(() =>
      Chain.validateChannelOpenedReceipt({
        chainId: receiptValidationChainId,
        descriptor: receiptValidationDescriptor,
        emittedChannelId: receiptValidationChannelId,
        emittedDeposit: 100n,
        emittedExpiringNonceHash: receiptValidationDescriptor.expiringNonceHash,
        escrow: receiptValidationEscrow,
        expectedChannelId: receiptValidationChannelId,
        openDeposit: 100n,
      }),
    ).not.toThrow()

    expect(() =>
      Chain.validateOpenReadbackState({
        emittedDeposit: 100n,
        state: { deposit: 100n, settled: 0n, closeRequestedAt: 0 },
      }),
    ).not.toThrow()
  })

  test('rejects ChannelOpened mismatches', () => {
    const cases = [
      {
        parameters: { emittedChannelId: `0x${'ff'.repeat(32)}` as Hex },
        message: 'ChannelOpened channelId does not match credential',
      },
      {
        parameters: { emittedExpiringNonceHash: `0x${'33'.repeat(32)}` as Hex },
        message: 'ChannelOpened expiringNonceHash does not match descriptor',
      },
      {
        parameters: { emittedDeposit: 101n },
        message: 'ChannelOpened deposit does not match calldata',
      },
    ] as const

    for (const item of cases) {
      expect(() =>
        Chain.validateChannelOpenedReceipt({
          chainId: receiptValidationChainId,
          descriptor: receiptValidationDescriptor,
          emittedChannelId: receiptValidationChannelId,
          emittedDeposit: 100n,
          emittedExpiringNonceHash: receiptValidationDescriptor.expiringNonceHash,
          escrow: receiptValidationEscrow,
          expectedChannelId: receiptValidationChannelId,
          openDeposit: 100n,
          ...item.parameters,
        }),
      ).toThrow(item.message)
    }
  })

  test('rejects mismatched open read-back state', () => {
    expect(() =>
      Chain.validateOpenReadbackState({
        emittedDeposit: 100n,
        state: { deposit: 100n, settled: 1n, closeRequestedAt: 0 },
      }),
    ).toThrow(VerificationFailedError)
  })

  test('validates top-up receipt and read-back state', () => {
    expect(() =>
      Chain.validateTopUpReceipt({
        emittedChannelId: receiptValidationChannelId,
        expectedChannelId: receiptValidationChannelId,
      }),
    ).not.toThrow()
    expect(() =>
      Chain.validateTopUpReadbackState({
        newDeposit: 200n,
        state: { deposit: 200n, settled: 0n, closeRequestedAt: 0 },
      }),
    ).not.toThrow()
  })

  test('rejects top-up receipt and read-back mismatches', () => {
    expect(() =>
      Chain.validateTopUpReceipt({
        emittedChannelId: `0x${'ff'.repeat(32)}` as Hex,
        expectedChannelId: receiptValidationChannelId,
      }),
    ).toThrow('TopUp channelId does not match credential')

    expect(() =>
      Chain.validateTopUpReadbackState({
        newDeposit: 200n,
        state: { deposit: 199n, settled: 0n, closeRequestedAt: 0 },
      }),
    ).toThrow('on-chain channel state does not match topUp receipt')
  })
})

describe('Chain.assertPrecompileFeePayerPolicy', () => {
  test('allows transactions within configured sponsor limits', () => {
    expect(() =>
      Chain.assertPrecompileFeePayerPolicy({
        prepared: {
          gas: 100n,
          maxFeePerGas: 20n,
          maxPriorityFeePerGas: 5n,
        },
        policy: {
          maxGas: 100n,
          maxFeePerGas: 20n,
          maxPriorityFeePerGas: 5n,
          maxTotalFee: 2_000n,
        },
      }),
    ).not.toThrow()
  })

  test('allows missing optional policy', () => {
    expect(() =>
      Chain.assertPrecompileFeePayerPolicy({
        prepared: {
          gas: 100n,
          maxFeePerGas: 20n,
          maxPriorityFeePerGas: 5n,
        },
      }),
    ).not.toThrow()
  })

  test('rejects each exceeded sponsor limit', () => {
    const cases = [
      {
        policy: { maxGas: 99n },
        reason: 'fee-payer policy maxGas exceeded',
      },
      {
        policy: { maxFeePerGas: 19n },
        reason: 'fee-payer policy maxFeePerGas exceeded',
      },
      {
        policy: { maxPriorityFeePerGas: 4n },
        reason: 'fee-payer policy maxPriorityFeePerGas exceeded',
      },
      {
        policy: { maxTotalFee: 1_999n },
        reason: 'fee-payer policy maxTotalFee exceeded',
      },
    ] as const

    for (const item of cases) {
      expect(() =>
        Chain.assertPrecompileFeePayerPolicy({
          prepared: {
            gas: 100n,
            maxFeePerGas: 20n,
            maxPriorityFeePerGas: 5n,
          },
          policy: item.policy,
        }),
      ).toThrow(item.reason)
    }
  })
})

describe('Chain.readbackWithRetry', () => {
  test('returns immediately when the read succeeds on the first attempt', async () => {
    let calls = 0
    const result = await Chain.readbackWithRetry(
      async () => {
        calls++
        return 'ok'
      },
      { delayMs: 0 },
    )
    expect(result).toBe('ok')
    expect(calls).toBe(1)
  })

  test('retries a lagging read until it resolves', async () => {
    let calls = 0
    const result = await Chain.readbackWithRetry(
      async () => {
        calls++
        if (calls < 3) throw new Error('header not found')
        return 'ok'
      },
      { retries: 5, delayMs: 0 },
    )
    expect(result).toBe('ok')
    expect(calls).toBe(3)
  })

  test('rethrows the last error after exhausting retries', async () => {
    let calls = 0
    await expect(
      Chain.readbackWithRetry(
        async () => {
          calls++
          throw new Error(`attempt ${calls}`)
        },
        { retries: 2, delayMs: 0 },
      ),
    ).rejects.toThrow('attempt 3')
    // 1 initial attempt + 2 retries.
    expect(calls).toBe(3)
  })
})
