import { Secp256k1 } from 'ox'
import { AccountConfig, KeyAuthorization, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import type { Address, Hex } from 'viem'
import { createClient, custom, encodeAbiParameters, encodeFunctionResult } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Abis, Account as TempoAccount } from 'viem/tempo'
import { afterEach, describe, expect, test, vi } from 'vp/test'

import * as Challenge from '../../../Challenge.js'
import { VerificationFailedError } from '../../../Errors.js'
import * as Store from '../../../Store.js'
import { chainId as chainIds } from '../../internal/defaults.js'
import * as Chain from '../precompile/Chain.js'
import * as Channel from '../precompile/Channel.js'
import * as Voucher from '../precompile/Voucher.js'
import * as ChannelStore from './ChannelStore.js'
import {
  assertCredentialSourceIsPayer,
  assertOpenCredentialCoversRequest,
  broadcastCredentialPayload,
  validateCredentialPayload,
  requireSessionCredentialAction,
  requireSessionCredentialPayload,
  requireSessionCredentialPayloadHeader,
  validateChannelDescriptor,
} from './CredentialVerification.js'

describe('SessionCredentialGuards', () => {
  const channelId = `0x${'aa'.repeat(32)}` as Hex
  const voucherSigner = privateKeyToAccount(
    '0x1111111111111111111111111111111111111111111111111111111111111111',
  )
  const descriptor = {
    authorizedSigner: voucherSigner.address,
    expiringNonceHash: `0x${'11'.repeat(32)}`,
    operator: '0x0000000000000000000000000000000000000000',
    payee: '0x0000000000000000000000000000000000000002',
    payer: '0x0000000000000000000000000000000000000003',
    salt: `0x${'22'.repeat(32)}`,
    token: '0x20c0000000000000000000000000000000000001',
  } as const
  const signature = `0x${'ab'.repeat(65)}` as Hex
  const transaction = `0x${'cd'.repeat(32)}` as Hex
  const unrelatedAddress = '0x0000000000000000000000000000000000000099'

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('SessionCredentialGuards', () => {
    test('reads valid action discriminators', () => {
      expect(requireSessionCredentialAction({ action: 'open' })).toBe('open')
      expect(requireSessionCredentialAction({ action: 'topUp' })).toBe('topUp')
      expect(requireSessionCredentialAction({ action: 'voucher' })).toBe('voucher')
      expect(requireSessionCredentialAction({ action: 'close' })).toBe('close')
    })

    test('rejects non-object or unknown action payloads', () => {
      expect(() => requireSessionCredentialAction(null)).toThrow(
        'invalid session credential payload',
      )
      expect(() => requireSessionCredentialAction({ action: 'refund' })).toThrow(
        'invalid session credential action',
      )
    })

    test('requires shared channel ID header fields', () => {
      expect(requireSessionCredentialPayloadHeader({ action: 'voucher', channelId })).toEqual({
        action: 'voucher',
        channelId,
      })
      expect(
        requireSessionCredentialPayloadHeader({
          action: 'voucher',
          channelId: `0x${'AA'.repeat(32)}`,
        }),
      ).toEqual({
        action: 'voucher',
        channelId,
      })
      expect(() => requireSessionCredentialPayloadHeader({ action: 'voucher' })).toThrow(
        'invalid session credential channelId',
      )
    })

    test('normalizes and returns a typed voucher payload after action-specific validation', () => {
      expect(
        requireSessionCredentialPayload({
          action: 'voucher',
          channelId: `0x${'AA'.repeat(32)}`,
          cumulativeAmount: '1',
          descriptor,
          signature,
        }),
      ).toEqual({
        action: 'voucher',
        channelId,
        cumulativeAmount: '1',
        descriptor,
        signature,
      })
    })

    test('validates transaction payload fields by action', () => {
      expect(
        requireSessionCredentialPayload({
          action: 'open',
          type: 'transaction',
          channelId,
          cumulativeAmount: '1',
          descriptor,
          signature,
          transaction,
        }),
      ).toMatchObject({
        action: 'open',
        type: 'transaction',
        channelId,
        cumulativeAmount: '1',
      })
      expect(() =>
        requireSessionCredentialPayload({
          action: 'topUp',
          type: 'transaction',
          channelId,
          descriptor,
          transaction,
        }),
      ).toThrow('invalid session credential additionalDeposit')
    })

    test.each(['open', 'topUp', 'voucher', 'close'])(
      'checks the uint96 boundary for %s',
      (action) => {
        const field = action === 'topUp' ? 'additionalDeposit' : 'cumulativeAmount'
        const parse = (value: string) =>
          requireSessionCredentialPayload({
            action,
            channelId,
            descriptor,
            transaction,
            type: 'transaction',
            signature,
            closeSignature: signature,
            [field]: value,
          })
        const max = (2n ** 96n - 1n).toString()
        expect(parse(max)).toMatchObject({ [field]: max })
        expect(parse('0' + max)).toMatchObject({ [field]: '0' + max })
        expect(() => parse((2n ** 96n).toString())).toThrow(VerificationFailedError)
      },
    )

    test('rejects malformed descriptor and raw amount fields', () => {
      expect(() =>
        requireSessionCredentialPayload({
          action: 'close',
          channelId,
          cumulativeAmount: '-1',
          descriptor,
          signature,
        }),
      ).toThrow('invalid session credential cumulativeAmount')
      expect(() =>
        requireSessionCredentialPayload({
          action: 'voucher',
          channelId,
          cumulativeAmount: '1',
          descriptor: { ...descriptor, payer: 'not-an-address' },
          signature,
        }),
      ).toThrow('invalid session credential descriptor.payer')
    })

    test('rejects descriptors whose operator does not match the challenge', () => {
      const escrow = '0x4D50500000000000000000000000000000000000' as Address
      const computed = Channel.computeId({ ...descriptor, chainId: 4217, escrow })

      expect(() =>
        validateChannelDescriptor(
          descriptor,
          computed,
          4217,
          escrow,
          descriptor.payee,
          descriptor.token,
          '0x0000000000000000000000000000000000000004',
        ),
      ).toThrow('channel descriptor operator does not match server operator')
    })
  })

  describe('assertOpenCredentialCoversRequest', () => {
    test('accepts deposit and voucher amounts that cover the request', () => {
      expect(() =>
        assertOpenCredentialCoversRequest({
          cumulativeAmount: 100n,
          openDeposit: 100n,
          requestAmount: 100n,
        }),
      ).not.toThrow()
    })

    test.each([
      {
        cumulativeAmount: 100n,
        expected: 'open deposit is less than request amount',
        openDeposit: 99n,
        requestAmount: 100n,
      },
      {
        cumulativeAmount: 99n,
        expected: 'voucher amount is less than request amount',
        openDeposit: 100n,
        requestAmount: 100n,
      },
    ])('rejects insufficient open credential funding: $expected', (case_) => {
      expect(() =>
        assertOpenCredentialCoversRequest({
          cumulativeAmount: case_.cumulativeAmount,
          openDeposit: case_.openDeposit,
          requestAmount: case_.requestAmount,
        }),
      ).toThrow(case_.expected)
    })
  })

  describe('broadcastCredentialPayload', () => {
    const escrow = '0x4D50500000000000000000000000000000000000' as Address
    const testChainId = chainIds.testnet
    const computedChannelId = Channel.computeId({ ...descriptor, chainId: testChainId, escrow })
    const challenge = Challenge.from({
      id: 'credential-source-test',
      realm: 'example.test',
      method: 'tempo',
      intent: 'session',
      request: {
        amount: '1',
        currency: descriptor.token,
        recipient: descriptor.payee,
        unitType: 'request',
      },
    })

    function channelStore(): ChannelStore.ChannelStore {
      return ChannelStore.fromStore(Store.memory())
    }

    async function seedChannel(store: ChannelStore.ChannelStore) {
      await store.updateChannel(computedChannelId, () => ({
        backend: 'precompile',
        authorizedSigner: descriptor.authorizedSigner,
        chainId: testChainId,
        channelId: computedChannelId,
        closeRequestedAt: 0n,
        createdAt: '2026-01-01T00:00:00.000Z',
        deposit: 100n,
        descriptor,
        escrowContract: escrow,
        expiringNonceHash: descriptor.expiringNonceHash,
        finalized: false,
        highestVoucher: null,
        highestVoucherAmount: 50n,
        operator: descriptor.operator,
        payee: descriptor.payee,
        payer: descriptor.payer,
        salt: descriptor.salt,
        settledOnChain: 0n,
        spent: 0n,
        token: descriptor.token,
        units: 0,
      }))
    }

    const otherSigner = privateKeyToAccount(
      '0x2222222222222222222222222222222222222222222222222222222222222222',
    )
    const signingClient = createClient({
      transport: custom({
        async request() {
          throw new Error('unexpected RPC request')
        },
      }),
    })

    function signTestVoucher(account: typeof voucherSigner, cumulativeAmount: bigint) {
      return Voucher.signVoucher(
        signingClient,
        account,
        { channelId: computedChannelId, cumulativeAmount },
        escrow,
        testChainId,
      )
    }

    function voucherParameters(
      store: ChannelStore.ChannelStore,
      voucherSignature: Hex,
      sourceAddress: Address,
    ) {
      return {
        challenge,
        channelStateTtl: 60_000,
        chainId: testChainId,
        client: {} as never,
        credentialSource: `did:pkh:eip155:${testChainId}:${sourceAddress}`,
        escrow,
        lastOnChainVerified: new Map([[computedChannelId, Date.now()]]),
        minVoucherDelta: 1n,
        payload: {
          action: 'voucher' as const,
          channelId: computedChannelId,
          cumulativeAmount: '60',
          descriptor,
          signature: voucherSignature,
        },
        store,
      }
    }

    test.each([{ label: 'payer', sourceAddress: descriptor.payer }])(
      'accepts voucher credentials from the channel $label',
      async ({ sourceAddress }) => {
        const store = channelStore()
        await seedChannel(store)
        const getChannelState = vi.spyOn(Chain, 'getChannelState').mockResolvedValue({
          closeRequestedAt: 0,
          deposit: 100n,
          settled: 0n,
        })
        const verifyVoucher = vi.spyOn(Voucher, 'verifyVoucher')

        await expect(
          broadcastCredentialPayload(
            voucherParameters(store, await signTestVoucher(voucherSigner, 60n), sourceAddress),
          ),
        ).resolves.toMatchObject({ acceptedCumulative: '60' })
        expect(getChannelState).toHaveBeenCalledOnce()
        expect(verifyVoucher).toHaveBeenCalledOnce()
        expect(verifyVoucher).toHaveBeenCalledWith(
          escrow,
          testChainId,
          expect.objectContaining({ channelId: computedChannelId, cumulativeAmount: 60n }),
          voucherSigner.address,
          expect.anything(),
        )
        expect((await store.getChannel(computedChannelId))?.highestVoucherAmount).toBe(60n)
      },
    )

    test.each([
      { label: 'another key', sign: () => signTestVoucher(otherSigner, 60n) },
      {
        label: 'a lower amount',
        sign: () => signTestVoucher(voucherSigner, 59n),
      },
    ])('rejects voucher credentials signed over $label', async ({ sign }) => {
      const store = channelStore()
      await seedChannel(store)
      vi.spyOn(Chain, 'getChannelState').mockResolvedValue({
        closeRequestedAt: 0,
        deposit: 100n,
        settled: 0n,
      })

      await expect(
        broadcastCredentialPayload(voucherParameters(store, await sign(), descriptor.payer)),
      ).rejects.toThrow('invalid voucher signature')
      expect((await store.getChannel(computedChannelId))?.highestVoucherAmount).toBe(50n)
    })

    test.each([descriptor.authorizedSigner, '0x0000000000000000000000000000000000000099'])(
      'rejects voucher credentials naming non-payer %s',
      async (sourceAddress) => {
        const store = channelStore()
        await seedChannel(store)
        const verifyVoucher = vi.spyOn(Voucher, 'verifyVoucher')

        await expect(
          broadcastCredentialPayload({
            challenge,
            channelStateTtl: 60_000,
            chainId: testChainId,
            client: {} as never,
            credentialSource: `did:pkh:eip155:${testChainId}:${sourceAddress}`,
            escrow,
            lastOnChainVerified: new Map([[computedChannelId, Date.now()]]),
            minVoucherDelta: 1n,
            payload: {
              action: 'voucher',
              channelId: computedChannelId,
              cumulativeAmount: '60',
              descriptor,
              signature,
            },
            store,
          }),
        ).rejects.toThrow('credential source does not match channel payer')
        expect(verifyVoucher).not.toHaveBeenCalled()
      },
    )

    const topUpPayload = {
      action: 'topUp',
      type: 'transaction',
      additionalDeposit: '10',
      channelId: computedChannelId,
      descriptor,
      transaction,
    } as const
    const closePayload = {
      action: 'close',
      channelId: computedChannelId,
      closeSignature: signature,
      cumulativeAmount: '60',
      descriptor,
      signature,
    } as const

    function managementParameters(
      store: ChannelStore.ChannelStore,
      payload: typeof topUpPayload | typeof closePayload,
      sourceAddress?: Address,
    ) {
      return {
        challenge,
        channelStateTtl: 60_000,
        chainId: testChainId,
        client: {} as never,
        credentialSource: sourceAddress && `did:pkh:eip155:${testChainId}:${sourceAddress}`,
        escrow,
        lastOnChainVerified: new Map<Hex, number>(),
        minVoucherDelta: 1n,
        payload,
        store,
      }
    }

    test.each([
      { action: 'topUp', payload: topUpPayload, sourceAddress: descriptor.authorizedSigner },
      { action: 'topUp', payload: topUpPayload, sourceAddress: unrelatedAddress },
      { action: 'close', payload: closePayload, sourceAddress: descriptor.authorizedSigner },
      { action: 'close', payload: closePayload, sourceAddress: unrelatedAddress },
    ] as const)(
      'rejects $action credentials naming non-payer $sourceAddress',
      async ({ payload, sourceAddress }) => {
        const store = channelStore()
        await seedChannel(store)
        const broadcastTopUp = vi.spyOn(Chain, 'broadcastTopUpTransaction')
        const validateTopUp = vi.spyOn(Chain, 'validateTopUpCredentialTransaction')
        const verifyCloseAuthorization = vi.spyOn(Voucher, 'verifyCloseAuthorization')
        const parameters = managementParameters(store, payload, sourceAddress)

        await expect(validateCredentialPayload(parameters)).rejects.toThrow(
          'credential source does not match channel payer',
        )
        await expect(broadcastCredentialPayload(parameters)).rejects.toThrow(
          'credential source does not match channel payer',
        )
        expect(validateTopUp).not.toHaveBeenCalled()
        expect(broadcastTopUp).not.toHaveBeenCalled()
        expect(verifyCloseAuthorization).not.toHaveBeenCalled()
      },
    )

    test.each([descriptor.payer, undefined])(
      'accepts topUp credentials naming the payer or no source (%s)',
      async (sourceAddress) => {
        const store = channelStore()
        await seedChannel(store)
        const broadcastTopUp = vi.spyOn(Chain, 'broadcastTopUpTransaction').mockResolvedValue({
          newDeposit: 110n,
          state: { closeRequestedAt: 0, deposit: 110n, settled: 0n },
          txHash: `0x${'ef'.repeat(32)}`,
        })
        const feePayer = privateKeyToAccount(
          '0x3333333333333333333333333333333333333333333333333333333333333333',
        )
        const feePayerPolicy = { maxGas: 1_000_000n }

        await expect(
          broadcastCredentialPayload({
            ...managementParameters(store, topUpPayload, sourceAddress),
            feePayer,
            feePayerPolicy,
          }),
        ).resolves.toMatchObject({ channelId: computedChannelId })
        expect(broadcastTopUp).toHaveBeenCalledOnce()
        expect(broadcastTopUp).toHaveBeenCalledWith(
          expect.objectContaining({
            additionalDeposit: 10n,
            chainId: testChainId,
            descriptor,
            escrowContract: escrow,
            expectedChannelId: computedChannelId,
            expectedCurrency: descriptor.token,
            feePayer,
            feePayerPolicy,
            serializedTransaction: transaction,
          }),
        )
        expect((await store.getChannel(computedChannelId))?.deposit).toBe(110n)
      },
    )

    test.each([descriptor.payer, undefined])(
      'checks close authorization for close credentials naming the payer or no source (%s)',
      async (sourceAddress) => {
        const store = channelStore()
        await seedChannel(store)
        const verifyCloseAuthorization = vi
          .spyOn(Voucher, 'verifyCloseAuthorization')
          .mockReturnValue(false)

        await expect(
          broadcastCredentialPayload(managementParameters(store, closePayload, sourceAddress)),
        ).rejects.toThrow('invalid close authorization signature')
        // Checked against the authorized signer, then the payer's root key.
        expect(verifyCloseAuthorization).toHaveBeenCalled()
      },
    )
  })
})

describe('open source transaction authentication', () => {
  const rootKey = `0x${'ab'.repeat(32)}` as const
  const keyKey = `0x${'cd'.repeat(32)}` as const
  const root = privateKeyToAccount(rootKey).address
  const accessKey = privateKeyToAccount(keyKey).address
  const chainId = 4217
  const source = `did:pkh:eip155:${chainId}:${root}`
  afterEach(() => vi.restoreAllMocks())

  test.each([
    'direct',
    'unsigned',
    'forged sender',
    'active key',
    'revoked key',
    'expired key',
    'unknown key',
    'inline key',
    'inline key for any chain',
    'inline key bound to the payer',
    'inline key bound to another account',
    'wrong chain',
    'expired authorization',
  ])('authenticates %s', async (kind) => {
    const inline =
      kind.startsWith('inline key') || ['wrong chain', 'expired authorization'].includes(kind)
    const keychain =
      inline || ['active key', 'revoked key', 'expired key', 'unknown key'].includes(kind)
    const authorization = KeyAuthorization.from({
      address: accessKey,
      chainId:
        kind === 'wrong chain' ? 999n : kind === 'inline key for any chain' ? 0n : BigInt(chainId),
      type: 'secp256k1',
      ...(kind === 'expired authorization' ? { expiry: 1 } : {}),
      ...(kind === 'inline key bound to the payer' ? { account: root } : {}),
      // The payer's root key signs a grant that installs the key on another account.
      ...(kind === 'inline key bound to another account'
        ? { account: '0x0000000000000000000000000000000000000099' as Address }
        : {}),
    })
    const envelope = TxEnvelopeTempo.from({
      chainId,
      calls: [{ to: root, data: '0x' }],
      nonce: 0n,
      ...(kind === 'forged sender' ? { feePayerSignature: null } : {}),
      ...(inline
        ? {
            keyAuthorization: KeyAuthorization.from({
              ...authorization,
              signature: SignatureEnvelope.from(
                Secp256k1.sign({
                  payload: KeyAuthorization.getSignPayload(authorization),
                  privateKey: rootKey,
                }),
              ),
            }),
          }
        : {}),
    })
    const primitive = SignatureEnvelope.from(
      Secp256k1.sign({
        payload: TxEnvelopeTempo.getSignPayload(envelope),
        privateKey: keychain || kind === 'forged sender' ? keyKey : rootKey,
      }),
    )
    const signature = keychain
      ? SignatureEnvelope.from({
          type: 'keychain',
          userAddress: root,
          version: 'v1',
          inner: primitive,
        })
      : primitive
    const serialized = TxEnvelopeTempo.serialize(envelope, {
      ...(kind === 'unsigned' ? {} : { signature }),
      ...(kind === 'forged sender' ? { format: 'feePayer' as const, sender: root } : {}),
    })
    const rpc = vi.fn(async () => {
      if (kind === 'unknown key') throw new Error('unavailable')
      return encodeFunctionResult({
        abi: Abis.accountKeychain,
        functionName: 'getKey',
        result: {
          signatureType: 0,
          keyId: accessKey,
          isRevoked: kind === 'revoked key',
          expiry: kind === 'expired key' ? 1n : 9999999999n,
          enforceLimits: false,
        },
      })
    })
    const client = createClient({ transport: custom({ request: rpc }, { retryCount: 0 }) })
    const result = assertCredentialSourceIsPayer(source, chainId, root, serialized, client)
    if (
      [
        'direct',
        'active key',
        'inline key',
        'inline key for any chain',
        'inline key bound to the payer',
      ].includes(kind)
    )
      await expect(result).resolves.toBeUndefined()
    else
      await expect(result).rejects.toThrow(
        'credential source is not authenticated by transaction signature',
      )
    if (kind === 'active key') expect(rpc).toHaveBeenCalledOnce()
  })
})

describe('open source authentication of an access key a configurable account authorized', () => {
  const chainId = 4217
  const keyKey = `0x${'cd'.repeat(32)}` as const
  const accessKey = privateKeyToAccount(keyKey).address
  const owners = [
    TempoAccount.fromSecp256k1(`0x${'01'.repeat(32)}`),
    TempoAccount.fromSecp256k1(`0x${'02'.repeat(32)}`),
  ]
  // Unregistered: the version-zero config derives the account and nothing is committed on chain.
  const account = TempoAccount.fromConfig({ owners, threshold: 2 })
  const payer = account.address
  // Registered: the account rotated to one owner, so its version-zero config no longer signs.
  const rotated = TempoAccount.fromConfig({
    address: payer,
    owners: [owners[0]!],
    salt: account.config!.salt,
    threshold: 1,
    version: 1,
  })
  const registered = AccountConfig.getCommitment(rotated.config!)
  const zero = `0x${'00'.repeat(32)}` as Hex
  // An attacker names the payer with a config of their own owner.
  const forged = (version: bigint) => {
    const forger = TempoAccount.fromConfig({
      address: payer,
      owners: [TempoAccount.fromSecp256k1(`0x${'03'.repeat(32)}`)],
      salt: account.config!.salt,
      threshold: 1,
      version: 1,
    })
    // viem refuses a version-zero config under a chosen address; set it after the fact.
    forger.config = { ...forger.config!, version }
    return forger
  }
  const other = TempoAccount.fromConfig({
    owners: [TempoAccount.fromSecp256k1(`0x${'04'.repeat(32)}`)],
    threshold: 1,
  })
  const now = Math.floor(Date.now() / 1_000)

  type Vector = {
    name: string
    /** Configurable account that signs the key authorization. */
    signer: ReturnType<typeof TempoAccount.fromConfig>
    /** Payer's on-chain config commitment; null when the read fails. */
    commitment: Hex | null
    expected: 'accepted' | 'rejected' | 'retryable'
    authorization?: Partial<KeyAuthorization.KeyAuthorization> | undefined
    version?: 'v1' | 'v2' | undefined
  }

  test.each<Vector>([
    {
      name: 'valid, unregistered account',
      signer: account,
      commitment: zero,
      expected: 'accepted',
    },
    {
      name: 'valid, registered account',
      signer: rotated,
      commitment: registered,
      expected: 'accepted',
    },
    {
      name: 'valid, keychain v2, grant bound to the payer with a future expiry',
      signer: rotated,
      commitment: registered,
      authorization: { account: payer, expiry: now + 3_600 },
      version: 'v2',
      expected: 'accepted',
    },
    {
      name: 'forged payer, registered account',
      signer: forged(1n),
      commitment: registered,
      expected: 'rejected',
    },
    {
      name: 'forged payer, unregistered account',
      signer: forged(0n),
      commitment: zero,
      expected: 'rejected',
    },
    {
      name: 'forged payer, version 1 config, unregistered account',
      signer: forged(1n),
      commitment: zero,
      expected: 'rejected',
    },
    {
      name: 'retired owners after a rotation',
      signer: account,
      commitment: registered,
      expected: 'rejected',
    },
    {
      name: 'authorization from another account',
      signer: other,
      commitment: zero,
      expected: 'rejected',
    },
    {
      name: 'authorization for another key',
      signer: rotated,
      commitment: registered,
      authorization: { address: '0x0000000000000000000000000000000000000001' },
      expected: 'rejected',
    },
    {
      name: 'wrong chainId',
      signer: rotated,
      commitment: registered,
      authorization: { chainId: 999n },
      expected: 'rejected',
    },
    {
      name: 'chainId 0',
      signer: rotated,
      commitment: registered,
      authorization: { chainId: 0n },
      expected: 'rejected',
    },
    {
      // The payer's owners sign a grant that installs the key on another account.
      name: 'grant bound to another account',
      signer: rotated,
      commitment: registered,
      authorization: { account: other.address },
      expected: 'rejected',
    },
    {
      name: 'expired key',
      signer: rotated,
      commitment: registered,
      authorization: { expiry: now - 1 },
      expected: 'rejected',
    },
    { name: 'RPC failure', signer: rotated, commitment: null, expected: 'retryable' },
  ])(
    '$name',
    async ({ authorization: overrides, commitment, expected, signer, version = 'v1' }) => {
      const authorization = KeyAuthorization.from({
        address: accessKey,
        chainId: BigInt(chainId),
        type: 'secp256k1',
        ...overrides,
      } as KeyAuthorization.KeyAuthorization)
      const envelope = TxEnvelopeTempo.from({
        chainId,
        calls: [{ to: payer, data: '0x' }],
        nonce: 0n,
        keyAuthorization: KeyAuthorization.from({
          ...authorization,
          signature: SignatureEnvelope.from(
            await signer.sign({ hash: KeyAuthorization.getSignPayload(authorization) }),
          ) as SignatureEnvelope.Configurable,
        }),
      })
      const serialized = TxEnvelopeTempo.serialize(envelope, {
        signature: SignatureEnvelope.from({
          type: 'keychain',
          userAddress: payer,
          version,
          inner: SignatureEnvelope.from(
            Secp256k1.sign({
              payload: TxEnvelopeTempo.getSignPayload(
                envelope,
                version === 'v2' ? { from: payer } : {},
              ),
              privateKey: keyKey,
            }),
          ),
        }),
      })
      const rpc = vi.fn(async () => {
        if (commitment === null) throw new Error('rpc unavailable')
        return encodeAbiParameters([{ type: 'bytes32' }], [commitment])
      })
      const client = createClient({ transport: custom({ request: rpc }, { retryCount: 0 }) })
      const result = assertCredentialSourceIsPayer(
        `did:pkh:eip155:${chainId}:${payer}`,
        chainId,
        payer,
        serialized,
        client,
      )
      if (expected === 'accepted') await expect(result).resolves.toBeUndefined()
      else if (expected === 'rejected')
        await expect(result).rejects.toThrow(
          'credential source is not authenticated by transaction signature',
        )
      else
        await expect(result).rejects.toMatchObject({ name: 'InternalPaymentError', retryAfter: 1 })
      // The payer's commitment is read once, from the chain, for every vector.
      expect(rpc).toHaveBeenCalledOnce()
    },
  )

  test('treats a failed commitment read for a configurable account transaction as retryable', async () => {
    const envelope = TxEnvelopeTempo.from({
      chainId,
      calls: [{ to: payer, data: '0x' }],
      nonce: 0n,
    })
    const serialized = TxEnvelopeTempo.serialize(envelope, {
      signature: SignatureEnvelope.from(
        await rotated.sign({ hash: TxEnvelopeTempo.getSignPayload(envelope) }),
      ),
    })
    const rpc = vi.fn(async () => {
      throw new Error('rpc unavailable')
    })
    await expect(
      assertCredentialSourceIsPayer(
        `did:pkh:eip155:${chainId}:${payer}`,
        chainId,
        payer,
        serialized,
        createClient({ transport: custom({ request: rpc }, { retryCount: 0 }) }),
      ),
    ).rejects.toMatchObject({ name: 'InternalPaymentError', retryAfter: 1 })
    expect(rpc).toHaveBeenCalledOnce()
  })

  test('reads no commitment when the keychain account is not the payer', async () => {
    const rpc = vi.fn(async () => encodeAbiParameters([{ type: 'bytes32' }], [zero]))
    const authorization = KeyAuthorization.from({
      address: accessKey,
      chainId: BigInt(chainId),
      type: 'secp256k1',
    })
    const envelope = TxEnvelopeTempo.from({
      chainId,
      calls: [{ to: payer, data: '0x' }],
      nonce: 0n,
      keyAuthorization: KeyAuthorization.from({
        ...authorization,
        signature: SignatureEnvelope.from(
          await other.sign({ hash: KeyAuthorization.getSignPayload(authorization) }),
        ) as SignatureEnvelope.Configurable,
      }),
    })
    const serialized = TxEnvelopeTempo.serialize(envelope, {
      signature: SignatureEnvelope.from({
        type: 'keychain',
        userAddress: other.address,
        version: 'v1',
        inner: SignatureEnvelope.from(
          Secp256k1.sign({ payload: TxEnvelopeTempo.getSignPayload(envelope), privateKey: keyKey }),
        ),
      }),
    })
    await expect(
      assertCredentialSourceIsPayer(
        `did:pkh:eip155:${chainId}:${payer}`,
        chainId,
        payer,
        serialized,
        createClient({ transport: custom({ request: rpc }, { retryCount: 0 }) }),
      ),
    ).rejects.toThrow('credential source is not authenticated by transaction signature')
    expect(rpc).not.toHaveBeenCalled()
  })
})
