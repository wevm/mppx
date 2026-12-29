import { Challenge, Credential, Errors, Receipt } from 'mppx'
import { Mppx as Mppx_client, tempo as tempo_client } from 'mppx/client'
import { Mppx as Mppx_server, tempo as tempoOffers } from 'mppx/server'
import { P256, type Hex, Signature, WebAuthnP256 } from 'ox'
import {
  KeyAuthorization,
  SignatureEnvelope,
  SignaturePreAuthorized,
  TxEnvelopeTempo,
} from 'ox/tempo'
import {
  createClient,
  custom,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  keccak256,
  maxUint256,
  parseSignature,
  parseUnits,
  zeroAddress,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import {
  getTransactionReceipt,
  prepareTransactionRequest,
  sendRawTransactionSync,
  sendTransactionSync,
  signTypedData,
  signTransaction,
} from 'viem/actions'
import { Abis, Account, Actions, Addresses, Secp256k1, Tick, Transaction } from 'viem/tempo'
import type { token as viem_token } from 'viem/tempo/actions'
import { beforeAll, describe, expect, test, vi } from 'vp/test'
import * as Http from '~test/Http.js'
import { accounts, asset, chain, client, fundAccount, http } from '~test/tempo/viem.js'

import * as Amount from '../../Amount.js'
import * as ReplayLedger from '../../internal/ReplayLedger.js'
import * as Store from '../../Store.js'
import * as Attribution from '../Attribution.js'
import * as defaults from '../internal/defaults.js'
import * as MachineTokenCharge from '../internal/machine-token-charge.js'
import * as Proof from '../internal/proof.js'
import * as tempo_server from './index.js'

const realm = 'api.example.com'
const secretKey = 'test-secret-key-test-secret-key-32'

function isPairAlreadyExistsError(error: unknown) {
  if (typeof error !== 'object' || error === null) return false
  const candidate = error as {
    details?: string | undefined
    shortMessage?: string | undefined
  }
  return [candidate.details, candidate.shortMessage].some((message) =>
    message?.includes('PairAlreadyExists'),
  )
}

function testAccount() {
  return privateKeyToAccount(generatePrivateKey())
}

function sponsoredFeeExposure(credential: string) {
  const payload = Credential.deserialize<{ signature: string; type: string }>(credential).payload
  if (payload.type !== 'transaction') throw new Error('expected transaction credential')
  const transaction = Transaction.deserialize(
    payload.signature as Parameters<typeof Transaction.deserialize>[0],
  )
  if (transaction.gas === undefined || transaction.maxFeePerGas === undefined)
    throw new Error('expected sponsored transaction fee fields')
  return transaction.gas * transaction.maxFeePerGas
}

function toRawRecoveryId(serializedTransaction: Hex.Hex) {
  const transaction = TxEnvelopeTempo.deserialize(
    serializedTransaction as TxEnvelopeTempo.Serialized,
  )
  if (transaction.signature?.type !== 'secp256k1')
    throw new Error('expected a secp256k1 transaction signature')
  const { yParity } = transaction.signature.signature
  const canonicalRecoveryId = yParity === 0 ? '1b' : '1c'
  if (!serializedTransaction.endsWith(canonicalRecoveryId))
    throw new Error('expected an Electrum-encoded recovery ID')
  return `${serializedTransaction.slice(0, -2)}0${yParity}` as Hex.Hex
}

function tokenTransferCall(parameters: viem_token.transfer.Args) {
  return Actions.token.transfer.call(client, parameters)
}

async function fillHostedFeePayer(
  transaction: any,
  chainId: number,
  feeToken: `0x${string}` = defaults.tokens.pathUsd,
) {
  const quantity = (value: unknown) =>
    value === undefined ? undefined : BigInt(value as string | number | bigint | boolean)
  const envelope = TxEnvelopeTempo.from({
    accessList: transaction.accessList,
    calls: transaction.calls.map(({ value, ...call }: any) => ({
      ...call,
      ...(value && value !== '0x' ? { value: BigInt(value) } : {}),
    })),
    chainId,
    feeToken,
    from: transaction.from,
    ...(quantity(transaction.gas) !== undefined ? { gas: quantity(transaction.gas) } : {}),
    ...(quantity(transaction.maxFeePerGas) !== undefined
      ? { maxFeePerGas: quantity(transaction.maxFeePerGas) }
      : {}),
    ...(quantity(transaction.maxPriorityFeePerGas) !== undefined
      ? { maxPriorityFeePerGas: quantity(transaction.maxPriorityFeePerGas) }
      : {}),
    ...(quantity(transaction.nonce) !== undefined ? { nonce: quantity(transaction.nonce) } : {}),
    ...(quantity(transaction.nonceKey) !== undefined
      ? { nonceKey: quantity(transaction.nonceKey) }
      : {}),
    type: 'tempo',
    ...(transaction.validAfter ? { validAfter: Number(BigInt(transaction.validAfter)) } : {}),
    ...(transaction.validBefore ? { validBefore: Number(BigInt(transaction.validBefore)) } : {}),
  })
  const hash = TxEnvelopeTempo.getFeePayerSignPayload(envelope, { sender: transaction.from })
  const { r, s, yParity } = parseSignature(await accounts[0].sign!({ hash }))
  return {
    feePayerSignature: { r, s, yParity },
    feeToken,
  }
}

function credentialWithFeeToken(credential: string, feeToken: `0x${string}`) {
  const decoded = Credential.deserialize<{ signature: Hex.Hex; type: 'transaction' }>(credential)
  return Credential.serialize({
    ...decoded,
    payload: {
      ...decoded.payload,
      signature: TxEnvelopeTempo.serialize(
        {
          ...TxEnvelopeTempo.deserialize(decoded.payload.signature as TxEnvelopeTempo.Serialized),
          feeToken,
        },
        { format: 'feePayer', sender: accounts[1].address },
      ),
    },
  })
}

function machineTokenReceipt(parameters: {
  amount: bigint
  from: Hex.Hex
  hash: Hex.Hex
  memo: Hex.Hex
  recipient: Hex.Hex
}) {
  const settlementSender = defaults.machineToken[defaults.chainId.testnet].swap
  const blockHash = `0x${'ef'.repeat(32)}` as const
  return {
    blockHash,
    blockNumber: '0x1',
    contractAddress: null,
    cumulativeGasUsed: '0x1',
    effectiveGasPrice: '0x1',
    from: parameters.from,
    gasUsed: '0x1',
    logs: [
      {
        address: defaults.machineToken[defaults.chainId.testnet].token,
        blockHash,
        blockNumber: '0x1',
        data: encodeAbiParameters([{ type: 'uint256' }], [parameters.amount]),
        logIndex: '0x0',
        removed: false,
        topics: encodeEventTopics({
          abi: Abis.tip20,
          args: {
            from: parameters.from,
            to: settlementSender,
          },
          eventName: 'Transfer',
        }),
        transactionHash: parameters.hash,
        transactionIndex: '0x0',
      },
      {
        address: asset,
        blockHash,
        blockNumber: '0x1',
        data: encodeAbiParameters([{ type: 'uint256' }], [parameters.amount]),
        logIndex: '0x1',
        removed: false,
        topics: encodeEventTopics({
          abi: Abis.tip20,
          args: {
            from: settlementSender,
            memo: parameters.memo,
            to: parameters.recipient,
          },
          eventName: 'TransferWithMemo',
        }),
        transactionHash: parameters.hash,
        transactionIndex: '0x0',
      },
    ],
    logsBloom: `0x${'00'.repeat(256)}`,
    status: '0x1',
    to: settlementSender,
    transactionHash: parameters.hash,
    transactionIndex: '0x0',
    type: '0x76',
  }
}

function transferReceipt(parameters: {
  from: Hex.Hex
  hash: Hex.Hex
  transfers: readonly { amount: bigint; from: Hex.Hex; memo: Hex.Hex; to: Hex.Hex }[]
}) {
  const blockHash = `0x${'ef'.repeat(32)}` as const
  return {
    blockHash,
    blockNumber: '0x1',
    contractAddress: null,
    cumulativeGasUsed: '0x1',
    effectiveGasPrice: '0x1',
    from: parameters.from,
    gasUsed: '0x1',
    logs: parameters.transfers.map(({ amount, from, memo, to }, index) => ({
      address: asset,
      blockHash,
      blockNumber: '0x1',
      data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
      logIndex: `0x${index.toString(16)}`,
      removed: false,
      topics: encodeEventTopics({
        abi: Abis.tip20,
        args: { from, memo, to },
        eventName: 'TransferWithMemo',
      }),
      transactionHash: parameters.hash,
      transactionIndex: '0x0',
    })),
    logsBloom: `0x${'00'.repeat(256)}`,
    status: '0x1',
    to: asset,
    transactionHash: parameters.hash,
    transactionIndex: '0x0',
    type: '0x76',
  }
}

type ProofAccessKeyContext = {
  accessKey: ReturnType<typeof Account.fromSecp256k1>
  rootAccount: (typeof accounts)[number]
}

const server = Mppx_server.create({
  methods: [
    tempo_server.charge({
      store: Store.memory(),
      getClient() {
        return client
      },
      currency: asset,
      account: accounts[0],
    }),
  ],
  realm,
  secretKey,
})

describe('tempo', () => {
  test('error: rejects an empty sponsored fee-token allowlist', () => {
    expect(() => tempo_server.charge({ store: Store.memory(), allowedFeeTokens: [] })).toThrow(
      '`allowedFeeTokens` must contain at least one token.',
    )
    expect(() => tempoOffers.common({ store: Store.memory(), allowedFeeTokens: [] })).toThrow(
      '`allowedFeeTokens` must contain at least one token.',
    )
  })
  describe('split charge memo binding', () => {
    describe.each(['hash', 'transaction', 'optimistic', 'sponsored'] as const)('%s', (mode) => {
      test.each([
        { memos: ['bound', 'plain'], accepted: true },
        { memos: ['plain', 'bound'], accepted: true },
        { memos: ['bound', 'bound'], accepted: true },
        { memos: ['bound', 'other client'], accepted: true },
        { memos: ['bound', 'uppercase'], accepted: true },
        { memos: ['bound', 'custom'], accepted: true },
        { memos: ['custom', 'bound'], accepted: true },
        { memos: ['bound', 'other challenge'], accepted: false },
        { memos: ['other challenge', 'bound'], accepted: false },
        { memos: ['bound', 'other realm'], accepted: false },
        { memos: ['other realm', 'bound'], accepted: false },
        { memos: ['other challenge', 'plain'], accepted: false },
        { memos: ['other realm', 'plain'], accepted: false },
        { memos: ['plain', 'plain'], accepted: true },
        { memos: ['custom', 'plain'], accepted: true },
      ])('memos $memos: accepted=$accepted', async ({ memos, accepted }) => {
        const rpcMethods: string[] = []
        const tracedClient = createClient({
          account: accounts[0],
          chain,
          transport: custom({
            async request(args: any) {
              rpcMethods.push(args.method)
              return client.transport.request(args)
            },
          }),
        })
        const handler = Mppx_server.create({
          methods: [
            tempo_server.charge({
              getClient: () => tracedClient,
              currency: asset,
              account: accounts[0],
              feePayer: mode === 'sponsored' ? true : undefined,
              waitForConfirmation: mode !== 'optimistic',
              store: Store.memory(),
            }),
          ],
          realm,
          secretKey,
        })
        const result = await handler.charge({
          amount: '1',
          decimals: 6,
          splits: [{ amount: '0.2', recipient: accounts[2].address }],
        })(new Request('https://example.com'))
        if (result.status !== 402) throw new Error('expected payment challenge')
        const challenge = Challenge.fromResponse(result.challenge, {
          methods: [tempo_client.charge()],
        })
        const memoValues: Record<string, Hex.Hex | undefined> = {
          bound: Attribution.encode({ challengeId: challenge.id, serverId: realm }),
          'other challenge': Attribution.encode({
            challengeId: 'other-challenge',
            serverId: realm,
          }),
          'other realm': Attribution.encode({
            challengeId: challenge.id,
            serverId: 'other.example.com',
          }),
          'other client': Attribution.encode({
            challengeId: challenge.id,
            serverId: realm,
            clientId: 'another-client',
          }),
          uppercase: `0x${Attribution.encode({ challengeId: challenge.id, serverId: realm }).slice(2).toUpperCase()}`,
          custom: `0x${'ab'.repeat(32)}`,
          plain: undefined,
        }
        const prepared = await prepareTransactionRequest(client, {
          account: accounts[1],
          calls: [
            tokenTransferCall({
              amount: 800_000n,
              to: accounts[0].address,
              token: asset,
              memo: memoValues[memos[0]!],
            }),
            tokenTransferCall({
              amount: 200_000n,
              to: accounts[2].address,
              token: asset,
              memo: memoValues[memos[1]!],
            }),
          ],
          feePayer: mode === 'sponsored' ? true : undefined,
          nonceKey: 'expiring',
        } as never)
        prepared.gas = prepared.gas! + 5_000n
        const signature = await signTransaction(client, prepared as never)
        const payload =
          mode === 'hash'
            ? {
                type: 'hash' as const,
                hash: (await sendRawTransactionSync(client, { serializedTransaction: signature }))
                  .transactionHash,
              }
            : { type: 'transaction' as const, signature }
        const credential = Credential.serialize(Credential.from({ challenge, payload }))
        rpcMethods.length = 0
        // Push payments (hash) must carry the challenge-bound memo on the primary transfer, and
        // unsponsored pull payments on any transfer. Sponsored pull payments need no memo. All
        // reject any attribution memo for another realm or challenge.
        // A push payment's primary transfer must carry it: a memo only on the split doesn't count.
        const expectAccepted =
          mode === 'hash'
            ? accepted && memos[0] === 'bound'
            : mode === 'sponsored'
              ? accepted
              : accepted && memos.includes('bound')

        if (expectAccepted) {
          await expect(handler.validateCredential(credential)).resolves.toMatchObject({
            intent: 'charge',
          })
          expect(rpcMethods).not.toContain('eth_getTransactionByHash')
          await expect(handler.broadcastCredential(credential)).resolves.toMatchObject({
            status: 'success',
          })
          expect(rpcMethods.filter((method) => method === 'eth_getTransactionByHash')).toHaveLength(
            mode === 'hash' ? 1 : 0,
          )
        } else {
          await expect(handler.validateCredential(credential)).rejects.toThrow(
            'memo is not bound to this challenge',
          )
          await expect(handler.broadcastCredential(credential)).rejects.toThrow(
            'memo is not bound to this challenge',
          )
          expect(rpcMethods).not.toContain('eth_sendRawTransaction')
          expect(rpcMethods).not.toContain('eth_sendRawTransactionSync')
          expect(rpcMethods).not.toContain('eth_call')
        }
      })
    })

    test('an unsponsored pull credential needs the challenge-bound attribution memo', async () => {
      const handler = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient: () => client,
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })
      const pay = async (bound: boolean) => {
        const result = await handler.charge({ amount: '1', decimals: 6 })(
          new Request('https://example.com'),
        )
        if (result.status !== 402) throw new Error('expected payment challenge')
        const challenge = Challenge.fromResponse(result.challenge, {
          methods: [tempo_client.charge()],
        })
        const prepared = await prepareTransactionRequest(client, {
          account: accounts[1],
          calls: [
            tokenTransferCall({
              amount: 1_000_000n,
              to: accounts[0].address,
              token: asset,
              ...(bound && {
                memo: Attribution.encode({ challengeId: challenge.id, serverId: realm }),
              }),
            }),
          ],
          nonceKey: 'expiring',
        } as never)
        prepared.gas = prepared.gas! + 5_000n
        const signature = await signTransaction(client, prepared as never)
        return handler.broadcastCredential(
          Credential.serialize(
            Credential.from({ challenge, payload: { type: 'transaction' as const, signature } }),
          ),
        )
      }

      await expect(pay(false)).rejects.toThrow(
        'Payment verification failed: memo is not bound to this challenge.',
      )
      await expect(pay(true)).resolves.toMatchObject({ status: 'success' })
    })

    test('a pull-settled transaction cannot be redeemed again as a hash credential', async () => {
      const handler = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient: () => client,
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })
      const issue = async () => {
        const result = await handler.charge({ amount: '1', decimals: 6 })(
          new Request('https://example.com'),
        )
        if (result.status !== 402) throw new Error('expected payment challenge')
        return Challenge.fromResponse(result.challenge, { methods: [tempo_client.charge()] })
      }
      const challenge = await issue()
      const other = await issue()
      expect(other.id).not.toBe(challenge.id)

      const prepared = await prepareTransactionRequest(client, {
        account: accounts[1],
        calls: [
          tokenTransferCall({
            amount: 1_000_000n,
            to: accounts[0].address,
            token: asset,
            memo: Attribution.encode({ challengeId: challenge.id, serverId: realm }),
          }),
        ],
        nonceKey: 'expiring',
      } as never)
      prepared.gas = prepared.gas! + 5_000n
      const signature = await signTransaction(client, prepared as never)
      const receipt = await handler.broadcastCredential(
        Credential.serialize(
          Credential.from({ challenge, payload: { type: 'transaction' as const, signature } }),
        ),
      )
      expect(receipt.status).toBe('success')
      const hash = receipt.reference as Hex.Hex

      // The broadcast hash is in the record the hash path checks.
      await expect(
        handler.broadcastCredential(
          Credential.serialize(
            Credential.from({ challenge, payload: { type: 'hash' as const, hash } }),
          ),
        ),
      ).rejects.toThrow('Transaction hash has already been used')
      await expect(
        handler.broadcastCredential(
          Credential.serialize(
            Credential.from({ challenge: other, payload: { type: 'hash' as const, hash } }),
          ),
        ),
      ).rejects.toThrow('memo is not bound to this challenge')
    })

    test('a challenge without a nonce accepts only pull credentials', async () => {
      const handler = Mppx_server.create({
        challengeNonce: false,
        methods: [
          tempo_server.charge({
            getClient: () => client,
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })
      // Without a nonce, the same route and expires give every requester the same Challenge ID.
      const expires = new Date(Date.now() + 60_000).toISOString()
      const issue = async () => {
        const result = await handler.charge({ amount: '1', decimals: 6, expires })(
          new Request('https://example.com'),
        )
        if (result.status !== 402) throw new Error('expected payment challenge')
        return Challenge.fromResponse(result.challenge, { methods: [tempo_client.charge()] })
      }
      const challenge = await issue()
      expect((await issue()).id).toBe(challenge.id)

      const sign = async () => {
        const prepared = await prepareTransactionRequest(client, {
          account: accounts[1],
          calls: [
            tokenTransferCall({
              amount: 1_000_000n,
              to: accounts[0].address,
              token: asset,
              memo: Attribution.encode({ challengeId: challenge.id, serverId: realm }),
            }),
          ],
          nonceKey: 'expiring',
        } as never)
        prepared.gas = prepared.gas! + 5_000n
        return signTransaction(client, prepared as never)
      }

      // Anyone holding the shared Challenge could present this push payment's hash.
      const { transactionHash: hash } = await sendRawTransactionSync(client, {
        serializedTransaction: await sign(),
      })
      const rejected = await handler
        .broadcastCredential(
          Credential.serialize(
            Credential.from({ challenge, payload: { type: 'hash' as const, hash } }),
          ),
        )
        .catch((error: unknown) => error)
      expect(rejected).toBeInstanceOf(Errors.InvalidChallengeError)
      expect((rejected as Error).message).toContain('need a challenge with a nonce')

      const receipt = await handler.broadcastCredential(
        Credential.serialize(
          Credential.from({
            challenge,
            payload: { type: 'transaction' as const, signature: await sign() },
          }),
        ),
      )
      expect(receipt.status).toBe('success')
    })

    test('rejects a split payment for both challenges across replay-marker expiry', async () => {
      const handler = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient: () => client,
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })
      const now = Date.now()
      const challenges = await Promise.all(
        [60_000, 120_000].map(async (duration) => {
          const result = await handler.charge({
            amount: '1',
            decimals: 6,
            expires: new Date(now + duration).toISOString(),
            splits: [{ amount: '0.2', recipient: accounts[2].address }],
          })(new Request('https://example.com'))
          if (result.status !== 402) throw new Error('expected payment challenge')
          return Challenge.fromResponse(result.challenge, { methods: [tempo_client.charge()] })
        }),
      )
      expect(challenges[0]!.id).not.toBe(challenges[1]!.id)
      const prepared = await prepareTransactionRequest(client, {
        account: accounts[1],
        calls: challenges.map((challenge, index) =>
          tokenTransferCall({
            amount: index === 0 ? 800_000n : 200_000n,
            to: index === 0 ? accounts[0].address : accounts[2].address,
            token: asset,
            memo: Attribution.encode({ challengeId: challenge.id, serverId: realm }),
          }),
        ),
        nonceKey: 'expiring',
      } as never)
      prepared.gas = prepared.gas! + 5_000n
      const signature = await signTransaction(client, prepared as never)
      const { transactionHash } = await sendRawTransactionSync(client, {
        serializedTransaction: signature,
      })
      const credentials = challenges.map((challenge) =>
        Credential.serialize(
          Credential.from({ challenge, payload: { type: 'hash' as const, hash: transactionHash } }),
        ),
      )

      const first = await Promise.allSettled([handler.broadcastCredential(credentials[0]!)])
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_001)
      try {
        const second = await Promise.allSettled([handler.broadcastCredential(credentials[1]!)])
        expect([...first, ...second].map((result) => result.status)).toEqual([
          'rejected',
          'rejected',
        ])
        for (const result of [...first, ...second]) {
          if (result.status === 'rejected')
            expect(result.reason.message).toContain('memo is not bound to this challenge')
        }
      } finally {
        clock.mockRestore()
      }
    })
  })

  describe('sponsor budget configuration', () => {
    test('validates structured limits', () => {
      expect(() =>
        tempo_server.charge({
          store: Store.memory(),
          sponsorBudget: { maxInFlightReservations: 0 },
        }),
      ).toThrow('`sponsorBudget.maxInFlightReservations` must be a positive safe integer.')
      expect(() =>
        tempo_server.charge({ store: Store.memory(), sponsorBudget: { maxInFlightTotalFee: 0n } }),
      ).toThrow('`sponsorBudget.maxInFlightTotalFee` must be greater than zero.')
    })

    test('allows aggregate exposure to be enforced externally', () => {
      expect(() =>
        tempo_server.charge({ store: Store.memory(), sponsorBudget: false }),
      ).not.toThrow()
    })

    test('accepts a fee payer policy that allows no sponsored fee', () => {
      expect(() =>
        tempo_server.charge({ store: Store.memory(), feePayerPolicy: { maxGas: 0n } }),
      ).not.toThrow()
      expect(() =>
        tempo_server.charge({ store: Store.memory(), feePayerPolicy: { maxFeePerGas: 0n } }),
      ).not.toThrow()
    })
  })

  test.each([
    { mode: 'push', rpcMethod: 'eth_getTransactionByHash', waitForConfirmation: true },
    { mode: 'pull', rpcMethod: 'eth_sendRawTransactionSync', waitForConfirmation: true },
    { mode: 'pull', rpcMethod: 'eth_sendRawTransaction', waitForConfirmation: false },
  ] as const)(
    'returns the payment receipt when expiry crosses $rpcMethod',
    async ({ mode, rpcMethod, waitForConfirmation }) => {
      let expires = 0
      let crossed = false
      const now = vi.spyOn(Date, 'now')
      const delayedClient = createClient({
        account: accounts[0],
        chain,
        transport: custom({
          async request(args) {
            const result = await client.transport.request(args)
            if (args.method === rpcMethod && expires) {
              crossed = true
              now.mockReturnValue(expires + 1)
            }
            return result
          },
        }),
      })
      const server = Mppx_server.create({
        realm,
        secretKey,
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            account: accounts[0],
            currency: asset,
            getClient: () => delayedClient,
            waitForConfirmation,
          }),
        ],
      })
      const payer = Mppx_client.create({
        polyfill: false,
        methods: [tempo_client({ account: accounts[1], mode, getClient: () => client })],
      })
      try {
        const route = server.charge({ amount: '1', decimals: 6 })
        const initial = await route(new Request('https://api.example.com'))
        if (initial.status !== 402) throw new Error('expected challenge')
        const credential = await payer.createCredential(initial.challenge)
        expires = Date.parse(Credential.deserialize(credential).challenge.expires!)
        const result = await route(
          new Request('https://api.example.com', { headers: { Authorization: credential } }),
        )
        expect(crossed).toBe(true)
        expect(result.status).toBe(200)
      } finally {
        now.mockRestore()
      }
    },
  )

  describe('lost paid response', () => {
    test.each([
      { mode: 'push', type: 'hash' },
      { mode: 'pull', type: 'transaction' },
    ] as const)(
      'recovers the original receipt for a $type credential sent again',
      async ({ mode }) => {
        const onPaymentSuccess = vi.fn()
        let handled = 0
        const lossyServer = Mppx_server.create({
          methods: [
            tempo_server.charge({
              store: Store.memory(),
              account: accounts[0],
              currency: asset,
              getClient: () => client,
            }),
          ],
          realm,
          secretKey,
        })
        lossyServer.on('payment.success', onPaymentSuccess)
        const httpServer = await Http.createServer(async (req, res) => {
          const result = await Mppx_server.toNodeListener(
            lossyServer.charge({ amount: '1', decimals: 6 }),
          )(req, res)
          if (result.status === 402) return
          handled++
          res.end('OK')
        })
        const credentials: string[] = []
        const receipts: (string | null)[] = []
        const mppx = Mppx_client.create({
          polyfill: false,
          // Loses the paid response after the server answered it.
          fetch: async (input, init) => {
            const response = await globalThis.fetch(input, init)
            const credential = new Headers(init?.headers).get('Authorization')
            if (!credential) return response
            credentials.push(credential)
            receipts.push(response.headers.get('Payment-Receipt'))
            throw new TypeError('fetch failed')
          },
          methods: [tempo_client({ account: accounts[1], mode, getClient: () => client })],
        })

        try {
          await expect(mppx.fetch(httpServer.url)).rejects.toThrow('fetch failed')
          expect(credentials).toHaveLength(1)
          expect(receipts[0]).toBeTruthy()

          // The caller sends the same credential again.
          const retry = await globalThis.fetch(httpServer.url, {
            headers: { Authorization: credentials[0]! },
          })
          expect(retry.status).toBe(200)
          expect(retry.headers.get('Payment-Receipt')).toBe(receipts[0])
          expect(handled).toBe(2)
          expect(onPaymentSuccess).toHaveBeenCalledOnce()

          // Later copies of the credential are rejected as replays.
          const replay = await globalThis.fetch(httpServer.url, {
            headers: { Authorization: credentials[0]! },
          })
          expect(replay.status).toBe(402)
          expect(await replay.json()).toMatchObject({
            type: 'https://paymentauth.org/problems/invalid-challenge',
          })
          expect(handled).toBe(2)
        } finally {
          httpServer.close()
        }
      },
    )
  })

  describe('payer', () => {
    test.each([
      { mode: 'push', type: 'hash' },
      { mode: 'pull', type: 'transaction' },
    ] as const)('exposes the sender on payment success for $type credentials', async ({ mode }) => {
      const payers: (string | undefined)[] = []
      const payerServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            account: accounts[0],
            currency: asset,
            getClient: () => client,
          }),
        ],
        realm,
        secretKey,
      })
      payerServer.on('payment.success', ({ payer }) => void payers.push(payer))
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [tempo_client({ account: accounts[1], mode, getClient: () => client })],
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          payerServer.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      try {
        const response = await mppx.fetch(httpServer.url)
        expect(response.status).toBe(200)
        expect(payers.map((payer) => payer?.toLowerCase())).toEqual([
          accounts[1].address.toLowerCase(),
        ])
      } finally {
        httpServer.close()
      }
    })
    test.each([
      { name: 'direct', submitter: 1, senders: [1, 1], payer: 1 },
      { name: 'relayed', submitter: 2, senders: [1, 1], payer: 1 },
      { name: 'mixed-sender', submitter: 1, senders: [1, 2], payer: undefined },
    ] as const)(
      'reports the debited account for $name hash credentials',
      async ({ payer, senders, submitter }) => {
        const hash = `0x${'ab'.repeat(32)}` as const
        let receipt: ReturnType<typeof transferReceipt> | undefined
        const receiptClient = createClient({
          chain,
          transport: custom({
            async request({ method }) {
              if (method === 'eth_chainId') return `0x${chain.id.toString(16)}`
              if (method === 'eth_getTransactionReceipt' && receipt) return receipt
              throw new Error(`Unexpected payer test RPC method: ${method}`)
            },
          }),
        })
        const payerServer = Mppx_server.create({
          methods: [
            tempo_server.charge({
              store: Store.memory(),
              account: accounts[0],
              currency: asset,
              getClient: () => receiptClient,
              validateSender: () => true,
            }),
          ],
          realm,
          secretKey,
        })
        const challenge = await payerServer.challenge.tempo.charge({
          amount: '1',
          decimals: 6,
          splits: [{ amount: '0.2', recipient: accounts[3].address }],
        })
        const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })
        receipt = transferReceipt({
          from: accounts[submitter].address,
          hash,
          transfers: [
            { amount: 800_000n, from: accounts[senders[0]].address, memo, to: accounts[0].address },
            { amount: 200_000n, from: accounts[senders[1]].address, memo, to: accounts[3].address },
          ],
        })

        const validation = await payerServer.validateCredential(
          Credential.from({ challenge, payload: { hash, type: 'hash' } }),
        )

        expect(validation.payer).toBe(
          payer === undefined ? undefined : accounts[payer].address.toLowerCase(),
        )
      },
    )
  })

  describe('intent: charge; type: hash', () => {
    test('default', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            mode: 'push',
            getClient: () => client,
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      const receipt = Receipt.fromResponse(response)
      expect({
        ...receipt,
        reference: '[reference]',
        timestamp: '[timestamp]',
      }).toMatchInlineSnapshot(`
          {
            "fundingCurrency": "0x20c0000000000000000000000000000000000001",
            "method": "tempo",
            "reference": "[reference]",
            "status": "success",
            "timestamp": "[timestamp]",
          }
        `)

      httpServer.close()
    })

    test('behavior: overrides', async () => {
      const overrideRecipient = accounts[2].address
      const overrideCurrency = asset
      const overrideExpires = new Date(Date.now() + 60_000).toISOString()

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            mode: 'push',
            getClient: () => client,
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: overrideCurrency,
            expires: overrideExpires,
            recipient: overrideRecipient,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      const receipt = Receipt.fromResponse(response)
      expect(receipt.status).toBe('success')
      expect(receipt.fundingCurrency).toBe(overrideCurrency)

      httpServer.close()
    })

    test('behavior: client rejects unsupported explicit push mode', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            mode: 'push',
            getClient: () => client,
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6, supportedModes: ['pull'] }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      await expect(mppx.createCredential(response)).rejects.toThrow(
        'Challenge does not support push mode.',
      )

      httpServer.close()
    })

    test('behavior: falls back to pull when push is not advertised', async () => {
      const jsonRpcClient = createClient({
        account: accounts[0].address,
        chain,
        transport: http(),
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            getClient: () => jsonRpcClient,
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            decimals: 6,
            recipient: accounts[2].address,
            supportedModes: ['pull'],
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const credential = Credential.deserialize<{ type: 'hash' | 'proof' | 'transaction' }>(
        await mppx.createCredential(response),
      )
      expect(credential.payload.type).toBe('transaction')

      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(authResponse.status).toBe(200)

      httpServer.close()
    })

    test('behavior: rejects hash credential when challenge supports only pull', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6, supportedModes: ['pull'] }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
      })

      const rejected = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(rejected.status).toBe(402)

      const body = (await rejected.json()) as { detail: string }
      expect(body.detail).toContain('Hash credentials are not supported for this challenge.')

      httpServer.close()
    })

    describe('spec push-payment rules', () => {
      const issue = async (handler: ReturnType<typeof create>) => {
        const result = await handler.charge({ amount: '1', decimals: 6 })(
          new Request('https://example.com'),
        )
        if (result.status !== 402) throw new Error('expected payment challenge')
        return Challenge.fromResponse(result.challenge, { methods: [tempo_client.charge()] })
      }
      const push = async (calls: readonly unknown[]) => {
        const prepared = await prepareTransactionRequest(client, {
          account: accounts[1],
          calls,
          nonceKey: 'expiring',
        } as never)
        prepared.gas = prepared.gas! + 5_000n
        const serializedTransaction = await signTransaction(client, prepared as never)
        return (await sendRawTransactionSync(client, { serializedTransaction })).transactionHash
      }
      const pay = (challengeId: string) =>
        tokenTransferCall({
          amount: 1_000_000n,
          to: accounts[0].address,
          token: asset,
          memo: Attribution.encode({ challengeId, serverId: realm }),
        })
      const hashCredential = (challenge: Challenge.Challenge, hash: Hex.Hex) =>
        Credential.serialize(
          Credential.from({ challenge, payload: { type: 'hash' as const, hash } }),
        )
      const create = (options: { feePayer?: (typeof accounts)[0] } = {}) =>
        Mppx_server.create({
          methods: [
            tempo_server.charge({
              getClient: () => client,
              currency: asset,
              account: accounts[0],
              ...options,
              store: Store.memory(),
            }),
          ],
          realm,
          secretKey,
        })

      test('rejects a hash credential for a challenge with a server memo', async () => {
        const handler = create()
        const issued = await issue(handler)
        const memo = `0x${'ab'.repeat(32)}` as const
        // Sign a challenge that sets `methodDetails.memo`, which mppx servers never issue.
        const { id: _id, ...rest } = issued
        const challenge = Challenge.from({
          ...rest,
          request: {
            ...issued.request,
            methodDetails: { ...issued.request.methodDetails, memo },
          },
          secretKey,
        } as never) as unknown as Challenge.Challenge
        const hash = await push([
          tokenTransferCall({ amount: 1_000_000n, to: accounts[0].address, token: asset, memo }),
        ])
        await expect(handler.broadcastCredential(hashCredential(challenge, hash))).rejects.toThrow(
          'Hash credentials are not supported for a challenge with a memo.',
        )

        // The client refuses to push such a challenge rather than broadcast a refused payment.
        const pushClient = Mppx_client.create({
          polyfill: false,
          methods: [tempo_client({ account: accounts[1], mode: 'push', getClient: () => client })],
        })
        await expect(
          pushClient.createCredential(
            new Response(null, {
              status: 402,
              headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
            }),
          ),
        ).rejects.toThrow('Push mode is not supported for a challenge with a memo.')

        // A memo offer that takes only push can't be paid, so the client leaves it for another.
        const pushOnly = Challenge.from({
          ...rest,
          request: {
            ...issued.request,
            methodDetails: { ...issued.request.methodDetails, memo, supportedModes: ['push'] },
          },
          secretKey,
        } as never) as unknown as Challenge.Challenge
        const method = tempo_client.charge({ account: accounts[1], getClient: () => client })
        expect(method.canHandleChallenge?.({ challenge: pushOnly } as never)).toBe(false)
        expect(method.canHandleChallenge?.({ challenge } as never)).toBe(true)
        expect(method.canHandleChallenge?.({ challenge: issued } as never)).toBe(true)
      })

      test('accepts a hash credential for a challenge with a null memo', async () => {
        const handler = create()
        const issued = await issue(handler)
        // A null `methodDetails.memo` sets no server memo, so the attribution memo binds the push.
        const { id: _id, ...rest } = issued
        const challenge = Challenge.from({
          ...rest,
          request: {
            ...issued.request,
            methodDetails: { ...issued.request.methodDetails, memo: null },
          },
          secretKey,
        } as never) as unknown as Challenge.Challenge
        const hash = await push([pay(challenge.id)])
        await expect(
          handler.broadcastCredential(hashCredential(challenge, hash)),
        ).resolves.toMatchObject({ status: 'success' })
      })

      test('accepts a batched payment whose first transfer pays another challenge', async () => {
        const handler = create()
        const challenge = await issue(handler)
        const other = await issue(handler)
        const hash = await push([pay(other.id), pay(challenge.id)])
        await expect(
          handler.broadcastCredential(hashCredential(challenge, hash)),
        ).resolves.toMatchObject({ status: 'success' })
      })

      test('rejects a batch sharing one split across challenges, across replay-marker expiry', async () => {
        const handler = create()
        const now = Date.now()
        const issueSplit = async (duration: number) => {
          const result = await handler.charge({
            amount: '1',
            decimals: 6,
            expires: new Date(now + duration).toISOString(),
            splits: [{ amount: '0.2', recipient: accounts[2].address }],
          })(new Request('https://example.com'))
          if (result.status !== 402) throw new Error('expected payment challenge')
          return Challenge.fromResponse(result.challenge, { methods: [tempo_client.charge()] })
        }
        const [first, second] = [await issueSplit(60_000), await issueSplit(120_000)]
        const primary = (challengeId: string) =>
          tokenTransferCall({
            amount: 800_000n,
            to: accounts[0].address,
            token: asset,
            memo: Attribution.encode({ challengeId, serverId: realm }),
          })
        // One plain split shared by both primaries.
        const hash = await push([
          primary(first!.id),
          primary(second!.id),
          tokenTransferCall({ amount: 200_000n, to: accounts[2].address, token: asset }),
        ])
        await expect(handler.broadcastCredential(hashCredential(first!, hash))).rejects.toThrow(
          'memo is not bound to this challenge',
        )
        const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 60_001)
        try {
          await expect(handler.broadcastCredential(hashCredential(second!, hash))).rejects.toThrow(
            'memo is not bound to this challenge',
          )
        } finally {
          clock.mockRestore()
        }
      })

      describe('batched split challenges', () => {
        const issueSplit = async (handler: ReturnType<typeof create>) => {
          const result = await handler.charge({
            amount: '1',
            decimals: 6,
            splits: [{ amount: '0.2', recipient: accounts[2].address }],
          })(new Request('https://example.com'))
          if (result.status !== 402) throw new Error('expected payment challenge')
          return Challenge.fromResponse(result.challenge, { methods: [tempo_client.charge()] })
        }
        const transfer = (amount: bigint, to: Hex.Hex, memo?: Hex.Hex) =>
          tokenTransferCall({ amount, to, token: asset, ...(memo ? { memo } : {}) })
        const memoOf = (challengeId: string, serverId = realm) =>
          Attribution.encode({ challengeId, serverId })

        test('accepts a batch whose splits each carry their own challenge memo', async () => {
          const handler = create()
          const [first, second] = [await issueSplit(handler), await issueSplit(handler)]
          const hash = await push(
            [first!, second!].flatMap((challenge) => [
              transfer(800_000n, accounts[0].address, memoOf(challenge.id)),
              transfer(200_000n, accounts[2].address, memoOf(challenge.id)),
            ]),
          )
          await expect(
            handler.broadcastCredential(hashCredential(first!, hash)),
          ).resolves.toMatchObject({ status: 'success' })
          // The later challenge matches its own split, not the earlier one with the same amount.
          // A fresh store, since this server keys its replay record by transaction hash.
          await expect(
            create().broadcastCredential(hashCredential(second!, hash)),
          ).resolves.toMatchObject({ status: 'success' })
        })

        test('checks the sender of only the split it can use', async () => {
          const checked: string[] = []
          const handler = Mppx_server.create({
            methods: [
              tempo_server.charge({
                getClient: () => client,
                currency: asset,
                account: accounts[0],
                store: Store.memory(),
                validateSender({ sender }) {
                  checked.push(sender.toLowerCase())
                  return true
                },
              }),
            ],
            realm,
            secretKey,
          })
          const challenge = await issueSplit(handler)
          // Three plain splits that fit and no bound one: only the first is checked and counted.
          const hash = await push([
            transfer(800_000n, accounts[0].address, memoOf(challenge.id)),
            transfer(200_000n, accounts[2].address),
            transfer(200_000n, accounts[2].address),
            transfer(200_000n, accounts[2].address),
          ])
          const credential = Credential.serialize(
            Credential.from({
              challenge,
              payload: { type: 'hash' as const, hash },
              source: `did:pkh:eip155:${chain.id}:${accounts[3].address}`,
            }),
          )
          await expect(handler.broadcastCredential(credential)).resolves.toMatchObject({
            status: 'success',
          })
          // Verification matches the receipt twice (validate, then settle), each checking the
          // primary and the split used, never the two unused splits.
          expect(checked).toHaveLength(4)
        })

        test('rejects a plain split when the batch pays a challenge of another realm', async () => {
          const handler = create()
          const challenge = await issueSplit(handler)
          const hash = await push([
            transfer(800_000n, accounts[0].address, memoOf(challenge.id)),
            transfer(800_000n, accounts[0].address, memoOf('other-challenge', 'other.example.com')),
            transfer(200_000n, accounts[2].address),
          ])
          await expect(
            handler.broadcastCredential(hashCredential(challenge, hash)),
          ).rejects.toThrow('memo is not bound to this challenge')
        })
      })

      describe('credentialGraceMs', () => {
        const issueExpiring = async (handler: ReturnType<typeof create>, expiresAt: number) => {
          const result = await handler.charge({
            amount: '1',
            decimals: 6,
            expires: new Date(expiresAt).toISOString(),
          })(new Request('https://example.com'))
          if (result.status !== 402) throw new Error('expected payment challenge')
          return Challenge.fromResponse(result.challenge, { methods: [tempo_client.charge()] })
        }
        const createWithGrace = () =>
          Mppx_server.create({
            methods: [
              tempo_server.charge({
                account: accounts[0],
                credentialGraceMs: 60_000,
                currency: asset,
                getClient: () => client,
                store: Store.memory(),
              }),
            ],
            realm,
            secretKey,
          })

        test('accepts a hash credential presented after expiry for a transaction mined before it', async () => {
          const handler = createWithGrace()
          const expiresAt = Date.now() + 10_000
          const challenge = await issueExpiring(handler, expiresAt)
          const credential = hashCredential(challenge, await push([pay(challenge.id)]))

          const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1_000)
          try {
            await expect(handler.broadcastCredential(credential)).resolves.toMatchObject({
              status: 'success',
            })
            // The replay claim outlives the expiry, so the grace can't redeem the hash again.
            clock.mockReturnValue(expiresAt + 30_000)
            await expect(handler.broadcastCredential(credential)).rejects.toThrow(
              'Transaction hash has already been used',
            )
          } finally {
            clock.mockRestore()
          }
        })

        test('rejects a hash credential for a transaction mined after expiry', async () => {
          const handler = createWithGrace()
          const challenge = await issueExpiring(handler, Date.now() - 5_000)
          const hash = await push([pay(challenge.id)])
          const error = await handler
            .broadcastCredential(hashCredential(challenge, hash))
            .catch((e) => e)
          expect(error).toBeInstanceOf(Errors.PaymentExpiredError)
        })

        test('refuses a replayed hash credential after expiry before reading the chain', async () => {
          const handler = createWithGrace()
          const expiresAt = Date.now() + 10_000
          const challenge = await issueExpiring(handler, expiresAt)
          const credential = hashCredential(challenge, await push([pay(challenge.id)]))

          const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1_000)
          const request = vi.spyOn(client, 'request')
          try {
            await expect(handler.broadcastCredential(credential)).resolves.toMatchObject({
              status: 'success',
            })
            request.mockClear()
            await expect(handler.broadcastCredential(credential)).rejects.toThrow(
              'Transaction hash has already been used',
            )
            expect(request).not.toHaveBeenCalled()
          } finally {
            request.mockRestore()
            clock.mockRestore()
          }
        })

        test('gives a hash credential no grace for a Challenge marked by an earlier release', async () => {
          const handler = createWithGrace()
          const expiresAt = Date.now() + 10_000
          const { id: _, opaque: __, ...issued } = await issueExpiring(handler, expiresAt)
          // Earlier releases issued this marker and claimed transaction hashes only until the expiry.
          const challenge = Challenge.from({
            ...issued,
            meta: { ...issued.meta, _mppx_expiry_grace: '1' },
            secretKey,
          })
          const credential = hashCredential(challenge, await push([pay(challenge.id)]))

          const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1_000)
          try {
            const error = await handler.broadcastCredential(credential).catch((e) => e)
            expect(error).toBeInstanceOf(Errors.PaymentExpiredError)
          } finally {
            clock.mockRestore()
          }
        })

        test('gives a hash credential no grace by default', async () => {
          const handler = create()
          const expiresAt = Date.now() + 10_000
          const challenge = await issueExpiring(handler, expiresAt)
          const credential = hashCredential(challenge, await push([pay(challenge.id)]))
          const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1_000)
          try {
            const error = await handler.broadcastCredential(credential).catch((e) => e)
            expect(error).toBeInstanceOf(Errors.PaymentExpiredError)
          } finally {
            clock.mockRestore()
          }
        })
      })
    })

    test('behavior: rejects transaction credential when challenge supports only push', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6, supportedModes: ['push'] }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })

      const prepared = await prepareTransactionRequest(client, {
        account: accounts[1]!,
        calls: [
          tokenTransferCall({
            amount: BigInt(challenge.request.amount),
            to: challenge.request.recipient as Hex.Hex,
            token: challenge.request.currency as Hex.Hex,
          }),
        ],
        nonceKey: 'expiring',
      } as never)
      prepared.gas = prepared.gas! + 5_000n
      const signature = await signTransaction(client, prepared as never)

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'transaction' as const },
      })

      const rejected = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(rejected.status).toBe(402)

      const body = (await rejected.json()) as { detail: string }
      expect(body.detail).toContain('Transaction credentials are not supported for this challenge.')

      httpServer.close()
    })

    test('behavior: rejects replayed transaction hash', async () => {
      const dedupStore = Store.memory()
      const dedupServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: dedupStore,
            storeKeyPrefix: 'tenant:',
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(dedupServer.charge({ amount: '1' }))(
          req,
          res,
        )
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      expect(response1.status).toBe(402)

      const challenge1 = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge1.request.amount),
        memo: Attribution.encode({ challengeId: challenge1.id, serverId: realm }) as Hex.Hex,
        to: challenge1.request.recipient as Hex.Hex,
        token: challenge1.request.currency as Hex.Hex,
      })

      const credential1 = Credential.from({
        challenge: challenge1,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential1) },
        })
        expect(response.status).toBe(200)
      }
      expect(await dedupStore.get(`tenant:mppx:charge:${receipt.transactionHash}`)).not.toBeNull()
      expect(await dedupStore.get(`mppx:charge:${receipt.transactionHash}`)).toBeNull()

      const mixedCaseHash = `0x${receipt.transactionHash.slice(2).toUpperCase()}` as Hex.Hex

      const credential2 = Credential.from({
        challenge: challenge1,
        payload: { hash: mixedCaseHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential2) },
        })
        expect(response.status).toBe(402)
        expect(response.headers.has('WWW-Authenticate')).toBe(true)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain('Transaction hash has already been used.')
      }

      httpServer.close()
    })

    test('behavior: instances sharing a store reject a hash replayed on another instance', async () => {
      async function replay(stores: readonly [Store.AtomicStore, Store.AtomicStore]) {
        const handlers = stores.map((store) =>
          Mppx_server.create({
            methods: [
              tempo_server.charge({
                account: accounts[0],
                currency: asset,
                getClient: () => client,
                store,
              }),
            ],
            realm,
            secretKey,
          }),
        )
        const servers = await Promise.all(
          handlers.map((server) =>
            Http.createServer(async (req, res) => {
              const result = await Mppx_server.toNodeListener(server.charge({ amount: '1' }))(
                req,
                res,
              )
              if (result.status === 402) return
              res.end('OK')
            }),
          ),
        )

        const challenge = Challenge.fromResponse(await fetch(servers[0]!.url), {
          methods: [tempo_client.charge()],
        })
        const { receipt } = await Actions.token.transferSync(client, {
          account: accounts[1],
          amount: BigInt(challenge.request.amount),
          memo: Attribution.encode({ challengeId: challenge.id, serverId: realm }) as Hex.Hex,
          to: challenge.request.recipient as Hex.Hex,
          token: challenge.request.currency as Hex.Hex,
        })
        const authorization = Credential.serialize(
          Credential.from({
            challenge,
            payload: { hash: receipt.transactionHash, type: 'hash' as const },
          }),
        )

        const statuses: number[] = []
        for (const server of servers)
          statuses.push(
            (await fetch(server.url, { headers: { Authorization: authorization } })).status,
          )
        for (const server of servers) server.close()
        return statuses
      }

      const shared = Store.memory()
      expect(await replay([shared, shared])).toEqual([200, 402])
      // Instance-local stores cannot see each other's claims, which is why production requires a shared store.
      expect(await replay([Store.memory(), Store.memory()])).toEqual([200, 200])
    })

    test('behavior: rejects replayed hash with alternating case', async () => {
      const dedupServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(dedupServer.charge({ amount: '1' }))(
          req,
          res,
        )
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      expect(response1.status).toBe(402)

      const challenge1 = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge1.request.amount),
        memo: Attribution.encode({ challengeId: challenge1.id, serverId: realm }) as Hex.Hex,
        to: challenge1.request.recipient as Hex.Hex,
        token: challenge1.request.currency as Hex.Hex,
      })

      // Submit original hash with alternating case (aB, not all upper or lower)
      const hex = receipt.transactionHash.slice(2)
      const alternating = `0x${hex
        .split('')
        .map((c, i) => (i % 2 === 0 ? c.toUpperCase() : c.toLowerCase()))
        .join('')}` as Hex.Hex

      const credential1 = Credential.from({
        challenge: challenge1,
        payload: { hash: alternating, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential1) },
        })
        expect(response.status).toBe(200)
      }

      // Replay with lowercase — should be rejected
      const credential2 = Credential.from({
        challenge: challenge1,
        payload: { hash: receipt.transactionHash.toLowerCase() as Hex.Hex, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential2) },
        })
        expect(response.status).toBe(402)
        expect(response.headers.has('WWW-Authenticate')).toBe(true)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain('Transaction hash has already been used.')
      }

      httpServer.close()
    })

    test('behavior: accepts uppercase hash on first use', async () => {
      const dedupServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(dedupServer.charge({ amount: '1' }))(
          req,
          res,
        )
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      expect(response1.status).toBe(402)

      const challenge1 = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge1.request.amount),
        memo: Attribution.encode({ challengeId: challenge1.id, serverId: realm }) as Hex.Hex,
        to: challenge1.request.recipient as Hex.Hex,
        token: challenge1.request.currency as Hex.Hex,
      })

      const upperHash = `0x${receipt.transactionHash.slice(2).toUpperCase()}` as Hex.Hex

      const credential1 = Credential.from({
        challenge: challenge1,
        payload: { hash: upperHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential1) },
        })
        expect(response.status).toBe(200)
      }

      httpServer.close()
    })

    test('behavior: rejects hash with non-matching Transfer log', async () => {
      const wrongRecipient = accounts[2].address

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(server.charge({ amount: '1' }))(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const request = challenge.request

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(request.amount),
        to: wrongRecipient,
        token: request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain('Payment verification failed: no matching transfer found.')
      }

      httpServer.close()
    })

    test('behavior: rejects replayed transaction hash', async () => {
      const dedupServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(dedupServer.charge({ amount: '1' }))(
          req,
          res,
        )
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      expect(response1.status).toBe(402)

      const challenge1 = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge1.request.amount),
        memo: Attribution.encode({ challengeId: challenge1.id, serverId: realm }) as Hex.Hex,
        to: challenge1.request.recipient as Hex.Hex,
        token: challenge1.request.currency as Hex.Hex,
      })

      const credential1 = Credential.from({
        challenge: challenge1,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential1) },
        })
        expect(response.status).toBe(200)
      }

      const mixedCaseHash = `0x${receipt.transactionHash.slice(2).toUpperCase()}` as Hex.Hex

      const credential2 = Credential.from({
        challenge: challenge1,
        payload: { hash: mixedCaseHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential2) },
        })
        expect(response.status).toBe(402)
        expect(response.headers.has('WWW-Authenticate')).toBe(true)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain('Transaction hash has already been used.')
      }

      httpServer.close()
    })

    test('behavior: rejects replayed hash with alternating case', async () => {
      const dedupServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(dedupServer.charge({ amount: '1' }))(
          req,
          res,
        )
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      expect(response1.status).toBe(402)

      const challenge1 = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge1.request.amount),
        memo: Attribution.encode({ challengeId: challenge1.id, serverId: realm }) as Hex.Hex,
        to: challenge1.request.recipient as Hex.Hex,
        token: challenge1.request.currency as Hex.Hex,
      })

      const hex = receipt.transactionHash.slice(2)
      const alternating = `0x${hex
        .split('')
        .map((c, i) => (i % 2 === 0 ? c.toUpperCase() : c.toLowerCase()))
        .join('')}` as Hex.Hex

      const credential1 = Credential.from({
        challenge: challenge1,
        payload: { hash: alternating, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential1) },
        })
        expect(response.status).toBe(200)
      }

      const credential2 = Credential.from({
        challenge: challenge1,
        payload: { hash: receipt.transactionHash.toLowerCase() as Hex.Hex, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential2) },
        })
        expect(response.status).toBe(402)
        expect(response.headers.has('WWW-Authenticate')).toBe(true)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain('Transaction hash has already been used.')
      }

      httpServer.close()
    })

    test('behavior: accepts uppercase hash on first use', async () => {
      const dedupServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(dedupServer.charge({ amount: '1' }))(
          req,
          res,
        )
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: Attribution.encode({ challengeId: challenge.id, serverId: realm }) as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const upperHash = `0x${receipt.transactionHash.slice(2).toUpperCase()}` as Hex.Hex

      const credential = Credential.from({
        challenge,
        payload: { hash: upperHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(200)
      }

      httpServer.close()
    })

    test('behavior: accepts split payments', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient: () => client,
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
            splits: [
              { amount: '0.2', recipient: accounts[2].address },
              {
                amount: '0.1',
                memo: '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
                recipient: accounts[3].address,
              },
            ],
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      httpServer.close()
    })

    test.each([false, true])(
      'matches unordered split transfers (extra transfer: %s)',
      async (extra) => {
        const httpServer = await Http.createServer(async (req, res) => {
          const result = await Mppx_server.toNodeListener(
            server.charge({
              amount: '1',
              currency: asset,
              recipient: accounts[0].address,
              splits: [
                { amount: '0.2', recipient: accounts[2].address },
                { amount: '0.1', recipient: accounts[3].address },
              ],
            }),
          )(req, res)
          if (result.status === 402) return
          res.end('OK')
        })

        const response = await fetch(httpServer.url)
        expect(response.status).toBe(402)

        const challenge = Challenge.fromResponse(response, {
          methods: [tempo_client.charge()],
        })
        const splits = challenge.request.methodDetails?.splits ?? []
        const primaryAmount =
          BigInt(challenge.request.amount) - BigInt(splits[0]!.amount) - BigInt(splits[1]!.amount)
        const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

        const prepared = await prepareTransactionRequest(client, {
          account: accounts[1]!,
          calls: [
            ...(extra
              ? [
                  tokenTransferCall({
                    amount: primaryAmount,
                    memo: Attribution.encode({ challengeId: 'another', serverId: challenge.realm }),
                    to: challenge.request.recipient as Hex.Hex,
                    token: challenge.request.currency as Hex.Hex,
                  }),
                ]
              : []),
            tokenTransferCall({
              amount: BigInt(splits[1]!.amount),
              to: splits[1]!.recipient as Hex.Hex,
              token: challenge.request.currency as Hex.Hex,
            }),
            tokenTransferCall({
              amount: primaryAmount,
              memo: memo as Hex.Hex,
              to: challenge.request.recipient as Hex.Hex,
              token: challenge.request.currency as Hex.Hex,
            }),
            tokenTransferCall({
              amount: BigInt(splits[0]!.amount),
              to: splits[0]!.recipient as Hex.Hex,
              token: challenge.request.currency as Hex.Hex,
            }),
          ],
          nonceKey: 'expiring',
        } as never)
        prepared.gas = prepared.gas! + 5_000n
        const signature = await signTransaction(client, prepared as never)

        const credential = Credential.from({
          challenge,
          payload: { signature, type: 'transaction' as const },
        })

        const authResponse = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(authResponse.status).toBe(extra ? 402 : 200)

        httpServer.close()
      },
    )

    test('behavior: rejects expired request', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            expires: new Date(Date.now() - 1000).toISOString(),
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const request = challenge.request

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(request.amount),
        to: request.recipient as Hex.Hex,
        token: request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toMatch(/^Payment expired at /)
      }

      httpServer.close()
    })

    test('behavior: rejects when no client configured for chainId', async () => {
      const server = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient({ chainId }: { chainId?: number | undefined }) {
              if (chainId === chain.id) return client
              throw new Error('not found')
            },
            currency: asset,
            account: accounts[0],
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        try {
          const result = await Mppx_server.toNodeListener(
            server.charge({
              amount: '1',
              chainId: 123456,
            }),
          )(req, res)
          if (result.status === 402) return
          res.end('OK')
        } catch (e) {
          res.statusCode = 500
          res.end((e as Error).message)
        }
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(500)
      expect(await response.text()).toMatchInlineSnapshot(
        `"No client configured with chainId 123456."`,
      )

      httpServer.close()
    })

    test('behavior: rejects when client not configured for chainId', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        try {
          const result = await Mppx_server.toNodeListener(
            server.charge({
              amount: '1',
              chainId: 999999,
            }),
          )(req, res)
          if (result.status === 402) return
          res.end('OK')
        } catch (e) {
          res.statusCode = 500
          res.end((e as Error).message)
        }
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(500)
      expect(await response.text()).toMatchInlineSnapshot(
        `"Client not configured with chainId 999999."`,
      )

      httpServer.close()
    })
  })

  describe('intent: charge; type: transaction; via Mppx', () => {
    test.each([
      { name: 'confirmed', waitForConfirmation: true },
      { name: 'optimistic', waitForConfirmation: false },
    ] as const)(
      "behavior: commits the attempt's replay claims after a $name broadcast settles",
      async ({ waitForConfirmation }) => {
        const commits: unknown[] = []
        const from = ReplayLedger.from
        const spy = vi.spyOn(ReplayLedger, 'from').mockImplementation((store) => {
          const ledger = from(store)
          const commit = ledger.commit.bind(ledger)
          ledger.commit = async (target) => {
            commits.push(target)
            return commit(target)
          }
          return ledger
        })
        try {
          const settleServer = Mppx_server.create({
            methods: [
              tempo_server.charge({
                store: Store.memory(),
                account: accounts[0],
                currency: asset,
                getClient: () => client,
                waitForConfirmation,
              }),
            ],
            realm,
            secretKey,
          })
          const mppx = Mppx_client.create({
            polyfill: false,
            methods: [tempo_client({ account: accounts[1], getClient: () => client })],
          })
          const httpServer = await Http.createServer(async (req, res) => {
            const result = await Mppx_server.toNodeListener(
              settleServer.charge({
                amount: '1',
                currency: asset,
                recipient: accounts[0].address,
              }),
            )(req, res)
            if (result.status === 402) return
            res.end('OK')
          })
          try {
            const challengeResponse = await fetch(httpServer.url)
            const credential = await mppx.createCredential(challengeResponse)
            const response = await fetch(httpServer.url, {
              headers: { Authorization: credential },
            })
            expect(response.status).toBe(200)
            expect(commits).toEqual([expect.any(String)])
          } finally {
            httpServer.close()
          }
        } finally {
          spy.mockRestore()
        }
      },
    )

    test.each([
      {
        name: 'confirmed',
        rpcMethod: 'eth_sendRawTransactionSync',
        waitForConfirmation: true,
      },
      {
        name: 'optimistic',
        rpcMethod: 'eth_sendRawTransaction',
        waitForConfirmation: false,
      },
    ] as const)(
      'behavior: canonicalizes raw recovery IDs for $name broadcasts',
      async ({ rpcMethod, waitForConfirmation }) => {
        const broadcastTransactions: Hex.Hex[] = []
        const interceptingClient = createClient({
          account: accounts[0],
          chain: client.chain,
          transport: custom({
            async request(request) {
              if (request.method === rpcMethod)
                broadcastTransactions.push(request.params[0] as Hex.Hex)
              return client.transport.request(request)
            },
          }),
        })
        const canonicalServer = Mppx_server.create({
          methods: [
            tempo_server.charge({
              store: Store.memory(),
              account: accounts[0],
              currency: asset,
              getClient: () => interceptingClient,
              waitForConfirmation,
            }),
          ],
          realm,
          secretKey,
        })
        const mppx = Mppx_client.create({
          polyfill: false,
          methods: [
            tempo_client({
              account: accounts[1],
              getClient: () => client,
            }),
          ],
        })
        const httpServer = await Http.createServer(async (req, res) => {
          const result = await Mppx_server.toNodeListener(
            canonicalServer.charge({
              amount: '1',
              currency: asset,
              recipient: accounts[0].address,
            }),
          )(req, res)
          if (result.status === 402) return
          res.end('OK')
        })

        try {
          const challengeResponse = await fetch(httpServer.url)
          const canonicalCredential = await mppx.createCredential(challengeResponse)
          const credential = Credential.deserialize<{
            signature: Hex.Hex
            type: 'transaction'
          }>(canonicalCredential)
          const canonicalTransaction = credential.payload.signature
          const submittedTransaction = toRawRecoveryId(canonicalTransaction)
          const rawCredential = Credential.serialize({
            ...credential,
            payload: { ...credential.payload, signature: submittedTransaction },
          })

          expect(['00', '01']).toContain(submittedTransaction.slice(-2))
          expect(keccak256(submittedTransaction)).not.toBe(keccak256(canonicalTransaction))

          const response = await fetch(httpServer.url, {
            headers: { Authorization: rawCredential },
          })
          expect(response.status).toBe(200)
          expect(broadcastTransactions).toEqual([canonicalTransaction])

          const receipt = Receipt.fromResponse(response)
          expect(receipt.reference).toBe(keccak256(canonicalTransaction))

          const replay = await fetch(httpServer.url, {
            headers: { Authorization: canonicalCredential },
          })
          expect(replay.status).toBe(402)
          expect(replay.headers.has('WWW-Authenticate')).toBe(true)
          expect(broadcastTransactions).toHaveLength(1)
        } finally {
          httpServer.close()
        }
      },
    )

    test('behavior: keeps a settled final hash claimed after a colliding encoding is rejected', async () => {
      const broadcastTransactions: Hex.Hex[] = []
      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(request) {
            if (request.method === 'eth_sendRawTransactionSync')
              broadcastTransactions.push(request.params[0] as Hex.Hex)
            return client.transport.request(request)
          },
        }),
      })
      const store = Store.memory()
      const collisionServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            account: accounts[0],
            currency: asset,
            getClient: () => interceptingClient,
            store,
          }),
        ],
        realm,
        secretKey,
      })
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient: () => client,
          }),
        ],
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          collisionServer.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      try {
        const challengeResponse = await fetch(httpServer.url)
        const canonicalCredential = await mppx.createCredential(challengeResponse)
        const credential = Credential.deserialize<{
          signature: Hex.Hex
          type: 'transaction'
        }>(canonicalCredential)
        const canonicalTransaction = credential.payload.signature
        const rawCredential = Credential.serialize({
          ...credential,
          payload: { ...credential.payload, signature: toRawRecoveryId(canonicalTransaction) },
        })

        const response = await fetch(httpServer.url, {
          headers: { Authorization: canonicalCredential },
        })
        expect(response.status).toBe(200)

        // Different submitted bytes whose canonical final hash is the settled payment's.
        const collision = await fetch(httpServer.url, {
          headers: { Authorization: rawCredential },
        })
        expect(collision.status).toBe(402)
        expect(collision.headers.has('WWW-Authenticate')).toBe(true)
        const body = (await collision.json()) as { detail: string }
        expect(body.detail).toContain('Transaction hash has already been used.')

        // Cleanup must not release the marker the settled payment holds.
        expect(await store.get(`mppx:charge:${keccak256(canonicalTransaction)}`)).not.toBeNull()

        const replay = await fetch(httpServer.url, {
          headers: { Authorization: rawCredential },
        })
        expect(replay.status).toBe(402)
        expect(replay.headers.has('WWW-Authenticate')).toBe(true)
        expect(broadcastTransactions).toEqual([canonicalTransaction])
      } finally {
        httpServer.close()
      }
    })

    test('behavior: accepts a pushed machine-token settlement', async () => {
      const hash = `0x${'12'.repeat(32)}` as Hex.Hex
      let challenge: Challenge.Challenge | undefined
      const machineTokenClient = createClient({
        chain: { ...chain, id: defaults.chainId.testnet },
        transport: custom({
          async request({ method }) {
            if (method === 'eth_chainId') return `0x${defaults.chainId.testnet.toString(16)}`
            if (method === 'eth_getTransactionByHash' && challenge)
              return {
                hash,
                from: accounts[1].address,
                type: '0x76',
                calls: MachineTokenCharge.getRoute({
                  chainId: defaults.chainId.testnet,
                  currency: asset,
                  transfers: [
                    {
                      amount: Amount.fromAtomic(String(challenge.request.amount)),
                      recipient: accounts[0].address,
                      memo: Attribution.encode({
                        challengeId: challenge.id,
                        serverId: challenge.realm,
                      }),
                    },
                  ],
                })!.calls,
              }
            if (method === 'eth_getTransactionReceipt' && challenge)
              return machineTokenReceipt({
                amount: BigInt(String(challenge.request.amount)),
                from: accounts[1].address,
                hash,
                memo: Attribution.encode({
                  challengeId: challenge.id,
                  serverId: challenge.realm,
                }),
                recipient: accounts[0].address,
              })
            throw new Error(`Unexpected machine-token test RPC method: ${method}`)
          },
        }),
      })
      const [method] = tempoOffers({
        store: Store.memory(),
        machineTokenEnabled: true,
        account: accounts[0],
        currencies: [asset],
        getClient: () => machineTokenClient,
        supportedModes: ['push'],
        testnet: true,
      })
      const machineTokenServer = Mppx_server.create({ methods: [method], realm, secretKey })
      const relayServer = Mppx_server.create({
        methods: [
          tempo_server.charge({ store: Store.memory(), getClient: () => machineTokenClient }),
        ],
        realm,
        secretKey,
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          machineTokenServer.charge({ amount: '1', decimals: 6, recipient: accounts[0].address }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      expect(challenge.request.currency).toBe(asset)
      expect(challenge.request.recipient).toBe(accounts[0].address)
      expect(
        (challenge.request.methodDetails as { machineTokenEnabled?: boolean })?.machineTokenEnabled,
      ).toBe(true)
      const credential = Credential.from({
        challenge,
        payload: { hash, type: 'hash' as const },
        source: `did:pkh:eip155:${defaults.chainId.testnet}:${accounts[1].address}`,
      })
      // The settlement contract sends the final transfer; the payer is the account it swapped for.
      await expect(relayServer.validateCredential(credential)).resolves.toMatchObject({
        payer: accounts[1].address.toLowerCase(),
      })
      const receipt = await relayServer.broadcastCredential(Credential.serialize(credential))
      expect(receipt.reference).toBe(hash)
      expect(receipt.fundingCurrency).toBe(defaults.machineToken[defaults.chainId.testnet].token)

      httpServer.close()
    })

    test('behavior: broadcasts a hosted fee-sponsored machine-token settlement', async () => {
      let challenge: Challenge.Challenge | undefined
      const feePayerMethods: string[] = []
      const feePayerServer = await Http.createServer(async (req, res) => {
        let body = ''
        for await (const chunk of req) body += chunk
        const request = JSON.parse(body)
        feePayerMethods.push(request.method)
        const result = await (async () => {
          if (request.method === 'eth_fillTransaction')
            return {
              tx: await fillHostedFeePayer(request.params[0], defaults.chainId.testnet),
            }
          if (request.method === 'eth_sendRawTransactionSync' && challenge) {
            const hash = keccak256(request.params[0] as Hex.Hex)
            return machineTokenReceipt({
              amount: BigInt(String(challenge.request.amount)),
              from: accounts[1].address,
              hash,
              memo: Attribution.encode({
                challengeId: challenge.id,
                serverId: challenge.realm,
              }),
              recipient: accounts[0].address,
            })
          }
          throw new Error(`Unexpected hosted fee-payer method: ${request.method}`)
        })()
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ id: request.id, jsonrpc: '2.0', result }))
      })
      const machineTokenClient = createClient({
        account: accounts[1],
        chain: { ...chain, id: defaults.chainId.testnet },
        transport: custom({
          async request({ method, params }) {
            if (method === 'eth_chainId') return `0x${defaults.chainId.testnet.toString(16)}`
            if (method === 'eth_call') return '0x'
            // Not yet included before the broadcast.
            if (method === 'eth_getTransactionReceipt') return null
            if (method === 'eth_sendRawTransactionSync' && challenge) {
              const hash = keccak256(params[0] as Hex.Hex)
              return machineTokenReceipt({
                amount: BigInt(String(challenge.request.amount)),
                from: accounts[1].address,
                hash,
                memo: Attribution.encode({
                  challengeId: challenge.id,
                  serverId: challenge.realm,
                }),
                recipient: accounts[0].address,
              })
            }
            throw new Error(`Unexpected machine-token test RPC method: ${method}`)
          },
        }),
      })
      const method = tempo_server.charge({
        store: Store.memory(),
        machineTokenEnabled: true,
        account: accounts[0],
        currency: asset,
        feePayer: feePayerServer.url,
        getClient: () => machineTokenClient,
        supportedModes: ['pull'],
        testnet: true,
      })
      const machineTokenServer = Mppx_server.create({ methods: [method], realm, secretKey })
      const relayServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            feePayer: feePayerServer.url,
            getClient: () => machineTokenClient,
          }),
        ],
        realm,
        secretKey,
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          machineTokenServer.charge({ amount: '1', decimals: 6, recipient: accounts[0].address }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      challenge = Challenge.fromResponse(response, { methods: [tempo_client.charge()] })
      expect(challenge.request.methodDetails).toMatchObject({
        feePayer: true,
        machineTokenEnabled: true,
        supportedModes: ['pull'],
      })
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })
      const calls = MachineTokenCharge.getRoute({
        chainId: defaults.chainId.testnet,
        currency: asset,
        transfers: [
          {
            amount: Amount.fromAtomic(String(challenge.request.amount)),
            memo,
            recipient: accounts[0].address,
          },
        ],
      })!.calls
      const signature = await signTransaction(machineTokenClient, {
        account: accounts[1],
        calls,
        feePayer: true,
        gas: 100_000n,
        maxFeePerGas: 1_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        nonce: 0,
        nonceKey: maxUint256,
        validBefore: Math.floor(Date.now() / 1_000) + 25,
      } as never)
      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'transaction' as const },
        source: `did:pkh:eip155:${defaults.chainId.testnet}:${accounts[1].address}`,
      })
      const receipt = await relayServer.broadcastCredential(Credential.serialize(credential))

      expect(receipt.status).toBe('success')
      expect(receipt.fundingCurrency).toBe(defaults.machineToken[defaults.chainId.testnet].token)
      expect(feePayerMethods).toEqual(['eth_fillTransaction'])

      httpServer.close()
      feePayerServer.close()
    })

    test('behavior: rejects pull then push replay of the same transaction hash', async () => {
      const dedupServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })

      const pullClient = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            mode: 'pull',
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          dedupServer.charge({ amount: '1', currency: asset, recipient: accounts[0].address }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const challengeResponse = await fetch(httpServer.url)
      expect(challengeResponse.status).toBe(402)

      const pullCredentialSerialized = await pullClient.createCredential(challengeResponse)

      const pullAuthResponse = await fetch(httpServer.url, {
        headers: { Authorization: pullCredentialSerialized },
      })
      expect(pullAuthResponse.status).toBe(200)

      const pullReceipt = Receipt.fromResponse(pullAuthResponse)
      const pullCredential = Credential.deserialize(pullCredentialSerialized)

      const replayCredential = Credential.from({
        challenge: pullCredential.challenge,
        payload: { hash: pullReceipt.reference as Hex.Hex, type: 'hash' as const },
      })

      const replayResponse = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(replayCredential) },
      })
      expect(replayResponse.status).toBe(402)
      expect(replayResponse.headers.has('WWW-Authenticate')).toBe(true)
      const replayBody = (await replayResponse.json()) as { detail: string }
      expect(replayBody.detail).toContain('Transaction hash has already been used.')

      httpServer.close()
    })

    test('behavior: rejects concurrent replay of same serialized transaction', async () => {
      const dedupServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          dedupServer.charge({ amount: '1', currency: asset, recipient: accounts[0].address }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      // Get two challenges concurrently
      const [challengeResponse1, challengeResponse2] = await Promise.all([
        fetch(httpServer.url),
        fetch(httpServer.url),
      ])
      expect(challengeResponse1.status).toBe(402)
      expect(challengeResponse2.status).toBe(402)

      // Create credential from first challenge (signs transaction)
      const credential1 = await mppx.createCredential(challengeResponse1)

      // Extract the serialized tx and re-wrap it with the second challenge
      const decoded1 = Credential.deserialize(credential1)
      const challenge2 = Challenge.fromResponse(challengeResponse2, {
        methods: [tempo_client.charge()],
      })
      const credential2 = Credential.serialize(
        Credential.from({
          challenge: challenge2,
          payload: decoded1.payload,
        }),
      )

      // Submit SAME signed tx to both challenges concurrently
      const [resA, resB] = await Promise.all([
        fetch(httpServer.url, { headers: { Authorization: credential1 } }),
        fetch(httpServer.url, { headers: { Authorization: credential2 } }),
      ])

      const statuses = [resA.status, resB.status].sort()
      // One should succeed (200), the other should be rejected (402)
      expect(statuses).toEqual([200, 402])

      httpServer.close()
    })

    test('behavior: rejects concurrent replay of the same transaction hash', async () => {
      const dedupServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(dedupServer.charge({ amount: '1' }))(
          req,
          res,
        )
        if (result.status === 402) return
        res.end('OK')
      })

      const [challengeResponse1, challengeResponse2] = await Promise.all([
        fetch(httpServer.url),
        fetch(httpServer.url),
      ])
      expect(challengeResponse1.status).toBe(402)
      expect(challengeResponse2.status).toBe(402)

      const challenge1 = Challenge.fromResponse(challengeResponse1, {
        methods: [tempo_client.charge()],
      })
      const challenge2 = Challenge.fromResponse(challengeResponse2, {
        methods: [tempo_client.charge()],
      })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge1.request.amount),
        memo: Attribution.encode({ challengeId: challenge1.id, serverId: realm }) as Hex.Hex,
        to: challenge1.request.recipient as Hex.Hex,
        token: challenge1.request.currency as Hex.Hex,
      })

      const credential1 = Credential.serialize(
        Credential.from({
          challenge: challenge1,
          payload: { hash: receipt.transactionHash, type: 'hash' as const },
        }),
      )
      const credential2 = Credential.serialize(
        Credential.from({
          challenge: challenge2,
          payload: { hash: receipt.transactionHash, type: 'hash' as const },
        }),
      )

      const [resA, resB] = await Promise.all([
        fetch(httpServer.url, { headers: { Authorization: credential1 } }),
        fetch(httpServer.url, { headers: { Authorization: credential2 } }),
      ])

      expect([resA.status, resB.status].sort()).toEqual([200, 402])
      expect([resA, resB].find((res) => res.status === 402)!.headers.has('WWW-Authenticate')).toBe(
        true,
      )

      httpServer.close()
    })

    test('behavior: rejects malleable variants with different feePayerSignature', async () => {
      const dedupStore = Store.memory()
      const dedupServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: dedupStore,
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          dedupServer.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      // Get two challenges
      const challengeResponse1 = await fetch(httpServer.url)
      const challengeResponse2 = await fetch(httpServer.url)
      expect(challengeResponse1.status).toBe(402)
      expect(challengeResponse2.status).toBe(402)

      // Sign a transaction via the first challenge (produces 0x78 fee
      // payer format with sender address in feePayerSignatureOrSender).
      const credential1 = await mppx.createCredential(challengeResponse1)

      // Submit the original transaction, should succeed.
      const res1 = await fetch(httpServer.url, {
        headers: { Authorization: credential1 },
      })
      expect(res1.status).toBe(200)

      // Create a malleable variant of the SAME signed tx by
      // re-serializing in 0x76 format with feePayerSignature=null
      // (0x00 marker). Both deserialize to the same transaction
      // (same calls, signature, from), but the raw bytes differ so
      // keccak256 produces different hashes.
      const decoded1 = Credential.deserialize(credential1)
      const serializedTx = (decoded1.payload as { signature: string }).signature
      const deserialized = TxEnvelopeTempo.deserialize(serializedTx as TxEnvelopeTempo.Serialized)
      const malleableVariant = TxEnvelopeTempo.serialize(
        TxEnvelopeTempo.from({ ...deserialized, feePayerSignature: null }),
      )
      expect(malleableVariant).not.toEqual(serializedTx)

      // Wrap the malleable variant into the second challenge's credential
      const challenge2 = Challenge.fromResponse(challengeResponse2, {
        methods: [tempo_client.charge()],
      })
      const credential2 = Credential.serialize(
        Credential.from({
          challenge: challenge2,
          payload: { signature: malleableVariant, type: 'transaction' as const },
        }),
      )

      // Submit the malleable variant. It bypasses the old
      // keccak256(serializedTransaction) dedup (different raw bytes), but
      // the post-broadcast dedup on the tx hash catches duplicates.
      const res2 = await fetch(httpServer.url, {
        headers: { Authorization: credential2 },
      })
      expect(res2.status).toBe(402)

      httpServer.close()
    })

    test('default', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const credential = await mppx.createCredential(response)

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: credential },
        })
        expect(response.status).toBe(200)

        const receipt = Receipt.fromResponse(response)
        expect({
          ...receipt,
          reference: '[reference]',
          timestamp: '[timestamp]',
        }).toMatchInlineSnapshot(`
          {
            "fundingCurrency": "0x20c0000000000000000000000000000000000001",
            "method": "tempo",
            "reference": "[reference]",
            "status": "success",
            "timestamp": "[timestamp]",
          }
        `)
      }

      httpServer.close()
    })

    test.each([
      { name: 'the payment currency', preference: undefined },
      { name: "the payer's preference", preference: asset },
    ])('behavior: client sets $name as the fee token', async ({ preference }) => {
      const payer = privateKeyToAccount(generatePrivateKey())
      const currency = Addresses.pathUsd
      await fundAccount({ address: payer.address, token: currency })
      if (preference) {
        await fundAccount({ address: payer.address, token: preference })
        await Actions.fee.setUserTokenSync(client, { account: payer, token: preference })
      }
      const currencyServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            account: accounts[0],
            currency,
            getClient: () => client,
          }),
        ],
        realm,
        secretKey,
      })
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [tempo_client({ account: payer, getClient: () => client })],
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          currencyServer.charge({ amount: '1', currency, recipient: accounts[0].address }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      try {
        const credential = await mppx.createCredential(await fetch(httpServer.url))
        const { payload } = Credential.deserialize<{ signature: Hex.Hex; type: 'transaction' }>(
          credential,
        )
        const transaction = TxEnvelopeTempo.deserialize(
          payload.signature as TxEnvelopeTempo.Serialized,
        )
        expect(String(transaction.feeToken).toLowerCase()).toBe(
          (preference ?? currency).toLowerCase(),
        )

        const response = await fetch(httpServer.url, { headers: { Authorization: credential } })
        expect(response.status).toBe(200)
      } finally {
        httpServer.close()
      }
    })

    test('behavior: overrides', async () => {
      const overrideRecipient = accounts[2].address
      const overrideCurrency = asset
      const overrideExpires = new Date(Date.now() + 60_000).toISOString()

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: overrideCurrency,
            expires: overrideExpires,
            recipient: overrideRecipient,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const credential = await mppx.createCredential(response)

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: credential },
        })
        expect(response.status).toBe(200)

        const receipt = Receipt.fromResponse(response)
        expect(receipt.status).toBe('success')
      }

      httpServer.close()
    })

    test('behavior: fee payer', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const credential = await mppx.createCredential(response)

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: credential },
        })
        expect(response.status).toBe(200)

        const receipt = Receipt.fromResponse(response)
        expect({
          ...receipt,
          reference: '[reference]',
          timestamp: '[timestamp]',
        }).toMatchInlineSnapshot(`
          {
            "fundingCurrency": "0x20c0000000000000000000000000000000000001",
            "method": "tempo",
            "reference": "[reference]",
            "status": "success",
            "timestamp": "[timestamp]",
          }
        `)
      }

      httpServer.close()
    })

    test.each([
      { allowedFeeTokens: undefined, feeToken: undefined, accepted: true },
      { allowedFeeTokens: [asset], feeToken: asset, accepted: true },
      { allowedFeeTokens: undefined, feeToken: asset, accepted: false },
      { allowedFeeTokens: [asset], feeToken: defaults.tokens.pathUsd, accepted: false },
    ])('behavior: credential fee-token policy %j', async (config) => {
      const { allowedFeeTokens, feeToken, accepted } = config
      const chargeServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            allowedFeeTokens,
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            feePayer: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          chargeServer.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      let credential = await mppx.createCredential(response)
      if (feeToken) credential = credentialWithFeeToken(credential, feeToken)
      if (!accepted) {
        await expect(chargeServer.validateCredential(credential)).rejects.toThrow(
          'feeToken is not allowed',
        )
        await expect(chargeServer.broadcastCredential(credential)).rejects.toThrow(
          'feeToken is not allowed',
        )
        httpServer.close()
        return
      }
      const validation = await chargeServer.validateCredential(credential)

      expect(validation.details).toMatchObject({
        mode: 'pull',
        sender: accounts[1].address.toLowerCase(),
      })

      const receipt = await chargeServer.broadcastCredential(credential)
      expect(receipt.status).toBe('success')
      httpServer.close()
    })

    test('behavior: fee payer simulates before broadcasting in confirmation mode', async () => {
      const rpcMethods: string[] = []
      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            rpcMethods.push(args.method)
            return client.transport.request(args)
          },
        }),
      })

      const serverWithRpcTrace = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return interceptingClient
            },
            currency: asset,
            account: accounts[0],
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverWithRpcTrace.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const challengeResponse = await fetch(httpServer.url)
      expect(challengeResponse.status).toBe(402)

      const credential = await mppx.createCredential(challengeResponse)
      rpcMethods.length = 0

      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: credential },
      })
      expect(authResponse.status).toBe(200)

      const broadcastIndex = rpcMethods.indexOf('eth_sendRawTransactionSync')
      const simulationIndex = rpcMethods.indexOf('eth_call')

      expect(broadcastIndex).toBeGreaterThan(-1)
      expect(simulationIndex).toBeGreaterThan(-1)
      expect(simulationIndex).toBeLessThan(broadcastIndex)

      httpServer.close()
    })

    test.each([
      { failing: 'eth_call', stage: 'preflightSponsorship' },
      { failing: 'eth_sendRawTransactionSync', stage: 'sendRawTransaction' },
    ])('behavior: reports the $stage stage of a failed payment', async ({ failing, stage }) => {
      let calls = 0
      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            // Fail the final sponsored simulation, or the broadcast.
            if (args.method === failing && (failing !== 'eth_call' || ++calls >= 2))
              throw new Error('execution reverted: stage fixture')
            return client.transport.request(args)
          },
        }),
      })
      const server = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return interceptingClient
            },
            currency: asset,
            account: accounts[0],
          }),
        ],
        realm,
        secretKey,
      })
      const failures: { stage?: string | undefined; error: Error }[] = []
      server.on('payment.failed', (context) => {
        failures.push(context)
      })
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const challengeResponse = await fetch(httpServer.url)
      const credential = await mppx.createCredential(challengeResponse)
      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: credential },
      })

      expect(authResponse.status).not.toBe(200)
      expect(failures.map((failure) => failure.stage)).toEqual([stage])

      httpServer.close()
    })

    test.each([
      { simulateBeforeBroadcast: true, failPrepare: false, sponsored: true },
      { simulateBeforeBroadcast: false, failPrepare: false, sponsored: true },
      { simulateBeforeBroadcast: true, failPrepare: true, sponsored: true },
      { simulateBeforeBroadcast: true, failPrepare: false, sponsored: false },
      { simulateBeforeBroadcast: false, failPrepare: false, sponsored: false },
    ])(
      'behavior: prepares the exact broadcast bytes (simulateBeforeBroadcast: $simulateBeforeBroadcast, failPrepare: $failPrepare, sponsored: $sponsored)',
      async ({ simulateBeforeBroadcast, failPrepare, sponsored }) => {
        const rpcCalls: { method: string; params: unknown }[] = []
        const prepared: `0x${string}`[] = []
        const interceptingClient = createClient({
          account: accounts[0],
          chain: client.chain,
          transport: custom({
            async request(args: any) {
              rpcCalls.push({ method: args.method, params: args.params })
              return client.transport.request(args)
            },
          }),
        })

        const server = Mppx_server.create({
          methods: [
            tempo_server.charge({
              store: Store.memory(),
              getClient() {
                return interceptingClient
              },
              currency: asset,
              account: accounts[0],
              async prepareBroadcast(serializedTransaction) {
                prepared.push(serializedTransaction)
                if (failPrepare) throw new Error('fence write failed')
              },
              simulateBeforeBroadcast,
            }),
          ],
          realm,
          secretKey,
        })

        const mppx = Mppx_client.create({
          polyfill: false,
          methods: [
            tempo_client({
              account: accounts[1],
              getClient() {
                return client
              },
            }),
          ],
        })

        const httpServer = await Http.createServer(async (req, res) => {
          const result = await Mppx_server.toNodeListener(
            server.charge({
              feePayer: sponsored ? accounts[0] : false,
              amount: '1',
              currency: asset,
              recipient: accounts[0].address,
            }),
          )(req, res)
          if (result.status === 402) return
          res.end('OK')
        })

        const challengeResponse = await fetch(httpServer.url)
        const credential = await mppx.createCredential(challengeResponse)
        rpcCalls.length = 0

        const authResponse = await fetch(httpServer.url, {
          headers: { Authorization: credential },
        })
        // Simulations run the payer's calls as the payer; other reads (such as balances) don't.
        const simulations = rpcCalls.filter(
          ({ method, params }) =>
            method === 'eth_call' &&
            (params as { from?: string }[])[0]?.from?.toLowerCase() ===
              accounts[1].address.toLowerCase(),
        )
        const broadcast = rpcCalls.find(({ method }) => method === 'eth_sendRawTransactionSync')

        expect(prepared).toHaveLength(1)
        // Sponsored transactions always simulate: the fee payer pays gas for a revert.
        expect(simulations.length > 0).toBe(simulateBeforeBroadcast || sponsored)
        if (failPrepare) {
          expect(authResponse.status).not.toBe(200)
          expect(broadcast).toBeUndefined()
        } else {
          expect(authResponse.status).toBe(200)
          expect((broadcast?.params as unknown[] | undefined)?.[0]).toBe(prepared[0])
        }

        httpServer.close()
      },
    )

    test('behavior: standalone validation simulates even with simulateBeforeBroadcast: false', async () => {
      const rpcCalls: { method: string; params: unknown }[] = []
      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            rpcCalls.push({ method: args.method, params: args.params })
            return client.transport.request(args)
          },
        }),
      })
      const server = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return interceptingClient
            },
            currency: asset,
            account: accounts[0],
            simulateBeforeBroadcast: false,
          }),
        ],
        realm,
        secretKey,
      })
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })
      const result = await server.charge({
        feePayer: false,
        amount: '1',
        currency: asset,
        recipient: accounts[0].address,
      })(new Request('https://example.com'))
      if (result.status !== 402) throw new Error('Expected challenge')
      const credential = await mppx.createCredential(result.challenge)
      rpcCalls.length = 0

      await server.validateCredential(credential)

      expect(
        rpcCalls.some(
          ({ method, params }) =>
            method === 'eth_call' &&
            (params as { from?: string }[])[0]?.from?.toLowerCase() ===
              accounts[1].address.toLowerCase(),
        ),
      ).toBe(true)
    })

    test('behavior: reports a reverted receipt for the signed hash with its hash', async () => {
      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            const result = await client.transport.request(args)
            // The receipt gates settlement when simulations are skipped.
            if (args.method === 'eth_sendRawTransactionSync')
              return { ...(result as object), status: '0x0' }
            return result
          },
        }),
      })
      const server = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return interceptingClient
            },
            currency: asset,
            account: accounts[0],
            simulateBeforeBroadcast: false,
          }),
        ],
        realm,
        secretKey,
      })
      let rejected: unknown
      server.on('payment.failed', ({ error }) => {
        rejected = error
      })
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            // Payer-funded, so `simulateBeforeBroadcast: false` skips its simulations.
            feePayer: false,
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const challengeResponse = await fetch(httpServer.url)
      const credential = await mppx.createCredential(challengeResponse)
      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: credential },
      })

      expect(authResponse.status).not.toBe(200)
      expect(rejected).toBeInstanceOf(Errors.VerificationFailedError)
      expect((rejected as Errors.VerificationFailedError).details).toEqual({
        revertedTransaction: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      })

      httpServer.close()
    })

    test.each([
      // The localnet sponsor holds OUSD, the first default fee token, covering gas.
      { allowedFeeTokens: undefined, feeToken: undefined, expected: defaults.tokens.ousd },
      { allowedFeeTokens: [asset], feeToken: undefined, expected: asset },
      { allowedFeeTokens: [asset, defaults.tokens.pathUsd], feeToken: undefined, expected: asset },
      { allowedFeeTokens: [asset], feeToken: defaults.tokens.pathUsd, expected: undefined },
      {
        allowedFeeTokens: [asset, defaults.tokens.pathUsd],
        feeToken: defaults.tokens.pathUsd,
        expected: defaults.tokens.pathUsd,
      },
      { allowedFeeTokens: undefined, feeToken: asset, expected: undefined },
      {
        allowedFeeTokens: undefined,
        feeToken: undefined,
        expected: defaults.tokens.ousd,
        remoteConfigured: true,
      },
      { allowedFeeTokens: [asset], feeToken: undefined, expected: asset, remoteConfigured: true },
      {
        allowedFeeTokens: undefined,
        feeToken: undefined,
        expected: undefined,
        remoteConfigured: true,
        incomingFeeToken: asset,
      },
    ])('behavior: local fee-token configuration %j', async (config) => {
      const { allowedFeeTokens, feeToken, expected } = config
      const remoteConfigured = 'remoteConfigured' in config && config.remoteConfigured
      const hostedFetch = vi.fn(() => {
        throw new Error('must use the local payer')
      })
      // First simulate execution as the sender with fee fields omitted. This
      // catches call-level reverts without requiring the sender to fund fees.
      // The second simulation must reflect the FINAL co-signed envelope
      // (concrete sponsor fee payer), not the pre-cosign 0x78 (`feePayer: true`).
      const callRequests: any[] = []
      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            if (args.method === 'eth_call' && args.params?.[0]?.calls)
              callRequests.push(args.params[0])
            return client.transport.request(args)
          },
        }),
      })

      const serverWithTrace = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            allowedFeeTokens,
            feeToken,
            feePayer: remoteConfigured
              ? { url: 'https://fee-payer.example', fetch: hostedFetch }
              : undefined,
            getClient() {
              return interceptingClient
            },
            currency: asset,
            account: accounts[0],
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverWithTrace.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const challengeResponse = await fetch(httpServer.url)
      let credential = await mppx.createCredential(challengeResponse)
      if ('incomingFeeToken' in config && config.incomingFeeToken)
        credential = credentialWithFeeToken(credential, config.incomingFeeToken)
      callRequests.length = 0

      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: credential },
      })
      expect(hostedFetch).not.toHaveBeenCalled()
      if (!expected) {
        expect(authResponse.status).toBe(500)
        expect(callRequests.length).toBeLessThan(2)
        httpServer.close()
        return
      }
      expect(authResponse.status).toBe(200)

      expect(callRequests).toHaveLength(2)
      expect(callRequests[0]).not.toHaveProperty('feePayer')
      const simRequest = callRequests[1]
      // The co-signed envelope names a concrete sponsor as fee payer. The
      // pre-cosign 0x78 instead carries `feePayer: true`; asserting the address
      // proves we simulate the transaction the sponsor actually broadcasts.
      expect(simRequest.feePayer).not.toBe(true)
      expect(typeof simRequest.feePayer).toBe('string')
      expect((simRequest.feePayer as string).toLowerCase()).toBe(accounts[0].address.toLowerCase())
      expect(simRequest.feeToken?.toLowerCase()).toBe(expected.toLowerCase())
      // Execution runs as the sender, not the sponsor.
      expect((simRequest.from as string).toLowerCase()).toBe(accounts[1].address.toLowerCase())
      expect(simRequest.calls?.length).toBeGreaterThan(0)

      httpServer.close()
    })

    test('behavior: fee payer fails closed when pre-broadcast simulation reverts', async () => {
      // A reverting pre-broadcast simulation must abort before broadcast so the
      // sponsor never pays gas for a transaction that would revert.
      const rpcMethods: string[] = []
      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            rpcMethods.push(args.method)
            if (args.method === 'eth_call')
              throw new Error('execution reverted: simulation fixture')
            return client.transport.request(args)
          },
        }),
      })

      const serverWithRevert = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return interceptingClient
            },
            currency: asset,
            account: accounts[0],
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverWithRevert.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const challengeResponse = await fetch(httpServer.url)
      const credential = await mppx.createCredential(challengeResponse)
      rpcMethods.length = 0

      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: credential },
      })

      // Fails closed: not successful, and the transaction is never broadcast.
      expect(authResponse.status).not.toBe(200)
      expect(rpcMethods).toContain('eth_call')
      expect(rpcMethods).not.toContain('eth_sendRawTransactionSync')
      expect(rpcMethods).not.toContain('eth_sendRawTransaction')

      httpServer.close()
    })

    test('behavior: fee payer does not broadcast when final simulation reverts', async () => {
      const rpcMethods: string[] = []
      let simulations = 0
      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            rpcMethods.push(args.method)
            if (args.method === 'eth_call' && ++simulations >= 2)
              throw new Error('execution reverted: final simulation fixture')
            return client.transport.request(args)
          },
        }),
      })

      const serverWithRevert = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return interceptingClient
            },
            currency: asset,
            account: accounts[0],
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverWithRevert.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const challengeResponse = await fetch(httpServer.url)
      const credential = await mppx.createCredential(challengeResponse)
      rpcMethods.length = 0

      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: credential },
      })

      expect(authResponse.status).not.toBe(200)
      expect(simulations).toBeGreaterThanOrEqual(2)
      expect(rpcMethods).not.toContain('eth_sendRawTransactionSync')
      expect(rpcMethods).not.toContain('eth_sendRawTransaction')

      httpServer.close()
    })

    test('behavior: fee payer fails closed when simulation reverts (optimistic mode)', async () => {
      const rpcMethods: string[] = []
      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            rpcMethods.push(args.method)
            if (args.method === 'eth_call')
              throw new Error('execution reverted: simulation fixture')
            return client.transport.request(args)
          },
        }),
      })

      const serverNoWait = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return interceptingClient
            },
            currency: asset,
            account: accounts[0],
            waitForConfirmation: false,
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverNoWait.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const challengeResponse = await fetch(httpServer.url)
      const credential = await mppx.createCredential(challengeResponse)
      rpcMethods.length = 0

      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: credential },
      })

      expect(authResponse.status).not.toBe(200)
      expect(rpcMethods).toContain('eth_call')
      expect(rpcMethods).not.toContain('eth_sendRawTransaction')
      expect(rpcMethods).not.toContain('eth_sendRawTransactionSync')

      httpServer.close()
    })

    test('behavior: fee payer allows concurrent expiring-nonce transactions from one sender', async () => {
      let releaseBroadcast!: () => void
      let resolveBroadcastStarted!: () => void
      const broadcastStarted = new Promise<void>((resolve) => {
        resolveBroadcastStarted = resolve
      })
      const releaseBroadcastPromise = new Promise<void>((resolve) => {
        releaseBroadcast = resolve
      })
      let heldFirstBroadcast = false

      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            if (args.method === 'eth_sendRawTransactionSync' && !heldFirstBroadcast) {
              heldFirstBroadcast = true
              resolveBroadcastStarted()
              await releaseBroadcastPromise
            }
            return client.transport.request(args)
          },
        }),
      })

      const replayStore = Store.memory()
      const sponsoredStore = Store.memory()
      const serverWithSlowSimulation = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return interceptingClient
            },
            currency: asset,
            account: accounts[0],
            sponsorBudget: { store: sponsoredStore },
            store: replayStore,
            storeKeyPrefix: 'tenant:',
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverWithSlowSimulation.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const [challengeResponse1, challengeResponse2] = await Promise.all([
        fetch(httpServer.url),
        fetch(httpServer.url),
      ])
      expect(challengeResponse1.status).toBe(402)
      expect(challengeResponse2.status).toBe(402)

      const [credential1, credential2] = await Promise.all([
        mppx.createCredential(challengeResponse1),
        mppx.createCredential(challengeResponse2),
      ])

      const first = fetch(httpServer.url, { headers: { Authorization: credential1 } })
      await broadcastStarted
      const sponsorBudgetKey =
        `mppx:charge:sponsor-budget:${chain.id}:${accounts[0].address.toLowerCase()}` as const
      expect(await sponsoredStore.get(sponsorBudgetKey)).not.toBeNull()
      expect(
        await sponsoredStore.get(
          `tenant:mppx:charge:sponsor-budget:${chain.id}:${accounts[0].address.toLowerCase()}`,
        ),
      ).toBeNull()
      const second = fetch(httpServer.url, { headers: { Authorization: credential2 } })

      try {
        const secondResponse = await second
        expect(secondResponse.status).toBe(200)
      } finally {
        releaseBroadcast()
      }

      const firstResponse = await first
      expect(firstResponse.status).toBe(200)
      expect(await sponsoredStore.get(sponsorBudgetKey)).toBeNull()

      httpServer.close()
    })

    test('behavior: fee payer waits for atomic sponsor budget capacity', async () => {
      let releaseBroadcast!: () => void
      let resolveBroadcastStarted!: () => void
      const broadcastStarted = new Promise<void>((resolve) => {
        resolveBroadcastStarted = resolve
      })
      const releaseBroadcastPromise = new Promise<void>((resolve) => {
        releaseBroadcast = resolve
      })
      let heldFirstBroadcast = false

      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            if (args.method === 'eth_sendRawTransactionSync' && !heldFirstBroadcast) {
              heldFirstBroadcast = true
              resolveBroadcastStarted()
              await releaseBroadcastPromise
            }
            return client.transport.request(args)
          },
        }),
      })

      const sponsorBudget: { maxInFlightTotalFee?: bigint } = {}
      const sponsoredStore = Store.memory()
      const serverWithBudget = Mppx_server.create({
        methods: [
          tempo_server.charge({
            sponsorBudget,
            getClient() {
              return interceptingClient
            },
            currency: asset,
            account: accounts[0],
            store: sponsoredStore,
          }),
        ],
        realm,
        secretKey,
      })

      const mppx1 = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })
      const mppx2 = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[2],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverWithBudget.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const [challengeResponse1, challengeResponse2] = await Promise.all([
        fetch(httpServer.url),
        fetch(httpServer.url),
      ])
      const [credential1, credential2] = await Promise.all([
        mppx1.createCredential(challengeResponse1),
        mppx2.createCredential(challengeResponse2),
      ])
      sponsorBudget.maxInFlightTotalFee = [
        sponsoredFeeExposure(credential1),
        sponsoredFeeExposure(credential2),
      ].reduce((maximum, exposure) => (exposure > maximum ? exposure : maximum))

      const first = fetch(httpServer.url, { headers: { Authorization: credential1 } })
      await broadcastStarted
      const second = fetch(httpServer.url, { headers: { Authorization: credential2 } })
      try {
        const secondBeforeRelease = await Promise.race([
          second.then(() => 'settled' as const),
          new Promise<'waiting'>((resolve) => setTimeout(() => resolve('waiting'), 50)),
        ])
        expect(secondBeforeRelease).toBe('waiting')
      } finally {
        releaseBroadcast()
      }
      const [firstResponse, secondResponse] = await Promise.all([first, second])
      expect(firstResponse.status).toBe(200)
      expect(secondResponse.status).toBe(200)
      expect(
        await sponsoredStore.get(
          `mppx:charge:sponsor-budget:${chain.id}:${accounts[0].address.toLowerCase()}`,
        ),
      ).toBeNull()

      httpServer.close()
    })

    test('behavior: fee payer reclaims expired sponsor budget reservations', async () => {
      const sponsoredStore = Store.memory()
      const sponsorBudgetKey =
        `mppx:charge:sponsor-budget:${chain.id}:${accounts[0].address.toLowerCase()}` as const
      await sponsoredStore.put(sponsorBudgetKey, {
        reservations: {
          stale: {
            expiresAt: Date.now() - 1,
            fee: '500000000000000000',
            leaseUntil: Date.now() - 1,
            owner: 'stale-worker',
            phase: 'pending',
            transactionHash: `0x${'01'.repeat(32)}`,
          },
        },
        version: 1,
      })
      const serverWithStaleBudget = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: sponsoredStore,
          }),
        ],
        realm,
        secretKey,
      })
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverWithStaleBudget.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)
      expect(await sponsoredStore.get(sponsorBudgetKey)).toBeNull()

      httpServer.close()
    })

    test('behavior: fee payer with splits', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
            splits: [{ amount: '0.2', recipient: accounts[2].address }],
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      httpServer.close()
    })

    test('behavior: fee payer (hoisted)', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const server = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            account: accounts[0],
            getClient() {
              return client
            },
            currency: asset,
            feePayer: true,
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const credential = await mppx.createCredential(response)

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: credential },
        })
        expect(response.status).toBe(200)

        const receipt = Receipt.fromResponse(response)
        expect({
          ...receipt,
          reference: '[reference]',
          timestamp: '[timestamp]',
        }).toMatchInlineSnapshot(`
          {
            "fundingCurrency": "0x20c0000000000000000000000000000000000001",
            "method": "tempo",
            "reference": "[reference]",
            "status": "success",
            "timestamp": "[timestamp]",
          }
        `)
      }

      httpServer.close()
    })

    test.each([
      { allowedFeeTokens: undefined, feeToken: defaults.tokens.pathUsd, accepted: true },
      { allowedFeeTokens: [asset], feeToken: asset, accepted: true },
      { allowedFeeTokens: undefined, feeToken: asset, accepted: true },
      { allowedFeeTokens: [asset], feeToken: defaults.tokens.pathUsd, accepted: false },
      { allowedFeeTokens: [defaults.tokens.pathUsd], feeToken: asset, accepted: false },
      {
        allowedFeeTokens: undefined,
        feeToken: defaults.tokens.pathUsd,
        incomingFeeToken: asset,
        accepted: true,
      },
      { allowedFeeTokens: [asset], feeToken: asset, incomingFeeToken: asset, accepted: true },
      {
        allowedFeeTokens: [asset],
        feeToken: asset,
        incomingFeeToken: defaults.tokens.pathUsd,
        accepted: false,
      },
    ])('behavior: hosted fee-payer configuration %j', async (config) => {
      const { allowedFeeTokens, feeToken, accepted } = config
      const incomingFeeToken = 'incomingFeeToken' in config ? config.incomingFeeToken : undefined
      const feePayerRequests: any[] = []
      const feePayerAuthorizations: (string | undefined)[] = []
      const feePayerHeaders = { Authorization: 'Bearer test' }
      const sequence: string[] = []
      let rejectFinalSimulation = false
      let simulations = 0
      const interceptingClient = createClient({
        account: accounts[0],
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            if (args.method === 'eth_call' && args.params?.[0]?.calls) {
              sequence.push('simulate')
              if (rejectFinalSimulation && ++simulations >= 2)
                throw new Error('hosted final simulation reverted')
            }
            if (args.method === 'eth_sendRawTransactionSync') sequence.push('broadcast')
            return client.transport.request(args)
          },
        }),
      })
      const feePayerServer = await Http.createServer(async (req, res) => {
        let requestBody = ''
        for await (const chunk of req) requestBody += chunk
        const request = JSON.parse(requestBody)
        feePayerRequests.push(request)
        feePayerAuthorizations.push(req.headers.authorization)

        if (request.method === 'eth_sendRawTransactionSync') {
          sequence.push('relay-broadcast')
          const result = await client.request(request)
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ id: request.id, jsonrpc: '2.0', result }))
          return
        }

        sequence.push('complete')

        res.setHeader('content-type', 'application/json')
        res.end(
          JSON.stringify({
            id: request.id,
            jsonrpc: '2.0',
            result: {
              tx: await fillHostedFeePayer(request.params[0], chain.id, feeToken),
            },
          }),
        )
      })

      const serverWithFeePayer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            allowedFeeTokens,
            feePayer: { url: feePayerServer.url, headers: feePayerHeaders },
            getClient: () => interceptingClient,
            currency: asset,
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient: () => client,
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverWithFeePayer.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const challengeResponse = await fetch(httpServer.url)
      const challenge = Challenge.fromResponse(challengeResponse, {
        methods: [tempo_client.charge()],
      })
      expect(challenge.request.methodDetails?.feePayer).toBe(true)
      expect(JSON.stringify(challenge)).not.toContain(feePayerServer.url)
      expect(JSON.stringify(challenge)).not.toContain('Bearer test')

      let credential = await mppx.createCredential(challengeResponse)
      if (incomingFeeToken) credential = credentialWithFeeToken(credential, incomingFeeToken)
      const rejectedIncoming =
        incomingFeeToken &&
        allowedFeeTokens &&
        !allowedFeeTokens.some((token) => token === incomingFeeToken)
      if (rejectedIncoming) {
        await expect(serverWithFeePayer.validateCredential(credential)).rejects.toThrow(
          'feeToken is not allowed',
        )
        await expect(serverWithFeePayer.broadcastCredential(credential)).rejects.toThrow(
          'feeToken is not allowed',
        )
        expect(sequence).toEqual([])
        expect(feePayerRequests).toEqual([])
        httpServer.close()
        feePayerServer.close()
        return
      }
      await serverWithFeePayer.validateCredential(credential)
      const response = await fetch(httpServer.url, { headers: { Authorization: credential } })
      if (!accepted) {
        expect(response.status).toBe(500)
        expect(feePayerRequests.map(({ method }) => method)).toEqual(['eth_fillTransaction'])
        expect(sequence).toEqual(['simulate', 'complete'])
        httpServer.close()
        feePayerServer.close()
        return
      }
      expect(response.status).toBe(200)
      expect(feePayerRequests.map(({ method }) => method)).toEqual(['eth_fillTransaction'])
      expect(feePayerAuthorizations).toEqual(['Bearer test'])
      expect(feePayerHeaders).toEqual({ Authorization: 'Bearer test' })
      expect(sequence).toEqual(['simulate', 'complete', 'simulate', 'broadcast'])

      const receipt = Receipt.fromResponse(response)
      expect(receipt.status).toBe('success')

      const txReceipt = await getTransactionReceipt(client, {
        hash: receipt.reference as Hex.Hex,
      })
      expect((txReceipt as any).feePayer).toBe(accounts[0].address.toLowerCase())
      expect((txReceipt as any).feeToken.toLowerCase()).toBe(feeToken.toLowerCase())

      sequence.length = 0
      simulations = 0
      rejectFinalSimulation = true
      const rejected = await mppx.fetch(httpServer.url)

      expect(rejected.status).not.toBe(200)
      expect(feePayerRequests).toHaveLength(2)
      expect(sequence.slice(0, 2)).toEqual(['simulate', 'complete'])
      expect(sequence).not.toContain('relay-broadcast')

      httpServer.close()
      feePayerServer.close()
    })

    test('error: rejects a fee token configured for a remote fee payer', () => {
      expect(() =>
        tempo_server.charge({
          store: Store.memory(),
          feePayer: 'https://fee-payer.example',
          feeToken: defaults.tokens.pathUsd,
        }),
      ).toThrow('`feeToken` can only be configured for a local fee payer.')
    })

    test('behavior: access keys', async () => {
      const rootAccount = accounts[1]
      const accessKey = Account.fromSecp256k1(Secp256k1.randomPrivateKey(), {
        access: rootAccount,
      })

      await Actions.accessKey.authorizeSync(client, {
        account: rootAccount,
        accessKey,
        feeToken: asset,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accessKey,
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      const receipt = Receipt.fromResponse(response)
      expect({
        ...receipt,
        reference: '[reference]',
        timestamp: '[timestamp]',
      }).toMatchInlineSnapshot(`
          {
            "fundingCurrency": "0x20c0000000000000000000000000000000000001",
            "method": "tempo",
            "reference": "[reference]",
            "status": "success",
            "timestamp": "[timestamp]",
          }
        `)

      httpServer.close()
    })

    test('behavior: access keys (fee payer)', async () => {
      const rootAccount = accounts[1]
      const accessKey = Account.fromSecp256k1(Secp256k1.randomPrivateKey(), {
        access: rootAccount,
      })

      await Actions.accessKey.authorizeSync(client, {
        account: rootAccount,
        accessKey,
        feeToken: asset,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accessKey,
            getClient() {
              return client
            },
          }),
        ],
      })

      const server = Mppx_server.create({
        methods: [
          tempoOffers({
            store: Store.memory(),
            chainId: client.chain.id,
            getClient() {
              return client
            },
            currencies: [asset],
            account: accounts[0],
            feePayer: true,
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      const receipt = Receipt.fromResponse(response)
      expect({
        ...receipt,
        reference: '[reference]',
        timestamp: '[timestamp]',
      }).toMatchInlineSnapshot(`
          {
            "fundingCurrency": "0x20c0000000000000000000000000000000000001",
            "method": "tempo",
            "reference": "[reference]",
            "status": "success",
            "timestamp": "[timestamp]",
          }
        `)

      httpServer.close()
    })

    test('error: rejects fee-payer transaction with unauthorized calls', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const request = challenge.request

      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      // Build a transaction with the valid transfer + a rogue extra call
      const transferCall = tokenTransferCall({
        amount: BigInt(request.amount),
        memo,
        to: request.recipient as Hex.Hex,
        token: request.currency as Hex.Hex,
      })

      const rogueCall = {
        to: request.currency as `0x${string}`,
        data: encodeFunctionData({
          abi: Abis.tip20,
          functionName: 'transfer',
          args: [accounts[2]!.address, 1n],
        }),
      }

      const prepared = await prepareTransactionRequest(client, {
        account: accounts[1]!,
        calls: [transferCall, rogueCall],
        nonceKey: 'expiring',
      } as never)
      prepared.gas = prepared.gas! + 5_000n
      const signature = await signTransaction(client, prepared as never)

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'transaction' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        // Server rejects the transaction — returns 402 (error caught by handler)
        expect(response.status).toBe(402)
      }

      httpServer.close()
    })

    test('error: rejects unsigned transaction (fee payer becomes sender)', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const request = challenge.request

      // Craft an unsigned 0x76 transaction — no user signature.
      // This is the exact attack vector from the fee payer POC: without a
      // signature check the fee payer signs as both sender AND fee payer,
      // letting the attacker control the tx content.
      const unsignedTx = (await Transaction.serialize({
        calls: [
          {
            to: request.currency as `0x${string}`,
            data: encodeFunctionData({
              abi: Abis.tip20,
              functionName: 'transfer',
              args: [request.recipient as `0x${string}`, BigInt(request.amount)],
            }),
          },
        ],
        chainId: chain.id,
        gas: 100_000n,
        maxFeePerGas: 1_000_000_000n,
        maxPriorityFeePerGas: 1_000_000_000n,
        nonce: 0,
      } as never)) as string

      const credential = Credential.from({
        challenge,
        payload: { signature: unsignedTx, type: 'transaction' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain(
          'Transaction must be signed by the sender before fee payer co-signing.',
        )
      }

      httpServer.close()
    })

    test('error: rejects non-Tempo transaction type', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })

      // Submit a non-0x76 serialized transaction (e.g. EIP-1559 0x02 prefix)
      const fakeTx =
        '0x02f8650182a5bf843b9aca00843b9aca008252089400000000000000000000000000000000000000008080c001a00000000000000000000000000000000000000000000000000000000000000000a00000000000000000000000000000000000000000000000000000000000000000'

      const credential = Credential.from({
        challenge,
        payload: { signature: fakeTx, type: 'transaction' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain('Only Tempo (0x76/0x78) transactions are supported.')
      }

      httpServer.close()
    })
  })

  describe('intent: charge; type: transaction; defense-in-depth', () => {
    test('behavior: rejects pull transaction when receipt has no Transfer log', async () => {
      // Even when calldata looks correct, the server should verify that a Transfer
      // event actually appears in the on-chain receipt.
      // This guards against edge cases where calldata validation passes but the
      // transfer doesn't actually execute (e.g. contract upgrade, unexpected
      // silent no-op, or a bug in calldata matching).
      let interceptReceipt = false
      const interceptingClient = createClient({
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            const result = await client.transport.request(args)
            if (interceptReceipt && args?.method === 'eth_sendRawTransactionSync') {
              return { ...(result as any), logs: [] }
            }
            return result
          },
        }),
      })

      const serverProxy = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return interceptingClient
            },
            currency: asset,
            account: accounts[0],
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            mode: 'pull',
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverProxy.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const credential = await mppx.createCredential(response)

      // Enable interception so the receipt comes back with empty logs
      interceptReceipt = true

      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: credential },
      })

      // Should reject: receipt has no Transfer log proving the payment occurred
      expect(authResponse.status).toBe(402)
      const body = (await authResponse.json()) as { detail: string }
      expect(body.detail).toContain('no matching transfer found')

      httpServer.close()
    })

    test('behavior: accepts split transaction when transfers are out of order', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
            splits: [
              { amount: '0.2', recipient: accounts[2].address },
              { amount: '0.1', recipient: accounts[3].address },
            ],
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const splits = challenge.request.methodDetails?.splits ?? []
      const primaryAmount =
        BigInt(challenge.request.amount) - BigInt(splits[0]!.amount) - BigInt(splits[1]!.amount)
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const prepared = await prepareTransactionRequest(client, {
        account: accounts[1]!,
        calls: [
          tokenTransferCall({
            amount: BigInt(splits[0]!.amount),
            to: splits[0]!.recipient as Hex.Hex,
            token: challenge.request.currency as Hex.Hex,
          }),
          tokenTransferCall({
            amount: primaryAmount,
            memo: memo as Hex.Hex,
            to: challenge.request.recipient as Hex.Hex,
            token: challenge.request.currency as Hex.Hex,
          }),
          tokenTransferCall({
            amount: BigInt(splits[1]!.amount),
            to: splits[1]!.recipient as Hex.Hex,
            token: challenge.request.currency as Hex.Hex,
          }),
        ],
        nonceKey: 'expiring',
      } as never)
      prepared.gas = prepared.gas! + 5_000n
      const signature = await signTransaction(client, prepared as never)

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'transaction' as const },
      })

      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(authResponse.status).toBe(200)

      httpServer.close()
    })
  })

  describe('intent: charge; type: transaction; waitForConfirmation: false', () => {
    test('returns receipt without waiting for confirmation', async () => {
      const serverNoWait = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            waitForConfirmation: false,
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverNoWait.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const credential = await mppx.createCredential(response)

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: credential },
        })
        expect(response.status).toBe(200)

        const receipt = Receipt.fromResponse(response)
        expect(receipt.status).toBe('success')
        expect(receipt.fundingCurrency).toBe(asset)
        expect(receipt.method).toBe('tempo')
        expect(receipt.reference).toBeDefined()
      }

      httpServer.close()
    })

    test('retains sponsored exposure until receipt reconciliation', async () => {
      const sponsoredStore = Store.memory()
      const serverNoWait = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: sponsoredStore,
            waitForConfirmation: false,
          }),
        ],
        realm,
        secretKey,
      })
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient() {
              return client
            },
          }),
        ],
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          serverNoWait.charge({
            feePayer: accounts[0],
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const challengeResponse = await fetch(httpServer.url)
      const credential = await mppx.createCredential(challengeResponse)
      const response = await fetch(httpServer.url, {
        headers: { Authorization: credential },
      })

      expect(response.status).toBe(200)
      const receipt = Receipt.fromResponse(response)
      const sponsorBudgetKey =
        `mppx:charge:sponsor-budget:${chain.id}:${accounts[0].address.toLowerCase()}` as const
      expect(await sponsoredStore.get(sponsorBudgetKey)).toMatchObject({
        reservations: {
          [receipt.reference]: {
            owner: expect.any(String),
            phase: 'pending',
            transactionHash: receipt.reference,
          },
        },
        version: 1,
      })

      httpServer.close()
    })
  })

  describe('intent: charge; type: proof (zero-dollar auth)', () => {
    test('default: end-to-end zero-dollar auth via SDK', async () => {
      const proofServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            account: accounts[0],
            currency: asset,
            getClient: () => client,
          }),
        ],
        realm: 'localhost',
        secretKey,
      })
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            getClient: () => client,
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          proofServer.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      const receipt = Receipt.fromResponse(response)
      expect(receipt.status).toBe('success')
      expect(receipt.method).toBe('tempo')
      expect(receipt.fundingCurrency).toBeUndefined()
      expect(receipt.reference).toBeDefined()

      httpServer.close()
    })

    test('behavior: proof credential contains valid source DID', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      expect(response1.status).toBe(402)

      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(200)

      httpServer.close()
    })

    test('behavior: rejects replayed proof credential without store', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      expect(response1.status).toBe(402)

      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(200)

      const replayResponse = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(replayResponse.status).toBe(402)
      const replayBody = (await replayResponse.json()) as { detail: string }
      expect(replayBody.detail).toContain('Proof credential has already been used.')

      httpServer.close()
    })

    for (const testCase of [
      {
        name: 'accepts proof signed by an authorized access key for the root source',
        expectedStatus: 200,
        async prepare({ accessKey, rootAccount }: ProofAccessKeyContext) {
          await Actions.accessKey.authorizeSync(client, {
            account: rootAccount,
            accessKey,
            feeToken: asset,
          })
        },
      },
      {
        name: 'rejects proof signed by an unauthorized access key for the root source',
        expectedDetail: 'Proof signature does not match source.',
        expectedStatus: 402,
      },
      {
        name: 'rejects proof signed by a revoked access key for the root source',
        expectedDetail: 'Proof signature does not match source.',
        expectedStatus: 402,
        async prepare({ accessKey, rootAccount }: ProofAccessKeyContext) {
          await Actions.accessKey.authorizeSync(client, {
            account: rootAccount,
            accessKey,
            feeToken: asset,
          })
          await fundAccount({ address: rootAccount.address, token: asset })
          await Actions.accessKey.revokeSync(client, {
            account: rootAccount,
            accessKey,
            feeToken: asset,
          })
        },
      },
      {
        name: 'rejects proof signed by an expired access key for the root source',
        expectedDetail: 'Proof signature does not match source.',
        expectedStatus: 402,
        async prepare({ accessKey, rootAccount }: ProofAccessKeyContext) {
          await Actions.accessKey.authorizeSync(client, {
            account: rootAccount,
            accessKey,
            expiry: Math.floor(Date.now() / 1000) + 10,
            feeToken: asset,
          })

          const metadata = await Actions.accessKey.getMetadata(client, {
            account: rootAccount.address,
            accessKey,
          })
          const originalNow = Date.now
          Date.now = () => (Number(metadata.expiry) + 5) * 1000

          return () => {
            Date.now = originalNow
          }
        },
      },
    ] as const) {
      test(`behavior: ${testCase.name}`, async () => {
        const rootAccount = accounts[1]
        const accessKey = Account.fromSecp256k1(Secp256k1.randomPrivateKey(), {
          access: rootAccount,
        })

        let cleanup: (() => void) | undefined
        let httpServer: Awaited<ReturnType<typeof Http.createServer>> | undefined

        try {
          const maybeCleanup = await testCase.prepare?.({ accessKey, rootAccount })
          cleanup = typeof maybeCleanup === 'function' ? maybeCleanup : undefined

          httpServer = await Http.createServer(async (req, res) => {
            const result = await Mppx_server.toNodeListener(
              server.charge({ amount: '0', decimals: 6 }),
            )(req, res)
            if (result.status === 402) return
            res.end('OK')
          })

          const response1 = await fetch(httpServer.url)
          expect(response1.status).toBe(402)

          const challenge = Challenge.fromResponse(response1, {
            methods: [tempo_client.charge()],
          })

          const signature = await signTypedData(client, {
            account: accessKey,
            domain: Proof.domain(chain.id),
            types: Proof.types,
            primaryType: 'Proof',
            message: Proof.message({
              account: accounts[1].address,
              challengeId: challenge.id,
              realm: challenge.realm,
            }),
          })

          const credential = Credential.from({
            challenge,
            payload: { signature, type: 'proof' as const },
            source: `did:pkh:eip155:${chain.id}:${rootAccount.address}`,
          })

          const response2 = await fetch(httpServer.url, {
            headers: { Authorization: Credential.serialize(credential) },
          })
          expect(response2.status).toBe(testCase.expectedStatus)

          if (testCase.expectedDetail) {
            const body = (await response2.json()) as { detail: string }
            expect(body.detail).toContain(testCase.expectedDetail)
          }
        } finally {
          cleanup?.()
          httpServer?.close()
        }
      })
    }

    describe('unregistered access key with a pre-authorized signature (TIP-1165)', () => {
      async function createPendingAccessKey(parameters: {
        chainId?: number | undefined
        expiry?: number | undefined
        rootAccount: (typeof accounts)[number]
        signer?: (typeof accounts)[number] | undefined
      }) {
        const { chainId = chain.id, expiry, rootAccount, signer = rootAccount } = parameters
        const privateKey = Secp256k1.randomPrivateKey()
        const authorization = KeyAuthorization.from({
          address: Account.fromSecp256k1(privateKey).address,
          chainId: BigInt(chainId),
          ...(expiry !== undefined ? { expiry } : {}),
          type: 'secp256k1',
        })
        const keyAuthorization: KeyAuthorization.Signed = KeyAuthorization.from(authorization, {
          signature: Signature.fromHex(
            await signer.sign!({ hash: KeyAuthorization.getSignPayload(authorization) }),
          ),
        })
        return Account.fromSecp256k1(privateKey, { access: rootAccount, keyAuthorization })
      }

      async function prove(accessKey: Account.AccessKeyAccount) {
        const httpServer = await Http.createServer(async (req, res) => {
          const result = await Mppx_server.toNodeListener(
            server.charge({ amount: '0', decimals: 6 }),
          )(req, res)
          if (result.status === 402) return
          res.end('OK')
        })

        try {
          const challenge = Challenge.fromResponse(await fetch(httpServer.url), {
            methods: [tempo_client.charge()],
          })
          const signature = await signTypedData(client, {
            account: accessKey,
            ...Proof.typedData({
              account: accessKey.address,
              chainId: chain.id,
              challengeId: challenge.id,
              realm: challenge.realm,
            }),
          })
          const response = await fetch(httpServer.url, {
            headers: {
              Authorization: Credential.serialize(
                Credential.from({
                  challenge,
                  payload: { signature, type: 'proof' as const },
                  source: Proof.proofSource({ address: accessKey.address, chainId: chain.id }),
                }),
              ),
            },
          })
          return {
            detail:
              response.status === 200
                ? undefined
                : ((await response.json()) as { detail: string }).detail,
            signature,
            status: response.status,
          }
        } finally {
          httpServer.close()
        }
      }

      test('behavior: accepts proof from an unregistered access key via SDK', async () => {
        const rootAccount = accounts[1]
        const accessKey = await createPendingAccessKey({ rootAccount })
        const mppx = Mppx_client.create({
          polyfill: false,
          methods: [tempo_client({ account: accessKey, getClient: () => client })],
        })
        const proofServer = Mppx_server.create({
          methods: [
            tempo_server.charge({
              store: Store.memory(),
              account: accounts[0],
              currency: asset,
              getClient: () => client,
            }),
          ],
          realm: 'localhost',
          secretKey,
        })
        const httpServer = await Http.createServer(async (req, res) => {
          const result = await Mppx_server.toNodeListener(
            proofServer.charge({ amount: '0', decimals: 6 }),
          )(req, res)
          if (result.status === 402) return
          res.end('OK')
        })

        try {
          const response = await mppx.fetch(httpServer.url)
          expect(response.status).toBe(200)
          expect(Receipt.fromResponse(response).status).toBe('success')

          // The chain has not registered the access key.
          const metadata = await Actions.accessKey.getMetadata(client, {
            account: rootAccount.address,
            accessKey,
          })
          expect(metadata.address).toBe(zeroAddress)
        } finally {
          httpServer.close()
        }
      })

      test('behavior: proof carries the key authorization', async () => {
        const accessKey = await createPendingAccessKey({ rootAccount: accounts[1] })
        const { signature, status } = await prove(accessKey)
        expect(status).toBe(200)
        expect(SignaturePreAuthorized.validate(signature)).toBe(true)
        expect(SignaturePreAuthorized.unwrap(signature).keyAuthorization.address).toBe(
          accessKey.accessKeyAddress,
        )
      })

      test.each([
        {
          name: 'key authorization signed by another root key',
          parameters: { signer: accounts[2] },
        },
        {
          name: 'key authorization for another chain',
          parameters: { chainId: chain.id + 1 },
        },
        {
          name: 'expired key authorization',
          parameters: { expiry: Math.floor(Date.now() / 1000) - 60 },
        },
      ])('behavior: rejects proof with $name', async ({ parameters }) => {
        const accessKey = await createPendingAccessKey({ ...parameters, rootAccount: accounts[1] })
        const { detail, signature, status } = await prove(accessKey)
        expect(SignaturePreAuthorized.validate(signature)).toBe(true)
        expect(status).toBe(402)
        expect(detail).toContain('Proof signature does not match source.')
      })

      test('behavior: rejects proof from an access key revoked on chain', async () => {
        const rootAccount = accounts[1]
        const accessKey = await createPendingAccessKey({ rootAccount })
        await Actions.accessKey.authorizeSync(client, {
          account: rootAccount,
          accessKey,
          feeToken: asset,
        })
        await fundAccount({ address: rootAccount.address, token: asset })
        await Actions.accessKey.revokeSync(client, {
          account: rootAccount,
          accessKey,
          feeToken: asset,
        })

        const { detail, signature, status } = await prove(accessKey)
        expect(SignaturePreAuthorized.validate(signature)).toBe(true)
        expect(status).toBe(402)
        expect(detail).toContain('Proof signature does not match source.')
      })
    })

    test.each([
      {
        name: 'p256',
        async create({ rootAccount }: { rootAccount: (typeof accounts)[number] }) {
          const privateKey = P256.randomPrivateKey()
          const publicKey = P256.getPublicKey({ privateKey })

          return {
            accessKey: Account.fromP256(privateKey, {
              access: rootAccount,
            }),
            signature: SignatureEnvelope.serialize(
              {
                prehash: false,
                publicKey,
                signature: { r: 0n, s: 0n },
                type: 'p256',
              },
              { magic: true },
            ),
          }
        },
      },
      {
        name: 'webAuthn',
        async create({ rootAccount }: { rootAccount: (typeof accounts)[number] }) {
          const privateKey = P256.randomPrivateKey()
          const publicKey = P256.getPublicKey({ privateKey })
          const { metadata } = WebAuthnP256.getSignPayload({
            challenge: '0x00',
            origin: `https://${realm}`,
            rpId: realm,
          })

          return {
            accessKey: Account.fromHeadlessWebAuthn(privateKey, {
              access: rootAccount,
              origin: `https://${realm}`,
              rpId: realm,
            }),
            signature: SignatureEnvelope.serialize(
              {
                metadata,
                publicKey,
                signature: { r: 0n, s: 0n },
                type: 'webAuthn',
              },
              { magic: true },
            ),
          }
        },
      },
    ] as const)(
      'behavior: rejects forged $name proof signed as an authorized access key',
      async (testCase) => {
        const rootAccount = accounts[1]
        const { accessKey, signature } = await testCase.create({ rootAccount })

        await Actions.accessKey.authorizeSync(client, {
          account: rootAccount,
          accessKey,
          feeToken: asset,
        })

        const httpServer = await Http.createServer(async (req, res) => {
          const result = await Mppx_server.toNodeListener(
            server.charge({ amount: '0', decimals: 6 }),
          )(req, res)
          if (result.status === 402) return
          res.end('OK')
        })

        try {
          const response1 = await fetch(httpServer.url)
          expect(response1.status).toBe(402)

          const challenge = Challenge.fromResponse(response1, {
            methods: [tempo_client.charge()],
          })

          const credential = Credential.from({
            challenge,
            payload: { signature, type: 'proof' as const },
            source: `did:pkh:eip155:${chain.id}:${rootAccount.address}`,
          })

          const response2 = await fetch(httpServer.url, {
            headers: { Authorization: Credential.serialize(credential) },
          })
          expect(response2.status).toBe(402)

          const body = (await response2.json()) as { detail: string }
          expect(body.detail).toContain('Proof signature does not match source.')
        } finally {
          httpServer.close()
        }
      },
    )

    test('behavior: rejects access-key proof replayed across a co-authorized account', async () => {
      // The same access key is authorized by two roots (`payer` and `other`),
      // so a proof bound to `payer` must not be claimable as `other` even
      // though `other` independently authorized the key.
      const payer = accounts[1]
      const other = accounts[2]
      const accessKey = Account.fromSecp256k1(Secp256k1.randomPrivateKey(), {
        access: payer,
      })

      await fundAccount({ address: other.address, token: asset })
      await Actions.accessKey.authorizeSync(client, {
        account: payer,
        accessKey,
        feeToken: asset,
      })
      await Actions.accessKey.authorizeSync(client, {
        account: other,
        accessKey,
        feeToken: asset,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      try {
        const response1 = await fetch(httpServer.url)
        expect(response1.status).toBe(402)

        const challenge = Challenge.fromResponse(response1, {
          methods: [tempo_client.charge()],
        })

        // Access key signs a proof bound to `payer` (the `account` field).
        const signature = await signTypedData(client, {
          account: accessKey,
          domain: Proof.domain(chain.id),
          types: Proof.types,
          primaryType: 'Proof',
          message: Proof.message({
            account: payer.address,
            challengeId: challenge.id,
            realm: challenge.realm,
          }),
        })

        // The bound payer accepts the proof.
        const accepted = await fetch(httpServer.url, {
          headers: {
            Authorization: Credential.serialize(
              Credential.from({
                challenge,
                payload: { signature, type: 'proof' as const },
                source: `did:pkh:eip155:${chain.id}:${payer.address}`,
              }),
            ),
          },
        })
        expect(accepted.status).toBe(200)

        // Replaying the same proof as `other` is rejected by the wallet binding.
        const replay = await fetch(httpServer.url, {
          headers: {
            Authorization: Credential.serialize(
              Credential.from({
                challenge,
                payload: { signature, type: 'proof' as const },
                source: `did:pkh:eip155:${chain.id}:${other.address}`,
              }),
            ),
          },
        })
        expect(replay.status).toBe(402)
        const body = (await replay.json()) as { detail: string }
        expect(body.detail).toContain('Proof signature does not match source.')
      } finally {
        httpServer.close()
      }
    })

    test('behavior: rejects replayed proof credential when store is configured', async () => {
      const replayStore = Store.memory()
      const server_ = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: replayStore,
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server_.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      expect(response1.status).toBe(402)

      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(200)

      const replayResponse = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(replayResponse.status).toBe(402)
      expect(replayResponse.headers.has('WWW-Authenticate')).toBe(true)
      const replayBody = (await replayResponse.json()) as { detail: string }
      expect(replayBody.detail).toContain('Proof credential has already been used.')

      httpServer.close()
    })

    test('behavior: rejects concurrent replay of the same proof credential', async () => {
      const replayStore = Store.memory()
      const server_ = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: replayStore,
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server_.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })

      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.serialize(
        Credential.from({
          challenge,
          payload: { signature, type: 'proof' as const },
          source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
        }),
      )

      const [resA, resB] = await Promise.all([
        fetch(httpServer.url, { headers: { Authorization: credential } }),
        fetch(httpServer.url, { headers: { Authorization: credential } }),
      ])

      expect([resA.status, resB.status].sort()).toEqual([200, 402])
      expect([resA, resB].find((res) => res.status === 402)!.headers.has('WWW-Authenticate')).toBe(
        true,
      )

      httpServer.close()
    })

    test('behavior: shared store rejects proof replay across server instances', async () => {
      const replayStore = Store.memory()
      const serverA = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: replayStore,
          }),
        ],
        realm,
        secretKey,
      })
      const serverB = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: replayStore,
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const route = new URL(req.url!, 'https://example.com').pathname
        const handler = route === '/a' ? serverA : serverB
        const result = await Mppx_server.toNodeListener(
          handler.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(`${httpServer.url}/a`)
      expect(response1.status).toBe(402)

      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(`${httpServer.url}/a`, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(200)

      const replayResponse = await fetch(`${httpServer.url}/b`, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(replayResponse.status).toBe(402)
      expect(replayResponse.headers.has('WWW-Authenticate')).toBe(true)
      const replayBody = (await replayResponse.json()) as { detail: string }
      expect(replayBody.detail).toContain('Proof credential has already been used.')

      httpServer.close()
    })

    test('behavior: store keys proof replay protection by challenge ID', async () => {
      const replayStore = Store.memory()
      const storeKeyPrefix = 'tenant:'
      const server_ = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: replayStore,
            storeKeyPrefix,
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server_.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      expect(response1.status).toBe(402)

      const challenge1 = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const signature1 = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge1.id,
          realm: challenge1.realm,
        }),
      })

      const credential1 = Credential.from({
        challenge: challenge1,
        payload: { signature: signature1, type: 'proof' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential1) },
      })
      expect(response2.status).toBe(200)
      expect(
        await replayStore.get(`${storeKeyPrefix}mppx:charge:proof:${challenge1.id}`),
      ).not.toBeNull()
      expect(await replayStore.get(`mppx:charge:proof:${challenge1.id}`)).toBeNull()

      const response3 = await fetch(httpServer.url)
      expect(response3.status).toBe(402)

      const challenge2 = Challenge.fromResponse(response3, {
        methods: [tempo_client.charge()],
      })
      expect(challenge2.id).not.toBe(challenge1.id)

      const signature2 = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge2.id,
          realm: challenge2.realm,
        }),
      })

      const credential2 = Credential.from({
        challenge: challenge2,
        payload: { signature: signature2, type: 'proof' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response4 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential2) },
      })
      expect(response4.status).toBe(200)

      httpServer.close()
    })

    test('behavior: rejects proof with wrong signer', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      // Sign with accounts[2] but claim source is accounts[1]
      const signature = await signTypedData(client, {
        account: accounts[2],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(402)

      httpServer.close()
    })

    test('behavior: rejects proof without source', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        // no source
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(402)

      httpServer.close()
    })

    test('behavior: rejects transaction payload for zero-amount', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const credential = Credential.from({
        challenge,
        payload: { signature: '0xdead', type: 'transaction' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(402)
      const body = (await response2.json()) as { detail: string }
      expect(body.detail).toContain('Zero-amount challenges require a proof credential.')

      httpServer.close()
    })

    test('behavior: rejects hash payload for zero-amount', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const credential = Credential.from({
        challenge,
        payload: {
          hash: '0x0000000000000000000000000000000000000000000000000000000000000001',
          type: 'hash' as const,
        },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(402)
      const body = (await response2.json()) as { detail: string }
      expect(body.detail).toContain('Zero-amount challenges require a proof credential.')

      httpServer.close()
    })

    test('behavior: rejects proof payload for non-zero amount', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(402)
      const body = (await response2.json()) as { detail: string }
      expect(body.detail).toContain('Proof credentials are only valid for zero-amount challenges.')

      httpServer.close()
    })

    test('behavior: receipt reference is the challenge ID', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(200)
      const receipt = Receipt.fromResponse(response2)
      expect(receipt.reference).toBe(challenge.id)

      httpServer.close()
    })

    test('behavior: rejects proof signed with wrong chainId domain', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      // Sign with a different chainId in the EIP-712 domain
      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(99999),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(402)

      httpServer.close()
    })

    test('behavior: rejects proof signed with wrong realm', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: 'evil.example.com',
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(402)

      httpServer.close()
    })

    test('behavior: rejects proof with mismatched source DID chainId', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        source: `did:pkh:eip155:1:${accounts[1].address}`,
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(402)

      httpServer.close()
    })

    test('behavior: rejects proof with malformed source DID', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '0', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response1 = await fetch(httpServer.url)
      const challenge = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const signature = await signTypedData(client, {
        account: accounts[1],
        domain: Proof.domain(chain.id),
        types: Proof.types,
        primaryType: 'Proof',
        message: Proof.message({
          account: accounts[1].address,
          challengeId: challenge.id,
          realm: challenge.realm,
        }),
      })

      const credential = Credential.from({
        challenge,
        payload: { signature, type: 'proof' as const },
        source: 'not-a-valid-did',
      })

      const response2 = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(response2.status).toBe(402)

      httpServer.close()
    })
  })

  describe('intent: unknown', () => {
    test('behavior: returns 402 for invalid payload schema', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            expires: new Date(Date.now() + 60_000).toISOString(),
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response)

      const credential = Credential.from({
        challenge,
        payload: { type: 'unknown' as never },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
      }

      httpServer.close()
    })
  })

  describe('recipient/feePayer resolution', () => {
    test('recipient: string resolves to string', () => {
      const method = tempo_server.charge({
        store: Store.memory(),
        getClient: () => client,
        account: accounts[0].address,
      })
      expect(method.defaults?.recipient).toBe(accounts[0].address)
    })

    test('recipient: Account resolves to account.address', () => {
      const method = tempo_server.charge({
        store: Store.memory(),
        getClient: () => client,
        account: accounts[0],
      })
      expect(method.defaults?.recipient).toBe(accounts[0].address)
    })

    test('recipient: Account with feePayer: true resolves feePayer', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client.charge({
            account: accounts[1],
            getClient: () => client,
          }),
        ],
      })

      const server_ = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            account: accounts[0],
            getClient: () => client,
            currency: asset,
            feePayer: true,
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(server_.charge({ amount: '1' }))(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      httpServer.close()
    })

    test('recipient: string with feePayer: Account resolves separately', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client.charge({
            account: accounts[1],
            getClient: () => client,
          }),
        ],
      })

      const server_ = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient: () => client,
            currency: asset,
            account: accounts[0].address,
            feePayer: accounts[0],
          }),
        ],
        realm,
        secretKey,
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(server_.charge({ amount: '1' }))(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      httpServer.close()
    })

    test('no feePayer resolves to undefined', () => {
      const method = tempo_server.charge({
        store: Store.memory(),
        getClient: () => client,
        account: accounts[0].address,
      })
      expect(method.defaults?.recipient).toBe(accounts[0].address)
    })

    test('request keeps explicit feePayer false disabled during verification', async () => {
      const method = tempo_server.charge({
        store: Store.memory(),
        getClient: () => client,
        account: accounts[0],
        currency: asset,
        feePayer: accounts[0],
      })

      const normalized = await method.request!({
        credential: { challenge: {}, payload: {} } as never,
        request: {
          amount: '1',
          currency: asset,
          decimals: 6,
          feePayer: false,
        },
      } as never)

      expect(normalized.feePayer).toBe(false)
    })
  })

  describe('default currency resolution', () => {
    test('mainnet (default) resolves to USDC', () => {
      const method = tempo_server.charge({
        store: Store.memory(),
        getClient: () => client,
        account: accounts[0].address,
      })
      expect((method.defaults as Record<string, unknown>)?.currency).toBe(
        '0x20C000000000000000000000b9537d11c60E8b50',
      )
    })

    test('testnet: true defaults to pathUSD', () => {
      const method = tempo_server.charge({
        store: Store.memory(),
        getClient: () => client,
        account: accounts[0].address,
        testnet: true,
      })
      expect((method.defaults as Record<string, unknown>)?.currency).toBe(
        '0x20c0000000000000000000000000000000000000',
      )
    })

    test('unknown chain defaults to pathUSD', () => {
      const method = tempo_server.charge({
        store: Store.memory(),
        getClient: () => client,
        account: accounts[0].address,
        chainId: 69420,
      })
      expect((method.defaults as Record<string, unknown>)?.currency).toBe(
        '0x20c0000000000000000000000000000000000000',
      )
    })

    test('explicit currency overrides default', () => {
      const method = tempo_server.charge({
        store: Store.memory(),
        getClient: () => client,
        account: accounts[0].address,
        testnet: false,
        currency: '0xcustom',
      })
      expect(method.defaults?.currency).toBe('0xcustom')
    })

    test('decimals defaults to 6', () => {
      const method = tempo_server.charge({
        store: Store.memory(),
        getClient: () => client,
        account: accounts[0].address,
      })
      expect((method.defaults as Record<string, unknown>)?.decimals).toBe(6)
    })

    test('challenge contains USDC currency (mainnet default)', async () => {
      const handler = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient: () => client,
            account: accounts[0].address,
          }),
        ],
        realm,
        secretKey,
      })

      const result = await (handler.charge as Function)({ amount: '1' })(
        new Request('https://example.com'),
      )
      expect(result.status).toBe(402)
      if (result.status !== 402) throw new Error()

      const challenge = Challenge.fromResponse(result.challenge, {
        methods: [tempo_client.charge()],
      })
      expect(challenge.request.currency).toBe('0x20C000000000000000000000b9537d11c60E8b50')
    })

    test('challenge contains pathUSD currency when testnet: true', async () => {
      const handler = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient: () => client,
            account: accounts[0].address,
            testnet: true,
          }),
        ],
        realm,
        secretKey,
      })

      const result = await (handler.charge as Function)({ amount: '1', chainId: chain.id })(
        new Request('https://example.com'),
      )
      expect(result.status).toBe(402)
      if (result.status !== 402) throw new Error()

      const challenge = Challenge.fromResponse(result.challenge, {
        methods: [tempo_client.charge()],
      })
      expect(challenge.request.currency).toBe('0x20c0000000000000000000000000000000000000')
    })

    test('challenge contains pathUSD currency (unknown chain)', async () => {
      const unknownChainClient = createClient({
        chain: { ...chain, id: 69420 },
        transport: http(),
      })
      const handler = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient: () => unknownChainClient,
            account: accounts[0].address,
            chainId: 69420,
          }),
        ],
        realm,
        secretKey,
      })

      const result = await (handler.charge as Function)({ amount: '1' })(
        new Request('https://example.com'),
      )
      expect(result.status).toBe(402)
      if (result.status !== 402) throw new Error()

      const challenge = Challenge.fromResponse(result.challenge, {
        methods: [tempo_client.charge()],
      })
      expect(challenge.request.currency).toBe('0x20c0000000000000000000000000000000000000')
      expect(challenge.request.methodDetails?.chainId).toBe(69420)
    })

    test('explicit currency in challenge overrides testnet default', async () => {
      const handler = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient: () => client,
            account: accounts[0].address,
            testnet: false,
            currency: asset,
          }),
        ],
        realm,
        secretKey,
      })

      const result = await handler.charge({ amount: '1' })(new Request('https://example.com'))
      expect(result.status).toBe(402)
      if (result.status !== 402) throw new Error()

      const challenge = Challenge.fromResponse(result.challenge, {
        methods: [tempo_client.charge()],
      })
      expect(challenge.request.currency).toBe(asset)
    })

    test('challenge contains supportedModes when configured', async () => {
      const handler = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient: () => client,
            account: accounts[0].address,
            currency: asset,
          }),
        ],
        realm,
        secretKey,
      })

      const result = await handler.charge({ amount: '1', supportedModes: ['pull'] })(
        new Request('https://example.com'),
      )
      expect(result.status).toBe(402)
      if (result.status !== 402) throw new Error()

      const challenge = Challenge.fromResponse(result.challenge, {
        methods: [tempo_client.charge()],
      })
      expect(challenge.request.methodDetails?.supportedModes).toEqual(['pull'])
    })

    test('challenge contains supportedModes from method defaults', async () => {
      const handler = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient: () => client,
            account: accounts[0].address,
            currency: asset,
            supportedModes: ['pull'],
          }),
        ],
        realm,
        secretKey,
      })

      const result = await handler.charge({ amount: '1' })(new Request('https://example.com'))
      expect(result.status).toBe(402)
      if (result.status !== 402) throw new Error()

      const challenge = Challenge.fromResponse(result.challenge, {
        methods: [tempo_client.charge()],
      })
      expect(challenge.request.methodDetails?.supportedModes).toEqual(['pull'])
    })

    test('stable binding contains supportedModes', () => {
      const method = tempo_server.charge({
        store: Store.memory(),
        getClient: () => client,
        account: accounts[0].address,
        currency: asset,
      })
      const request = method.schema.request.parse({
        amount: '1',
        currency: asset,
        decimals: 6,
        supportedModes: ['pull'],
      })

      expect(method.stableBinding?.(request)).toMatchObject({
        supportedModes: ['pull'],
      })
    })

    test('challenge contains splits from method defaults', async () => {
      const split = { amount: '0.2', recipient: accounts[2].address }
      const handler = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient: () => client,
            account: accounts[0].address,
            currency: asset,
            splits: [split],
          }),
        ],
        realm,
        secretKey,
      })

      const result = await handler.charge({ amount: '1' })(new Request('https://example.com'))
      expect(result.status).toBe(402)
      if (result.status !== 402) throw new Error()

      const challenge = Challenge.fromResponse(result.challenge, {
        methods: [tempo_client.charge()],
      })
      expect(challenge.request.methodDetails?.splits).toEqual([
        { amount: '200000', recipient: split.recipient },
      ])
    })
  })

  describe('attribution memo', () => {
    test.each([false, true])(
      'funding currency requires a complete payment route (extra transfer: %s)',
      async (extraTransfer) => {
        const result = await server.charge({ amount: '1', decimals: 6 })(
          new Request('https://example.com'),
        )
        if (result.status !== 402) throw new Error('Expected challenge')
        const challenge = Challenge.fromResponse(result.challenge, {
          methods: [tempo_client.charge()],
        })
        const receipt = await sendTransactionSync(client, {
          account: accounts[1],
          feeToken: Addresses.pathUsd,
          calls: [
            ...(extraTransfer
              ? [
                  tokenTransferCall({
                    amount: 1n,
                    to: Addresses.stablecoinDex,
                    token: Addresses.pathUsd,
                  }),
                ]
              : []),
            tokenTransferCall({
              amount: BigInt(challenge.request.amount),
              to: challenge.request.recipient as Hex.Hex,
              token: challenge.request.currency as Hex.Hex,
              memo: Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm }),
            }),
          ],
        })
        const credential = Credential.from({
          challenge,
          payload: { hash: receipt.transactionHash, type: 'hash' as const },
        })
        const paymentReceipt = await server.broadcastCredential(Credential.serialize(credential))
        expect(paymentReceipt.status).toBe('success')
        expect(paymentReceipt.fundingCurrency).toBe(
          extraTransfer ? undefined : challenge.request.currency,
        )
      },
    )

    test('a challenge with a body digest needs a pull transaction that carries its attribution memo', async () => {
      const handler = server.charge({ amount: '1', decimals: 6, digest: true })
      const body = '{"prompt":"hello"}'
      const result = await handler(new Request('https://example.com', { body, method: 'POST' }))
      if (result.status !== 402) throw new Error('expected payment challenge')
      const challenge = Challenge.fromResponse(result.challenge, {
        methods: [tempo_client.charge()],
      })
      expect(challenge.digest).toBeDefined()

      const pay = async (memo?: Hex.Hex) => {
        const prepared = await prepareTransactionRequest(client, {
          account: accounts[1],
          calls: [
            tokenTransferCall({
              amount: BigInt(challenge.request.amount),
              to: challenge.request.recipient as Hex.Hex,
              token: challenge.request.currency as Hex.Hex,
              ...(memo ? { memo } : {}),
            }),
          ],
          nonceKey: 'expiring',
        } as never)
        prepared.gas = prepared.gas! + 5_000n
        const signature = await signTransaction(client, prepared as never)
        const authorization = Credential.serialize(
          Credential.from({ challenge, payload: { type: 'transaction' as const, signature } }),
        )
        return handler(
          new Request('https://example.com', {
            body,
            headers: { Authorization: authorization },
            method: 'POST',
          }),
        )
      }

      expect((await pay()).status).toBe(402)
      expect(
        (await pay(Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })))
          .status,
      ).toBe(200)
    })

    test('client always generates attribution memo (hash credential)', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })

      const memo = Attribution.encode({
        challengeId: challenge.id,
        clientId: 'test-app',
        serverId: challenge.realm,
      })
      expect(Attribution.isMppMemo(memo)).toBe(true)
      expect(Attribution.verifyServer(memo, realm)).toBe(true)

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(200)

        const paymentReceipt = Receipt.fromResponse(response)
        expect(paymentReceipt.status).toBe('success')
      }

      httpServer.close()
    })

    test('server verifies hash transfers from credential source', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(200)
      }

      httpServer.close()
    })

    test('server verifies hash transfers from receipt sender when source is omitted', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(200)
      }

      httpServer.close()
    })

    test('server verifies hash transfers from source when receipt sender differs', async () => {
      let useRelayerReceiptFrom = false
      const smartAccountClient = createClient({
        chain: client.chain,
        transport: custom({
          async request(args: any) {
            const result = await client.transport.request(args)
            if (useRelayerReceiptFrom && args?.method === 'eth_getTransactionReceipt') {
              return { ...(result as any), from: accounts[2].address }
            }
            return result
          },
        }),
      })
      const smartAccountServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return smartAccountClient
            },
            currency: asset,
            account: accounts[0],
          }),
        ],
        realm,
        secretKey,
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          smartAccountServer.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      useRelayerReceiptFrom = true

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(200)
      }

      httpServer.close()
    })

    test('server rejects hash transfers from a different source', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[2].address}`,
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain('no matching transfer found')
      }

      httpServer.close()
    })

    test('server accepts hash transfers from a different source when validateSender allows it', async () => {
      let validateSenderCalled = false
      const validatingServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            validateSender({ expectedSender, sender, source }) {
              validateSenderCalled = true
              expect(sender.toLowerCase()).toBe(accounts[1].address.toLowerCase())
              expect(expectedSender.toLowerCase()).toBe(accounts[2].address.toLowerCase())
              expect(source).toEqual({
                address: accounts[2].address,
                chainId: chain.id,
              })
              return true
            },
          }),
        ],
        realm,
        secretKey,
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          validatingServer.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[2].address}`,
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(200)
        expect(validateSenderCalled).toBe(true)
      }

      httpServer.close()
    })

    test('server rejects hash transfers that reuse one transferWithMemo for duplicate expected transfers', async () => {
      const validatingServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            validateSender() {
              return true
            },
          }),
        ],
        realm,
        secretKey,
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          validatingServer.charge({
            amount: '2',
            currency: asset,
            recipient: accounts[0].address,
            splits: [{ amount: '1', recipient: accounts[0].address }],
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })
      const splits = challenge.request.methodDetails?.splits ?? []
      const primaryAmount = BigInt(challenge.request.amount) - BigInt(splits[0]!.amount)

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: primaryAmount,
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[2].address}`,
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain('no matching transfer found')
      }

      httpServer.close()
    })

    test('server skips validateSender when hash transfer source already matches', async () => {
      const validatingServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            store: Store.memory(),
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            validateSender() {
              throw new Error('validateSender should not run for matching senders')
            },
          }),
        ],
        realm,
        secretKey,
      })
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          validatingServer.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(200)
      }

      httpServer.close()
    })

    test('server rejects hash credentials with malformed source', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
        source: 'not-a-valid-did',
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain('Hash credential source is invalid')
      }

      httpServer.close()
    })

    test('server does not consume a hash when credential source is malformed', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      {
        const credential = Credential.from({
          challenge,
          payload: { hash: receipt.transactionHash, type: 'hash' as const },
          source: 'not-a-valid-did',
        })
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain('Hash credential source is invalid')
      }

      {
        const credential = Credential.from({
          challenge,
          payload: { hash: receipt.transactionHash, type: 'hash' as const },
          source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
        })
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(200)
      }

      httpServer.close()
    })

    test('server rejects hash credentials with source from a different chain', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
        source: `did:pkh:eip155:1:${accounts[1].address}`,
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        const body = (await response.json()) as { detail: string }
        expect(body.detail).toContain('Hash credential source is invalid')
      }

      httpServer.close()
    })

    test('server verifies split hash transfers from credential source', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
            splits: [
              { amount: '0.2', recipient: accounts[2].address },
              { amount: '0.1', recipient: accounts[3].address },
            ],
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const splits = challenge.request.methodDetails?.splits ?? []
      const primaryAmount =
        BigInt(challenge.request.amount) - BigInt(splits[0]!.amount) - BigInt(splits[1]!.amount)
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const prepared = await prepareTransactionRequest(client, {
        account: accounts[1]!,
        calls: [
          tokenTransferCall({
            amount: BigInt(splits[0]!.amount),
            to: splits[0]!.recipient as Hex.Hex,
            token: challenge.request.currency as Hex.Hex,
          }),
          tokenTransferCall({
            amount: primaryAmount,
            memo: memo as Hex.Hex,
            to: challenge.request.recipient as Hex.Hex,
            token: challenge.request.currency as Hex.Hex,
          }),
          tokenTransferCall({
            amount: BigInt(splits[1]!.amount),
            to: splits[1]!.recipient as Hex.Hex,
            token: challenge.request.currency as Hex.Hex,
          }),
        ],
        nonceKey: 'expiring',
      } as never)
      prepared.gas = prepared.gas! + 5_000n
      const signature = await signTransaction(client, prepared as never)
      const { transactionHash } = await sendRawTransactionSync(client, {
        serializedTransaction: signature,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: transactionHash, type: 'hash' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[1].address}`,
      })

      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(authResponse.status).toBe(200)

      httpServer.close()
    })

    test('server rejects split hash transfers from a different source', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
            splits: [
              { amount: '0.2', recipient: accounts[2].address },
              { amount: '0.1', recipient: accounts[3].address },
            ],
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })
      const splits = challenge.request.methodDetails?.splits ?? []
      const primaryAmount =
        BigInt(challenge.request.amount) - BigInt(splits[0]!.amount) - BigInt(splits[1]!.amount)
      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })

      const prepared = await prepareTransactionRequest(client, {
        account: accounts[1]!,
        calls: [
          tokenTransferCall({
            amount: BigInt(splits[0]!.amount),
            to: splits[0]!.recipient as Hex.Hex,
            token: challenge.request.currency as Hex.Hex,
          }),
          tokenTransferCall({
            amount: primaryAmount,
            memo: memo as Hex.Hex,
            to: challenge.request.recipient as Hex.Hex,
            token: challenge.request.currency as Hex.Hex,
          }),
          tokenTransferCall({
            amount: BigInt(splits[1]!.amount),
            to: splits[1]!.recipient as Hex.Hex,
            token: challenge.request.currency as Hex.Hex,
          }),
        ],
        nonceKey: 'expiring',
      } as never)
      prepared.gas = prepared.gas! + 5_000n
      const signature = await signTransaction(client, prepared as never)
      const { transactionHash } = await sendRawTransactionSync(client, {
        serializedTransaction: signature,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: transactionHash, type: 'hash' as const },
        source: `did:pkh:eip155:${chain.id}:${accounts[4].address}`,
      })

      const authResponse = await fetch(httpServer.url, {
        headers: { Authorization: Credential.serialize(credential) },
      })
      expect(authResponse.status).toBe(402)
      const body = (await authResponse.json()) as { detail: string }
      expect(body.detail).toContain('no matching transfer found')

      httpServer.close()
    })

    test('anonymous client (no clientId) generates valid attribution memo', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })

      const memo = Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm })
      const decoded = Attribution.decode(memo)
      expect(decoded).not.toBeNull()
      expect(decoded!.clientFingerprint).toBeNull()

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: memo as Hex.Hex,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(200)
      }

      httpServer.close()
    })

    test('client generates memo for transaction credential via Mppx', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            clientId: 'test-app',
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      httpServer.close()
    })

    test('server rejects a transaction credential that claims a different source', async () => {
      const challenged = await server.charge({
        amount: '1',
        currency: asset,
        recipient: accounts[0].address,
      })(new Request('https://example.com/resource'))
      if (challenged.status !== 402) throw new Error('expected payment challenge')
      const challenge = Challenge.fromResponse(challenged.challenge, {
        methods: [tempo_client.charge()],
      })
      const envelope = TxEnvelopeTempo.from({
        calls: [
          tokenTransferCall({
            amount: BigInt(challenge.request.amount),
            memo: Attribution.encode({ challengeId: challenge.id, serverId: challenge.realm }),
            to: challenge.request.recipient as Hex.Hex,
            token: challenge.request.currency as Hex.Hex,
          }),
        ],
        chainId: chain.id,
        gas: 100_000n,
        maxFeePerGas: 1n,
        maxPriorityFeePerGas: 1n,
        nonce: 0n,
      })
      const { r, s, yParity } = parseSignature(
        await accounts[1].sign!({ hash: TxEnvelopeTempo.getSignPayload(envelope) }),
      )
      const signature = TxEnvelopeTempo.serialize(envelope, {
        signature: { r: BigInt(r), s: BigInt(s), yParity },
      })
      const credential = (source: string) =>
        Credential.serialize(
          Credential.from({
            challenge,
            payload: { signature, type: 'transaction' as const },
            source,
          }),
        )

      await expect(
        server.broadcastCredential(credential(`did:pkh:eip155:${chain.id}:${accounts[2].address}`)),
      ).rejects.toThrow('Transaction credential source does not match the sender.')
      await expect(
        server.broadcastCredential(
          credential(`did:pkh:eip155:${chain.id + 1}:${accounts[1].address}`),
        ),
      ).rejects.toThrow('Transaction credential source is invalid.')
      await expect(server.broadcastCredential(credential('invalid-source'))).rejects.toThrow(
        'Transaction credential source is invalid.',
      )
    })

    test('server rejects transaction with wrong challenge nonce (stolen signed tx)', async () => {
      const chargeServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            mode: 'pull',
            getClient() {
              return client
            },
          }),
        ],
      })

      let challengeNonce = 0
      const httpServer = await Http.createServer(async (req, res) => {
        // This replay check requires distinct challenge IDs. Default expires can collide
        // when the paired 402s are issued in the same millisecond.
        const result = await Mppx_server.toNodeListener(
          chargeServer.charge({
            amount: '1',
            currency: asset,
            expires: new Date(Date.now() + 300_000 + challengeNonce++).toISOString(),
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const [challengeResponse1, challengeResponse2] = await Promise.all([
        fetch(httpServer.url),
        fetch(httpServer.url),
      ])
      expect(challengeResponse1.status).toBe(402)
      expect(challengeResponse2.status).toBe(402)

      const credential1 = await mppx.createCredential(challengeResponse1)
      const decoded1 = Credential.deserialize<{
        signature: string
        type: 'transaction'
      }>(credential1)
      const challenge2 = Challenge.fromResponse(challengeResponse2, {
        methods: [tempo_client.charge()],
      })

      const replayCredential = Credential.serialize(
        Credential.from({
          challenge: challenge2,
          payload: decoded1.payload,
        }),
      )

      const replayResponse = await fetch(httpServer.url, {
        headers: { Authorization: replayCredential },
      })
      expect(replayResponse.status).toBe(402)
      const body = (await replayResponse.json()) as { detail: string }
      expect(body.detail).toContain('memo is not bound to this challenge')

      httpServer.close()
    })

    test('server rejects optimistic transaction with wrong challenge nonce', async () => {
      const chargeServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: Store.memory(),
            waitForConfirmation: false,
          }),
        ],
        realm,
        secretKey,
      })

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1],
            mode: 'pull',
            getClient() {
              return client
            },
          }),
        ],
      })

      let challengeNonce = 0
      const httpServer = await Http.createServer(async (req, res) => {
        // This replay check requires distinct challenge IDs. Default expires can collide
        // when the paired 402s are issued in the same millisecond.
        const result = await Mppx_server.toNodeListener(
          chargeServer.charge({
            amount: '1',
            currency: asset,
            expires: new Date(Date.now() + 300_000 + challengeNonce++).toISOString(),
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const [challengeResponse1, challengeResponse2] = await Promise.all([
        fetch(httpServer.url),
        fetch(httpServer.url),
      ])
      expect(challengeResponse1.status).toBe(402)
      expect(challengeResponse2.status).toBe(402)

      const credential1 = await mppx.createCredential(challengeResponse1)
      const decoded1 = Credential.deserialize<{
        signature: string
        type: 'transaction'
      }>(credential1)
      const challenge2 = Challenge.fromResponse(challengeResponse2, {
        methods: [tempo_client.charge()],
      })

      const replayCredential = Credential.serialize(
        Credential.from({
          challenge: challenge2,
          payload: decoded1.payload,
        }),
      )

      const replayResponse = await fetch(httpServer.url, {
        headers: { Authorization: replayCredential },
      })
      expect(replayResponse.status).toBe(402)
      const body = (await replayResponse.json()) as { detail: string }
      expect(body.detail).toContain('memo is not bound to this challenge')

      httpServer.close()
    })

    test('server rejects hash of a plain transfer without the challenge-bound memo', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })

      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        expect(response.headers.has('WWW-Authenticate')).toBe(true)
        const body = (await response.json()) as { detail: string; type: string }
        expect(body.type).toBe('https://paymentauth.org/problems/verification-failed')
        expect(body.detail).toContain('memo is not bound to this challenge')
      }

      httpServer.close()
    })

    test('server rejects hash with wrong challenge nonce (stolen tx)', async () => {
      let challengeNonce = 0
      const expiresAt = Date.now() + 300_000
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            decimals: 6,
            expires: new Date(expiresAt + challengeNonce++).toISOString(),
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      // Get two different challenges
      const response1 = await fetch(httpServer.url)
      expect(response1.status).toBe(402)
      const challenge1 = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const response2 = await fetch(httpServer.url)
      expect(response2.status).toBe(402)
      const challenge2 = Challenge.fromResponse(response2, {
        methods: [tempo_client.charge()],
      })

      expect(challenge1.id).not.toBe(challenge2.id)

      // Legitimate transfer bound to challenge1
      const memo = Attribution.encode({ challengeId: challenge1.id, serverId: realm })
      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge1.request.amount),
        memo: memo as Hex.Hex,
        to: challenge1.request.recipient as Hex.Hex,
        token: challenge1.request.currency as Hex.Hex,
      })

      // Attacker tries to use this tx hash against challenge2
      const credential = Credential.from({
        challenge: challenge2,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        expect(response.headers.has('WWW-Authenticate')).toBe(true)
        const body = (await response.json()) as { detail: string; type: string }
        expect(body.type).toBe('https://paymentauth.org/problems/verification-failed')
        expect(body.detail).toContain('memo is not bound to this challenge')
      }

      httpServer.close()
    })

    test('server rejects hash with a memo not in attribution format', async () => {
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', decimals: 6 }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await fetch(httpServer.url)
      expect(response.status).toBe(402)

      const challenge = Challenge.fromResponse(response, {
        methods: [tempo_client.charge()],
      })

      // Transfer with an arbitrary non-MPP memo
      const arbitraryMemo =
        '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef' as Hex.Hex
      const { receipt } = await Actions.token.transferSync(client, {
        account: accounts[1],
        amount: BigInt(challenge.request.amount),
        memo: arbitraryMemo,
        to: challenge.request.recipient as Hex.Hex,
        token: challenge.request.currency as Hex.Hex,
      })

      const credential = Credential.from({
        challenge,
        payload: { hash: receipt.transactionHash, type: 'hash' as const },
      })

      {
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        expect(response.headers.has('WWW-Authenticate')).toBe(true)
        const body = (await response.json()) as { detail: string; type: string }
        expect(body.type).toBe('https://paymentauth.org/problems/verification-failed')
        expect(body.detail).toContain('memo is not bound to this challenge')
      }

      httpServer.close()
    })

    test('server rejects hash when challenge nonce is on dust transfer, not payment', async () => {
      const dedupStore = Store.memory()
      const chargeServer = Mppx_server.create({
        methods: [
          tempo_server.charge({
            getClient() {
              return client
            },
            currency: asset,
            account: accounts[0],
            store: dedupStore,
          }),
        ],
        realm,
        secretKey,
      })

      let challengeNonce = 0
      const expiresAt = Date.now() + 300_000
      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          chargeServer.charge({
            amount: '1',
            decimals: 6,
            expires: new Date(expiresAt + challengeNonce++).toISOString(),
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      // Get two challenges
      const response1 = await fetch(httpServer.url)
      expect(response1.status).toBe(402)
      const challengeA = Challenge.fromResponse(response1, {
        methods: [tempo_client.charge()],
      })

      const response2 = await fetch(httpServer.url)
      expect(response2.status).toBe(402)
      const challengeB = Challenge.fromResponse(response2, {
        methods: [tempo_client.charge()],
      })

      // Craft a multi-call tx: primary payment with challengeA's nonce,
      // plus a same-currency dust transfer with challengeB's nonce.
      // Without matched-log binding, the dust transfer would satisfy
      // challengeB's binding check on the same tx hash.
      const memoA = Attribution.encode({ challengeId: challengeA.id, serverId: realm })
      const memoB = Attribution.encode({ challengeId: challengeB.id, serverId: realm })

      // Broadcast a multi-call tx: payment to the merchant with challengeA's
      // nonce, plus a same-currency dust transfer with challengeB's nonce.
      const prepared = await prepareTransactionRequest(client, {
        account: accounts[1]!,
        calls: [
          tokenTransferCall({
            amount: BigInt(challengeA.request.amount),
            memo: memoA as Hex.Hex,
            to: challengeA.request.recipient as Hex.Hex,
            token: challengeA.request.currency as Hex.Hex,
          }),
          // Dust transfer with challengeB's nonce — the exploit vector
          tokenTransferCall({
            amount: 1n,
            memo: memoB as Hex.Hex,
            to: accounts[2].address,
            token: challengeA.request.currency as Hex.Hex,
          }),
        ],
        nonceKey: 'expiring',
      } as never)
      prepared.gas = prepared.gas! + 5_000n
      const sig = await signTransaction(client, prepared as never)
      const { transactionHash } = await (
        await import('viem/actions')
      ).sendRawTransactionSync(client, {
        serializedTransaction: sig,
      })

      // Submit hash against challengeB — the matched payment log (to the
      // merchant for the correct amount) carries challengeA's nonce. The dust
      // transfer carries challengeB's nonce but should NOT satisfy the check
      // since it wasn't the matched payment log.
      {
        const credential = Credential.from({
          challenge: challengeB,
          payload: { hash: transactionHash, type: 'hash' as const },
        })
        const response = await fetch(httpServer.url, {
          headers: { Authorization: Credential.serialize(credential) },
        })
        expect(response.status).toBe(402)
        expect(response.headers.has('WWW-Authenticate')).toBe(true)
        const body = (await response.json()) as { detail: string; type: string }
        expect(body.type).toBe('https://paymentauth.org/problems/verification-failed')
        expect(body.detail).toContain('memo is not bound to this challenge')
      }

      httpServer.close()
    })
  })

  describe('auto-swap', () => {
    // Use a fresh payer so prior tests cannot pre-fund the target currency.
    const swapPayer = testAccount()

    beforeAll(async () => {
      // Fund swap payer with pathUsd only
      await fundAccount({ address: swapPayer.address, token: Addresses.pathUsd as Hex.Hex })

      // Seed DEX liquidity: create pair, then place a sell order for `asset`.
      await Actions.dex
        .createPair(client, {
          account: accounts[0]!,
          base: asset,
        })
        .catch((error) => {
          if (!isPairAlreadyExistsError(error)) throw error
        })
      await fundAccount({ address: accounts[0]!.address, token: asset })
      await Actions.token.approveSync(client, {
        account: accounts[0]!,
        token: asset,
        spender: Addresses.stablecoinDex,
        amount: parseUnits('1000', 6),
      })
      await Actions.dex.placeSync(client, {
        account: accounts[0]!,
        token: asset,
        amount: parseUnits('1000', 6),
        type: 'sell',
        tick: Tick.fromPrice('1.001'),
      })
    })

    test.each(['pull', 'push'] as const)(
      'swaps via DEX when user lacks target currency (%s)',
      async (mode) => {
        const mppx = Mppx_client.create({
          polyfill: false,
          methods: [
            tempo_client({
              account: swapPayer,
              autoSwap: true,
              mode,
              getClient() {
                return client
              },
            }),
          ],
        })

        const httpServer = await Http.createServer(async (req, res) => {
          const result = await Mppx_server.toNodeListener(
            server.charge({
              amount: '1',
              currency: asset,
              recipient: accounts[0]!.address,
            }),
          )(req, res)
          if (result.status === 402) return
          res.end('OK')
        })

        const response = await mppx.fetch(httpServer.url)
        expect(response.status).toBe(200)

        const receipt = Receipt.fromResponse(response)
        expect(receipt.status).toBe('success')
        expect(receipt.fundingCurrency).toBe(Addresses.pathUsd)
        expect(receipt.method).toBe('tempo')

        httpServer.close()
      },
    )

    test('direct transfer when user has target currency', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: accounts[1]!,
            autoSwap: true,
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0]!.address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      const receipt = Receipt.fromResponse(response)
      expect(receipt.status).toBe('success')
      expect(receipt.fundingCurrency).toBe(asset)

      httpServer.close()
    })

    test('swaps via DEX when user lacks target currency for split payments', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: swapPayer,
            autoSwap: true,
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0]!.address,
            splits: [{ amount: '0.2', recipient: accounts[2]!.address }],
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      const receipt = Receipt.fromResponse(response)
      expect(receipt.fundingCurrency).toBe(Addresses.pathUsd)

      httpServer.close()
    })

    test('custom slippage and tokenIn', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: swapPayer,
            autoSwap: {
              slippage: 2,
              tokenIn: [Addresses.pathUsd],
            },
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0]!.address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url)
      expect(response.status).toBe(200)

      httpServer.close()
    })

    test('autoSwap enabled via fetch context', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: swapPayer,
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0]!.address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url, {
        context: { autoSwap: true },
      })
      expect(response.status).toBe(200)

      const receipt = Receipt.fromResponse(response)
      expect(receipt.status).toBe('success')

      httpServer.close()
    })

    test('autoSwap with custom options via fetch context', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: swapPayer,
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0]!.address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      const response = await mppx.fetch(httpServer.url, {
        context: {
          autoSwap: { slippage: 2, tokenIn: [Addresses.pathUsd] },
        },
      })
      expect(response.status).toBe(200)

      httpServer.close()
    })

    test('error: throws when no fallback currency has sufficient balance', async () => {
      const brokePayer = testAccount()
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: brokePayer,
            autoSwap: true,
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0]!.address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      await expect(mppx.fetch(httpServer.url)).rejects.toThrow('Insufficient funds')

      httpServer.close()
    })

    test('error: throws when amount exceeds swap liquidity', async () => {
      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: swapPayer,
            autoSwap: true,
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '999999999',
            currency: asset,
            recipient: accounts[0]!.address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      await expect(mppx.fetch(httpServer.url)).rejects.toThrow('Insufficient funds')

      httpServer.close()
    })

    test('error: throws when tokenIn list has no viable candidates', async () => {
      const bogusToken = '0x0000000000000000000000000000000000099999' as const
      const brokePayer = testAccount()

      const mppx = Mppx_client.create({
        polyfill: false,
        methods: [
          tempo_client({
            account: brokePayer,
            autoSwap: { tokenIn: [bogusToken] },
            getClient() {
              return client
            },
          }),
        ],
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({
            amount: '1',
            currency: asset,
            recipient: accounts[0]!.address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('OK')
      })

      await expect(mppx.fetch(httpServer.url)).rejects.toThrow('Insufficient funds')

      httpServer.close()
    })
  })
})
