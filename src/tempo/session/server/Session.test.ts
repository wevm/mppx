import * as node_http from 'node:http'
import { Readable } from 'node:stream'

import { serve } from '@hono/node-server'
import express from 'express'
import { Hono } from 'hono'
import { Challenge, Constants, Credential } from 'mppx'
import { Mppx as Mppx_server, tempo as tempo_server } from 'mppx/server'
import { Secp256k1 } from 'ox'
import { AccountConfig, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import {
  type Address,
  createClient,
  custom,
  defineChain,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  encodeFunctionResult,
  getAddress,
  type Hex,
  HttpRequestError,
  maxUint256,
  RpcRequestError,
  toFunctionSelector,
  zeroAddress,
  zeroHash,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Account as TempoAccount, Transaction } from 'viem/tempo'
import { describe, expect, test, vi } from 'vp/test'
import { WebSocket, WebSocketServer } from 'ws'
import * as Http from '~test/Http.js'
import { validateAndBroadcast } from '~test/Method.js'

import { BadRequestError, VerificationFailedError } from '../../../Errors.js'
import { payment as expressPayment } from '../../../middlewares/express.js'
import * as MethodEvents from '../../../server/internal/methodEvents.js'
import * as NodeRequest from '../../../server/Request.js'
import * as Store from '../../../Store.js'
import { charge as clientCharge } from '../../client/Charge.js'
import * as Methods from '../../Methods.js'
import * as ClientOps from '../client/ChannelOps.js'
import { sessionManager as precompileSessionManager } from '../client/SessionManager.js'
import * as Chain from '../precompile/Chain.js'
import * as Channel from '../precompile/Channel.js'
import { escrowAbi } from '../precompile/escrow.abi.js'
import { tip20ChannelEscrow } from '../precompile/Protocol.js'
import { deserializeSessionReceipt } from '../precompile/Protocol.js'
import type { SessionReceipt } from '../precompile/Protocol.js'
import type { SessionCredentialPayload } from '../precompile/Protocol.js'
import * as Types from '../precompile/Protocol.js'
import * as Voucher from '../precompile/Voucher.js'
import * as ChannelStore from './ChannelStore.js'
import { charge, session, type ResolveSessionChannelId } from './Session.js'
import type { OnSessionSettlement, OnSessionSettlementFailure } from './Settlement.js'
import * as SponsorshipLimit from './SponsorshipLimit.js'
import * as TempoWs from './Ws.js'

const payerPrivateKey = '0xac0974bec39a17e36ba6a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
const payer = privateKeyToAccount(payerPrivateKey)
const wrongPayer = privateKeyToAccount(
  '0x59c6995e998f97a5a0044966f094538a009d74290f5811cfba6a6b4d238ff944',
)
const chainId = 42431
const payee = '0x0000000000000000000000000000000000000002' as Address
const token = '0x0000000000000000000000000000000000000003' as Address
const wrongTarget = '0x0000000000000000000000000000000000000004' as Address
const testChain = defineChain({
  id: chainId,
  name: 'Tempo Test',
  nativeCurrency: { name: 'Tempo', symbol: 'TEMPO', decimals: 18 },
  rpcUrls: { default: { http: ['http://localhost'] } },
})

type RpcCall = { method: string; params?: unknown }
type ChainState = { settled: bigint; deposit: bigint; closeRequestedAt: number }
type SessionRequest = ReturnType<typeof Methods.session.schema.request.parse>

function channelStore(store: Store.Store | Store.AtomicStore): ChannelStore.ChannelStore {
  return ChannelStore.fromStore(store)
}

function createSigningClient(account = payer, chainState?: () => ChainState) {
  return createClient({
    account,
    chain: testChain,
    transport: custom(
      {
        async request(args) {
          if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
          if (args.method === 'eth_getTransactionCount') return '0x0'
          if (args.method === 'eth_estimateGas') return '0x5208'
          if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
          if (args.method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
          if (args.method === 'eth_call' && chainState)
            return encodeFunctionResult({
              abi: escrowAbi,
              functionName: 'getChannelState',
              result: chainState(),
            })
          throw new Error(`unexpected signing rpc request: ${args.method}`)
        },
      },
      { retryCount: 0 },
    ),
  })
}

function createServerClient(
  calls: RpcCall[] = [],
  account: typeof payer | null = payer,
  _eventChannelId: Hex = `0x${'00'.repeat(32)}` as Hex,
  options: {
    descriptor?: Channel.ChannelDescriptor
    receipt?:
      | Record<string, unknown>
      | (() => Record<string, unknown> | Promise<Record<string, unknown>>)
    sendError?: Error | undefined
    sentReceipt?:
      | Record<string, unknown>
      | (() => Record<string, unknown> | Promise<Record<string, unknown>>)
    state?: ChainState | ((sent: boolean) => ChainState | Promise<ChainState>)
  } = {},
) {
  let sentTransaction = false
  return createClient({
    ...(account ? { account } : {}),
    chain: testChain,
    transport: custom(
      {
        async request(args) {
          calls.push(args)
          if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
          if (args.method === 'eth_getTransactionCount') return '0x0'
          if (args.method === 'eth_estimateGas') return '0x5208'
          if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
          if (args.method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
          if (
            options.sendError &&
            (args.method === 'eth_sendRawTransaction' || args.method === 'eth_sendTransaction')
          )
            throw options.sendError
          if (args.method === 'eth_sendRawTransaction') {
            sentTransaction = true
            return `0x${'aa'.repeat(32)}`
          }
          if (args.method === 'eth_getTransactionReceipt') {
            const receipt = sentTransaction
              ? (options.sentReceipt ?? options.receipt)
              : options.receipt
            return typeof receipt === 'function' ? receipt() : (receipt ?? null)
          }
          if (args.method === 'eth_sendTransaction') {
            sentTransaction = true
            return `0x${'bb'.repeat(32)}`
          }
          if (args.method === 'eth_call') {
            const configuredState =
              typeof options.state === 'function'
                ? await options.state(sentTransaction)
                : options.state
            const state = configuredState ?? { settled: 100n, deposit: 1_000n, closeRequestedAt: 0 }
            const data = (args.params as [{ data?: Hex }])[0].data
            const getChannelSelector = options.descriptor
              ? encodeFunctionData({
                  abi: escrowAbi,
                  functionName: 'getChannel',
                  args: [options.descriptor],
                }).slice(0, 10)
              : undefined
            if (data && getChannelSelector && data.slice(0, 10) === getChannelSelector)
              return encodeFunctionResult({
                abi: escrowAbi,
                functionName: 'getChannel',
                result: { descriptor: options.descriptor!, state },
              })
            return encodeFunctionResult({
              abi: escrowAbi,
              functionName: 'getChannelState',
              result: state,
            })
          }
          throw new Error(`unexpected rpc request: ${args.method}`)
        },
      },
      { retryCount: 0 },
    ),
  })
}

function createStateClient(
  account: typeof payer | null = payer,
  state: ChainState = {
    settled: 0n,
    deposit: 1_000n,
    closeRequestedAt: 0,
  },
) {
  return createClient({
    ...(account ? { account } : {}),
    chain: testChain,
    transport: custom(
      {
        async request(args) {
          if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
          if (args.method === 'eth_call')
            return encodeFunctionResult({
              abi: escrowAbi,
              functionName: 'getChannelState',
              result: state,
            })
          if (args.method === 'eth_getTransactionCount') return '0x0'
          if (args.method === 'eth_estimateGas') return '0x5208'
          if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
          if (args.method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
          throw new Error(`unexpected rpc request: ${args.method}`)
        },
      },
      { retryCount: 0 },
    ),
  })
}

function createServer(parameters: Partial<session.Parameters> = {}) {
  const rawStore = Store.memory()
  const rpcCalls: RpcCall[] = []
  const serverClient = createServerClient(rpcCalls)
  const method = session({
    amount: '1',
    chainId,
    currency: token,
    decimals: 0,
    recipient: payee,
    store: rawStore,
    unitType: 'request',
    getClient: () => serverClient,
    ...parameters,
  })
  return { method, store: channelStore(rawStore), rpcCalls }
}

function makeChallenge(
  channelId?: Hex,
  options: { operator?: Address | undefined } = {},
): Challenge.Challenge<SessionRequest, 'session', 'tempo'> {
  return {
    id: 'challenge-id',
    realm: 'api.example.com',
    method: 'tempo',
    intent: 'session',
    request: makeRequest(channelId, options),
  } as Challenge.Challenge<SessionRequest, 'session', 'tempo'>
}

function makeRequest(
  channelId?: Hex,
  options: { operator?: Address | undefined } = {},
): SessionRequest {
  return {
    amount: '100',
    currency: token,
    recipient: payee,
    unitType: 'request',
    methodDetails: {
      chainId,
      escrowContract: tip20ChannelEscrow,
      ...(channelId && { channelId }),
      ...(options.operator ? { operator: options.operator } : {}),
    },
  }
}

type VerifyRequest = Parameters<NonNullable<ReturnType<typeof session>['broadcast']>>[0]['request']

function verifyRequest(
  channelId?: Hex,
  options: { operator?: Address | undefined } = {},
): VerifyRequest {
  // `verify()` receives the HMAC-bound canonical challenge request. The public
  // request schema input still includes parse-only fields like `decimals`, so
  // keep this test bridge in one place instead of casting every verification.
  return makeRequest(channelId, options) as unknown as VerifyRequest
}

function verifyRequestWithFeePayer(channelId: Hex, feePayer: typeof payer): VerifyRequest {
  const request = makeRequest(channelId)
  return {
    ...request,
    feePayer,
    methodDetails: {
      ...request.methodDetails,
      feePayer: true,
    },
  } as unknown as VerifyRequest
}

function sourceFor(account = payer): string {
  return `did:pkh:eip155:${chainId}:${account.address}`
}

function voucherCredential(payload: SessionCredentialPayload, channelId: Hex) {
  return {
    challenge: makeChallenge(channelId),
    payload,
    source: sourceFor(),
  }
}

let saltCounter = 0

async function createOpenPayload(
  parameters: {
    deposit?: bigint | undefined
    initialAmount?: bigint | undefined
    escrow?: Address | undefined
    account?: typeof payer | undefined
    operator?: Address | undefined
    authorizedSigner?: Address | undefined
    feeToken?: Address | undefined
    salt?: Hex | undefined
  } = {},
): Promise<Extract<SessionCredentialPayload, { action: 'open' }>> {
  const account = parameters.account ?? payer
  const escrow = parameters.escrow ?? tip20ChannelEscrow
  const initialAmount = Types.uint96(parameters.initialAmount ?? 100n)
  const deposit = Types.uint96(parameters.deposit ?? 1_000n)
  const salt = parameters.salt ?? (`0x${(++saltCounter).toString(16).padStart(64, '0')}` as Hex)
  const operator = parameters.operator ?? zeroAddress
  const authorizedSigner = parameters.authorizedSigner ?? account.address
  const data = encodeFunctionData({
    abi: escrowAbi,
    functionName: 'open',
    args: [payee, operator, token, deposit, salt, authorizedSigner],
  })
  const signingClient = createSigningClient(account)
  const envelope = TxEnvelopeTempo.from({
    chainId,
    calls: [{ to: escrow, data }],
    feeToken: parameters.feeToken ?? token,
    nonce: 0n,
  })
  const transaction = TxEnvelopeTempo.serialize(envelope, {
    signature: SignatureEnvelope.from(
      await account.sign({ hash: TxEnvelopeTempo.getSignPayload(envelope) }),
    ),
  }) as Hex
  const expiringNonceHash = Channel.computeExpiringNonceHash(
    Transaction.deserialize(
      transaction as Transaction.TransactionSerializedTempo,
    ) as Channel.ExpiringNonceTransaction,
    { sender: account.address },
  )
  const descriptor = {
    payer: account.address,
    payee,
    operator,
    token,
    salt,
    authorizedSigner,
    expiringNonceHash,
  } satisfies Channel.ChannelDescriptor
  const channelId = Channel.computeId({ ...descriptor, chainId, escrow })
  const signature = await Voucher.signVoucher(
    signingClient,
    account,
    { channelId, cumulativeAmount: initialAmount },
    escrow,
    chainId,
  )
  return {
    action: 'open',
    type: 'transaction',
    channelId,
    transaction,
    signature,
    descriptor,
    cumulativeAmount: initialAmount.toString(),
    authorizedSigner: descriptor.authorizedSigner,
  }
}

function sponsorTransaction(
  serializedTransaction: Hex,
  options: { gas?: bigint | undefined } = {},
): Hex {
  const transaction = Transaction.deserialize(
    serializedTransaction as Transaction.TransactionSerializedTempo,
  )
  const envelope = TxEnvelopeTempo.from({
    ...transaction,
    feePayerSignature: null,
    gas: options.gas ?? 100_000n,
    maxFeePerGas: 1n,
    maxPriorityFeePerGas: 1n,
    nonceKey: maxUint256,
    validBefore: Math.floor(Date.now() / 1_000) + 600,
  } as never)
  return TxEnvelopeTempo.serialize(envelope, {
    signature: Secp256k1.sign({
      payload: TxEnvelopeTempo.getSignPayload(envelope),
      privateKey: payerPrivateKey,
    }),
  }) as Hex
}

async function createSponsoredOpenPayload(
  feeToken?: Address | undefined,
): Promise<Extract<SessionCredentialPayload, { action: 'open' }>> {
  const payload = await createOpenPayload({ feeToken })
  const transaction = sponsorTransaction(payload.transaction)
  const signed = Transaction.deserialize(transaction as Transaction.TransactionSerializedTempo)
  const expiringNonceHash = Channel.computeExpiringNonceHash(
    Channel.transactionForExpiringNonceHash({ feePayer: true, transaction: signed }),
    { sender: payer.address },
  )
  const descriptor = { ...payload.descriptor, expiringNonceHash }
  const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
  const signature = await Voucher.signVoucher(
    createSigningClient(),
    payer,
    { channelId, cumulativeAmount: BigInt(payload.cumulativeAmount) },
    tip20ChannelEscrow,
    chainId,
  )
  return { ...payload, channelId, transaction, signature, descriptor }
}

function transactionReceipt(logs: readonly Record<string, unknown>[]) {
  return {
    blockHash: `0x${'01'.repeat(32)}`,
    blockNumber: '0x1',
    contractAddress: null,
    cumulativeGasUsed: '0x1',
    effectiveGasPrice: '0x1',
    from: payer.address,
    gasUsed: '0x1',
    logs,
    logsBloom: `0x${'00'.repeat(256)}`,
    status: '0x1',
    to: tip20ChannelEscrow,
    transactionHash: `0x${'aa'.repeat(32)}`,
    transactionIndex: '0x0',
    type: '0x76',
  }
}

function openedLog(
  payload: Extract<SessionCredentialPayload, { action: 'open' }>,
  deposit = 1_000n,
) {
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
        payload.descriptor.operator,
        payload.descriptor.token,
        payload.descriptor.authorizedSigner,
        payload.descriptor.salt,
        payload.descriptor.expiringNonceHash,
        deposit,
      ],
    ),
    topics: encodeEventTopics({
      abi: escrowAbi,
      eventName: 'ChannelOpened',
      args: {
        channelId: payload.channelId,
        payer: payload.descriptor.payer,
        payee: payload.descriptor.payee,
      },
    }),
  }
}

function settledLog(channelId: Hex, newSettled: bigint, deltaPaid = newSettled) {
  return {
    address: tip20ChannelEscrow,
    data: encodeAbiParameters(
      [{ type: 'uint96' }, { type: 'uint96' }, { type: 'uint96' }],
      [newSettled, deltaPaid, newSettled],
    ),
    topics: encodeEventTopics({
      abi: escrowAbi,
      eventName: 'Settled',
      args: { channelId, payer: payer.address, payee: payer.address },
    }),
  }
}

function closedLog(channelId: Hex, settledToPayee: bigint, refundedToPayer: bigint) {
  return {
    address: tip20ChannelEscrow,
    data: encodeAbiParameters(
      [{ type: 'uint96' }, { type: 'uint96' }],
      [settledToPayee, refundedToPayer],
    ),
    topics: encodeEventTopics({
      abi: escrowAbi,
      eventName: 'ChannelClosed',
      args: { channelId, payer: payer.address, payee: payer.address },
    }),
  }
}

function topUpLog(
  payload: Extract<SessionCredentialPayload, { action: 'topUp' }>,
  newDeposit: bigint,
) {
  return {
    address: tip20ChannelEscrow,
    data: encodeAbiParameters([{ type: 'uint96' }, { type: 'uint96' }], [1_000n, newDeposit]),
    topics: encodeEventTopics({
      abi: escrowAbi,
      eventName: 'TopUp',
      args: { channelId: payload.channelId, payer: payer.address, payee },
    }),
  }
}

async function createTopUpPayload(
  descriptor: Channel.ChannelDescriptor,
  additionalDeposit = 500n,
): Promise<Extract<SessionCredentialPayload, { action: 'topUp' }>> {
  const data = encodeFunctionData({
    abi: escrowAbi,
    functionName: 'topUp',
    args: [descriptor, Types.uint96(additionalDeposit)],
  })
  const transaction = (await Transaction.serialize({
    chainId,
    calls: [{ to: tip20ChannelEscrow, data }],
    feeToken: token,
    nonce: 0,
  })) as Hex
  const channelId = Channel.computeId({ ...descriptor, chainId, escrow: tip20ChannelEscrow })
  return {
    action: 'topUp',
    type: 'transaction',
    channelId,
    descriptor,
    transaction,
    additionalDeposit: additionalDeposit.toString(),
  }
}

async function persistPrecompileChannel(
  store: ChannelStore.ChannelStore,
  payload: Extract<SessionCredentialPayload, { action: 'open' }>,
  overrides: Partial<ChannelStore.State> = {},
) {
  await store.updateChannel(payload.channelId, () => ({
    backend: 'precompile',
    channelId: payload.channelId,
    chainId,
    escrowContract: tip20ChannelEscrow,
    closeRequestedAt: 0n,
    payer: payload.descriptor.payer,
    payee,
    token,
    authorizedSigner: payload.descriptor.authorizedSigner,
    deposit: 1_000n,
    settledOnChain: 0n,
    highestVoucherAmount: BigInt(payload.cumulativeAmount),
    highestVoucher: {
      channelId: payload.channelId,
      cumulativeAmount: BigInt(payload.cumulativeAmount),
      signature: payload.signature,
    },
    spent: 0n,
    units: 0,
    finalized: false,
    createdAt: new Date(0).toISOString(),
    descriptor: payload.descriptor,
    operator: payload.descriptor.operator,
    salt: payload.descriptor.salt,
    expiringNonceHash: payload.descriptor.expiringNonceHash,
    ...overrides,
  }))
}

describe('precompile server session unit guardrails', () => {
  test.each([payer.address, wrongPayer.address])(
    'binds open source to the payer, not its delegated signer (%s)',
    async (source) => {
      const rawStore = Store.memory()
      const store = ChannelStore.fromStore(rawStore as never)
      const payload = await createOpenPayload({ authorizedSigner: wrongPayer.address })
      payload.signature = await Voucher.signVoucher(
        createSigningClient(wrongPayer),
        wrongPayer,
        { channelId: payload.channelId, cumulativeAmount: 100n },
        tip20ChannelEscrow,
        chainId,
      )
      const method = session({
        amount: '100',
        chainId,
        currency: token,
        decimals: 0,
        recipient: payee,
        store: rawStore,
        unitType: 'request',
        getClient: () =>
          createServerClient([], payer, payload.channelId, {
            descriptor: payload.descriptor,
            receipt: transactionReceipt([openedLog(payload)]),
            state: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
          }),
      })
      const verification = validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(payload.channelId),
          payload,
          source: `did:pkh:eip155:${chainId}:${source}`,
        },
        request: verifyRequest(payload.channelId),
      })
      if (source === wrongPayer.address) {
        await expect(verification).rejects.toThrow(
          'credential source does not match transaction payer',
        )
        expect(await store.getChannel(payload.channelId)).toBeNull()
      } else await expect(verification).resolves.toMatchObject({ channelId: payload.channelId })
    },
  )
  test('request emits addresses in lowercase hex', async () => {
    const checksummed = getAddress('0x742d35cc6634c0532925a3b844bc9e7595f8fe00')
    const { method } = createServer({
      escrowContract: checksummed,
      feeToken: checksummed,
    })

    const challengeRequest = (await method.request!({
      credential: null,
      request: {
        amount: '1',
        currency: checksummed,
        decimals: 0,
        recipient: checksummed,
        operator: checksummed,
        unitType: 'request',
      },
    } as never)) as Record<string, unknown>

    for (const field of ['currency', 'recipient', 'escrowContract', 'operator', 'feeToken'])
      expect(challengeRequest[field], field).toBe(checksummed.toLowerCase())
  })

  test('request marks TIP-1034 session challenges', async () => {
    const { method } = createServer()

    const challengeRequest = await method.request!({
      credential: null,
      request: {
        amount: '1',
        currency: token,
        decimals: 0,
        recipient: payee,
        unitType: 'request',
      },
    } as never)

    expect(challengeRequest.sessionProtocol).toBe(Constants.SessionProtocols.v2)
  })

  test('request normalizes fee-payer to boolean for challenge issuance and account for verification', async () => {
    const { method } = createServer({ feePayer: wrongPayer })

    const challengeRequest = await method.request!({
      credential: null,
      request: {
        amount: '1',
        currency: token,
        decimals: 0,
        recipient: payee,
        unitType: 'request',
      },
    } as never)
    expect(challengeRequest.feePayer).toBe(true)

    const verificationRequest = await method.request!({
      credential: { challenge: {}, payload: {} } as never,
      request: {
        amount: '1',
        currency: token,
        decimals: 0,
        feePayer: payer,
        recipient: payee,
        unitType: 'request',
      },
    } as never)
    expect(verificationRequest.feePayer).toBe(payer)
  })

  test('request allows callers to explicitly disable precompile fee-payer', async () => {
    const { method } = createServer({ feePayer: wrongPayer })

    const challengeRequest = await method.request!({
      credential: null,
      request: {
        amount: '1',
        currency: token,
        decimals: 0,
        feePayer: false,
        recipient: payee,
        unitType: 'request',
      },
    } as never)
    expect(challengeRequest.feePayer).toBeUndefined()

    const verificationRequest = await method.request!({
      credential: { challenge: {}, payload: {} } as never,
      request: {
        amount: '1',
        currency: token,
        decimals: 0,
        feePayer: false,
        recipient: payee,
        unitType: 'request',
      },
    } as never)
    expect(verificationRequest.feePayer).toBe(false)
  })

  test('request returns a server session snapshot for a known precompile channel', async () => {
    const { method, store } = createServer()
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    const highestVoucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(250n),
      chainId,
    )
    if (highestVoucher.action !== 'voucher') throw new Error('expected voucher payload')
    await persistPrecompileChannel(store, openPayload, {
      highestVoucherAmount: 250n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 250n,
        signature: highestVoucher.signature,
      },
      spent: 200n,
      units: 2,
    })

    const request = await method.request!({
      credential: {
        challenge: {},
        payload: {},
      } as never,
      request: {
        amount: '1',
        channelId: openPayload.channelId,
        currency: token,
        decimals: 0,
        recipient: payee,
        unitType: 'request',
      },
    } as never)

    expect(request.sessionSnapshot).toEqual({
      acceptedCumulative: '250',
      chainId,
      channelId: openPayload.channelId,
      closeRequestedAt: undefined,
      deposit: '1000',
      descriptor: openPayload.descriptor,
      escrow: tip20ChannelEscrow,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: '250',
        signature: highestVoucher.signature,
      },
      requiredCumulative: '201',
      settled: '0',
      spent: '200',
      units: 2,
    })
  })

  test('request can resolve a server session snapshot from request identity', async () => {
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    const highestVoucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(250n),
      chainId,
    )
    if (highestVoucher.action !== 'voucher') throw new Error('expected voucher payload')
    const { method, store } = createServer({
      resolveChannelId({ request, credential, paymentRequest, store: hookStore }) {
        expect(request?.headers.get('cookie')).toBe('sid=session-1')
        expect(credential).toBeNull()
        expect(paymentRequest.unitType).toBe('request')
        expect(hookStore).toBe(store)
        return openPayload.channelId
      },
    })
    await persistPrecompileChannel(store, openPayload, {
      highestVoucherAmount: 250n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 250n,
        signature: highestVoucher.signature,
      },
      spent: 200n,
      units: 2,
    })

    const request = await method.request!({
      capturedRequest: {
        hasBody: false,
        headers: new Headers({ cookie: 'sid=session-1' }),
        method: 'GET',
        url: new URL('https://api.example.com/resource'),
      },
      credential: null,
      request: {
        amount: '1',
        currency: token,
        decimals: 0,
        recipient: payee,
        unitType: 'request',
      },
    } as never)

    expect(request.sessionSnapshot).toMatchObject({
      channelId: openPayload.channelId,
      descriptor: openPayload.descriptor,
      requiredCumulative: '251',
      spent: '200',
    })
  })

  test('request advances reusable content hints by the configured minimum voucher delta', async () => {
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    const highestVoucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(250n),
      chainId,
    )
    if (highestVoucher.action !== 'voucher') throw new Error('expected voucher payload')
    const { method, store } = createServer({ minVoucherDelta: '5' })
    await persistPrecompileChannel(store, openPayload, {
      highestVoucherAmount: 250n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 250n,
        signature: highestVoucher.signature,
      },
      spent: 200n,
    })

    const request = await method.request!({
      capturedRequest: {
        hasBody: false,
        headers: new Headers(),
        method: 'GET',
        url: new URL('https://api.example.com/resource'),
      },
      credential: null,
      request: {
        amount: '1',
        channelId: openPayload.channelId,
        currency: token,
        decimals: 0,
        recipient: payee,
        unitType: 'request',
      },
    } as never)

    expect(request.sessionSnapshot).toMatchObject({
      acceptedCumulative: '250',
      requiredCumulative: '255',
      spent: '200',
    })
  })

  test('request prefers explicit channel ID over custom channel resolver', async () => {
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    const { method, store } = createServer({
      resolveChannelId() {
        throw new Error('unexpected resolver call')
      },
    })
    await persistPrecompileChannel(store, openPayload)

    const request = await method.request!({
      credential: null,
      request: {
        amount: '1',
        channelId: openPayload.channelId,
        currency: token,
        decimals: 0,
        recipient: payee,
        unitType: 'request',
      },
    } as never)

    expect(request.sessionSnapshot?.channelId).toBe(openPayload.channelId)
  })

  test('request uses zero effective amount for non-content snapshot hints', async () => {
    const { method, store } = createServer()
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    const highestVoucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(250n),
      chainId,
    )
    if (highestVoucher.action !== 'voucher') throw new Error('expected voucher payload')
    await persistPrecompileChannel(store, openPayload, {
      highestVoucherAmount: 250n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 250n,
        signature: highestVoucher.signature,
      },
      spent: 250n,
      units: 2,
    })

    const request = await method.request!({
      capturedRequest: {
        hasBody: false,
        headers: new Headers(),
        method: 'HEAD',
        url: new URL('https://api.example.com/resource'),
      },
      credential: {
        challenge: {},
        payload: {},
      } as never,
      request: {
        amount: '1',
        channelId: openPayload.channelId,
        currency: token,
        decimals: 0,
        recipient: payee,
        unitType: 'request',
      },
    } as never)

    expect(request.sessionSnapshot).toMatchObject({
      acceptedCumulative: '250',
      requiredCumulative: '250',
      spent: '250',
    })
  })

  test('request throws when resolved precompile client chain mismatches requested chain', async () => {
    const { method } = createServer({ chainId: 1 })

    await expect(
      method.request!({
        credential: null,
        request: {
          amount: '1',
          chainId: 1,
          currency: token,
          decimals: 0,
          recipient: payee,
          unitType: 'request',
        },
      } as never),
    ).rejects.toThrow('Client not configured with chainId 1.')
  })

  test('fully validates a session credential without broadcasting or changing channel state', async () => {
    const { method, rpcCalls, store } = createServer()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload)
    const payload = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(200n),
      chainId,
    )

    const validation = await method.validate!({
      credential: {
        challenge: makeChallenge(openPayload.channelId),
        payload,
        source: sourceFor(),
      },
      request: verifyRequest(openPayload.channelId),
    })

    await method.validate!({
      credential: {
        challenge: makeChallenge(openPayload.channelId),
        payload,
        source: sourceFor(),
      },
      request: verifyRequest(openPayload.channelId),
    })

    expect(validation.details).toEqual({ action: 'voucher', channelId: openPayload.channelId })
    expect(await store.getChannel(openPayload.channelId)).toMatchObject({
      highestVoucherAmount: 100n,
      spent: 0n,
      units: 0,
    })
    expect(rpcCalls.map(({ method }) => method)).toEqual(['eth_call'])
    expect(rpcCalls.map(({ method }) => method)).not.toContain('eth_sendRawTransaction')
    expect(rpcCalls.map(({ method }) => method)).not.toContain('eth_sendRawTransactionSync')
  })

  test('simulates unsponsored open and top-up credentials during validation', async () => {
    const { method, rpcCalls, store } = createServer()
    const openPayload = await createOpenPayload()

    await method.validate!({
      credential: { challenge: makeChallenge(openPayload.channelId), payload: openPayload },
      request: verifyRequest(openPayload.channelId),
    })
    await persistPrecompileChannel(store, openPayload)
    const topUpPayload = await createTopUpPayload(openPayload.descriptor, 100n)

    await method.validate!({
      credential: { challenge: makeChallenge(topUpPayload.channelId), payload: topUpPayload },
      request: verifyRequest(topUpPayload.channelId),
    })

    expect(rpcCalls.map(({ method }) => method)).toEqual(['eth_call', 'eth_call', 'eth_call'])
    expect(await store.getChannel(openPayload.channelId)).toMatchObject({
      deposit: 1_000n,
      highestVoucherAmount: 100n,
    })
  })

  test('does not simulate sponsored credentials during validation but checks top-up state', async () => {
    const { method, rpcCalls, store } = createServer({ feePayer: payer })
    const openPayload = await createSponsoredOpenPayload()

    await method.validate!({
      credential: { challenge: makeChallenge(openPayload.channelId), payload: openPayload },
      request: verifyRequestWithFeePayer(openPayload.channelId, payer),
    })
    await persistPrecompileChannel(store, openPayload)
    const topUpPayload = await createTopUpPayload(openPayload.descriptor, 100n)
    topUpPayload.transaction = sponsorTransaction(topUpPayload.transaction)

    await method.validate!({
      credential: { challenge: makeChallenge(topUpPayload.channelId), payload: topUpPayload },
      request: verifyRequestWithFeePayer(topUpPayload.channelId, payer),
    })

    expect(rpcCalls.map(({ method }) => method)).toEqual(['eth_call'])
    expect(await store.getChannel(openPayload.channelId)).toMatchObject({
      deposit: 1_000n,
      highestVoucherAmount: 100n,
    })
  })

  test('advertises and accepts a configured fee token for sponsored credentials', async () => {
    const feeToken = '0x0000000000000000000000000000000000000005' as Address
    const { method, rpcCalls } = createServer({ feePayer: payer, feeToken })
    const payload = await createSponsoredOpenPayload(feeToken)
    const request = Methods.session.schema.request.parse(
      await method.request!({
        credential: null,
        request: {
          amount: '100',
          currency: token,
          decimals: 0,
          recipient: payee,
          unitType: 'request',
        },
      } as never),
    )

    await method.validate!({
      credential: {
        challenge: { ...makeChallenge(payload.channelId), request },
        payload,
      },
      request: request as unknown as VerifyRequest,
    })

    expect(request.methodDetails.feeToken).toBe(feeToken)

    // Older direct clients use the payment currency as the sponsored fee token.
    const legacyPayload = await createSponsoredOpenPayload(token)
    await method.validate!({
      credential: {
        challenge: { ...makeChallenge(legacyPayload.channelId), request },
        payload: legacyPayload,
      },
      request: request as unknown as VerifyRequest,
    })

    expect(rpcCalls).toEqual([])
  })

  test('rejects sponsored credentials that exceed the fee-payer policy during validation', async () => {
    const { method, rpcCalls } = createServer({
      feePayer: payer,
      feePayerPolicy: { maxGas: 1n },
    })
    const payload = await createSponsoredOpenPayload()

    payload.transaction = sponsorTransaction(payload.transaction, { gas: 2n })

    await expect(
      method.validate!({
        credential: { challenge: makeChallenge(payload.channelId), payload },
        request: verifyRequestWithFeePayer(payload.channelId, payer),
      }),
    ).rejects.toThrow(/fee-sponsored transaction gas exceeds sponsor policy/)
    expect(rpcCalls).toEqual([])
  })

  test('validates close credentials without marking the channel pending', async () => {
    const { method, rpcCalls, store } = createServer()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, { payee: payer.address })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )

    await method.validate!({
      credential: voucherCredential(payload, openPayload.channelId),
      request: verifyRequest(openPayload.channelId),
    })

    expect((await store.getChannel(openPayload.channelId))?.closeRequestedAt).toBe(0n)
    expect(rpcCalls.map(({ method }) => method)).toEqual(['eth_call'])
  })

  test.each([
    { commitment: zeroHash, accepted: true },
    { commitment: `0x${'11'.repeat(32)}` as Hex, accepted: false },
    { commitment: undefined, accepted: false },
  ] as const)(
    'accepts a distinct payer close authorization only while its root key is active (%o)',
    async ({ commitment, accepted }) => {
      const rawStore = Store.memory()
      const store = channelStore(rawStore)
      const openPayload = await createOpenPayload({ authorizedSigner: wrongPayer.address })
      await persistPrecompileChannel(store, openPayload, { payee: payer.address })
      const authorization = { channelId: openPayload.channelId, cumulativeAmount: 100n }
      const signature = await Voucher.signVoucher(
        createSigningClient(wrongPayer),
        wrongPayer,
        authorization,
        tip20ChannelEscrow,
        chainId,
      )
      const closeSignature = await Voucher.signCloseAuthorization(
        createSigningClient(),
        payer,
        authorization,
        tip20ChannelEscrow,
        chainId,
      )
      const commitmentSelector = toFunctionSelector('getConfigCommitment(address)')
      const commitmentReads: Hex[] = []
      const inner = createServerClient()
      const client = createClient({
        account: payer,
        chain: testChain,
        transport: custom(
          {
            async request(args) {
              const call = (args.params as [{ data?: Hex }] | undefined)?.[0]
              if (args.method === 'eth_call' && call?.data?.startsWith(commitmentSelector)) {
                commitmentReads.push(call.data)
                if (!commitment) throw new Error('rpc unavailable')
                return encodeAbiParameters([{ type: 'bytes32' }], [commitment])
              }
              return inner.request(args as never)
            },
          },
          { retryCount: 0 },
        ),
      })
      const method = session({
        amount: '1',
        chainId,
        currency: token,
        decimals: 0,
        recipient: payee,
        store: rawStore,
        unitType: 'request',
        getClient: () => client,
      })
      const validation = method.validate!({
        credential: voucherCredential(
          {
            action: 'close',
            channelId: openPayload.channelId,
            closeSignature,
            cumulativeAmount: '100',
            descriptor: openPayload.descriptor,
            signature,
          },
          openPayload.channelId,
        ),
        request: verifyRequest(openPayload.channelId),
      })

      if (accepted)
        await expect(validation).resolves.toMatchObject({ details: { action: 'close' } })
      else if (commitment)
        await expect(validation).rejects.toThrow(/invalid close authorization signature/)
      // A failed read surfaces its own error instead of an invalid-signature rejection.
      else await expect(validation).rejects.toThrow(/rpc unavailable/)
      expect(commitmentReads).toHaveLength(1)
    },
  )

  test('accepts a voucher signer close authorization without reading the payer config', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ authorizedSigner: wrongPayer.address })
    await persistPrecompileChannel(store, openPayload, { payee: payer.address })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(wrongPayer),
      wrongPayer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )
    const rpcCalls: RpcCall[] = []
    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () => createServerClient(rpcCalls),
    })

    await method.validate!({
      credential: voucherCredential(payload, openPayload.channelId),
      request: verifyRequest(openPayload.channelId),
    })
    expect(rpcCalls.map(({ method }) => method)).toEqual(['eth_call'])
  })

  test('rejects a voucher rewritten as a close credential before reading chain state', async () => {
    const { method, rpcCalls, store } = createServer()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, { payee: payer.address })
    const voucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )
    const payload = {
      ...voucher,
      action: 'close' as const,
      closeSignature: voucher.signature,
    }

    await expect(
      method.validate!({
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/invalid close authorization signature/)

    expect(rpcCalls).toEqual([])
  })

  test('allows a payer-authorized close when the voucher equals the settled amount', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      settledOnChain: 100n,
      spent: 100n,
    })
    const method = session({
      account: payer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createStateClient(payer, { settled: 100n, deposit: 1_000n, closeRequestedAt: 0 }),
    })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )

    await expect(
      method.validate!({
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).resolves.toBeDefined()
  })

  test('rejects open transactions targeting the wrong address', async () => {
    const { method } = createServer()
    const payload = await createOpenPayload({ escrow: wrongTarget })

    await expect(
      validateAndBroadcast(method, {
        credential: { challenge: makeChallenge(payload.channelId), payload },
        request: verifyRequest(payload.channelId),
      }),
    ).rejects.toThrow(/descriptor does not match channelId|wrong address/)
  })

  test('rejects smuggled extra calls in open transactions', async () => {
    const { method } = createServer()
    const payload = await createOpenPayload()
    const tampered = await createOpenPayload()

    // Reuse a valid descriptor/signature, but submit a transaction whose calls
    // do not correspond to that descriptor. This exercises the same one-call /
    // smuggling guard as legacy server session tests without requiring a live
    // chain-backed precompile.
    const smuggled = { ...payload, transaction: tampered.transaction }

    await expect(
      validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(payload.channelId),
          payload: smuggled,
        },
        request: verifyRequest(payload.channelId),
      }),
    ).rejects.toThrow(/does not match/)
  })

  test('rejects descriptors that do not match the challenge channel ID', async () => {
    const { method } = createServer()
    const payload = await createOpenPayload()
    const badDescriptor = {
      ...payload.descriptor,
      token: '0x0000000000000000000000000000000000000005' as Address,
    }

    await expect(
      validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(payload.channelId),
          payload: { ...payload, descriptor: badDescriptor },
        },
        request: verifyRequest(payload.channelId),
      }),
    ).rejects.toThrow(/descriptor does not match channelId/)
  })

  test('rejects invalid initial voucher signatures', async () => {
    const { method } = createServer()
    const payload = await createOpenPayload()
    const badSignaturePayload = {
      ...payload,
      signature: (await createOpenPayload({ account: wrongPayer })).signature,
    }

    await expect(
      validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(payload.channelId),
          payload: badSignaturePayload,
        },
        request: verifyRequest(payload.channelId),
      }),
    ).rejects.toThrow(/invalid voucher signature/)
  })

  test('rejects missing precompile descriptors with a verification error', async () => {
    const { method } = createServer()
    const payload = await createOpenPayload()
    const { descriptor: _descriptor, ...payloadWithoutDescriptor } = payload

    await expect(
      validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(payload.channelId),
          payload: payloadWithoutDescriptor,
        },
        request: verifyRequest(payload.channelId),
      }),
    ).rejects.toThrow(/descriptor required for TIP-1034 session action/)
  })

  test('rejects uint96 overflow in credential amount parsing', async () => {
    const { method } = createServer()
    const payload = await createOpenPayload()

    await expect(
      validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(payload.channelId),
          payload: { ...payload, cumulativeAmount: (1n << 96n).toString() },
        },
        request: verifyRequest(payload.channelId),
      }),
    ).rejects.toThrow(/outside uint96 bounds/)
  })

  test('rejects settle when no account is available', async () => {
    const { store } = createServer()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload)

    const { settle } = await import('./Session.js')
    await expect(
      settle(store, createServerClient([], null), openPayload.channelId),
    ).rejects.toThrow(/no account available/)
  })

  test('rejects settle when sender is not the channel payee or operator', async () => {
    const { store } = createServer()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload)

    const { settle } = await import('./Session.js')
    await expect(
      settle(store, createServerClient([], wrongPayer), openPayload.channelId),
    ).rejects.toThrow(/tx sender .* is not the channel payee/)
  })

  test('accepts settle sender matching a nonzero precompile operator', async () => {
    const { store } = createServer()
    const openPayload = await createOpenPayload({
      operator: wrongPayer.address,
    })
    await persistPrecompileChannel(store, openPayload, { spent: 100n })

    const { settle } = await import('./Session.js')
    const client = createClient({
      account: wrongPayer,
      chain: testChain,
      transport: custom(
        {
          async request(args) {
            if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
            throw new Error(`unexpected rpc request: ${args.method}`)
          },
        },
        { retryCount: 0 },
      ),
    })
    await expect(settle(store, client, openPayload.channelId)).rejects.toThrow(
      /eth_getTransactionCount/,
    )
  })

  test('precompile settle fee payer options still enforce payee sender policy', async () => {
    const { store } = createServer()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload)

    const { settle } = await import('./Session.js')
    await expect(
      settle(store, createServerClient([], payer), openPayload.channelId, {
        feePayer: wrongPayer,
      }),
    ).rejects.toThrow(/tx sender .* is not the channel payee/)
  })

  test('accepts precompile settle fee token options', async () => {
    const { store } = createServer()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 100n,
    })
    const client = createClient({
      account: payer,
      chain: testChain,
      transport: custom(
        {
          async request(args) {
            if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
            if (args.method === 'eth_sendTransaction') throw new Error('sent fee-token settle')
            throw new Error(`unexpected rpc request: ${args.method}`)
          },
        },
        { retryCount: 0 },
      ),
    })

    const { settle } = await import('./Session.js')
    await expect(
      settle(store, client, openPayload.channelId, {
        feeToken: token,
      }),
    ).rejects.toThrow(/eth_getTransactionCount/)
  })

  test('accepts settle account override matching the channel payee', async () => {
    const { store } = createServer()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: wrongPayer.address,
      spent: 100n,
    })
    const client = createClient({
      account: payer,
      chain: testChain,
      transport: custom(
        {
          async request(args) {
            if (args.method === 'eth_sendTransaction') throw new Error('sent settle transaction')
            if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
            throw new Error(`unexpected rpc request: ${args.method}`)
          },
        },
        { retryCount: 0 },
      ),
    })

    const { settle } = await import('./Session.js')
    await expect(
      settle(store, client, openPayload.channelId, {
        account: wrongPayer,
      }),
    ).rejects.toThrow(/eth_getTransactionCount/)
  })

  test('rejects precompile settle fee-payer policy violations', async () => {
    const { store } = createServer()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 100n,
    })

    const { settle } = await import('./Session.js')
    await expect(
      settle(store, createServerClient([], payer), openPayload.channelId, {
        feePayer: wrongPayer,
        feePayerPolicy: { maxGas: 1n },
        feeToken: token,
      }),
    ).rejects.toThrow(/fee-payer policy maxGas exceeded/)
  })

  test('rejects close voucher below local spent', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 150n,
    })
    const method = session({
      account: payer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () => createStateClient(payer),
    })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/close voucher amount must be >= 150 \(spent\)/)
  })

  test('rejects close voucher below on-chain settled', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
    })
    const method = session({
      account: payer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createStateClient(payer, {
          settled: 100n,
          deposit: 1_000n,
          closeRequestedAt: 0,
        }),
    })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(99n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/close voucher amount must be >= 100 \(on-chain settled\)/)
  })

  test('rejects close capture exceeding on-chain precompile deposit', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 100n,
    })
    const method = session({
      account: payer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createStateClient(payer, {
          settled: 0n,
          deposit: 99n,
          closeRequestedAt: 0,
        }),
    })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/close capture amount exceeds on-chain deposit/)
  })

  test('rejects close for locally finalized and pending precompile channels', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )
    const method = session({
      account: payer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () => createStateClient(payer),
    })

    await persistPrecompileChannel(store, openPayload, {
      finalized: true,
      payee: payer.address,
    })
    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/channel is already finalized/)

    await persistPrecompileChannel(store, openPayload, {
      closeRequestedAt: BigInt(Math.floor(Date.now() / 1000)),
      payee: payer.address,
    })
    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/channel has a pending close request/)
  })

  test('accepts valid precompile open with voucher and stores state', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createServerClient([], payer, openPayload.channelId, {
          descriptor: openPayload.descriptor,
          receipt: transactionReceipt([openedLog(openPayload)]),
          state: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
        }),
    })

    const receipt = (await validateAndBroadcast(method, {
      credential: {
        challenge: makeChallenge(openPayload.channelId),
        payload: openPayload,
      },
      request: verifyRequest(openPayload.channelId),
    })) as SessionReceipt

    const stored = await store.getChannel(openPayload.channelId)
    expect(receipt.acceptedCumulative).toBe('100')
    expect(stored?.backend).toBe('precompile')
    expect(stored?.deposit).toBe(1_000n)
    expect(stored?.highestVoucherAmount).toBe(100n)
    if (!stored || !ChannelStore.isPrecompileState(stored))
      throw new Error('expected precompile state')
    expect(stored.descriptor).toEqual({
      ...openPayload.descriptor,
      payer: payer.address.toLowerCase(),
    })
  })

  test('reopening existing precompile channel with higher voucher updates highest voucher only', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, {
      highestVoucherAmount: 100n,
      spent: 75n,
      units: 3,
    })
    const reopenPayload = { ...openPayload, cumulativeAmount: '250' }
    reopenPayload.signature = await Voucher.signVoucher(
      createSigningClient(),
      payer,
      { channelId: openPayload.channelId, cumulativeAmount: 250n },
      tip20ChannelEscrow,
      chainId,
    )
    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createServerClient([], payer, openPayload.channelId, {
          descriptor: openPayload.descriptor,
          receipt: transactionReceipt([openedLog(openPayload)]),
          state: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
        }),
    })

    const receipt = (await validateAndBroadcast(method, {
      credential: {
        challenge: makeChallenge(openPayload.channelId),
        payload: reopenPayload,
      },
      request: verifyRequest(openPayload.channelId),
    })) as SessionReceipt

    const stored = await store.getChannel(openPayload.channelId)
    expect(receipt.acceptedCumulative).toBe('250')
    expect(receipt.spent).toBe('75')
    expect(receipt.units).toBe(3)
    expect(stored?.highestVoucherAmount).toBe(250n)
    expect(stored?.spent).toBe(75n)
    expect(stored?.units).toBe(3)
  })

  test('reopening existing precompile channel with same voucher preserves accounting', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, {
      highestVoucherAmount: 100n,
      spent: 75n,
      units: 3,
    })
    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createServerClient([], payer, openPayload.channelId, {
          descriptor: openPayload.descriptor,
          receipt: transactionReceipt([openedLog(openPayload)]),
          state: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
        }),
    })

    const receipt = (await validateAndBroadcast(method, {
      credential: {
        challenge: makeChallenge(openPayload.channelId),
        payload: openPayload,
      },
      request: verifyRequest(openPayload.channelId),
    })) as SessionReceipt

    const stored = await store.getChannel(openPayload.channelId)
    expect(receipt.acceptedCumulative).toBe('100')
    expect(receipt.spent).toBe('75')
    expect(receipt.units).toBe(3)
    expect(stored?.highestVoucherAmount).toBe(100n)
    expect(stored?.spent).toBe(75n)
    expect(stored?.units).toBe(3)
  })

  test('case-variant precompile channelId does not reset open accounting', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, { spent: 75n, units: 3 })
    const mixedCaseChannelId = openPayload.channelId.replace(/[a-f]/g, (char) =>
      char.toUpperCase(),
    ) as Hex
    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createServerClient([], payer, openPayload.channelId, {
          descriptor: openPayload.descriptor,
          receipt: transactionReceipt([openedLog(openPayload)]),
          state: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
        }),
    })

    const receipt = (await validateAndBroadcast(method, {
      credential: {
        challenge: makeChallenge(mixedCaseChannelId),
        payload: { ...openPayload, channelId: mixedCaseChannelId },
      },
      request: verifyRequest(mixedCaseChannelId),
    })) as SessionReceipt

    const stored = await store.getChannel(openPayload.channelId)
    expect(receipt.spent).toBe('75')
    expect(receipt.units).toBe(3)
    expect(stored?.spent).toBe(75n)
    expect(stored?.units).toBe(3)
  })

  test('uses payer as precompile voucher signer when authorized signer is zero', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({
      authorizedSigner: zeroAddress,
      initialAmount: 100n,
    })
    expect(openPayload.descriptor.authorizedSigner).toBe(zeroAddress)
    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createServerClient([], payer, openPayload.channelId, {
          descriptor: openPayload.descriptor,
          receipt: transactionReceipt([openedLog(openPayload)]),
          state: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
        }),
    })

    const receipt = (await validateAndBroadcast(method, {
      credential: {
        challenge: makeChallenge(openPayload.channelId),
        payload: openPayload,
      },
      request: verifyRequest(openPayload.channelId),
    })) as SessionReceipt

    const stored = await store.getChannel(openPayload.channelId)
    expect(receipt.acceptedCumulative).toBe('100')
    expect(stored?.authorizedSigner?.toLowerCase()).toBe(payer.address.toLowerCase())
  })

  test('accepts precompile top-up and preserves spent accounting', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, {
      deposit: 1_000n,
      spent: 125n,
      units: 4,
    })
    const topUpPayload = await createTopUpPayload(openPayload.descriptor, 500n)
    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createServerClient([], payer, topUpPayload.channelId, {
          receipt: transactionReceipt([topUpLog(topUpPayload, 1_500n)]),
          state: { settled: 0n, deposit: 1_500n, closeRequestedAt: 0 },
        }),
    })

    const receipt = (await validateAndBroadcast(method, {
      credential: {
        challenge: makeChallenge(openPayload.channelId),
        payload: topUpPayload,
      },
      request: verifyRequest(openPayload.channelId),
    })) as SessionReceipt

    const stored = await store.getChannel(openPayload.channelId)
    expect(receipt.spent).toBe('125')
    expect(receipt.units).toBe(4)
    expect(stored?.deposit).toBe(1_500n)
    expect(stored?.spent).toBe(125n)
    expect(stored?.units).toBe(4)
  })

  test('rejects top-up validation when on-chain state has pending close', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, { deposit: 1_000n })
    const topUpPayload = await createTopUpPayload(openPayload.descriptor, 500n)
    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createServerClient([], payer, topUpPayload.channelId, {
          receipt: transactionReceipt([topUpLog(topUpPayload, 1_500n)]),
          state: { settled: 0n, deposit: 1_500n, closeRequestedAt: 1 },
        }),
    })

    await expect(
      method.validate!({
        credential: {
          challenge: makeChallenge(openPayload.channelId),
          payload: topUpPayload,
        },
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/pending close request/)
  })

  test('rejects precompile top-up on unknown channel', async () => {
    const { method } = createServer()
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    const topUpPayload = await createTopUpPayload(openPayload.descriptor, 500n)

    await expect(
      validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(openPayload.channelId),
          payload: topUpPayload,
        },
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/channel not found/)
  })

  test('rejects precompile top-up descriptor mismatches', async () => {
    const { method, store } = createServer()
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload)
    const badDescriptor = { ...openPayload.descriptor, payee: wrongTarget }
    const topUpPayload = await createTopUpPayload(badDescriptor, 500n)

    await expect(
      validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(openPayload.channelId),
          payload: { ...topUpPayload, channelId: openPayload.channelId },
        },
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/descriptor does not match/)
  })

  test.each([payer.address, wrongPayer.address])(
    'verifies delegated vouchers only with payer source %s',
    async (source) => {
      const { method, store } = createServer({ channelStateTtl: Number.MAX_SAFE_INTEGER })
      const openPayload = await createOpenPayload({ authorizedSigner: wrongPayer.address })
      await persistPrecompileChannel(store, openPayload, { highestVoucherAmount: 100n })
      const voucher = await ClientOps.createVoucherPayload(
        createSigningClient(wrongPayer),
        wrongPayer,
        openPayload.descriptor,
        Types.uint96(250n),
        chainId,
      )
      const verification = validateAndBroadcast(method, {
        credential: {
          ...voucherCredential(voucher, openPayload.channelId),
          source: `did:pkh:eip155:${chainId}:${source}`,
        },
        request: verifyRequest(openPayload.channelId),
      })
      if (source === payer.address) {
        await expect(verification).resolves.toMatchObject({ acceptedCumulative: '250' })
        expect((await store.getChannel(openPayload.channelId))?.highestVoucherAmount).toBe(250n)
      } else {
        await expect(verification).rejects.toThrow('credential source does not match channel payer')
        expect((await store.getChannel(openPayload.channelId))?.highestVoucherAmount).toBe(100n)
      }
    },
  )

  test('accepts increasing precompile voucher and stores accounting state', async () => {
    const { method, store } = createServer({ channelStateTtl: Number.MAX_SAFE_INTEGER })
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, {
      highestVoucherAmount: 100n,
      spent: 100n,
      units: 1,
    })
    const voucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(250n),
      chainId,
    )

    const receipt = (await validateAndBroadcast(method, {
      credential: voucherCredential(voucher, openPayload.channelId),
      request: verifyRequest(openPayload.channelId),
    })) as SessionReceipt

    const stored = await store.getChannel(openPayload.channelId)
    expect(receipt.acceptedCumulative).toBe('250')
    expect(receipt.spent).toBe('100')
    expect(receipt.units).toBe(1)
    expect(stored?.highestVoucherAmount).toBe(250n)
    expect(stored?.spent).toBe(100n)
    expect(stored?.units).toBe(1)
  })

  test('accepts exact precompile voucher replay idempotently', async () => {
    const { method, store } = createServer({ channelStateTtl: Number.MAX_SAFE_INTEGER })
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    const voucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(250n),
      chainId,
    )
    if (voucher.action !== 'voucher') throw new Error('expected voucher payload')
    await persistPrecompileChannel(store, openPayload, {
      highestVoucherAmount: 250n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 250n,
        signature: voucher.signature,
      },
      spent: 250n,
      units: 2,
    })

    const receipt = (await validateAndBroadcast(method, {
      credential: voucherCredential(voucher, openPayload.channelId),
      request: verifyRequest(openPayload.channelId),
    })) as SessionReceipt

    const stored = await store.getChannel(openPayload.channelId)
    expect(receipt.acceptedCumulative).toBe('250')
    expect(receipt.spent).toBe('250')
    expect(receipt.units).toBe(2)
    expect(stored?.highestVoucherAmount).toBe(250n)
    expect(stored?.units).toBe(2)
  })

  test('rejects lower precompile voucher replay', async () => {
    const { method, store } = createServer({ channelStateTtl: Number.MAX_SAFE_INTEGER })
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, {
      highestVoucherAmount: 500n,
      spent: 500n,
      units: 5,
    })
    const voucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(250n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(voucher, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(
      /strictly greater than highest accepted voucher|non-increasing voucher|voucher replay/,
    )
  })

  test('rejects precompile voucher below minVoucherDelta', async () => {
    const { method, store } = createServer({
      channelStateTtl: Number.MAX_SAFE_INTEGER,
      minVoucherDelta: '200',
    })
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, { highestVoucherAmount: 100n })
    const voucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(250n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(voucher, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/voucher delta 150 below minimum 200/)
  })

  test('rejects idempotent precompile voucher replay after on-chain settlement catches up', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, {
      highestVoucherAmount: 500n,
      settledOnChain: 500n,
      spent: 500n,
      units: 10,
    })
    const voucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(500n),
      chainId,
    )
    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createStateClient(payer, { settled: 500n, deposit: 1_000n, closeRequestedAt: 0 }),
    })

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(voucher, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/below on-chain settled amount/)
  })

  test('rejects stale or hijacked precompile voucher signatures', async () => {
    const { method, store } = createServer({ channelStateTtl: Number.MAX_SAFE_INTEGER })
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, { highestVoucherAmount: 100n })
    const signature = await Voucher.signVoucher(
      createSigningClient(wrongPayer),
      wrongPayer,
      { channelId: openPayload.channelId, cumulativeAmount: 250n },
      tip20ChannelEscrow,
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(
          {
            action: 'voucher',
            channelId: openPayload.channelId,
            cumulativeAmount: '250',
            descriptor: openPayload.descriptor,
            signature,
          },
          openPayload.channelId,
        ),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/invalid voucher signature/)
  })

  describe('TIP-1166 configurable account vouchers', () => {
    const owners = [
      TempoAccount.fromSecp256k1(Secp256k1.randomPrivateKey()),
      TempoAccount.fromSecp256k1(Secp256k1.randomPrivateKey()),
    ]
    const signer = TempoAccount.fromConfig({ owners, threshold: 2 })
    const rotated = TempoAccount.fromConfig({
      address: signer.address,
      owners: [owners[0]!],
      salt: signer.config!.salt,
      threshold: 1,
      version: 1,
    })
    const recordedCommitment = AccountConfig.getCommitment(rotated.config!)

    async function verifyConfigurableVoucher(
      parameters: {
        configurableVouchers?: boolean | undefined
        openingCommitment?: Hex | undefined
        retryUpdates?: boolean | undefined
        voucherSigner?: typeof signer | undefined
      } = {},
    ) {
      const { method, store } = createServer({
        channelStateTtl: Number.MAX_SAFE_INTEGER,
        ...(parameters.retryUpdates ? { voucherStateMaxAge: Number.MAX_SAFE_INTEGER } : {}),
        ...(parameters.configurableVouchers !== undefined
          ? { configurableVouchers: parameters.configurableVouchers }
          : {}),
      })
      const openPayload = await createOpenPayload({
        authorizedSigner: signer.address,
        initialAmount: 100n,
      })
      await persistPrecompileChannel(store, openPayload, {
        highestVoucherAmount: 100n,
        ...(parameters.openingCommitment
          ? { openingCommitment: parameters.openingCommitment }
          : {}),
      })
      if (parameters.retryUpdates) {
        // Runs every update twice, as a compare-and-swap store does after a conflicting write.
        const update = store.updateChannelResult!.bind(store)
        store.updateChannelResult = ((channelId: Hex, fn: (current: never) => never) =>
          update(channelId, (current) => {
            fn(current as never)
            return fn(current as never)
          })) as NonNullable<typeof store.updateChannelResult>
      }
      const voucherSigner = parameters.voucherSigner ?? rotated
      const signature = await Voucher.signVoucher(
        createClient({
          account: voucherSigner,
          chain: testChain,
          transport: custom({ request: async () => null }),
        }),
        voucherSigner,
        { channelId: openPayload.channelId, cumulativeAmount: 250n },
        tip20ChannelEscrow,
        chainId,
      )
      return validateAndBroadcast(method, {
        credential: voucherCredential(
          {
            action: 'voucher',
            channelId: openPayload.channelId,
            cumulativeAmount: '250',
            descriptor: openPayload.descriptor,
            signature,
          },
          openPayload.channelId,
        ),
        request: verifyRequest(openPayload.channelId),
      })
    }

    function openingCommitmentLog(payload: Extract<SessionCredentialPayload, { action: 'open' }>) {
      return {
        address: tip20ChannelEscrow,
        data: encodeAbiParameters([{ type: 'bytes32' }], [payload.descriptor.salt]),
        topics: encodeEventTopics({
          abi: escrowAbi,
          eventName: 'OpeningCommitmentRecorded',
          args: { channelId: payload.channelId, signer: payload.descriptor.authorizedSigner },
        }),
      }
    }

    async function verifyOpen(parameters: {
      configurableVouchers?: boolean | undefined
      configurableVoucher: boolean
      withOpeningCommitmentLog: boolean
    }) {
      const rawStore = Store.memory()
      let openPayload = await createOpenPayload(
        parameters.configurableVoucher
          ? { authorizedSigner: signer.address, initialAmount: 100n, salt: recordedCommitment }
          : { initialAmount: 100n },
      )
      if (parameters.configurableVoucher)
        openPayload = {
          ...openPayload,
          signature: await Voucher.signVoucher(
            createClient({
              account: rotated,
              chain: testChain,
              transport: custom({ request: async () => null }),
            }),
            rotated,
            { channelId: openPayload.channelId, cumulativeAmount: 100n },
            tip20ChannelEscrow,
            chainId,
          ),
        }
      const method = session({
        amount: '1',
        chainId,
        currency: token,
        decimals: 0,
        recipient: payee,
        store: rawStore,
        unitType: 'request',
        ...(parameters.configurableVouchers ? { configurableVouchers: true } : {}),
        getClient: () =>
          createServerClient([], payer, openPayload.channelId, {
            descriptor: openPayload.descriptor,
            receipt: transactionReceipt([
              openedLog(openPayload),
              ...(parameters.withOpeningCommitmentLog ? [openingCommitmentLog(openPayload)] : []),
            ]),
            state: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
          }),
      })
      await validateAndBroadcast(method, {
        credential: { challenge: makeChallenge(openPayload.channelId), payload: openPayload },
        request: verifyRequest(openPayload.channelId),
      })
      const stored = await channelStore(rawStore).getChannel(openPayload.channelId)
      if (!stored || !ChannelStore.isPrecompileState(stored))
        throw new Error('expected precompile state')
      return stored
    }

    test('stores the opening commitment from an open with a configurable account voucher', async () => {
      const stored = await verifyOpen({
        configurableVouchers: true,
        configurableVoucher: true,
        withOpeningCommitmentLog: true,
      })
      expect(stored.openingCommitment).toBe(recordedCommitment)
    })

    test('rejects an open voucher that needs an opening commitment the escrow did not record', async () => {
      await expect(
        verifyOpen({
          configurableVouchers: true,
          configurableVoucher: true,
          withOpeningCommitmentLog: false,
        }),
      ).rejects.toThrow(/invalid voucher signature for opening commitment/)
    })

    test('rejects a primitive open voucher when the escrow recorded an opening commitment', async () => {
      await expect(
        verifyOpen({ configurableVoucher: false, withOpeningCommitmentLog: true }),
      ).rejects.toThrow(/invalid voucher signature for opening commitment/)
    })

    test('stores no opening commitment for a primitive open without OpeningCommitmentRecorded', async () => {
      const stored = await verifyOpen({
        configurableVoucher: false,
        withOpeningCommitmentLog: false,
      })
      expect(stored.openingCommitment).toBeUndefined()
    })

    /**
     * Opens a channel through the server whose payer, open transaction signer and voucher signer
     * are one configurable account, with `commitment` as the account's on-chain commitment.
     */
    async function verifyConfigurableOpen(parameters: { account: typeof signer; commitment: Hex }) {
      const rawStore = Store.memory()
      const registered = BigInt(parameters.commitment) !== 0n
      // An unregistered version-zero account registers its config in the open transaction, so the
      // escrow records that commitment; the salt equals the opening commitment either way.
      const recorded = registered
        ? parameters.commitment
        : AccountConfig.getCommitment(parameters.account.config!)
      const openPayload = await createOpenPayload({
        account: parameters.account as never,
        initialAmount: 100n,
        salt: recorded,
      })
      const commitmentSelector = toFunctionSelector('getConfigCommitment(address)')
      const commitmentReads: Hex[] = []
      const method = session({
        amount: '1',
        chainId,
        configurableVouchers: true,
        currency: token,
        decimals: 0,
        recipient: payee,
        store: rawStore,
        unitType: 'request',
        getClient: () => {
          const inner = createServerClient([], payer, openPayload.channelId, {
            descriptor: openPayload.descriptor,
            receipt: transactionReceipt([
              openedLog(openPayload),
              openingCommitmentLog(openPayload),
            ]),
            state: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
          })
          return createClient({
            account: payer,
            chain: testChain,
            transport: custom(
              {
                async request(args) {
                  const call = (args.params as [{ data?: Hex; to?: Hex }] | undefined)?.[0]
                  if (args.method === 'eth_call' && call?.data?.startsWith(commitmentSelector)) {
                    commitmentReads.push(call.data)
                    return encodeAbiParameters([{ type: 'bytes32' }], [parameters.commitment])
                  }
                  return inner.request(args as never)
                },
              },
              { retryCount: 0 },
            ),
          })
        },
      })
      const result = await validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(openPayload.channelId),
          payload: openPayload,
          source: `did:pkh:eip155:${chainId}:${parameters.account.address}`,
        },
        request: verifyRequest(openPayload.channelId),
      })
      const stored = await channelStore(rawStore).getChannel(openPayload.channelId)
      return { commitmentReads, openPayload, result, stored }
    }

    test('opens a channel from an unregistered configurable account payer', async () => {
      const { commitmentReads, openPayload, result, stored } = await verifyConfigurableOpen({
        account: signer,
        commitment: `0x${'00'.repeat(32)}`,
      })
      expect(SignatureEnvelope.deserialize(openPayload.signature).type).toBe('configurable')
      expect(
        TxEnvelopeTempo.deserialize(openPayload.transaction as TxEnvelopeTempo.Serialized).signature
          ?.type,
      ).toBe('configurable')
      expect(commitmentReads.length).toBeGreaterThan(0)
      expect(result).toMatchObject({ channelId: openPayload.channelId })
      expect(stored?.payer.toLowerCase()).toBe(signer.address.toLowerCase())
      expect(stored).toMatchObject({
        openingCommitment: AccountConfig.getCommitment(signer.config!),
      })
    })

    test('opens a channel from a registered configurable account payer with its current config', async () => {
      const { openPayload, result, stored } = await verifyConfigurableOpen({
        account: rotated,
        commitment: recordedCommitment,
      })
      expect(result).toMatchObject({ channelId: openPayload.channelId })
      expect(stored?.payer.toLowerCase()).toBe(rotated.address.toLowerCase())
      expect(stored).toMatchObject({ openingCommitment: recordedCommitment })
    })

    test('rejects a configurable account open whose config does not match the on-chain commitment', async () => {
      // A config other than the registered one does not authenticate the payer.
      await expect(
        verifyConfigurableOpen({
          account: signer,
          commitment: recordedCommitment,
        }),
      ).rejects.toThrow('credential source is not authenticated by transaction signature')
      // Without a registered config, only the version-zero config that derives the payer does.
      await expect(
        verifyConfigurableOpen({
          account: rotated,
          commitment: `0x${'00'.repeat(32)}`,
        }),
      ).rejects.toThrow('credential source is not authenticated by transaction signature')
    })

    test('advertises configurableVouchers only when enabled', async () => {
      const request = {
        credential: null,
        request: {
          amount: '1',
          currency: token,
          decimals: 0,
          recipient: payee,
          unitType: 'request',
        },
      } as never
      expect(await createServer().method.request!(request)).not.toHaveProperty(
        'configurableVouchers',
      )
      expect(
        await createServer({ configurableVouchers: true }).method.request!(request),
      ).toMatchObject({ configurableVouchers: true })
    })

    test('does not advertise configurableVouchers a route sets when the server has them off', async () => {
      const request = {
        credential: null,
        request: {
          amount: '1',
          configurableVouchers: true,
          currency: token,
          decimals: 0,
          recipient: payee,
          unitType: 'request',
        },
      } as never
      expect(await createServer().method.request!(request)).not.toHaveProperty(
        'configurableVouchers',
      )
    })

    test('rejects configurable account vouchers by default', async () => {
      await expect(
        verifyConfigurableVoucher({ openingCommitment: recordedCommitment }),
      ).rejects.toThrow(/invalid voucher signature/)
    })

    test('accepts a configurable account voucher matching the stored opening commitment', async () => {
      await expect(
        verifyConfigurableVoucher({
          configurableVouchers: true,
          openingCommitment: recordedCommitment,
        }),
      ).resolves.toBeDefined()
    })

    test('verifies a configurable account voucher once across store update retries', async () => {
      const verify = vi.spyOn(Voucher, 'verifyVoucher')
      try {
        const options = { configurableVouchers: true, openingCommitment: recordedCommitment }
        await verifyConfigurableVoucher(options)
        const once = verify.mock.calls.length
        verify.mockClear()
        await expect(
          verifyConfigurableVoucher({ ...options, retryUpdates: true }),
        ).resolves.toBeDefined()
        expect(verify.mock.calls.length).toBe(once)
      } finally {
        verify.mockRestore()
      }
    })

    test('rejects a configurable account voucher from a config other than the opening commitment', async () => {
      await expect(
        verifyConfigurableVoucher({
          configurableVouchers: true,
          openingCommitment: recordedCommitment,
          voucherSigner: signer,
        }),
      ).rejects.toThrow(/invalid voucher signature/)
    })

    test('accepts the version-zero config when the channel has no opening commitment', async () => {
      await expect(
        verifyConfigurableVoucher({ configurableVouchers: true, voucherSigner: signer }),
      ).resolves.toBeDefined()
      await expect(verifyConfigurableVoucher({ configurableVouchers: true })).rejects.toThrow(
        /invalid voucher signature/,
      )
    })
  })

  test('rejects precompile voucher exceeding deposit', async () => {
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    const { method, store } = createServer({
      channelStateTtl: Number.MAX_SAFE_INTEGER,
      getClient: () =>
        createServerClient([], payer, openPayload.channelId, {
          state: { settled: 0n, deposit: 300n, closeRequestedAt: 0 },
        }),
    })
    await persistPrecompileChannel(store, openPayload, { deposit: 300n })
    const voucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(350n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(voucher, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/exceeds.*deposit|insufficient channel deposit/)
  })

  test.each(['validate', 'settle', 'busy', 'retry', 'reconcile'] as const)(
    'handles a detected pending close through %s',
    async (mode) => {
      const rawStore = Store.memory()
      const store = channelStore(rawStore)
      const openPayload = await createOpenPayload({ initialAmount: 100n })
      // Settling captures the accepted voucher only because it is all spent.
      await persistPrecompileChannel(store, openPayload, { spent: 100n })
      const voucher = await ClientOps.createVoucherPayload(
        createSigningClient(),
        payer,
        openPayload.descriptor,
        Types.uint96(250n),
        chainId,
      )
      const calls: RpcCall[] = []
      const client = createServerClient(calls, payer, openPayload.channelId, {
        state: (sent) => ({
          settled: sent || mode === 'reconcile' ? 100n : 0n,
          deposit: 1_000n,
          closeRequestedAt: 1,
        }),
        sentReceipt: () => {
          return transactionReceipt([settledLog(openPayload.channelId, 100n)])
        },
      })
      const method = session({
        account: { address: payee, type: 'json-rpc' },
        amount: '1',
        chainId,
        channelStateTtl: 0,
        currency: token,
        decimals: 0,
        recipient: payee,
        store: rawStore,
        unitType: 'request',
        getClient: () => client,
      })
      const parameters = {
        credential: voucherCredential(voucher, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }
      if (mode === 'validate') {
        const before = await store.getChannel(openPayload.channelId)
        await expect(method.validate!(parameters)).rejects.toThrow(/pending close request/)
        expect(await store.getChannel(openPayload.channelId)).toEqual(before)
        expect(calls.some(({ method }) => method.startsWith('eth_send'))).toBe(false)
        return
      }
      if (mode === 'busy') {
        await store.updateChannel(
          openPayload.channelId,
          (current) =>
            current && {
              ...current,
              scheduledSettlementLease: { owner: 'other-worker', expiresAt: Date.now() + 60_000 },
            },
        )
        await expect(validateAndBroadcast(method, parameters)).rejects.toThrow(
          /pending close request/,
        )
        expect(calls.some(({ method }) => method.startsWith('eth_send'))).toBe(false)
        await store.updateChannel(
          openPayload.channelId,
          (current) => current && { ...current, scheduledSettlementLease: undefined },
        )
      }
      if (mode === 'retry') {
        const failedSubmission = vi
          .spyOn(Chain, 'settleOnChain')
          .mockRejectedValueOnce(new Error('submission unavailable'))
        try {
          await expect(validateAndBroadcast(method, parameters)).rejects.toThrow(
            /submission unavailable/,
          )
        } finally {
          failedSubmission.mockRestore()
        }
        expect((await store.getChannel(openPayload.channelId))?.closeRequestedAt).toBe(1n)
      }
      await expect(validateAndBroadcast(method, parameters)).rejects.toThrow(
        /pending close request/,
      )
      expect(await store.getChannel(openPayload.channelId)).toMatchObject({
        closeRequestedAt: 1n,
        onChainCloseRequestedAt: 1n,
        settledOnChain: 100n,
        highestVoucherAmount: 100n,
      })
      const sent = calls.filter(({ method }) => method.startsWith('eth_send')).length
      if (mode === 'reconcile') expect(sent).toBe(0)
      await expect(validateAndBroadcast(method, parameters)).rejects.toThrow(
        /pending close request/,
      )
      expect(calls.filter(({ method }) => method.startsWith('eth_send'))).toHaveLength(sent)
    },
  )

  test('rejects precompile voucher when on-chain deposit is zero', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, { deposit: 1_000n })
    const voucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(250n),
      chainId,
    )
    const method = session({
      amount: '1',
      chainId,
      channelStateTtl: 0,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () => createStateClient(payer, { settled: 0n, deposit: 0n, closeRequestedAt: 0 }),
    })

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(voucher, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/deposit is zero|channel deposit is zero|not found/)
  })

  test('rejects precompile voucher on unknown channel', async () => {
    const { method } = createServer({ channelStateTtl: Number.MAX_SAFE_INTEGER })
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    const voucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(250n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(openPayload.channelId),
          payload: voucher,
        },
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/unknown channel|not found/)
  })

  describe('respond', () => {
    function respond(action: SessionCredentialPayload['action'], input: Request) {
      const { method } = createServer()
      return method.respond!({
        credential: {
          challenge: makeChallenge(`0x${'01'.repeat(32)}` as Hex),
          payload: { action },
        },
        input,
      } as never)
    }

    test('returns 204 for close management requests', () => {
      const result = respond('close', new Request('http://localhost', { method: 'GET' }))
      expect(result).toBeInstanceOf(Response)
      expect((result as Response).status).toBe(204)
    })

    test('returns 204 for top-up management requests', () => {
      const result = respond('topUp', new Request('http://localhost', { method: 'POST' }))
      expect(result).toBeInstanceOf(Response)
      expect((result as Response).status).toBe(204)
    })

    test('returns 204 for open POST management requests', () => {
      const result = respond('open', new Request('http://localhost', { method: 'POST' }))
      expect(result).toBeInstanceOf(Response)
      expect((result as Response).status).toBe(204)
    })

    test('returns 204 for voucher POST management requests', () => {
      const result = respond('voucher', new Request('http://localhost', { method: 'POST' }))
      expect(result).toBeInstanceOf(Response)
      expect((result as Response).status).toBe(204)
    })

    test('lets open and voucher GET content requests through', () => {
      expect(respond('open', new Request('http://localhost', { method: 'GET' }))).toBeUndefined()
      expect(respond('voucher', new Request('http://localhost', { method: 'GET' }))).toBeUndefined()
    })

    test('lets open and voucher POST content requests with bodies through', () => {
      expect(
        respond(
          'open',
          new Request('http://localhost', { method: 'POST', headers: { 'content-length': '1' } }),
        ),
      ).toBeUndefined()
      expect(
        respond(
          'voucher',
          new Request('http://localhost', {
            method: 'POST',
            headers: { 'transfer-encoding': 'chunked' },
          }),
        ),
      ).toBeUndefined()
    })

    test('returns 204 for voucher POST with content-length zero', () => {
      const result = respond(
        'voucher',
        new Request('http://localhost', { method: 'POST', headers: { 'content-length': '0' } }),
      )
      expect(result).toBeInstanceOf(Response)
      expect((result as Response).status).toBe(204)
    })
  })

  test.each(['json', 'send', 'end', 'write', 'pipe'] as const)(
    'Express %s charges SSE non-request POST output and rejects exhausted vouchers',
    async (output) => {
      const rawStore = Store.memory()
      const store = channelStore(rawStore)
      const open = await createOpenPayload({ initialAmount: 2n })
      const voucher = await ClientOps.createVoucherPayload(
        createSigningClient(),
        payer,
        open.descriptor,
        Types.uint96(2n),
        chainId,
      )
      await persistPrecompileChannel(store, open)
      const mppx = Mppx_server.create({
        methods: [
          tempo_server.session({
            chainId,
            currencies: [token],
            decimals: 0,
            recipient: payee,
            store: rawStore,
            unitType: 'token',
            sse: true,
            getClient: () =>
              createStateClient(payer, { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 }),
          }),
        ],
        realm: 'api.example.com',
        secretKey: 'test-secret-key-test-secret-key-32',
      })
      const app = express()
      app.use(express.text())
      app.post(
        '/resource',
        expressPayment(mppx.session, { amount: '1', decimals: 0, unitType: 'token' }),
        (_req, res) => {
          if (output === 'json') res.json({ content: 'protected' })
          else if (output === 'send') res.send('protected')
          else if (output === 'end') res.end('protected')
          else if (output === 'write') {
            res.writeHead(200, { 'Content-Type': 'text/plain' })
            res.write('protected')
            res.end()
          } else Readable.from(['protected']).pipe(res)
        },
      )
      const server = await Http.createServer(app)
      const call = (authorization?: string) =>
        fetch(server.url + '/resource', {
          method: 'POST',
          body: 'work',
          headers: authorization ? { Authorization: authorization } : {},
        })
      try {
        const challenge = Challenge.fromResponse(await call())
        const authorization = Credential.serialize({
          challenge,
          payload: voucher,
          source: sourceFor(),
        })
        for (let count = 1; count <= 2; count++) {
          const paid = await call(authorization)
          expect(paid.status).toBe(200)
          expect(await paid.text()).toContain('protected')
          expect(paid.headers.has('Payment-Receipt')).toBe(true)
          expect((await store.getChannel(open.channelId))?.spent).toBe(BigInt(count))
        }
        const rejected = await call(authorization)
        expect(rejected.status).toBe(402)
        expect(await rejected.text()).not.toContain('protected')
        expect((await store.getChannel(open.channelId))?.spent).toBe(2n)
      } finally {
        server.close()
      }
    },
  )

  describe('default HTTP auto-billing', () => {
    function createRoute(rawStore: Store.AtomicStore) {
      return Mppx_server.create({
        methods: [
          tempo_server.session({
            amount: '1',
            chainId,
            currencies: [token],
            decimals: 0,
            recipient: payee,
            store: rawStore,
            unitType: 'request',
            getClient: () => createStateClient(payer),
          }),
        ],
        realm: 'api.example.com',
        secretKey: 'test-secret-key-test-secret-key-32',
      }).session({ amount: '1', decimals: 0, unitType: 'request' })
    }

    test.each(
      [undefined, false, true].flatMap((chargeOnAcceptance) =>
        [1n, 5n].map((amount) => ({ chargeOnAcceptance, amount })),
      ),
    )(
      'SSE request-priced POST rejects replay with $amount voucher (chargeOnAcceptance=$chargeOnAcceptance)',
      async ({ chargeOnAcceptance, amount }) => {
        const rawStore = Store.memory()
        const store = channelStore(rawStore)
        const openPayload = await createOpenPayload({ initialAmount: 0n })
        const voucher = await ClientOps.createVoucherPayload(
          createSigningClient(),
          payer,
          openPayload.descriptor,
          Types.uint96(amount),
          chainId,
        )
        await persistPrecompileChannel(store, openPayload, {
          spent: 0n,
          units: 0,
        })
        const route = Mppx_server.create({
          methods: [
            tempo_server.session({
              amount: '1',
              chainId,
              currencies: [token],
              decimals: 0,
              recipient: payee,
              store: rawStore,
              unitType: 'request',
              sse: true,
              chargeOnAcceptance,
              getClient: () =>
                createStateClient(payer, { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 }),
            }),
          ],
          realm: 'api.example.com',
          secretKey: 'test-secret-key-test-secret-key-32',
        }).session({ amount: '1', decimals: 0, unitType: 'request' })
        const input = (authorization?: string) =>
          new Request('https://api.example.com/resource', {
            method: 'POST',
            body: 'paid work',
            headers: authorization ? { Authorization: authorization } : {},
          })
        const first = await route(input())
        if (first.status !== 402) throw new Error('expected challenge')
        const authorization = Credential.serialize({
          challenge: Challenge.fromResponse(first.challenge),
          payload: voucher,
          source: sourceFor(),
        })
        let calls = 0
        const serve = async () => {
          const result = await route(input(authorization))
          if (result.status === 402) return result.challenge
          calls++
          const charged = await store.getChannel(openPayload.channelId)
          expect(charged?.spent).toBe(1n)
          expect(Object.values(charged?.prepaidRefunds ?? {})).toEqual([
            { amount: '1', units: 1, status: 'pending', createdAt: expect.any(Number) },
          ])
          return result.withReceipt(new Response('paid work'))
        }
        const paid = await serve()
        expect(await paid.text()).toBe('paid work')
        const before = await store.getChannel(openPayload.channelId)
        expect(before?.prepaidRefunds).toEqual({})
        expect((await serve()).status).toBe(402)
        expect(calls).toBe(1)
        expect(await store.getChannel(openPayload.channelId)).toEqual({
          ...before,
          onChainVerifiedAt: expect.any(Number),
        })
      },
    )

    test('GET content flow charges once and rejects same-voucher replay', async () => {
      const rawStore = Store.memory()
      const store = channelStore(rawStore)
      const openPayload = await createOpenPayload({ initialAmount: 1n })
      await persistPrecompileChannel(store, openPayload, {
        highestVoucherAmount: 0n,
        highestVoucher: null,
        spent: 0n,
        units: 0,
      })
      const route = createRoute(rawStore)
      const voucher = await ClientOps.createVoucherPayload(
        createSigningClient(),
        payer,
        openPayload.descriptor,
        Types.uint96(1n),
        chainId,
      )

      const serve = async (request: Request) => {
        const result = await route(request)
        if (result.status === 402) return result.challenge
        return result.withReceipt(new Response('paid-content'))
      }

      const first = await route(new Request('https://api.example.com/resource'))
      expect(first.status).toBe(402)
      if (first.status !== 402) throw new Error('expected challenge')

      const paid = await serve(
        new Request('https://api.example.com/resource', {
          headers: {
            Authorization: Credential.serialize({
              challenge: Challenge.fromResponse(first.challenge),
              payload: voucher,
              source: sourceFor(),
            }),
          },
        }),
      )
      expect(paid.status).toBe(200)
      expect(await paid.text()).toBe('paid-content')
      const receipt = deserializeSessionReceipt(paid.headers.get('Payment-Receipt') as string)
      expect(receipt.acceptedCumulative).toBe('1')
      expect(receipt.spent).toBe('1')
      expect(receipt.units).toBe(1)

      const replayChallenge = await route(new Request('https://api.example.com/resource'))
      expect(replayChallenge.status).toBe(402)
      if (replayChallenge.status !== 402) throw new Error('expected challenge')

      const replay = await serve(
        new Request('https://api.example.com/resource', {
          headers: {
            Authorization: Credential.serialize({
              challenge: Challenge.fromResponse(replayChallenge.challenge),
              payload: voucher,
              source: sourceFor(),
            }),
          },
        }),
      )
      expect(replay.status).toBe(402)
      expect(replay.headers.get('Payment-Receipt')).toBeNull()
    })

    test('an overfunded voucher authorizes only the request that advances it', async () => {
      const rawStore = Store.memory()
      const store = channelStore(rawStore)
      const openPayload = await createOpenPayload({ initialAmount: 1n })
      await persistPrecompileChannel(store, openPayload, {
        spent: 0n,
        units: 0,
      })
      const route = createRoute(rawStore)
      const voucher = await ClientOps.createVoucherPayload(
        createSigningClient(),
        payer,
        openPayload.descriptor,
        Types.uint96(10n),
        chainId,
      )

      for (let request = 1; request <= 3; request++) {
        const challenge = await route(new Request('https://api.example.com/resource'))
        expect(challenge.status).toBe(402)
        if (challenge.status !== 402) throw new Error('expected challenge')

        const paid = await route(
          new Request('https://api.example.com/resource', {
            headers: {
              Authorization: Credential.serialize({
                challenge: Challenge.fromResponse(challenge.challenge),
                payload: voucher,
                source: sourceFor(),
              }),
            },
          }),
        )
        expect(paid.status).toBe(request === 1 ? 200 : 402)
      }

      expect(await store.getChannel(openPayload.channelId)).toMatchObject({
        highestVoucherAmount: 10n,
        spent: 1n,
        units: 1,
      })
    })

    test.each([undefined, 'reused-request'])(
      'rejects exact copied authorization replays with idempotency key %s',
      async (idempotencyKey) => {
        const rawStore = Store.memory()
        const store = channelStore(rawStore)
        const openPayload = await createOpenPayload({ initialAmount: 1n })
        await persistPrecompileChannel(store, openPayload, {
          spent: 0n,
          units: 0,
        })
        const route = createRoute(rawStore)
        const voucher = await ClientOps.createVoucherPayload(
          createSigningClient(),
          payer,
          openPayload.descriptor,
          Types.uint96(10n),
          chainId,
        )
        const challenge = await route(new Request('https://api.example.com/resource'))
        expect(challenge.status).toBe(402)
        if (challenge.status !== 402) throw new Error('expected challenge')
        const authorization = Credential.serialize({
          challenge: Challenge.fromResponse(challenge.challenge),
          payload: voucher,
          source: sourceFor(),
        })

        for (let request = 1; request <= 3; request++) {
          const paid = await route(
            new Request('https://api.example.com/resource', {
              headers: {
                Authorization: authorization,
                ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
              },
            }),
          )
          expect(paid.status).toBe(request === 1 ? 200 : 402)
        }

        expect(await store.getChannel(openPayload.channelId)).toMatchObject({ spent: 1n, units: 1 })
      },
    )

    test.each([
      { freshChallenge: false, idempotencyKey: undefined },
      { freshChallenge: false, idempotencyKey: 'reused-request' },
      { freshChallenge: true, idempotencyKey: undefined },
    ])(
      'concurrent copied vouchers authorize one handler invocation (%j)',
      async ({ freshChallenge, idempotencyKey }) => {
        const rawStore = Store.memory()
        const store = channelStore(rawStore)
        const openPayload = await createOpenPayload({ initialAmount: 1n })
        await persistPrecompileChannel(store, openPayload, { spent: 0n, units: 0 })
        const route = createRoute(rawStore)
        const voucher = await ClientOps.createVoucherPayload(
          createSigningClient(),
          payer,
          openPayload.descriptor,
          Types.uint96(10n),
          chainId,
        )
        const authorizations: string[] = []
        for (let i = 0; i < 10; i++) {
          if (!freshChallenge && authorizations.length) {
            authorizations.push(authorizations[0]!)
            continue
          }
          const result = await route(new Request('https://api.example.com/resource'))
          if (result.status !== 402) throw new Error('expected challenge')
          authorizations.push(
            Credential.serialize({
              challenge: Challenge.fromResponse(result.challenge),
              payload: voucher,
              source: sourceFor(),
            }),
          )
        }
        let calls = 0
        const responses = await Promise.all(
          authorizations.map(async (authorization) => {
            const result = await route(
              new Request('https://api.example.com/resource', {
                headers: {
                  Authorization: authorization,
                  ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
                },
              }),
            )
            if (result.status === 402) return result.challenge
            calls++
            return result.withReceipt(new Response('paid-content'))
          }),
        )
        expect(responses.filter((response) => response.status === 200)).toHaveLength(1)
        expect(responses.filter((response) => response.status === 402)).toHaveLength(9)
        expect(calls).toBe(1)
        expect(await store.getChannel(openPayload.channelId)).toMatchObject({
          highestVoucherAmount: 10n,
          spent: 1n,
          units: 1,
        })
      },
    )

    test('POST content flow charges once and rejects same-voucher replay', async () => {
      const rawStore = Store.memory()
      const store = channelStore(rawStore)
      const openPayload = await createOpenPayload({ initialAmount: 1n })
      await persistPrecompileChannel(store, openPayload, {
        highestVoucherAmount: 0n,
        highestVoucher: null,
      })
      const route = createRoute(rawStore)
      const voucher = await ClientOps.createVoucherPayload(
        createSigningClient(),
        payer,
        openPayload.descriptor,
        Types.uint96(1n),
        chainId,
      )
      const makeRequest = (authorization?: string) =>
        new Request('https://api.example.com/resource', {
          method: 'POST',
          body: '{}',
          headers: {
            'content-length': '2',
            'content-type': 'application/json',
            ...(authorization ? { Authorization: authorization } : {}),
          },
        })

      const first = await route(makeRequest())
      expect(first.status).toBe(402)
      if (first.status !== 402) throw new Error('expected challenge')

      const result = await route(
        makeRequest(
          Credential.serialize({
            challenge: Challenge.fromResponse(first.challenge),
            payload: voucher,
            source: sourceFor(),
          }),
        ),
      )
      expect(result.status).toBe(200)
      if (result.status !== 200) throw new Error('expected paid response')
      const paid = await result.withReceipt(new Response('paid-content'))
      const receipt = deserializeSessionReceipt(paid.headers.get('Payment-Receipt') as string)
      expect(receipt.spent).toBe('1')
      expect(receipt.units).toBe(1)

      const replayChallenge = await route(makeRequest())
      expect(replayChallenge.status).toBe(402)
      if (replayChallenge.status !== 402) throw new Error('expected challenge')
      const replay = await route(
        makeRequest(
          Credential.serialize({
            challenge: Challenge.fromResponse(replayChallenge.challenge),
            payload: voucher,
            source: sourceFor(),
          }),
        ),
      )
      expect(replay.status).toBe(402)
      if (replay.status !== 402) throw new Error('expected challenge')
      expect(replay.challenge.headers.get('Payment-Receipt')).toBeNull()
    })

    test('verification errors do not include Payment-Receipt', async () => {
      const rawStore = Store.memory()
      const store = channelStore(rawStore)
      const openPayload = await createOpenPayload({ initialAmount: 100n })
      await persistPrecompileChannel(store, openPayload)
      const route = createRoute(rawStore)
      const first = await route(new Request('https://api.example.com/resource'))
      expect(first.status).toBe(402)
      if (first.status !== 402) throw new Error('expected challenge')

      const failed = await route(
        new Request('https://api.example.com/resource', {
          headers: {
            Authorization: Credential.serialize({
              challenge: Challenge.fromResponse(first.challenge),
              payload: {
                action: 'voucher',
                channelId: openPayload.channelId,
                cumulativeAmount: '100',
                descriptor: openPayload.descriptor,
                signature: (await createOpenPayload({ account: wrongPayer })).signature,
              },
              source: sourceFor(),
            }),
          },
        }),
      )

      expect(failed.status).toBe(402)
      if (failed.status !== 402) throw new Error('expected challenge')
      expect(failed.challenge.headers.get('Payment-Receipt')).toBeNull()
    })
  })

  describe('same-route bootstrap', () => {
    function createBootstrapRoute(parameters: {
      expires?: string | undefined
      rawStore: Store.AtomicStore
      recipient?: Address | undefined
      resolveChannelId?: ResolveSessionChannelId | undefined
      secretKey?: string | readonly string[] | undefined
    }) {
      return Mppx_server.create({
        methods: [
          tempo_server.session({
            amount: '1',
            bootstrap: true,
            chainId,
            currencies: [token],
            decimals: 0,
            getClient: () => createStateClient(payer),
            recipient: parameters.recipient ?? payee,
            resolveChannelId: parameters.resolveChannelId,
            store: parameters.rawStore,
            unitType: 'request',
          }),
        ],
        realm: 'api.example.com',
        secretKey: parameters.secretKey ?? 'test-secret-key-test-secret-key-32',
      }).session({
        amount: '1',
        decimals: 0,
        ...(parameters.expires !== undefined ? { expires: parameters.expires } : {}),
        unitType: 'request',
      })
    }

    async function createBootstrapCredential(response: Response) {
      const challenge = Challenge.fromResponse(response)
      const method = clientCharge({
        account: payer,
        getClient: () => createSigningClient(),
      })
      return method.createCredential({ challenge: challenge as never, context: {} })
    }

    async function bootstrapResponse(
      route: ReturnType<typeof createBootstrapRoute>,
      authorization?: string,
    ) {
      const result = await route(
        new Request('https://api.example.com/resource', {
          method: 'HEAD',
          ...(authorization ? { headers: { Authorization: authorization } } : {}),
        }),
      )
      if (result.status === 402) return result.challenge
      return result.withReceipt(new Response(null, { status: 500 }))
    }

    test('HEAD without auth emits a zero-amount tempo charge challenge', async () => {
      const route = createBootstrapRoute({ rawStore: Store.memory() })

      const response = await bootstrapResponse(route)
      const challenge = Challenge.fromResponse(response)

      expect(response.status).toBe(402)
      expect(challenge.method).toBe('tempo')
      expect(challenge.intent).toBe('charge')
      expect(challenge.request.amount).toBe('0')
    })

    test.each([undefined, '2099-01-01T00:00:00Z'])(
      'bootstrap HEAD challenges are unique with expiration %s',
      async (expires) => {
        const route = createBootstrapRoute({ rawStore: Store.memory(), expires })
        const challenges = await Promise.all(
          Array.from({ length: 5 }, async () =>
            Challenge.fromResponse(await bootstrapResponse(route)),
          ),
        )
        expect(new Set(challenges.map((challenge) => challenge.id)).size).toBe(5)
        for (const challenge of challenges)
          expect(
            Challenge.verify(challenge, { secretKey: 'test-secret-key-test-secret-key-32' }),
          ).toBe(true)
      },
    )

    test('HEAD with more than one Payment credential gets 400 without a challenge', async () => {
      const route = createBootstrapRoute({ rawStore: Store.memory() })
      const challenge = Challenge.fromResponse(await bootstrapResponse(route))
      const authorization = Credential.serialize({
        challenge,
        payload: { type: 'transaction' },
      } as never)

      const response = await bootstrapResponse(route, authorization + ', ' + authorization)

      expect(response.status).toBe(400)
      expect(response.headers.has('WWW-Authenticate')).toBe(false)
    })

    test('malformed bootstrap payload returns an invalid-payload challenge', async () => {
      const route = createBootstrapRoute({ rawStore: Store.memory() })
      const challenge = Challenge.fromResponse(await bootstrapResponse(route))
      const authorization = Credential.serialize({
        challenge,
        payload: { type: 'transaction' },
      } as never)

      const response = await bootstrapResponse(route, authorization)

      expect(response.status).toBe(402)
      expect(await response.json()).toMatchObject({
        status: 402,
        type: 'https://paymentauth.org/problems/invalid-payload',
      })
    })

    test('valid proof resolves channel by source and returns snapshot headers', async () => {
      const rawStore = Store.memory()
      const store = channelStore(rawStore)
      const openPayload = await createOpenPayload({ initialAmount: 1n })
      const highestVoucher = await ClientOps.createVoucherPayload(
        createSigningClient(),
        payer,
        openPayload.descriptor,
        Types.uint96(5n),
        chainId,
      )
      if (highestVoucher.action !== 'voucher') throw new Error('expected voucher payload')
      await persistPrecompileChannel(store, openPayload, {
        highestVoucherAmount: 5n,
        highestVoucher: {
          channelId: openPayload.channelId,
          cumulativeAmount: 5n,
          signature: highestVoucher.signature,
        },
        spent: 3n,
        units: 3,
      })
      const resolveChannelId = vi.fn(({ source }) => {
        expect(source).toContain(payer.address)
        return openPayload.channelId
      })
      const route = createBootstrapRoute({ rawStore, resolveChannelId })
      const challengeResponse = await bootstrapResponse(route)
      const authorization = await createBootstrapCredential(challengeResponse)

      const response = await bootstrapResponse(route, authorization)

      expect(response.status).toBe(204)
      expect(resolveChannelId).toHaveBeenCalledOnce()
      expect(response.headers.get(Constants.Headers.paymentSession)).toBe(openPayload.channelId)
      const snapshot = session.deserializeSnapshot(
        response.headers.get(Constants.Headers.paymentSessionSnapshot)!,
      )
      expect(snapshot).toMatchObject({
        channelId: openPayload.channelId,
        acceptedCumulative: '5',
        highestVoucher: {
          channelId: openPayload.channelId,
          cumulativeAmount: '5',
        },
        requiredCumulative: '3',
        spent: '3',
      })
    })

    test('valid proof with no resolved channel returns empty 204', async () => {
      const rawStore = Store.memory()
      const route = createBootstrapRoute({
        rawStore,
        resolveChannelId: () => undefined,
      })
      const authorization = await createBootstrapCredential(await bootstrapResponse(route))

      const response = await bootstrapResponse(route, authorization)

      expect(response.status).toBe(204)
      expect(response.headers.get(Constants.Headers.paymentSession)).toBeNull()
      expect(response.headers.get(Constants.Headers.paymentSessionSnapshot)).toBeNull()
    })

    test('valid proof does not return snapshots for channels with different payment fields', async () => {
      const rawStore = Store.memory()
      const store = channelStore(rawStore)
      const openPayload = await createOpenPayload({ initialAmount: 1n })
      await persistPrecompileChannel(store, openPayload)
      const route = createBootstrapRoute({
        rawStore,
        recipient: '0x0000000000000000000000000000000000000004',
        resolveChannelId: () => openPayload.channelId,
      })
      const authorization = await createBootstrapCredential(await bootstrapResponse(route))

      const response = await bootstrapResponse(route, authorization)

      expect(response.status).toBe(204)
      expect(response.headers.get(Constants.Headers.paymentSession)).toBeNull()
      expect(response.headers.get(Constants.Headers.paymentSessionSnapshot)).toBeNull()
    })

    test('proof for a challenge issued under a previous secret key is accepted', async () => {
      const rawStore = Store.memory()
      const previousSecretKey = 'previous-secret-key-previous-secret-key'
      const previous = createBootstrapRoute({ rawStore, secretKey: previousSecretKey })
      const authorization = await createBootstrapCredential(await bootstrapResponse(previous))

      const current = createBootstrapRoute({ rawStore })
      expect((await bootstrapResponse(current, authorization)).status).toBe(402)

      const rotated = createBootstrapRoute({
        rawStore,
        secretKey: ['test-secret-key-test-secret-key-32', previousSecretKey],
      })
      expect((await bootstrapResponse(rotated, authorization)).status).toBe(204)
    })

    test('replayed proof is rejected before channel resolution', async () => {
      const rawStore = Store.memory()
      const resolveChannelId = vi.fn(() => undefined)
      const route = createBootstrapRoute({ rawStore, resolveChannelId })
      const authorization = await createBootstrapCredential(await bootstrapResponse(route))

      expect((await bootstrapResponse(route, authorization)).status).toBe(204)
      const replay = await bootstrapResponse(route, authorization)

      expect(replay.status).toBe(402)
      expect(replay.headers.has('WWW-Authenticate')).toBe(true)
      expect(((await replay.json()) as { type: string }).type).toBe(
        'https://paymentauth.org/problems/invalid-challenge',
      )
      expect(resolveChannelId).toHaveBeenCalledOnce()
    })
  })

  describe('SSE parity', () => {
    function createManagedSseFetch(
      options: {
        amount?: string
        chunkDelayMs?: number
        explicitCharge?: bigint
        maxDeposit?: bigint
        onSessionSettlement?: OnSessionSettlement
        onSessionSettlementFailure?: OnSessionSettlementFailure
        settlementError?: Error | undefined
        settlementSchedule?: session.Parameters['settlementSchedule']
        unitType?: 'request' | 'token'
      } = {},
    ) {
      const rawStore = Store.memory()
      let activeChannelId: Hex | undefined
      let currentPayload: SessionCredentialPayload | undefined
      let voucherPosts = 0
      const amount = options.amount ?? '1'
      const maxDeposit = options.maxDeposit ?? 3n
      let deposit = maxDeposit
      let settled = 0n
      const unitType = options.unitType ?? 'token'
      const mppx = Mppx_server.create({
        methods: [
          tempo_server.session({
            amount,
            chainId,
            currencies: [token],
            decimals: 0,
            recipient: payer.address,
            settlementSchedule: options.settlementSchedule,
            sse: true,
            store: rawStore,
            unitType,
            getClient: () => {
              const payload = currentPayload
              if (payload?.action === 'open') {
                return createServerClient([], payer, payload.channelId, {
                  descriptor: payload.descriptor,
                  receipt: transactionReceipt([openedLog(payload, maxDeposit)]),
                  state: { settled: 0n, deposit: maxDeposit, closeRequestedAt: 0 },
                })
              }
              if (payload?.action === 'close') {
                return createServerClient([], payer, payload.channelId, {
                  receipt: transactionReceipt([
                    closedLog(payload.channelId, BigInt(payload.cumulativeAmount), 0n),
                  ]),
                  state: { settled, deposit, closeRequestedAt: 0 },
                })
              }
              if (payload?.action === 'topUp') {
                deposit += BigInt(payload.additionalDeposit)
                return createServerClient([], payer, payload.channelId, {
                  receipt: transactionReceipt([topUpLog(payload, deposit)]),
                  state: { settled, deposit, closeRequestedAt: 0 },
                })
              }
              return createServerClient([], payer, undefined, {
                sendError: options.settlementError,
                sentReceipt: async () => {
                  if (!activeChannelId) throw new Error('missing channel context')
                  const channel = await channelStore(rawStore).getChannel(activeChannelId)
                  settled = channel?.highestVoucherAmount ?? settled
                  return transactionReceipt([settledLog(activeChannelId, settled)])
                },
                state: () => ({ settled, deposit, closeRequestedAt: 0 }),
              })
            },
          }),
        ],
        realm: 'api.example.com',
        secretKey: 'test-secret-key-test-secret-key-32',
      })
      if (options.onSessionSettlement) mppx.on('settlement.success', options.onSessionSettlement)
      if (options.onSessionSettlementFailure)
        mppx.on('settlement.failed', options.onSessionSettlementFailure)
      const route = mppx.session({
        amount,
        decimals: 0,
        suggestedDeposit: maxDeposit.toString(),
        unitType,
      })

      const handle = async (request: Request) => {
        currentPayload = undefined
        if (request.headers.has('Authorization')) {
          try {
            currentPayload = Credential.fromRequest<SessionCredentialPayload>(request).payload
            activeChannelId = currentPayload.channelId
            if (currentPayload.action === 'voucher') voucherPosts++
          } catch {}
        }

        const result = await route(request)
        if (result.status === 402) return result.challenge
        if (request.method === 'POST') return result.withReceipt()

        if (request.headers.get('Accept')?.includes('text/event-stream')) {
          if (unitType === 'request') {
            const encoder = new TextEncoder()
            return result.withReceipt(
              new Response(
                new ReadableStream({
                  start(controller) {
                    controller.enqueue(encoder.encode('event: message\ndata: chunk-1\n\n'))
                    controller.enqueue(encoder.encode('event: message\ndata: chunk-2\n\n'))
                    controller.enqueue(encoder.encode('event: message\ndata: chunk-3\n\n'))
                    controller.close()
                  },
                }),
                { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } },
              ),
            )
          }

          currentPayload = undefined
          return result.withReceipt(async function* (stream) {
            if (options.explicitCharge !== undefined) {
              await stream.charge(options.explicitCharge)
              yield 'chunk-1'
              return
            }
            await stream.charge()
            yield 'chunk-1'
            if (options.chunkDelayMs)
              await new Promise((resolve) => setTimeout(resolve, options.chunkDelayMs))
            await stream.charge()
            yield 'chunk-2'
            await stream.charge()
            yield 'chunk-3'
          })
        }

        return result.withReceipt(new Response('ok'))
      }

      const fetch = async (input: RequestInfo | URL, init?: RequestInit) =>
        handle(new Request(input, init))

      return {
        chainState: (): ChainState => ({ settled, deposit, closeRequestedAt: 0 }),
        fetch,
        handle,
        mppx,
        rawStore,
        get voucherPosts() {
          return voucherPosts
        },
      }
    }

    test('emits settlement.success for scheduled and close settlements', async () => {
      const callbacks: Array<{ delta: bigint; trigger: string }> = []
      const harness = createManagedSseFetch({
        maxDeposit: 3n,
        settlementSchedule: { units: 2 },
        onSessionSettlement(context) {
          callbacks.push({ delta: context.delta, trigger: context.trigger })
          // A throwing deprecated callback must not stop the event.
          throw new Error('observer failed')
        },
      })
      const events: unknown[] = []
      const wildcard: string[] = []
      harness.mppx.on('settlement.success', (context) => {
        events.push({
          channelId: context.channelId,
          delta: context.delta,
          method: context.method,
          trigger: context.trigger,
          txHash: typeof context.txHash,
        })
      })
      harness.mppx.on('*', ({ name }) => {
        wildcard.push(name)
      })
      const manager = precompileSessionManager({
        account: payer,
        client: createSigningClient(),
        decimals: 0,
        fetch: harness.fetch,
        maxDeposit: '3',
      })

      for await (const _ of await manager.sse('https://api.example.com/stream'));
      await manager.close()

      const method = { intent: 'session', name: 'tempo' }
      expect(callbacks).toEqual([
        { delta: 2n, trigger: 'scheduled' },
        { delta: 1n, trigger: 'close' },
      ])
      expect(events).toEqual([
        { channelId: manager.channelId, delta: 2n, method, trigger: 'scheduled', txHash: 'string' },
        { channelId: manager.channelId, delta: 1n, method, trigger: 'close', txHash: 'string' },
      ])
      expect(wildcard.filter((name) => name.startsWith('settlement.'))).toEqual([
        'settlement.success',
        'settlement.success',
      ])
    })

    test('emits settlement.failed when a scheduled settlement fails', async () => {
      const harness = createManagedSseFetch({
        maxDeposit: 3n,
        settlementError: new HttpRequestError({
          details: 'settlement unavailable',
          status: 502,
          url: 'https://rpc.example.com',
        }),
        settlementSchedule: { units: 2 },
      })
      const failures: unknown[] = []
      harness.mppx.on('settlement.failed', ({ chainId: failedChainId, error, method, trigger }) => {
        failures.push({
          chainId: failedChainId,
          message: (error as Error).message,
          method,
          trigger,
        })
      })
      const manager = precompileSessionManager({
        account: payer,
        client: createSigningClient(),
        decimals: 0,
        fetch: harness.fetch,
        maxDeposit: '3',
      })

      const chunks: string[] = []
      for await (const chunk of await manager.sse('https://api.example.com/stream')) {
        chunks.push(chunk)
      }

      expect(chunks).toEqual(['chunk-1', 'chunk-2', 'chunk-3'])
      expect(failures).toContainEqual({
        chainId,
        message: expect.stringContaining('settlement unavailable'),
        method: { intent: 'session', name: 'tempo' },
        trigger: 'scheduled',
      })
    })

    test('open -> stream -> need-voucher -> resume -> close', async () => {
      const harness = createManagedSseFetch({ maxDeposit: 3n })
      const manager = precompileSessionManager({
        account: payer,
        client: createSigningClient(),
        decimals: 0,
        fetch: harness.fetch,
        maxDeposit: '3',
      })

      const chunks: string[] = []
      const stream = await manager.sse('https://api.example.com/stream')
      for await (const chunk of stream) chunks.push(chunk)

      expect(chunks).toEqual(['chunk-1', 'chunk-2', 'chunk-3'])
      expect(harness.voucherPosts).toBeGreaterThan(0)

      const closeReceipt = await manager.close()
      expect(closeReceipt?.status).toBe('success')
      expect(closeReceipt?.spent).toBe('3')

      const channelId = manager.channelId
      expect(channelId).toBeTruthy()
      const persisted = await channelStore(harness.rawStore).getChannel(channelId!)
      expect(persisted?.finalized).toBe(true)
    })

    test('captures an explicit stream charge after a prepaid request tick', async () => {
      const harness = createManagedSseFetch({ explicitCharge: 4014n, maxDeposit: 4015n })
      const manager = precompileSessionManager({
        account: payer,
        client: createSigningClient(),
        decimals: 0,
        fetch: harness.fetch,
        maxDeposit: '4015',
      })

      const chunks: string[] = []
      for await (const chunk of await manager.sse('https://api.example.com/stream')) {
        chunks.push(chunk)
      }

      expect(chunks).toEqual(['chunk-1'])
      expect(harness.voucherPosts).toBeGreaterThan(0)

      const closeReceipt = await manager.close()
      expect(closeReceipt?.acceptedCumulative).toBe('4015')
      expect(closeReceipt?.spent).toBe('4015')

      const persisted = await channelStore(harness.rawStore).getChannel(manager.channelId!)
      expect(persisted).toMatchObject({ finalized: true, spent: 4015n, units: 2 })
    })

    test.each([
      ['unit', { units: 2 }, 0],
      ['amount', { amount: '2' }, 0],
      ['interval', { intervalMs: 500 }, 750],
    ] as const)(
      'applies the %s settlement schedule after SSE charges',
      async (_label, settlementSchedule, chunkDelayMs) => {
        const settlements: Array<{ delta: bigint; trigger: string }> = []
        const harness = createManagedSseFetch({
          chunkDelayMs,
          maxDeposit: 3n,
          settlementSchedule,
          onSessionSettlement(context) {
            settlements.push({ delta: context.delta, trigger: context.trigger })
          },
        })
        const manager = precompileSessionManager({
          account: payer,
          client: createSigningClient(),
          decimals: 0,
          fetch: harness.fetch,
          maxDeposit: '3',
        })

        const chunks: string[] = []
        for await (const chunk of await manager.sse('https://api.example.com/stream')) {
          chunks.push(chunk)
        }

        expect(chunks).toEqual(['chunk-1', 'chunk-2', 'chunk-3'])
        expect(harness.voucherPosts).toBeGreaterThan(0)
        expect(settlements).toEqual([{ delta: 2n, trigger: 'scheduled' }])
        const persisted = await channelStore(harness.rawStore).getChannel(manager.channelId!)
        expect(persisted?.lastSettlementUnits).toBe(2)

        await manager.close()
        expect(settlements).toEqual([
          { delta: 2n, trigger: 'scheduled' },
          { delta: 1n, trigger: 'close' },
        ])
      },
    )

    test('streams every chunk and reports failures when scheduled settlement fails', async () => {
      const failures: Array<{ message: string; trigger: string }> = []
      const harness = createManagedSseFetch({
        maxDeposit: 3n,
        onSessionSettlementFailure({ error, trigger }) {
          failures.push({ message: (error as Error).message, trigger })
        },
        settlementError: new HttpRequestError({
          details: 'settlement unavailable',
          status: 502,
          url: 'https://rpc.example.com',
        }),
        settlementSchedule: { units: 2 },
      })
      const manager = precompileSessionManager({
        account: payer,
        client: createSigningClient(),
        decimals: 0,
        fetch: harness.fetch,
        maxDeposit: '3',
      })

      const chunks: string[] = []
      for await (const chunk of await manager.sse('https://api.example.com/stream')) {
        chunks.push(chunk)
      }

      expect(chunks).toEqual(['chunk-1', 'chunk-2', 'chunk-3'])
      expect(failures).toContainEqual({
        message: expect.stringContaining('settlement unavailable'),
        trigger: 'scheduled',
      })
      const persisted = await channelStore(harness.rawStore).getChannel(manager.channelId!)
      expect(persisted).toMatchObject({ spent: 3n, units: 3 })
      expect(persisted?.lastSettlementUnits).toBeUndefined()
      expect(persisted?.scheduledSettlementLease).toBeUndefined()
    })

    test('handles empty management POST streams through a Node adapter', async () => {
      const harness = createManagedSseFetch({ maxDeposit: 1n })
      const managementPosts: Array<{
        action: SessionCredentialPayload['action']
        contentLength: string | null
        hasBody: boolean
        hasReceipt: boolean
        status: number
      }> = []
      const app = new Hono()
      app.all('*', async (c) => {
        const request = c.req.raw
        const payload = request.headers.has('Authorization')
          ? Credential.fromRequest<SessionCredentialPayload>(request).payload
          : undefined
        const response = await harness.handle(request)
        if (request.method === 'POST' && payload)
          managementPosts.push({
            action: payload.action,
            contentLength: request.headers.get('content-length'),
            hasBody: request.body !== null,
            hasReceipt: response.headers.has(Constants.Headers.paymentReceipt),
            status: response.status,
          })
        return response
      })
      const server = serve({ fetch: app.fetch, port: 0 })
      await new Promise<void>((resolve) => server.once('listening', resolve))
      const address = server.address()
      if (!address || typeof address === 'string') throw new Error('expected TCP address')

      try {
        const fetch: typeof globalThis.fetch = async (input, init) => {
          const response = await globalThis.fetch(input, init)
          return new Response(response.body, response)
        }
        const manager = precompileSessionManager({
          account: payer,
          client: createSigningClient(payer, harness.chainState),
          decimals: 0,
          fetch,
          maxDeposit: '3',
          trustedTempoProofRealms: { [`http://localhost:${address.port}`]: 'api.example.com' },
        })

        const chunks: string[] = []
        const stream = await manager.sse(`http://localhost:${address.port}/stream`)
        for await (const chunk of stream) chunks.push(chunk)

        expect(chunks).toEqual(['chunk-1', 'chunk-2', 'chunk-3'])
        const closeReceipt = await manager.close()
        expect(closeReceipt?.spent).toBe('3')
        expect(managementPosts).toEqual(
          expect.arrayContaining([
            {
              action: 'topUp',
              contentLength: '0',
              hasBody: true,
              hasReceipt: true,
              status: 204,
            },
            {
              action: 'voucher',
              contentLength: '0',
              hasBody: true,
              hasReceipt: true,
              status: 204,
            },
            {
              action: 'close',
              contentLength: '0',
              hasBody: true,
              hasReceipt: true,
              status: 204,
            },
          ]),
        )
        expect(managementPosts.every(({ status }) => status === 204)).toBe(true)

        const persisted = await channelStore(harness.rawStore).getChannel(manager.channelId!)
        expect(persisted?.finalized).toBe(true)
      } finally {
        server.close()
      }
    })

    test('unitType=request auto-metered SSE responses charge once across the stream', async () => {
      const harness = createManagedSseFetch({ maxDeposit: 1n, unitType: 'request' })
      const manager = precompileSessionManager({
        account: payer,
        client: createSigningClient(),
        decimals: 0,
        fetch: harness.fetch,
        maxDeposit: '1',
      })

      const chunks: string[] = []
      const stream = await manager.sse('https://api.example.com/stream')
      for await (const chunk of stream) chunks.push(chunk)

      expect(chunks).toEqual(['chunk-1', 'chunk-2', 'chunk-3'])
      expect(harness.voucherPosts).toBe(0)

      const closeReceipt = await manager.close()
      expect(closeReceipt?.status).toBe('success')
      expect(closeReceipt?.spent).toBe('1')
    })
  })

  describe('WebSocket parity', () => {
    async function createManagedWsHarness(
      options: {
        challengeTtlMs?: number
        maxDeposit?: bigint
        onSessionSettlement?: OnSessionSettlement
        settlementSchedule?: session.Parameters['settlementSchedule']
      } = {},
    ) {
      const rawStore = Store.memory()
      let activeChannelId: Hex | undefined
      let challengeRequests = 0
      let currentPayload: SessionCredentialPayload | undefined
      let settled = 0n
      let voucherPosts = 0
      const maxDeposit = options.maxDeposit ?? 3n
      const payment = Mppx_server.create({
        methods: [
          tempo_server.session({
            amount: '1',
            chainId,
            currencies: [token],
            decimals: 0,
            recipient: payer.address,
            settlementSchedule: options.settlementSchedule,
            store: rawStore,
            unitType: 'token',
            getClient: () => {
              const payload = currentPayload
              if (payload?.action === 'open') {
                return createServerClient([], payer, payload.channelId, {
                  descriptor: payload.descriptor,
                  receipt: transactionReceipt([openedLog(payload, maxDeposit)]),
                  state: { settled: 0n, deposit: maxDeposit, closeRequestedAt: 0 },
                })
              }
              if (payload?.action === 'close') {
                return createServerClient([], payer, payload.channelId, {
                  receipt: transactionReceipt([
                    closedLog(payload.channelId, BigInt(payload.cumulativeAmount), 0n),
                  ]),
                  state: { settled, deposit: maxDeposit, closeRequestedAt: 0 },
                })
              }
              return createServerClient([], payer, undefined, {
                sentReceipt: async () => {
                  if (!activeChannelId) throw new Error('missing channel context')
                  const channel = await channelStore(rawStore).getChannel(activeChannelId)
                  settled = channel?.highestVoucherAmount ?? settled
                  return transactionReceipt([settledLog(activeChannelId, settled)])
                },
                state: () => ({ settled, deposit: maxDeposit, closeRequestedAt: 0 }),
              })
            },
          }),
        ],
        realm: 'api.example.com',
        secretKey: 'test-secret-key-test-secret-key-32',
      })
      if (options.onSessionSettlement) payment.on('settlement.success', options.onSessionSettlement)

      const routeOptions = () => ({
        amount: '1',
        decimals: 0,
        suggestedDeposit: maxDeposit.toString(),
        ...(options.challengeTtlMs === undefined
          ? {}
          : { expires: new Date(Date.now() + options.challengeTtlMs) }),
      })
      const route = async (request: Request) => {
        currentPayload = undefined
        if (request.headers.has('Authorization')) {
          try {
            currentPayload = Credential.fromRequest<SessionCredentialPayload>(request).payload
            activeChannelId = currentPayload.channelId
            if (currentPayload.action === 'voucher') voucherPosts++
          } catch {}
        } else challengeRequests++
        const result = await payment.session(routeOptions())(request)
        currentPayload = undefined
        return result
      }

      const httpHandler = NodeRequest.toNodeListener(async (request) => {
        const result = await route(request)
        if (result.status === 402) return result.challenge
        return result.withReceipt(new Response('ok'))
      })

      const nodeServer = node_http.createServer(httpHandler)
      const wsServer = new WebSocketServer({ noServer: true })

      await new Promise<void>((resolve) => nodeServer.listen(0, resolve))
      const { port } = nodeServer.address() as { port: number }
      const server = Http.wrapServer(nodeServer, {
        port,
        url: `http://localhost:${port}`,
      })

      nodeServer.on('upgrade', (req, socket, head) => {
        if (req.url !== '/ws') {
          socket.destroy()
          return
        }
        wsServer.handleUpgrade(req, socket, head, (websocket) => {
          wsServer.emit('connection', websocket, req)
        })
      })

      return {
        rawStore,
        route,
        serveWebSocket: payment.session.serveWebSocket,
        server,
        wsServer,
        get port() {
          return port
        },
        get challengeRequests() {
          return challengeRequests
        },
        get voucherPosts() {
          return voucherPosts
        },
        close() {
          wsServer.close()
          server.close()
        },
      }
    }

    test('refreshes an expired challenge before sending a later websocket voucher', async () => {
      const harness = await createManagedWsHarness({ challengeTtlMs: 2_000, maxDeposit: 2n })
      harness.wsServer.on('connection', (socket: import('ws').WebSocket) => {
        void harness.serveWebSocket({
          socket,
          url: `${harness.server.url}/ws`,
          route: harness.route,
          generate: async function* (stream: TempoWs.SessionController) {
            await stream.charge()
            yield 'chunk-1'
            await new Promise((resolve) => setTimeout(resolve, 2_200))
            await stream.charge()
            yield 'chunk-2'
          },
        })
      })

      try {
        const manager = precompileSessionManager({
          account: payer,
          client: createSigningClient(),
          decimals: 0,
          fetch: globalThis.fetch,
          maxDeposit: '2',
          webSocket: WebSocket as never,
        })
        const ws = await manager.ws(`ws://localhost:${harness.port}/ws`)
        const chunks: string[] = []

        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('message', (event) => {
            if (typeof event.data === 'string') chunks.push(event.data)
          })
          ws.addEventListener('close', () => resolve(), { once: true })
          ws.addEventListener('error', () => reject(new Error('websocket stream failed')), {
            once: true,
          })
        })

        expect(chunks).toEqual(['chunk-1', 'chunk-2'])
        expect(harness.challengeRequests).toBeGreaterThan(1)
        expect(harness.voucherPosts).toBe(1)
      } finally {
        harness.close()
      }
    })

    test('open -> stream -> need-voucher -> resume -> close', async () => {
      const harness = await createManagedWsHarness({ maxDeposit: 3n })
      harness.wsServer.on('connection', (socket: import('ws').WebSocket) => {
        void harness.serveWebSocket({
          socket,
          url: `${harness.server.url}/ws`,
          route: harness.route,
          generate: async function* (stream: TempoWs.SessionController) {
            await stream.charge()
            yield 'chunk-1'
            await stream.charge()
            yield 'chunk-2'
            await stream.charge()
            yield 'chunk-3'
          },
        })
      })

      try {
        const manager = precompileSessionManager({
          account: payer,
          client: createSigningClient(),
          decimals: 0,
          fetch: globalThis.fetch,
          maxDeposit: '3',
          webSocket: WebSocket as never,
        })

        const ws = await manager.ws(`ws://localhost:${harness.port}/ws`)
        const chunks: string[] = []

        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('message', (event) => {
            if (typeof event.data !== 'string') return
            chunks.push(event.data)
          })
          ws.addEventListener('close', () => resolve(), { once: true })
          ws.addEventListener('error', () => reject(new Error('websocket stream failed')), {
            once: true,
          })
        })

        expect(chunks).toEqual(['chunk-1', 'chunk-2', 'chunk-3'])
        expect(harness.voucherPosts).toBeGreaterThan(0)

        const closeReceipt = await manager.close()
        expect(closeReceipt?.status).toBe('success')
        expect(closeReceipt?.spent).toBe('3')

        const channelId = manager.channelId
        expect(channelId).toBeTruthy()
        const persisted = await channelStore(harness.rawStore).getChannel(channelId!)
        expect(persisted?.finalized).toBe(true)
      } finally {
        harness.close()
      }
    })

    test.each([
      ['unit', { units: 2 }, 0],
      ['amount', { amount: '2' }, 0],
      ['interval', { intervalMs: 500 }, 750],
    ] as const)(
      'applies the %s settlement schedule after websocket charges',
      async (_label, settlementSchedule, chunkDelayMs) => {
        const settlements: Array<{ delta: bigint; trigger: string }> = []
        const harness = await createManagedWsHarness({
          maxDeposit: 3n,
          settlementSchedule,
          onSessionSettlement(context) {
            settlements.push({ delta: context.delta, trigger: context.trigger })
          },
        })
        harness.wsServer.on('connection', (socket: import('ws').WebSocket) => {
          void harness.serveWebSocket({
            socket,
            url: `${harness.server.url}/ws`,
            route: harness.route,
            generate: async function* (stream: TempoWs.SessionController) {
              for (const chunk of ['chunk-1', 'chunk-2', 'chunk-3']) {
                if (chunk === 'chunk-2' && chunkDelayMs)
                  await new Promise((resolve) => setTimeout(resolve, chunkDelayMs))
                await stream.charge()
                yield chunk
              }
            },
          })
        })

        try {
          const manager = precompileSessionManager({
            account: payer,
            client: createSigningClient(),
            decimals: 0,
            fetch: globalThis.fetch,
            maxDeposit: '3',
            webSocket: WebSocket as never,
          })
          const ws = await manager.ws(`ws://localhost:${harness.port}/ws`)
          const chunks: string[] = []

          await new Promise<void>((resolve, reject) => {
            ws.addEventListener('message', (event) => {
              if (typeof event.data === 'string') chunks.push(event.data)
            })
            ws.addEventListener('close', () => resolve(), { once: true })
            ws.addEventListener('error', () => reject(new Error('websocket stream failed')), {
              once: true,
            })
          })

          expect(chunks).toEqual(['chunk-1', 'chunk-2', 'chunk-3'])
          expect(harness.voucherPosts).toBeGreaterThan(0)
          expect(settlements).toEqual([{ delta: 2n, trigger: 'scheduled' }])
          await manager.close()
          expect(settlements).toEqual([
            { delta: 2n, trigger: 'scheduled' },
            { delta: 1n, trigger: 'close' },
          ])
          const persisted = await channelStore(harness.rawStore).getChannel(manager.channelId!)
          expect(persisted?.lastSettlementUnits).toBe(2)
        } finally {
          harness.close()
        }
      },
    )

    test('treats control-shaped application payloads as content', async () => {
      const harness = await createManagedWsHarness({ maxDeposit: 1n })
      const controlLookingChunk = JSON.stringify({
        mpp: 'payment-need-voucher',
        data: {
          channelId: `0x${'aa'.repeat(32)}`,
          requiredCumulative: '9',
          acceptedCumulative: '0',
          deposit: '9',
        },
      })
      harness.wsServer.on('connection', (socket: import('ws').WebSocket) => {
        void harness.serveWebSocket({
          socket,
          url: `${harness.server.url}/ws`,
          route: harness.route,
          generate: async function* (stream: TempoWs.SessionController) {
            await stream.charge()
            yield controlLookingChunk
          },
        })
      })

      try {
        const manager = precompileSessionManager({
          account: payer,
          client: createSigningClient(),
          decimals: 0,
          fetch: globalThis.fetch,
          maxDeposit: '1',
          webSocket: WebSocket as never,
        })

        const ws = await manager.ws(`ws://localhost:${harness.port}/ws`)
        const chunks: string[] = []

        await new Promise<void>((resolve, reject) => {
          ws.addEventListener('message', (event) => {
            if (typeof event.data !== 'string') return
            chunks.push(event.data)
          })
          ws.addEventListener('close', () => resolve(), { once: true })
          ws.addEventListener('error', () => reject(new Error('websocket stream failed')), {
            once: true,
          })
        })

        expect(chunks).toEqual([controlLookingChunk])
        expect(harness.voucherPosts).toBe(0)

        const closeReceipt = await manager.close()
        expect(closeReceipt?.status).toBe('success')
        expect(closeReceipt?.spent).toBe('1')
      } finally {
        harness.close()
      }
    })

    test('refuses websocket voucher requests beyond local maxDeposit', async () => {
      const harness = await createManagedWsHarness({ maxDeposit: 1n })
      harness.wsServer.on('connection', (socket: import('ws').WebSocket) => {
        void harness.serveWebSocket({
          socket,
          url: `${harness.server.url}/ws`,
          route: harness.route,
          generate: async function* (stream: TempoWs.SessionController) {
            await stream.charge()
            yield 'chunk-1'
            await stream.charge()
            yield 'chunk-2'
          },
        })
      })

      try {
        const manager = precompileSessionManager({
          account: payer,
          client: createSigningClient(),
          decimals: 0,
          fetch: globalThis.fetch,
          maxDeposit: '1',
          webSocket: WebSocket as never,
        })

        const ws = await manager.ws(`ws://localhost:${harness.port}/ws`)
        const closeEvent = await new Promise<{ code: number; reason: string }>(
          (resolve, reject) => {
            ws.addEventListener(
              'close',
              (event) => resolve({ code: event.code, reason: event.reason }),
              { once: true },
            )
            ws.addEventListener('error', () => reject(new Error('websocket stream failed')), {
              once: true,
            })
          },
        )

        expect(closeEvent.code).toBe(3008)
        expect(closeEvent.reason).toBe('requested voucher amount 2 exceeds local maxDeposit 1')
      } finally {
        harness.close()
      }
    })

    test('rejects websocket receipts bound to a different channel', async () => {
      const harness = await createManagedWsHarness({ maxDeposit: 1n })
      const wrongChannelId = `0x${'11'.repeat(32)}` as Hex
      harness.wsServer.on('connection', (socket: import('ws').WebSocket) => {
        socket.once('message', (data) => {
          const message = TempoWs.parseMessage(data.toString())
          if (!message || message.mpp !== 'authorization') return

          const credential = Credential.deserialize<SessionCredentialPayload>(message.authorization)
          socket.send(
            TempoWs.formatReceiptMessage({
              method: 'tempo',
              intent: 'session',
              status: 'success',
              timestamp: new Date().toISOString(),
              reference: wrongChannelId,
              challengeId: credential.challenge.id,
              channelId: wrongChannelId,
              acceptedCumulative: '1',
              spent: '0',
              units: 0,
            }),
          )
        })
      })

      try {
        const manager = precompileSessionManager({
          account: payer,
          client: createSigningClient(),
          decimals: 0,
          fetch: globalThis.fetch,
          maxDeposit: '1',
          webSocket: WebSocket as never,
        })

        await expect(manager.ws(`ws://localhost:${harness.port}/ws`)).rejects.toThrow(
          'received mismatched payment-receipt frame',
        )
      } finally {
        harness.close()
      }
    })

    test('rejects close-ready receipts beyond local voucher state', async () => {
      const harness = await createManagedWsHarness({ maxDeposit: 1n })
      harness.wsServer.on('connection', (socket: import('ws').WebSocket) => {
        let openCredential: Credential.Credential<SessionCredentialPayload> | undefined

        socket.on('message', (data) => {
          const message = TempoWs.parseMessage(data.toString())
          if (!message) return

          if (message.mpp === 'authorization') {
            openCredential = Credential.deserialize<SessionCredentialPayload>(message.authorization)
            const payload = openCredential.payload
            if (payload.action !== 'open') return
            socket.send(
              TempoWs.formatReceiptMessage({
                method: 'tempo',
                intent: 'session',
                status: 'success',
                timestamp: new Date().toISOString(),
                reference: payload.channelId,
                challengeId: openCredential.challenge.id,
                channelId: payload.channelId,
                acceptedCumulative: payload.cumulativeAmount,
                spent: '0',
                units: 0,
              }),
            )
            return
          }

          if (message.mpp !== 'payment-close-request' || !openCredential) return
          const payload = openCredential.payload
          socket.send(
            TempoWs.formatCloseReadyMessage({
              method: 'tempo',
              intent: 'session',
              status: 'success',
              timestamp: new Date().toISOString(),
              reference: payload.channelId,
              challengeId: openCredential.challenge.id,
              channelId: payload.channelId,
              acceptedCumulative: '1',
              spent: '9',
              units: 1,
            }),
          )
        })
      })

      try {
        const manager = precompileSessionManager({
          account: payer,
          client: createSigningClient(),
          decimals: 0,
          fetch: globalThis.fetch,
          maxDeposit: '1',
          webSocket: WebSocket as never,
        })

        await manager.ws(`ws://localhost:${harness.port}/ws`)
        await expect(manager.close()).rejects.toThrow(
          'received payment-close-ready beyond local voucher state',
        )
      } finally {
        harness.close()
      }
    })

    test('fallback close after socket death signs for delivered amount, not full voucher', async () => {
      const harness = await createManagedWsHarness({ maxDeposit: 3n })
      let serverSocket: import('ws').WebSocket | null = null
      harness.wsServer.on('connection', (socket: import('ws').WebSocket) => {
        serverSocket = socket
        void harness.serveWebSocket({
          socket,
          url: `${harness.server.url}/ws`,
          route: harness.route,
          generate: async function* (stream: TempoWs.SessionController) {
            await stream.charge()
            yield 'chunk-1'
            await stream.charge()
            yield 'chunk-2'
            await new Promise((resolve) => setTimeout(resolve, 60_000))
          },
        })
      })

      try {
        const manager = precompileSessionManager({
          account: payer,
          client: createSigningClient(),
          decimals: 0,
          fetch: globalThis.fetch,
          maxDeposit: '3',
          webSocket: WebSocket as never,
        })

        const ws = await manager.ws(`ws://localhost:${harness.port}/ws`)
        const chunks: string[] = []

        await new Promise<void>((resolve) => {
          ws.addEventListener('message', (event) => {
            if (typeof event.data !== 'string') return
            chunks.push(event.data)
            if (chunks.length === 2) serverSocket?.terminate()
          })
          ws.addEventListener('close', () => resolve(), { once: true })
        })

        expect(chunks).toEqual(['chunk-1', 'chunk-2'])

        const closeReceipt = await manager.close()
        expect(closeReceipt).toBeDefined()
        expect(BigInt(closeReceipt!.spent)).toBeLessThanOrEqual(2n)
        expect(BigInt(closeReceipt!.spent)).toBeGreaterThan(0n)
        expect(BigInt(closeReceipt!.spent)).toBeLessThan(3n)
      } finally {
        harness.close()
      }
    })

    test('rejects tx-bearing open receipts replayed during websocket close', async () => {
      const harness = await createManagedWsHarness({ maxDeposit: 1n })
      harness.wsServer.on('connection', (socket: import('ws').WebSocket) => {
        let openCredential: Credential.Credential<SessionCredentialPayload> | undefined
        let openReceipt: SessionReceipt | undefined

        socket.on('message', (data) => {
          const message = TempoWs.parseMessage(data.toString())
          if (!message) return

          if (message.mpp === 'authorization') {
            const credential = Credential.deserialize<SessionCredentialPayload>(
              message.authorization,
            )
            const payload = credential.payload
            if (payload.action === 'close') {
              if (openReceipt) socket.send(TempoWs.formatReceiptMessage(openReceipt))
              return
            }
            if (payload.action !== 'open') return

            openCredential = credential
            openReceipt = {
              method: 'tempo',
              intent: 'session',
              status: 'success',
              timestamp: new Date().toISOString(),
              reference: payload.channelId,
              challengeId: credential.challenge.id,
              channelId: payload.channelId,
              acceptedCumulative: payload.cumulativeAmount,
              spent: '0',
              units: 0,
              txHash: `0x${'12'.repeat(32)}` as Hex,
            }
            socket.send(TempoWs.formatReceiptMessage(openReceipt))
            return
          }

          if (message.mpp !== 'payment-close-request' || !openCredential) return
          const payload = openCredential.payload
          socket.send(
            TempoWs.formatCloseReadyMessage({
              method: 'tempo',
              intent: 'session',
              status: 'success',
              timestamp: new Date().toISOString(),
              reference: payload.channelId,
              challengeId: openCredential.challenge.id,
              channelId: payload.channelId,
              acceptedCumulative: '1',
              spent: '0',
              units: 0,
            }),
          )
        })
      })

      try {
        const manager = precompileSessionManager({
          account: payer,
          client: createSigningClient(),
          decimals: 0,
          fetch: globalThis.fetch,
          maxDeposit: '1',
          webSocket: WebSocket as never,
        })

        await manager.ws(`ws://localhost:${harness.port}/ws`)
        await expect(manager.close()).rejects.toThrow(
          'received mismatched payment-close receipt frame',
        )
      } finally {
        harness.close()
      }
    })
  })

  test('does not let a racing lower voucher regress highest accepted precompile voucher', async () => {
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    const lowerVoucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(200n),
      chainId,
    )
    const higherVoucher = await ClientOps.createVoucherPayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(500n),
      chainId,
    )
    if (higherVoucher.action !== 'voucher') throw new Error('expected voucher payload')

    const seedStore = channelStore(Store.memory())
    await persistPrecompileChannel(seedStore, openPayload, {
      highestVoucherAmount: 100n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 100n,
        signature: openPayload.signature,
      },
    })
    const stale = (await seedStore.getChannel(openPayload.channelId))!
    let stored: ChannelStore.State = {
      ...stale,
      highestVoucherAmount: 500n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 500n,
        signature: higherVoucher.signature,
      },
    }
    const racingStore = {
      async get(_key: string) {
        return stale as never
      },
      async put(_key: string, value: unknown) {
        stored = value as ChannelStore.State
      },
      async delete(_key: string) {},
      async update<result>(
        _key: string,
        fn: (current: unknown | null) => Store.Change<unknown, result>,
      ): Promise<result> {
        const change = fn(stored)
        if (change.op === 'set') stored = change.value as ChannelStore.State
        return change.result
      },
    } as Store.AtomicStore
    const method = session({
      account: payer,
      amount: '1',
      chainId,
      channelStateTtl: Number.MAX_SAFE_INTEGER,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: racingStore,
      unitType: 'request',
      getClient: () => createStateClient(payer),
    })

    const receipt = await validateAndBroadcast(method, {
      credential: voucherCredential(lowerVoucher, openPayload.channelId),
      request: verifyRequest(openPayload.channelId),
    })

    expect((receipt as SessionReceipt).acceptedCumulative).toBe('500')
    expect(stored.highestVoucherAmount).toBe(500n)
    expect(stored.highestVoucher?.signature).toBe(higherVoucher.signature)
  })

  async function createCloseRollbackHarness(
    options: { onSessionSettlementFailure?: OnSessionSettlementFailure } = {},
  ) {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, { payee: payer.address })
    const method = session({
      account: payer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () => createStateClient(payer),
    })
    if (options.onSessionSettlementFailure)
      onSettlementFailure(method, options.onSessionSettlementFailure)
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )
    return {
      openPayload,
      store,
      verify: () =>
        validateAndBroadcast(method, {
          credential: voucherCredential(payload, openPayload.channelId),
          request: verifyRequest(openPayload.channelId),
        }),
    }
  }

  test('reports a failed precompile close to onSessionSettlementFailure', async () => {
    const failures: { channelId: Hex; trigger: string }[] = []
    const { openPayload, verify } = await createCloseRollbackHarness({
      onSessionSettlementFailure: ({ channelId, trigger }) => {
        failures.push({ channelId, trigger })
      },
    })
    const closeOnChain = vi
      .spyOn(Chain, 'closeOnChain')
      .mockRejectedValue(new Error('submission failed'))

    try {
      await expect(verify()).rejects.toThrow(/submission failed/)
      expect(failures).toEqual([{ channelId: openPayload.channelId, trigger: 'close' }])
    } finally {
      closeOnChain.mockRestore()
    }
  })

  test('marks pending precompile close before broadcast and keeps it when broadcast fails', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
    })
    let observedPending = false
    const method = session({
      account: payer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createClient({
          account: payer,
          chain: testChain,
          transport: custom(
            {
              async request(args) {
                if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
                if (args.method === 'eth_call')
                  return encodeFunctionResult({
                    abi: escrowAbi,
                    functionName: 'getChannelState',
                    result: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
                  })
                if (args.method === 'eth_sendRawTransaction') {
                  observedPending =
                    (await store.getChannel(openPayload.channelId))!.closeRequestedAt !== 0n
                  throw new Error('broadcast failed')
                }
                if (args.method === 'eth_estimateGas') return '0x5208'
                if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
                if (args.method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
                throw new Error(`unexpected rpc request: ${args.method}`)
              },
            },
            { retryCount: 0 },
          ),
        }),
    })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/broadcast failed/)
    expect(observedPending).toBe(true)
    // A failed broadcast may still have reached the node, so the channel stays closing.
    expect((await store.getChannel(openPayload.channelId))!.closeRequestedAt).not.toBe(0n)
  })

  test.each([
    { failure: 'rejected submission', restored: true },
    { failure: 'fee-payer policy', restored: true },
    { failure: 'preparation', restored: true },
    { failure: 'submission', restored: false },
    { failure: 'revert', restored: true },
    { failure: 'receipt', restored: false },
  ] as const)(
    'restores pending precompile close after a $failure failure: $restored',
    async ({ failure, restored }) => {
      const { openPayload, store, verify } = await createCloseRollbackHarness()
      let pendingCloseStartedAt = 0n
      const closeOnChain = vi.spyOn(Chain, 'closeOnChain').mockImplementation(async (client) => {
        pendingCloseStartedAt = (await store.getChannel(openPayload.channelId))!.closeRequestedAt
        if (failure === 'rejected submission')
          throw new VerificationFailedError({ reason: 'rejected submission failed' })
        if (failure === 'fee-payer policy')
          throw new BadRequestError({ reason: 'fee-payer policy failed' })
        if (failure === 'preparation') throw new Error('preparation failed')
        // Hand the transaction to the node before failing or returning its hash.
        await client
          .request({ method: 'eth_sendRawTransaction', params: ['0x00'] })
          .catch(() => undefined)
        if (failure === 'submission') throw new Error('submission failed')
        return `0x${'ab'.repeat(32)}`
      })
      const waitForSuccessfulReceipt = vi
        .spyOn(Chain, 'waitForSuccessfulReceipt')
        .mockRejectedValue(
          failure === 'revert'
            ? new VerificationFailedError({ reason: 'precompile transaction reverted' })
            : new Error('receipt failed'),
        )

      try {
        await expect(verify()).rejects.toThrow(
          failure === 'revert' ? /reverted/ : new RegExp(`${failure} failed`),
        )
        expect(pendingCloseStartedAt).not.toBe(0n)
        expect((await store.getChannel(openPayload.channelId))!.closeRequestedAt).toBe(
          restored ? 0n : pendingCloseStartedAt,
        )
        expect(waitForSuccessfulReceipt).toHaveBeenCalledTimes(
          failure === 'revert' || failure === 'receipt' ? 1 : 0,
        )
      } finally {
        closeOnChain.mockRestore()
        waitForSuccessfulReceipt.mockRestore()
      }
    },
  )

  test.each([
    {
      name: 'preserves concurrent channel fields',
      async mutate(store: ChannelStore.ChannelStore, channelId: Hex) {
        await store.updateChannel(channelId, (current) =>
          current ? { ...current, spent: 200n, units: 2 } : current,
        )
      },
      assert(channel: ChannelStore.State | null, _pendingCloseStartedAt: bigint) {
        expect(channel).toMatchObject({ closeRequestedAt: 0n, spent: 200n, units: 2 })
      },
    },
    {
      name: 'does not clear a newer pending close',
      async mutate(store: ChannelStore.ChannelStore, channelId: Hex) {
        await store.updateChannel(channelId, (current) =>
          current ? { ...current, closeRequestedAt: current.closeRequestedAt + 1n } : current,
        )
      },
      assert(channel: ChannelStore.State | null, pendingCloseStartedAt: bigint) {
        expect(channel?.closeRequestedAt).toBe(pendingCloseStartedAt + 1n)
      },
    },
    {
      name: 'does not recreate a deleted channel',
      async mutate(store: ChannelStore.ChannelStore, channelId: Hex) {
        await store.updateChannel(channelId, () => null)
      },
      assert(channel: ChannelStore.State | null, _pendingCloseStartedAt: bigint) {
        expect(channel).toBeNull()
      },
    },
  ])('$name when precompile close submission fails', async ({ assert, mutate }) => {
    const { openPayload, store, verify } = await createCloseRollbackHarness()
    let pendingCloseStartedAt = 0n
    const closeOnChain = vi.spyOn(Chain, 'closeOnChain').mockImplementation(async () => {
      pendingCloseStartedAt = (await store.getChannel(openPayload.channelId))!.closeRequestedAt
      expect(pendingCloseStartedAt).not.toBe(0n)
      await mutate(store, openPayload.channelId)
      throw new VerificationFailedError({ reason: 'submission failed' })
    })

    try {
      await expect(verify()).rejects.toThrow(/submission failed/)
      assert(await store.getChannel(openPayload.channelId), pendingCloseStartedAt)
    } finally {
      closeOnChain.mockRestore()
    }
  })

  test('precompile settle returns txHash when channel disappears before final write', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, { payee: payer.address, spent: 100n })
    const client = createServerClient([], payer, openPayload.channelId, {
      receipt: transactionReceipt([settledLog(openPayload.channelId, 100n)]),
      state: { settled: 100n, deposit: 1_000n, closeRequestedAt: 0 },
    })
    let deleted = false
    const disappearingStore = {
      async get(key: string) {
        return rawStore.get(key)
      },
      async put(key: string, value: unknown) {
        return rawStore.put(key, value)
      },
      async delete(key: string) {
        return rawStore.delete(key)
      },
      async update<result>(
        key: string,
        fn: (current: unknown | null) => Store.Change<unknown, result>,
      ): Promise<result> {
        if (!deleted) {
          deleted = true
          return rawStore.update(key, fn)
        }
        const change = fn(null)
        return change.result
      },
    } as Store.AtomicStore

    const { settle } = await import('./Session.js')
    await expect(settle(disappearingStore, client, openPayload.channelId)).resolves.toBe(
      `0x${'aa'.repeat(32)}`,
    )
  })

  test('precompile close still returns receipt when channel disappears before final write', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, { payee: payer.address, spent: 100n })
    const signature = await Voucher.signVoucher(
      createSigningClient(),
      payer,
      { channelId: openPayload.channelId, cumulativeAmount: 100n },
      tip20ChannelEscrow,
      chainId,
    )
    const closeSignature = await Voucher.signCloseAuthorization(
      createSigningClient(),
      payer,
      { channelId: openPayload.channelId, cumulativeAmount: 100n },
      tip20ChannelEscrow,
      chainId,
    )
    const method = session({
      account: payer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createServerClient([], payer, openPayload.channelId, {
          receipt: transactionReceipt([closedLog(openPayload.channelId, 100n, 900n)]),
          state: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
        }),
    })
    let deleteBeforeFinalWrite = false
    const originalUpdate = store.updateChannel.bind(store)
    store.updateChannel = (async (channelId, fn) => {
      if (deleteBeforeFinalWrite) return fn(null as never) as never
      const result = await originalUpdate(channelId, fn)
      deleteBeforeFinalWrite = true
      return result
    }) as typeof store.updateChannel

    const receipt = (await validateAndBroadcast(method, {
      credential: {
        challenge: makeChallenge(openPayload.channelId),
        payload: {
          action: 'close',
          channelId: openPayload.channelId,
          closeSignature,
          cumulativeAmount: '100',
          descriptor: openPayload.descriptor,
          signature,
        },
        source: sourceFor(),
      },
      request: verifyRequest(openPayload.channelId),
    })) as SessionReceipt

    expect(receipt.txHash).toBe(`0x${'aa'.repeat(32)}`)
    expect(receipt.spent).toBe('100')
  })

  test('rejects close when precompile channel is finalized on-chain', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, { payee: payer.address, spent: 100n })
    const signature = await Voucher.signVoucher(
      createSigningClient(),
      payer,
      { channelId: openPayload.channelId, cumulativeAmount: 100n },
      tip20ChannelEscrow,
      chainId,
    )
    const closeSignature = await Voucher.signCloseAuthorization(
      createSigningClient(),
      payer,
      { channelId: openPayload.channelId, cumulativeAmount: 100n },
      tip20ChannelEscrow,
      chainId,
    )
    const method = session({
      account: payer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () => createStateClient(payer, { settled: 0n, deposit: 0n, closeRequestedAt: 0 }),
    })

    await expect(
      validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(openPayload.channelId),
          payload: {
            action: 'close',
            channelId: openPayload.channelId,
            closeSignature,
            cumulativeAmount: '100',
            descriptor: openPayload.descriptor,
            signature,
          },
          source: sourceFor(),
        },
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/channel deposit is zero/)
  })

  test('pending precompile close blocks concurrent charges', async () => {
    const { store } = createServer()
    const openPayload = await createOpenPayload({ initialAmount: 100n })
    await persistPrecompileChannel(store, openPayload, {
      closeRequestedAt: 1n,
      highestVoucherAmount: 500n,
      spent: 100n,
    })

    await expect(charge(store, openPayload.channelId, 1n)).rejects.toThrow(/pending close request/)
  })

  test('rejects server-driven close when no account is available', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload)
    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () => createStateClient(null),
    })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/no account available/)
  })

  test('accepts server-driven close account override matching the channel payee', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: wrongPayer.address,
    })
    const method = session({
      account: wrongPayer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () => createStateClient(payer),
    })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/eth_sendRawTransaction/)
  })

  test('uses request-specified fee payer account for server-driven precompile close', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: wrongPayer.address,
    })
    const method = session({
      account: wrongPayer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      feeToken: token,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () => createStateClient(payer),
    })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequestWithFeePayer(openPayload.channelId, payer),
      }),
    ).rejects.toThrow(/eth_sendRawTransaction/)
  })

  test('accepts server-driven close sender matching a nonzero precompile operator', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload({
      operator: wrongPayer.address,
    })
    await persistPrecompileChannel(store, openPayload)
    const method = session({
      account: wrongPayer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      operator: wrongPayer.address,
      store: rawStore,
      unitType: 'request',
      getClient: () => createStateClient(payer),
    })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(openPayload.channelId, { operator: wrongPayer.address }),
          payload,
          source: sourceFor(),
        },
        request: verifyRequest(openPayload.channelId, { operator: wrongPayer.address }),
      }),
    ).rejects.toThrow(/eth_sendRawTransaction/)
  })

  test('rejects an invalid close sender and restores pending close state', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload)
    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () => createStateClient(wrongPayer),
    })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )

    await expect(
      validateAndBroadcast(method, {
        credential: voucherCredential(payload, openPayload.channelId),
        request: verifyRequest(openPayload.channelId),
      }),
    ).rejects.toThrow(/tx sender .* is not the channel payee/)
    expect((await store.getChannel(openPayload.channelId))!.closeRequestedAt).toBe(0n)
  })
})

describe('session settlement extensions', () => {
  test.each([
    ['no schedule is configured', undefined],
    ['the configured threshold is not due', { units: 11 }],
  ] as const)('does not resolve a client when %s', async (_label, settlementSchedule) => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    let clientResolutions = 0
    await persistPrecompileChannel(store, openPayload, {
      highestVoucherAmount: 500n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 500n,
        signature: '0x1234',
      },
      spent: 500n,
      units: 10,
    })

    const payment = Mppx_server.create({
      methods: [
        tempo_server.session({
          account: payer,
          amount: '1',
          chainId,
          currencies: [token],
          decimals: 0,
          getClient() {
            clientResolutions++
            throw new Error('client should not be resolved')
          },
          recipient: payee,
          settlementSchedule,
          store: rawStore,
          unitType: 'token',
        }),
      ],
      realm: 'api.example.com',
      secretKey: 'test-secret-key-test-secret-key-32',
    })
    const channel = await store.getChannel(openPayload.channelId)

    await expect(payment.session.settleScheduled(channel!)).resolves.toBeUndefined()
    expect(clientResolutions).toBe(0)
  })
})

describe('onSessionSettlement', () => {
  function createSettleClient(
    channelId: Hex,
    settledAmount: bigint,
    options: {
      broadcastError?: Error | undefined
      deltaPaid?: bigint | undefined
      /** Settled amount a replica behind the receipt's block reports at `latest`. */
      latestSettled?: bigint | undefined
      /** Reverts the settle's gas estimate this many times, like a replica behind the open. */
      preparationReverts?: number | undefined
      /** Records each RPC method the client sends. */
      requests?: string[] | undefined
    } = {},
  ) {
    let preparationReverts = options.preparationReverts ?? 0
    return createClient({
      account: payer,
      chain: testChain,
      transport: custom(
        {
          async request(args) {
            options.requests?.push(args.method)
            if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
            if (args.method === 'eth_getTransactionCount') return '0x0'
            if (args.method === 'eth_estimateGas' && preparationReverts-- > 0)
              throw new RpcRequestError({
                body: args,
                error: {
                  code: 3,
                  message:
                    'execution reverted: TIP20 channel reserve error: ChannelNotFound(ChannelNotFound)',
                },
                url: 'http://localhost',
              })
            if (args.method === 'eth_estimateGas') return '0x5208'
            if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
            if (args.method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
            if (
              options.broadcastError &&
              (args.method === 'eth_sendRawTransaction' || args.method === 'eth_sendTransaction')
            )
              throw options.broadcastError
            if (args.method === 'eth_sendRawTransaction') return `0x${'cc'.repeat(32)}`
            if (args.method === 'eth_sendTransaction') return `0x${'cc'.repeat(32)}`
            if (args.method === 'eth_getTransactionReceipt')
              return transactionReceipt([
                settledLog(channelId, settledAmount, options.deltaPaid ?? settledAmount),
              ])
            if (args.method === 'eth_call') {
              const block = (args.params as readonly unknown[])[1]
              const settled =
                block === 'latest' && options.latestSettled !== undefined
                  ? options.latestSettled
                  : settledAmount
              return encodeFunctionResult({
                abi: escrowAbi,
                functionName: 'getChannelState',
                result: { settled, deposit: 1_000n, closeRequestedAt: 0 },
              })
            }
            throw new Error(`unexpected rpc request: ${args.method}`)
          },
        },
        { retryCount: 0 },
      ),
    })
  }

  test('fires onSessionSettlement for explicit settle() calls', async () => {
    const events: { trigger: string; txHash: string; amount: bigint; delta: bigint }[] = []
    const store = Store.memory()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(channelStore(store), openPayload, {
      payee: payer.address,
      spent: 100n,
      highestVoucherAmount: 100n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 100n,
        signature: '0x1234',
      },
    })

    const { settle } = await import('./Session.js')
    const client = createSettleClient(openPayload.channelId, 100n)
    await settle(store, client, openPayload.channelId, {
      onSessionSettlement: (ctx) => {
        events.push({
          trigger: ctx.trigger,
          txHash: ctx.txHash,
          amount: ctx.amount,
          delta: ctx.delta,
        })
      },
    })

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      trigger: 'settle',
      txHash: `0x${'cc'.repeat(32)}`,
      amount: 100n,
      delta: 100n,
    })
  })

  test('settles the largest voucher within spent instead of the highest one', async () => {
    const store = channelStore(Store.memory())
    const openPayload = await createOpenPayload()
    // A credit left the highest voucher above spent; only the earlier voucher is all spent.
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 350n,
      highestVoucherAmount: 500n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 500n,
        signature: '0x1234',
      },
      retainedVouchers: [{ cumulativeAmount: 300n, signature: '0x5678' }],
    })
    const settleOnChain = vi.spyOn(Chain, 'settleOnChain')

    const { settle } = await import('./Session.js')
    try {
      await expect(
        settle(store, createSettleClient(openPayload.channelId, 300n), openPayload.channelId),
      ).resolves.toBe(`0x${'cc'.repeat(32)}`)
      expect(settleOnChain).toHaveBeenCalledWith(
        expect.anything(),
        openPayload.descriptor,
        300n,
        '0x5678',
        tip20ChannelEscrow,
        expect.objectContaining({ validBefore: expect.any(Number) }),
      )
    } finally {
      settleOnChain.mockRestore()
    }
    const settled = await store.getChannel(openPayload.channelId)
    expect(settled).toMatchObject({
      lastSettlementSpent: 300n,
      retainedVouchers: [],
      settledOnChain: 300n,
      spent: 350n,
    })
    expect(settled?.pendingSettlement).toBeUndefined()
  })

  test('sends nothing when no accepted voucher is within spent', async () => {
    const store = channelStore(Store.memory())
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, { payee: payer.address, spent: 99n })
    const requests: string[] = []

    const { settle } = await import('./Session.js')
    await expect(
      settle(
        store,
        createSettleClient(openPayload.channelId, 100n, { requests }),
        openPayload.channelId,
      ),
    ).rejects.toThrow(/nothing to settle/)
    expect(requests.some((method) => method.startsWith('eth_send'))).toBe(false)
  })

  test('declines credits below a settlement that may still land', async () => {
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, { payee: payer.address, spent: 100n })
    const inner = createSettleClient(openPayload.channelId, 100n)
    const receiptRequested = Promise.withResolvers<void>()
    const releaseReceipt = Promise.withResolvers<void>()
    const client = createClient({
      account: payer,
      chain: testChain,
      transport: custom(
        {
          async request(args) {
            if (args.method === 'eth_getTransactionReceipt') {
              receiptRequested.resolve()
              await releaseReceipt.promise
            }
            return inner.request(args as never)
          },
        },
        { retryCount: 0 },
      ),
    })

    const { credit, settle } = await import('./Session.js')
    const settlement = settle(store, client, openPayload.channelId)
    await receiptRequested.promise
    await expect(
      credit(rawStore, openPayload.channelId, 40n, { idempotencyKey: 'refund-1' }),
    ).resolves.toMatchObject({ status: 'declined', reason: 'belowSettled' })
    releaseReceipt.resolve()
    await settlement

    expect(await store.getChannel(openPayload.channelId)).toMatchObject({
      settledOnChain: 100n,
      spent: 100n,
    })
  })

  test('charges a durable job once per operation ID', async () => {
    const rawStore = Store.memory()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(channelStore(rawStore), openPayload, {
      highestVoucherAmount: 100n,
      spent: 0n,
    })

    const first = await charge(rawStore, openPayload.channelId, 60n, { idempotencyKey: 'op-1' })
    const retried = await charge(rawStore, openPayload.channelId, 60n, { idempotencyKey: 'op-1' })

    expect(first).toMatchObject({ spent: 60n, units: 1 })
    expect(retried).toMatchObject({ spent: 60n, units: 1 })
    await expect(
      charge(rawStore, openPayload.channelId, 30n, { idempotencyKey: 'op-1' }),
    ).rejects.toBeInstanceOf(ChannelStore.IdempotencyKeyConflictError)
    await expect(charge(rawStore, openPayload.channelId, 60n)).rejects.toThrow(
      /requested 60, available 40/,
    )
  })

  test('rejects a store without atomic updates at construction', () => {
    const memory = Store.memory()
    const rawStore: Store.Store = {
      get: memory.get.bind(memory),
      put: memory.put.bind(memory),
      delete: memory.delete.bind(memory),
    }

    // Callers without type checking can still pass a store that lacks `update`.
    expect(() => createServer({ store: rawStore as never })).toThrow(
      'tempo.session() requires a store with an atomic `update` method',
    )
  })

  test('refuses charges and credits on a store without atomic updates', async () => {
    const memory = Store.memory()
    const rawStore: Store.Store = {
      get: memory.get.bind(memory),
      put: memory.put.bind(memory),
      delete: memory.delete.bind(memory),
    }
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(channelStore(memory), openPayload, {
      highestVoucherAmount: 100n,
      spent: 50n,
    })
    const { credit } = await import('./Session.js')

    await expect(charge(rawStore, openPayload.channelId, 10n)).rejects.toThrow(
      'session charges require an atomic store',
    )
    await expect(
      credit(rawStore, openPayload.channelId, 10n, { idempotencyKey: 'refund-1' }),
    ).rejects.toThrow('session credits require an atomic store')
    expect(await channelStore(memory).getChannel(openPayload.channelId)).toMatchObject({
      spent: 50n,
    })
  })

  test('retries a settle whose preparation reverts on a replica behind the open', async () => {
    const store = Store.memory()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(channelStore(store), openPayload, {
      payee: payer.address,
      spent: 100n,
      highestVoucherAmount: 100n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 100n,
        signature: '0x1234',
      },
    })

    const { settle } = await import('./Session.js')
    const requests: string[] = []
    const client = createSettleClient(openPayload.channelId, 100n, {
      preparationReverts: 2,
      requests,
    })

    await expect(settle(store, client, openPayload.channelId)).resolves.toBe(`0x${'cc'.repeat(32)}`)
    expect(requests.filter((method) => method === 'eth_estimateGas')).toHaveLength(3)
    expect(requests.filter((method) => method === 'eth_sendRawTransaction')).toHaveLength(1)
  })

  test('fails a settle whose preparation keeps reverting', async () => {
    const store = Store.memory()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(channelStore(store), openPayload, {
      payee: payer.address,
      spent: 100n,
      highestVoucherAmount: 100n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 100n,
        signature: '0x1234',
      },
    })

    const { settle } = await import('./Session.js')
    const client = createSettleClient(openPayload.channelId, 100n, {
      preparationReverts: Number.POSITIVE_INFINITY,
    })

    await expect(settle(store, client, openPayload.channelId)).rejects.toThrow('ChannelNotFound')
  })

  test('does not retry a settle whose broadcast fails', async () => {
    const store = Store.memory()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(channelStore(store), openPayload, {
      payee: payer.address,
      spent: 100n,
      highestVoucherAmount: 100n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 100n,
        signature: '0x1234',
      },
    })
    const requests: string[] = []
    const client = createSettleClient(openPayload.channelId, 100n, {
      broadcastError: new Error('broadcast failed'),
      requests,
    })

    const { settle } = await import('./Session.js')

    await expect(settle(store, client, openPayload.channelId)).rejects.toThrow('broadcast failed')
    expect(requests.filter((method) => method === 'eth_sendRawTransaction')).toHaveLength(1)
  })

  test('fires onSessionSettlement for auto-scheduled settlements', async () => {
    const events: { trigger: string; channelId: string; amount: bigint; delta: bigint }[] = []
    const rawStore = Store.memory()
    const openPayload = await createOpenPayload()
    const store = channelStore(rawStore)
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 500n,
      units: 10,
      highestVoucherAmount: 500n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 500n,
        signature: '0x1234',
      },
    })

    const { maybeSettleScheduled } = await import('./Settlement.js')
    const client = createSettleClient(openPayload.channelId, 500n)
    const channel = await store.getChannel(openPayload.channelId)

    await maybeSettleScheduled({
      account: payer,
      channel: channel!,
      client,
      schedule: { units: 5 },
      store,
      onSessionSettlement: (ctx) => {
        events.push({
          trigger: ctx.trigger,
          channelId: ctx.channelId,
          amount: ctx.amount,
          delta: ctx.delta,
        })
      },
    })

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      trigger: 'scheduled',
      channelId: openPayload.channelId,
      amount: 500n,
      delta: 500n,
    })
  })

  test('delta reflects incremental scheduled settlement with prior on-chain settlement', async () => {
    const events: { trigger: string; amount: bigint; delta: bigint }[] = []
    const rawStore = Store.memory()
    const openPayload = await createOpenPayload()
    const store = channelStore(rawStore)
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 500n,
      units: 10,
      settledOnChain: 200n,
      highestVoucherAmount: 500n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 500n,
        signature: '0x1234',
      },
    })

    const { maybeSettleScheduled } = await import('./Settlement.js')
    const client = createSettleClient(openPayload.channelId, 500n, { deltaPaid: 300n })
    const channel = await store.getChannel(openPayload.channelId)

    await maybeSettleScheduled({
      account: payer,
      channel: channel!,
      client,
      schedule: { units: 5 },
      store,
      onSessionSettlement: (ctx) => {
        events.push({ trigger: ctx.trigger, amount: ctx.amount, delta: ctx.delta })
      },
    })

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      trigger: 'scheduled',
      amount: 500n,
      delta: 300n,
    })
  })

  test('fires onSessionSettlement for cooperative close', async () => {
    const events: { trigger: string; txHash: string; amount: bigint; delta: bigint }[] = []
    const openPayload = await createOpenPayload()
    const closedAmount = 100n
    const refundedAmount = 900n
    const rawStore = Store.memory()

    const closeClient = createClient({
      account: payer,
      chain: testChain,
      transport: custom(
        {
          async request(args) {
            if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
            if (args.method === 'eth_getTransactionCount') return '0x0'
            if (args.method === 'eth_estimateGas') return '0x5208'
            if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
            if (args.method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
            if (args.method === 'eth_sendRawTransaction') return `0x${'dd'.repeat(32)}`
            if (args.method === 'eth_sendTransaction') return `0x${'dd'.repeat(32)}`
            if (args.method === 'eth_getTransactionReceipt')
              return transactionReceipt([
                closedLog(openPayload.channelId, closedAmount, refundedAmount),
              ])
            if (args.method === 'eth_call') {
              return encodeFunctionResult({
                abi: escrowAbi,
                functionName: 'getChannelState',
                result: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
              })
            }
            throw new Error(`unexpected rpc request: ${args.method}`)
          },
        },
        { retryCount: 0 },
      ),
    })

    const method = session({
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () => closeClient,
    })
    onSettlement(method, (ctx) => {
      events.push({
        trigger: ctx.trigger,
        txHash: ctx.txHash,
        amount: ctx.amount,
        delta: ctx.delta,
      })
    })

    await persistPrecompileChannel(channelStore(rawStore), openPayload, {
      payee: payer.address,
      spent: 100n,
      highestVoucherAmount: 100n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 100n,
        signature: '0x1234',
      },
    })

    const signature = await Voucher.signVoucher(
      createSigningClient(),
      payer,
      { channelId: openPayload.channelId, cumulativeAmount: 100n },
      tip20ChannelEscrow,
      chainId,
    )
    const closeSignature = await Voucher.signCloseAuthorization(
      createSigningClient(),
      payer,
      { channelId: openPayload.channelId, cumulativeAmount: 100n },
      tip20ChannelEscrow,
      chainId,
    )

    await validateAndBroadcast(method, {
      credential: {
        challenge: makeChallenge(openPayload.channelId),
        payload: {
          action: 'close',
          channelId: openPayload.channelId,
          closeSignature,
          descriptor: openPayload.descriptor,
          cumulativeAmount: '100',
          signature,
        },
        source: sourceFor(),
      },
      request: verifyRequest(openPayload.channelId),
    })

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      trigger: 'close',
      txHash: `0x${'dd'.repeat(32)}`,
      amount: closedAmount,
      delta: closedAmount,
    })
  })

  test('delta reflects incremental settlement when channel has prior on-chain settlement', async () => {
    const events: { trigger: string; amount: bigint; delta: bigint }[] = []
    const store = Store.memory()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(channelStore(store), openPayload, {
      payee: payer.address,
      spent: 300n,
      settledOnChain: 200n,
      highestVoucherAmount: 300n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 300n,
        signature: '0x1234',
      },
    })

    const { settle } = await import('./Session.js')
    const client = createSettleClient(openPayload.channelId, 300n, { deltaPaid: 100n })
    await settle(store, client, openPayload.channelId, {
      onSessionSettlement: (ctx) => {
        events.push({ trigger: ctx.trigger, amount: ctx.amount, delta: ctx.delta })
      },
    })

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      trigger: 'settle',
      amount: 300n,
      delta: 100n,
    })
  })

  test.each([
    { priorSettled: 50n, spent: 100n },
    { priorSettled: 100n, spent: 0n },
  ])(
    'close captures no more than max(spent=$spent, settled=$priorSettled)',
    async ({ priorSettled, spent }) => {
      const events: { trigger: string; amount: bigint; delta: bigint }[] = []
      const openPayload = await createOpenPayload()
      const closedAmount = 100n
      const refundedAmount = 900n
      const rawStore = Store.memory()

      const closeClient = createClient({
        account: payer,
        chain: testChain,
        transport: custom(
          {
            async request(args) {
              if (args.method === 'eth_chainId') return `0x${chainId.toString(16)}`
              if (args.method === 'eth_getTransactionCount') return '0x0'
              if (args.method === 'eth_estimateGas') return '0x5208'
              if (args.method === 'eth_maxPriorityFeePerGas') return '0x1'
              if (args.method === 'eth_getBlockByNumber') return { baseFeePerGas: '0x1' }
              if (args.method === 'eth_sendRawTransaction') return `0x${'dd'.repeat(32)}`
              if (args.method === 'eth_sendTransaction') return `0x${'dd'.repeat(32)}`
              if (args.method === 'eth_getTransactionReceipt')
                return transactionReceipt([
                  closedLog(openPayload.channelId, closedAmount, refundedAmount),
                ])
              if (args.method === 'eth_call') {
                return encodeFunctionResult({
                  abi: escrowAbi,
                  functionName: 'getChannelState',
                  result: { settled: priorSettled, deposit: 1_000n, closeRequestedAt: 0 },
                })
              }
              throw new Error(`unexpected rpc request: ${args.method}`)
            },
          },
          { retryCount: 0 },
        ),
      })

      const method = session({
        amount: '1',
        chainId,
        currency: token,
        decimals: 0,
        recipient: payee,
        store: rawStore,
        unitType: 'request',
        getClient: () => closeClient,
      })
      onSettlement(method, (ctx) => {
        events.push({ trigger: ctx.trigger, amount: ctx.amount, delta: ctx.delta })
      })

      await persistPrecompileChannel(channelStore(rawStore), openPayload, {
        payee: payer.address,
        spent,
        settledOnChain: priorSettled,
        highestVoucherAmount: 100n,
        highestVoucher: {
          channelId: openPayload.channelId,
          cumulativeAmount: 100n,
          signature: '0x1234',
        },
      })

      const signature = await Voucher.signVoucher(
        createSigningClient(),
        payer,
        { channelId: openPayload.channelId, cumulativeAmount: 100n },
        tip20ChannelEscrow,
        chainId,
      )
      const closeSignature = await Voucher.signCloseAuthorization(
        createSigningClient(),
        payer,
        { channelId: openPayload.channelId, cumulativeAmount: 100n },
        tip20ChannelEscrow,
        chainId,
      )

      await validateAndBroadcast(method, {
        credential: {
          challenge: makeChallenge(openPayload.channelId),
          payload: {
            action: 'close',
            channelId: openPayload.channelId,
            closeSignature,
            descriptor: openPayload.descriptor,
            cumulativeAmount: '100',
            signature,
          },
          source: sourceFor(),
        },
        request: verifyRequest(openPayload.channelId),
      })

      const closed = await channelStore(rawStore).getChannel(openPayload.channelId)
      expect(closed?.finalized).toBe(true)
      expect(closed?.spent).toBe(spent)
      expect(closed?.settledOnChain).toBe(closedAmount)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        trigger: 'close',
        amount: closedAmount,
        delta: closedAmount - priorSettled,
      })
    },
  )

  test('isolates errors in onSessionSettlement handler', async () => {
    const store = Store.memory()
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(channelStore(store), openPayload, {
      payee: payer.address,
      spent: 100n,
      highestVoucherAmount: 100n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 100n,
        signature: '0x1234',
      },
    })

    const { settle } = await import('./Session.js')
    const client = createSettleClient(openPayload.channelId, 100n)

    await expect(
      settle(store, client, openPayload.channelId, {
        onSessionSettlement: () => {
          throw new Error('observer exploded')
        },
      }),
    ).resolves.toBe(`0x${'cc'.repeat(32)}`)
  })

  test('reports a failed scheduled settlement through the settleScheduled extension', async () => {
    const failures: { chainId: number; channelId: Hex; message: string; trigger: string }[] = []
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 500n,
      units: 10,
      highestVoucherAmount: 500n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 500n,
        signature: '0x1234',
      },
    })
    const payment = Mppx_server.create({
      methods: [
        tempo_server.session({
          account: payer,
          amount: '1',
          chainId,
          currencies: [token],
          decimals: 0,
          getClient: () =>
            createSettleClient(openPayload.channelId, 500n, {
              broadcastError: new Error('broadcast failed'),
            }),
          recipient: payee,
          settlementSchedule: { units: 5 },
          store: rawStore,
          unitType: 'request',
        }),
      ],
      realm: 'api.example.com',
      secretKey: 'test-secret-key-test-secret-key-32',
    })
    payment.on('settlement.failed', ({ chainId, channelId, error, trigger }) => {
      failures.push({ chainId, channelId, message: (error as Error).message, trigger })
    })
    const channel = await store.getChannel(openPayload.channelId)

    await expect(payment.session.settleScheduled(channel!)).rejects.toThrow(/broadcast failed/)

    expect(failures).toEqual([
      {
        chainId,
        channelId: openPayload.channelId,
        message: expect.stringContaining('broadcast failed'),
        trigger: 'scheduled',
      },
    ])
    const persisted = await store.getChannel(openPayload.channelId)
    expect(persisted?.scheduledSettlementLease).toBeUndefined()
    expect(persisted?.lastSettlementSpent).toBeUndefined()
  })

  test('reports a scheduled settlement whose client cannot be resolved', async () => {
    const failures: { message: string; trigger: string }[] = []
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 500n,
      units: 10,
    })
    const payment = Mppx_server.create({
      methods: [
        tempo_server.session({
          account: payer,
          amount: '1',
          chainId,
          currencies: [token],
          decimals: 0,
          getClient() {
            throw new Error('rpc url missing')
          },
          recipient: payee,
          settlementSchedule: { units: 5 },
          store: rawStore,
          unitType: 'request',
        }),
      ],
      realm: 'api.example.com',
      secretKey: 'test-secret-key-test-secret-key-32',
    })
    payment.on('settlement.failed', ({ error, trigger }) => {
      failures.push({ message: (error as Error).message, trigger })
    })
    const channel = await store.getChannel(openPayload.channelId)

    await expect(payment.session.settleScheduled(channel!)).rejects.toThrow(/rpc url missing/)
    expect(failures).toEqual([{ message: 'rpc url missing', trigger: 'scheduled' }])
  })

  test('reads back settled state at the settlement receipt block', async () => {
    const openPayload = await createOpenPayload()
    const store = channelStore(Store.memory())
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 100n,
      highestVoucherAmount: 100n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 100n,
        signature: '0x1234',
      },
    })
    const { settle } = await import('./Settlement.js')

    await expect(
      settle(
        store,
        createSettleClient(openPayload.channelId, 100n, { latestSettled: 0n }),
        openPayload.channelId,
      ),
    ).resolves.toBe(`0x${'cc'.repeat(32)}`)
  })

  test('reports a confirmed settlement whose checkpoint fails with its transaction hash', async () => {
    const settlements: string[] = []
    const openPayload = await createOpenPayload()
    const store = channelStore(Store.memory())
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 100n,
      highestVoucherAmount: 100n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 100n,
        signature: '0x1234',
      },
    })
    const { settle, SettlementCheckpointError } = await import('./Settlement.js')

    let updates = 0
    const error = await settle(
      // The settlement claim succeeds; the post-confirmation checkpoint write fails.
      {
        ...store,
        updateChannel: (channelId, fn) =>
          ++updates === 2
            ? Promise.reject(new Error('store unavailable'))
            : store.updateChannel(channelId, fn),
      },
      createSettleClient(openPayload.channelId, 100n),
      openPayload.channelId,
      { onSessionSettlement: ({ txHash }) => void settlements.push(txHash) },
    ).catch((error: unknown) => error)

    expect(error).toBeInstanceOf(SettlementCheckpointError)
    expect(error).toBeInstanceOf(tempo_server.SettlementCheckpointError)
    expect(error).toMatchObject({ txHash: `0x${'cc'.repeat(32)}` })
    expect(settlements).toEqual([`0x${'cc'.repeat(32)}`])
  })

  test('reports the receipt delta when the stored settlement checkpoint is stale', async () => {
    const deltas: bigint[] = []
    const openPayload = await createOpenPayload()
    const store = channelStore(Store.memory())
    // The store missed an earlier settlement of 60; this transaction pays only the remaining 40.
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 100n,
      highestVoucherAmount: 100n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 100n,
        signature: '0x1234',
      },
    })
    const { settle } = await import('./Settlement.js')

    await settle(
      store,
      createSettleClient(openPayload.channelId, 100n, { deltaPaid: 40n }),
      openPayload.channelId,
      { onSessionSettlement: ({ delta }) => void deltas.push(delta) },
    )

    expect(deltas).toEqual([40n])
  })

  test('keeps a scheduled settlement successful and reports it when only its checkpoint fails', async () => {
    const failures: string[] = []
    const openPayload = await createOpenPayload()
    const store = channelStore(Store.memory())
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 500n,
      units: 10,
      highestVoucherAmount: 500n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 500n,
        signature: '0x1234',
      },
    })
    const channel = await store.getChannel(openPayload.channelId)
    const { maybeSettleScheduled } = await import('./Settlement.js')
    let updates = 0

    await expect(
      maybeSettleScheduled({
        account: payer,
        channel: channel!,
        client: createSettleClient(openPayload.channelId, 500n),
        onSessionSettlementFailure: ({ error }) => void failures.push((error as Error).message),
        schedule: { units: 5 },
        // The lease and settlement claims succeed; the post-confirmation checkpoint write fails.
        store: {
          ...store,
          updateChannel: (channelId, fn) =>
            ++updates === 3
              ? Promise.reject(new Error('store unavailable'))
              : store.updateChannel(channelId, fn),
        },
      }),
    ).resolves.toBe(`0x${'cc'.repeat(32)}`)
    expect(failures).toEqual([`Settlement 0x${'cc'.repeat(32)} confirmed but was not recorded.`])
  })

  test('reports a scheduled settlement whose lease claim fails', async () => {
    const failures: { message: string; trigger: string }[] = []
    const openPayload = await createOpenPayload()
    const store = channelStore(Store.memory())
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 500n,
      units: 10,
    })
    const channel = await store.getChannel(openPayload.channelId)
    const { maybeSettleScheduled } = await import('./Settlement.js')

    await expect(
      maybeSettleScheduled({
        account: payer,
        channel: channel!,
        client: createSettleClient(openPayload.channelId, 500n),
        onSessionSettlementFailure: ({ error, trigger }) => {
          failures.push({ message: (error as Error).message, trigger })
        },
        schedule: { units: 5 },
        store: {
          ...store,
          updateChannel: () => Promise.reject(new Error('store unavailable')),
        },
      }),
    ).rejects.toMatchObject({
      name: 'SettlementLeaseError',
      cause: { message: 'store unavailable' },
    })
    expect(failures).toEqual([{ message: 'store unavailable', trigger: 'scheduled' }])
  })

  test('rethrows a failed scheduled settlement when the failure observer throws', async () => {
    const rawStore = Store.memory()
    const openPayload = await createOpenPayload()
    const store = channelStore(rawStore)
    await persistPrecompileChannel(store, openPayload, {
      payee: payer.address,
      spent: 500n,
      units: 10,
      highestVoucherAmount: 500n,
      highestVoucher: {
        channelId: openPayload.channelId,
        cumulativeAmount: 500n,
        signature: '0x1234',
      },
    })
    const { maybeSettleScheduled } = await import('./Settlement.js')
    const channel = await store.getChannel(openPayload.channelId)

    await expect(
      maybeSettleScheduled({
        account: payer,
        channel: channel!,
        client: createSettleClient(openPayload.channelId, 500n, {
          broadcastError: new Error('broadcast failed'),
        }),
        onSessionSettlementFailure: () => {
          throw new Error('observer exploded')
        },
        schedule: { units: 5 },
        store,
      }),
    ).rejects.toThrow(/broadcast failed/)
  })
})

test.each(
  ['withdrawn', 'closing', 'rpc failure'].flatMap((failure) =>
    [0, Number.MAX_SAFE_INTEGER].flatMap((ttl) =>
      [5_001, -5_001].map((clockDelta) => ({ failure, ttl, clockDelta })),
    ),
  ),
)(
  'managed SSE stops delivering after escrow is $failure with TTL $ttl and clock change $clockDelta',
  async ({ failure, ttl, clockDelta }) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const rawStore = Store.memory()
      const store = channelStore(rawStore)
      const open = await createOpenPayload({ initialAmount: 100n })
      await persistPrecompileChannel(store, open)
      let unhealthy = false
      const method = session({
        amount: '1',
        chainId,
        currency: token,
        decimals: 0,
        recipient: payee,
        sse: { pollingInterval: 100, beforeCharge: async () => {} } as { pollingInterval: number },
        store: rawStore,
        channelStateTtl: ttl,
        getClient: () =>
          createServerClient([], payer, undefined, {
            state: () => {
              if (unhealthy && failure === 'rpc failure')
                throw new Error('RPC unavailable at https://private-rpc.example/secret-api-key')
              return {
                settled: 0n,
                deposit: unhealthy && failure === 'withdrawn' ? 0n : 1_000n,
                closeRequestedAt: unhealthy && failure === 'closing' ? 1 : 0,
              }
            },
          }),
      })
      const rejectedVoucher = await ClientOps.createVoucherPayload(
        createSigningClient(),
        payer,
        open.descriptor,
        Types.uint96(250n),
        chainId,
      )
      const challenge = {
        ...makeChallenge(open.channelId),
        request: { ...makeRequest(open.channelId), amount: '1' },
      }
      const credential = { challenge, payload: open }
      const response = await method.transport!.respondReceipt({
        challengeId: challenge.id,
        credential,
        receipt: {
          method: 'tempo',
          status: 'success',
          timestamp: new Date().toISOString(),
          reference: open.channelId,
        },
        input: new Request('https://api.example.com/stream'),
        response: (async function* () {
          yield 'first'
          unhealthy = true
          vi.setSystemTime(Date.now() + clockDelta)
          if (failure === 'withdrawn') {
            await expect(
              validateAndBroadcast(method, {
                credential: voucherCredential(rejectedVoucher, open.channelId),
                request: verifyRequest(open.channelId),
              }),
            ).rejects.toThrow()
          }
          yield 'must not be delivered'
        })(),
      })
      const reader = response.body!.getReader()
      const first = await reader.read()
      expect(new TextDecoder().decode(first.value)).toContain('first')
      await expect(reader.read()).rejects.toThrow(
        failure === 'rpc failure' ? 'Unable to verify stream escrow' : /channel/,
      )
      expect((await store.getChannel(open.channelId))!.spent).toBe(1n)
    } finally {
      vi.useRealTimers()
    }
  },
)

describe('sponsorship limit', () => {
  /** Uses up `count` of a payer's sponsored transactions for today in `store`. */
  async function useSponsorship(store: Store.AtomicStore, payer: Address, count = 10) {
    for (let i = 0; i < count; i++)
      expect(await SponsorshipLimit.reserve(store, { chainId, payer })).toBe(true)
  }

  async function setupClose(
    options: {
      channel?: Partial<ChannelStore.State> | undefined
      feePayer?: boolean | undefined
      parameters?: Partial<session.Parameters> | undefined
      settled?: bigint | undefined
      spent?: bigint | undefined
      used?: number | undefined
    } = {},
  ) {
    const {
      channel = {},
      feePayer = true,
      parameters = {},
      settled = 0n,
      spent = 0n,
      used = 0,
    } = options
    const rawStore = Store.memory()
    const store = channelStore(rawStore)
    const openPayload = await createOpenPayload()
    await persistPrecompileChannel(store, openPayload, { payee: payer.address, spent, ...channel })
    await useSponsorship(rawStore, openPayload.descriptor.payer, used)
    const rpcCalls: RpcCall[] = []
    const method = session({
      account: payer,
      amount: '1',
      chainId,
      currency: token,
      decimals: 0,
      ...(feePayer ? { feePayer: payer } : {}),
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createServerClient(rpcCalls, payer, openPayload.channelId, {
          receipt: transactionReceipt([closedLog(openPayload.channelId, spent, 1_000n - spent)]),
          state: { settled, deposit: 1_000n, closeRequestedAt: 0 },
        }),
      ...parameters,
    })
    const payload = await ClientOps.createClosePayload(
      createSigningClient(),
      payer,
      openPayload.descriptor,
      Types.uint96(100n),
      chainId,
    )
    const close = () =>
      validateAndBroadcast(method, {
        credential: voucherCredential(payload, openPayload.channelId),
        request: feePayer
          ? verifyRequestWithFeePayer(openPayload.channelId, payer)
          : verifyRequest(openPayload.channelId),
      })
    const sent = () => rpcCalls.some(({ method }) => method.startsWith('eth_send'))
    return {
      close,
      rawStore,
      store,
      payer: openPayload.descriptor.payer,
      channelId: openPayload.channelId,
      sent,
    }
  }

  test('limits sponsored zero-capture closes by default, across channels', async () => {
    const { close, channelId, sent, store } = await setupClose({ used: 10 })
    await expect(close()).rejects.toThrow(/daily sponsored transaction limit reached/)
    expect(sent()).toBe(false)
    expect((await store.getChannel(channelId))?.closeRequestedAt).toBe(0n)
  })

  test('counts a sponsored zero-capture close', async () => {
    const { close, payer: channelPayer, rawStore } = await setupClose({ used: 9 })
    await expect(close()).resolves.toMatchObject({ txHash: `0x${'aa'.repeat(32)}` })
    await expect(
      SponsorshipLimit.reserve(rawStore, { chainId, payer: channelPayer }),
    ).resolves.toBe(false)
  })

  test('counts a sponsored close that settles nothing beyond what is settled on chain', async () => {
    const { close, sent } = await setupClose({ settled: 100n, spent: 100n, used: 10 })
    await expect(close()).rejects.toThrow(/daily sponsored transaction limit reached/)
    expect(sent()).toBe(false)
  })

  test('gives back the slot of a zero-capture close refused before broadcast', async () => {
    const markedAt = BigInt(Math.floor(Date.now() / 1000))
    const {
      close,
      payer: channelPayer,
      rawStore,
      sent,
    } = await setupClose({
      channel: { closeRequestedAt: markedAt, pendingCloseAt: markedAt },
      used: 9,
    })
    await expect(close()).rejects.toThrow(/pending close request/)
    expect(sent()).toBe(false)
    await expect(
      SponsorshipLimit.reserve(rawStore, { chainId, payer: channelPayer }),
    ).resolves.toBe(true)
  })

  test('does not count a close that captures funds', async () => {
    const { close } = await setupClose({ spent: 100n, used: 10 })
    await expect(close()).resolves.toMatchObject({ txHash: `0x${'aa'.repeat(32)}` })
  })

  test('counts zero-capture closes in a configured store and allowance', async () => {
    const limitStore = Store.memory()
    const { close } = await setupClose({
      parameters: { sponsorshipLimit: { perDay: 0, store: limitStore } },
    })
    await expect(close()).rejects.toThrow(/daily sponsored transaction limit reached/)
  })

  test('does not limit closes when the limit is off or nothing is sponsored', async () => {
    await expect(
      (await setupClose({ parameters: { sponsorshipLimit: false }, used: 10 })).close(),
    ).resolves.toMatchObject({ channelId: expect.any(String) })
    await expect((await setupClose({ feePayer: false, used: 10 })).close()).resolves.toMatchObject({
      channelId: expect.any(String),
    })
  })

  test('broadcasts an open unsponsored once the payer used the default limit', async () => {
    const rawStore = Store.memory()
    const payload = await createSponsoredOpenPayload()
    await useSponsorship(rawStore, payer.address)
    const rpcCalls: RpcCall[] = []
    const method = session({
      amount: '100',
      chainId,
      currency: token,
      decimals: 0,
      feePayer: payer,
      recipient: payee,
      store: rawStore,
      unitType: 'request',
      getClient: () =>
        createServerClient(rpcCalls, payer, payload.channelId, {
          descriptor: payload.descriptor,
          receipt: transactionReceipt([openedLog(payload)]),
          state: { settled: 0n, deposit: 1_000n, closeRequestedAt: 0 },
        }),
    })
    await validateAndBroadcast(method, {
      credential: {
        challenge: makeChallenge(payload.channelId),
        payload,
        source: sourceFor(),
      },
      request: verifyRequestWithFeePayer(payload.channelId, payer),
    }).catch(() => {})
    const sends = rpcCalls.filter(({ method }) => method.startsWith('eth_send'))
    expect(sends.map(({ method }) => method)).toEqual(['eth_sendRawTransaction'])
    expect((sends[0]!.params as Hex[])[0]).toBe(payload.transaction)
  })
})

/** Calls `handler` with each settlement a session method confirms, without an `Mppx` instance. */
function onSettlement(method: object, handler: OnSessionSettlement) {
  MethodEvents.get(method)!.listen((name, payload) => {
    if (name === 'settlement.success') return handler(payload as never)
  })
}

/** Calls `handler` with each settlement failure a session method reports, without an `Mppx` instance. */
function onSettlementFailure(method: object, handler: OnSessionSettlementFailure) {
  MethodEvents.get(method)!.listen((name, payload) => {
    if (name === 'settlement.failed') return handler(payload as never)
  })
}
