import { Session } from 'mppx/tempo'
import { P256, Secp256k1 } from 'ox'
import { AccountConfig, KeyAuthorization, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'
import type { Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Account as TempoAccount, Transaction } from 'viem/tempo'
import { beforeAll, describe, expect, test } from 'vp/test'

import * as Store from '../../../Store.js'
import type { SessionCredentialPayload } from '../precompile/Protocol.js'
import * as SponsorshipLimit from './SponsorshipLimit.js'

const payerKey = `0x${'ab'.repeat(32)}` as const
const payer = privateKeyToAccount(payerKey)
const accessKeyPrivateKey = `0x${'cd'.repeat(32)}` as const
const accessKey = privateKeyToAccount(accessKeyPrivateKey)
const victim = '0xa5cc3c03994db5b0d9ba5e4f6d2efbd9f213b141'
let openTransaction: Hex

async function signedTransaction(nonce: number) {
  return (await payer.signTransaction(
    {
      chainId: 4217,
      calls: [{ to: '0x0000000000000000000000000000000000000001', data: '0x' }],
      nonce,
      gas: 100_000n,
      maxFeePerGas: 1n,
      maxPriorityFeePerGas: 1n,
    } as never,
    { serializer: Transaction.serialize as never },
  )) as Hex
}

beforeAll(async () => {
  openTransaction = await signedTransaction(0)
})

function unsignedOpen(extra: Partial<TxEnvelopeTempo.TxEnvelopeTempo> = {}) {
  const {
    from: _sender,
    signature: _signature,
    ...fields
  } = TxEnvelopeTempo.deserialize(openTransaction as TxEnvelopeTempo.Serialized)
  return TxEnvelopeTempo.from({ ...fields, ...extra })
}

function withSignature(
  envelope: TxEnvelopeTempo.TxEnvelopeTempo,
  signature: SignatureEnvelope.SignatureEnvelope,
) {
  return TxEnvelopeTempo.serialize(TxEnvelopeTempo.from({ ...envelope, signature }))
}

function keychainSignature(envelope: TxEnvelopeTempo.TxEnvelopeTempo) {
  return SignatureEnvelope.from({
    type: 'keychain',
    userAddress: victim,
    version: 'v1',
    inner: SignatureEnvelope.from(
      Secp256k1.sign({
        payload: TxEnvelopeTempo.getSignPayload(envelope),
        privateKey: accessKeyPrivateKey,
      }),
    ),
  })
}

function openPayload(transaction: Hex = openTransaction): SessionCredentialPayload {
  return {
    action: 'open',
    channelId: `0x${'11'.repeat(32)}`,
    cumulativeAmount: '1',
    descriptor: {
      authorizedSigner: payer.address,
      expiringNonceHash: `0x${'22'.repeat(32)}`,
      operator: '0x0000000000000000000000000000000000000000',
      payee: '0x0000000000000000000000000000000000000002',
      payer: victim,
      salt: `0x${'33'.repeat(32)}`,
      token: '0x0000000000000000000000000000000000000003',
    },
    signature: '0x1234',
    transaction,
    type: 'transaction',
  }
}

describe('SponsorshipLimit.verifiedPayer', () => {
  test('is exported at runtime from the session server entry', () => {
    expect(Session.Server.SponsorshipLimit.verifiedPayer).toBe(SponsorshipLimit.verifiedPayer)
    expect(Session.Server.SponsorshipLimit.verifiedPayer(openTransaction)).toBe(
      payer.address.toLowerCase(),
    )
  })

  test('keys on the recovered transaction signer', () => {
    expect(SponsorshipLimit.verifiedPayer(openTransaction)).toBe(payer.address.toLowerCase())
  })

  test('ignores a victim address placed in the 0x78 explicit sender slot', () => {
    const envelope = unsignedOpen({ feePayerSignature: null })
    const signature = Secp256k1.sign({
      payload: TxEnvelopeTempo.getSignPayload(envelope),
      privateKey: payerKey,
    })
    const spoofed = TxEnvelopeTempo.serialize(
      TxEnvelopeTempo.from({ ...envelope, signature: SignatureEnvelope.from(signature) }),
      { format: 'feePayer', sender: victim },
    )
    expect(spoofed.startsWith('0x78')).toBe(true)
    expect(TxEnvelopeTempo.deserialize(spoofed as TxEnvelopeTempo.Serialized).from).toBe(victim)
    expect(SponsorshipLimit.verifiedPayer(spoofed)).toBe(payer.address.toLowerCase())
  })

  test('keys a passkey transaction on its verified signer and refuses a forged one', () => {
    const privateKey = P256.randomPrivateKey()
    const publicKey = P256.getPublicKey({ privateKey })
    const p256Signature = (payload: Hex) =>
      SignatureEnvelope.from({
        type: 'p256',
        signature: P256.sign({ payload, privateKey }),
        publicKey,
        prehash: false,
      })
    const envelope = unsignedOpen()
    expect(
      SponsorshipLimit.verifiedPayer(
        withSignature(envelope, p256Signature(TxEnvelopeTempo.getSignPayload(envelope))),
      ),
    ).toMatch(/^0x[0-9a-f]{40}$/)
    expect(
      SponsorshipLimit.verifiedPayer(
        withSignature(envelope, p256Signature(`0x${'00'.repeat(32)}`)),
      ),
    ).toBeNull()
  })

  test('keys an access-key transaction on the access key, not the claimed account', () => {
    const envelope = unsignedOpen()
    expect(
      SponsorshipLimit.verifiedPayer(withSignature(envelope, keychainSignature(envelope))),
    ).toBe(accessKey.address.toLowerCase())
  })

  test('keys an inline access-key authorization on the authorizing account', () => {
    const authorization = KeyAuthorization.from({
      address: accessKey.address,
      chainId: 4217n,
      type: 'secp256k1',
    })
    const envelope = unsignedOpen({
      keyAuthorization: KeyAuthorization.from({
        ...authorization,
        signature: SignatureEnvelope.from(
          Secp256k1.sign({
            payload: KeyAuthorization.getSignPayload(authorization),
            privateKey: payerKey,
          }),
        ),
      }),
    })
    expect(
      SponsorshipLimit.verifiedPayer(withSignature(envelope, keychainSignature(envelope))),
    ).toBe(payer.address.toLowerCase())
  })

  test('keys a configurable account transaction on its account only when its config derives it', async () => {
    const owners = [
      TempoAccount.fromSecp256k1(Secp256k1.randomPrivateKey()),
      TempoAccount.fromSecp256k1(Secp256k1.randomPrivateKey()),
    ]
    const initial = TempoAccount.fromConfig({ owners, threshold: 2 })
    const rotated = TempoAccount.fromConfig({
      address: initial.address,
      owners: [owners[0]!],
      salt: initial.config!.salt,
      threshold: 1,
      version: 1,
    })
    const envelope = unsignedOpen()
    const configurableSignature = async (signer: typeof initial, payload: Hex) =>
      SignatureEnvelope.from(await signer.sign({ hash: payload }))
    const payload = TxEnvelopeTempo.getSignPayload(envelope)
    const zero = `0x${'00'.repeat(32)}` as const
    const initialTransaction = withSignature(
      envelope,
      await configurableSignature(initial, payload),
    )
    const rotatedTransaction = withSignature(
      envelope,
      await configurableSignature(rotated, payload),
    )
    const rotatedCommitment = AccountConfig.getCommitment(rotated.config!)
    // Without the on-chain commitment, a configurable signature proves no payer.
    expect(SponsorshipLimit.verifiedPayer(initialTransaction)).toBeNull()
    // An unregistered account (zero commitment) is proven by the version-zero config that derives it.
    expect(SponsorshipLimit.verifiedPayer(initialTransaction, { configCommitment: zero })).toBe(
      initial.address.toLowerCase(),
    )
    // After a rotation, only the current config proves the account; its old owners do not.
    expect(
      SponsorshipLimit.verifiedPayer(initialTransaction, { configCommitment: rotatedCommitment }),
    ).toBeNull()
    expect(
      SponsorshipLimit.verifiedPayer(rotatedTransaction, { configCommitment: rotatedCommitment }),
    ).toBe(initial.address.toLowerCase())
    expect(
      SponsorshipLimit.verifiedPayer(
        withSignature(envelope, await configurableSignature(initial, zero)),
        { configCommitment: zero },
      ),
    ).toBeNull()
    // limitFeePayer reads the commitment, so superseded owners cannot spend the account's quota.
    const limit = { perDay: 1, store: Store.memory() }
    await expect(
      SponsorshipLimit.limitFeePayer({
        chainId: 4217,
        feePayer: true,
        limit,
        payload: openPayload(initialTransaction),
        readConfigCommitment: async () => rotatedCommitment,
      }),
    ).resolves.toBeUndefined()
    await expect(
      SponsorshipLimit.limitFeePayer({
        chainId: 4217,
        feePayer: true,
        limit,
        payload: openPayload(rotatedTransaction),
        readConfigCommitment: async () => rotatedCommitment,
      }),
    ).resolves.toBe(true)
  })

  test('keys an access key a configurable account authorized on that account, against its commitment', async () => {
    const owners = [
      TempoAccount.fromSecp256k1(Secp256k1.randomPrivateKey()),
      TempoAccount.fromSecp256k1(Secp256k1.randomPrivateKey()),
    ]
    const account = TempoAccount.fromConfig({ owners, threshold: 2 })
    const rotated = TempoAccount.fromConfig({
      address: account.address,
      owners: [owners[0]!],
      salt: account.config!.salt,
      threshold: 1,
      version: 1,
    })
    const rotatedCommitment = AccountConfig.getCommitment(rotated.config!)
    const zero = `0x${'00'.repeat(32)}` as const
    const authorization = KeyAuthorization.from({
      address: accessKey.address,
      chainId: 4217n,
      type: 'secp256k1',
    })
    const transaction = async (signer: typeof account, userAddress = account.address) => {
      const envelope = unsignedOpen({
        keyAuthorization: KeyAuthorization.from({
          ...authorization,
          signature: SignatureEnvelope.from(
            await signer.sign({ hash: KeyAuthorization.getSignPayload(authorization) }),
          ) as SignatureEnvelope.Configurable,
        }),
      })
      return withSignature(
        envelope,
        SignatureEnvelope.from({
          type: 'keychain',
          userAddress,
          version: 'v1',
          inner: SignatureEnvelope.from(
            Secp256k1.sign({
              payload: TxEnvelopeTempo.getSignPayload(envelope),
              privateKey: accessKeyPrivateKey,
            }),
          ),
        }),
      )
    }
    const initialTransaction = await transaction(account)
    const rotatedTransaction = await transaction(rotated)
    // Without the on-chain commitment, the authorization proves no payer, not even the
    // version-zero config that derives the account, whose owners may have been rotated out.
    expect(SponsorshipLimit.verifiedPayer(initialTransaction)).toBeNull()
    expect(SponsorshipLimit.verifiedPayer(rotatedTransaction)).toBeNull()
    expect(SponsorshipLimit.verifiedPayer(initialTransaction, { configCommitment: zero })).toBe(
      account.address.toLowerCase(),
    )
    expect(
      SponsorshipLimit.verifiedPayer(rotatedTransaction, { configCommitment: rotatedCommitment }),
    ).toBe(account.address.toLowerCase())
    // Retired owners no longer prove the account.
    expect(
      SponsorshipLimit.verifiedPayer(initialTransaction, { configCommitment: rotatedCommitment }),
    ).toBeNull()
    // The keychain account must be the account that authorized the key.
    expect(
      SponsorshipLimit.verifiedPayer(await transaction(account, victim), {
        configCommitment: zero,
      }),
    ).toBeNull()
    // limitFeePayer reads the keychain account's commitment; a failed read is retryable.
    const reads: string[] = []
    await expect(
      SponsorshipLimit.limitFeePayer({
        chainId: 4217,
        feePayer: true,
        limit: { perDay: 1, store: Store.memory() },
        payload: openPayload(rotatedTransaction),
        readConfigCommitment: async (address) => {
          reads.push(address)
          return rotatedCommitment
        },
      }),
    ).resolves.toBe(true)
    expect(reads.map((read) => read.toLowerCase())).toEqual([account.address.toLowerCase()])
    await expect(
      SponsorshipLimit.limitFeePayer({
        chainId: 4217,
        feePayer: true,
        limit: { perDay: 1, store: Store.memory() },
        payload: openPayload(rotatedTransaction),
        readConfigCommitment: async () => {
          throw new Error('rpc unavailable')
        },
      }),
    ).rejects.toMatchObject({ name: 'InternalPaymentError', retryAfter: 1 })
  })

  test.each(['', 'not-hex', '0x76deadbeef'])('returns no payer for %j', (transaction) => {
    expect(SponsorshipLimit.verifiedPayer(transaction)).toBeNull()
  })
})

describe('SponsorshipLimit.resolve', () => {
  test('is on by default and counts in the session store', () => {
    const store = Store.memory()
    expect(SponsorshipLimit.resolve(undefined, store)).toEqual({ perDay: 10, store })
    expect(SponsorshipLimit.resolve({ perDay: 3 }, store)).toEqual({ perDay: 3, store })
    const own = Store.memory()
    expect(SponsorshipLimit.resolve({ store: own }, store)).toEqual({ perDay: 10, store: own })
    expect(SponsorshipLimit.resolve(false, store)).toBeUndefined()
  })

  test('rejects an invalid allowance', () => {
    expect(() => SponsorshipLimit.assertParameters({ perDay: -1 })).toThrow(/non-negative/)
    expect(() => SponsorshipLimit.assertParameters({ perDay: 1.5 })).toThrow(/non-negative/)
    expect(() => SponsorshipLimit.assertParameters(false)).not.toThrow()
  })
})

describe('SponsorshipLimit.reserve', () => {
  test('allows the default ten sponsored transactions per payer per UTC day', async () => {
    const store = Store.memory()
    const now = new Date('2026-10-20T12:00:00.000Z')
    const reservations = await Promise.all(
      Array.from({ length: 11 }, () =>
        SponsorshipLimit.reserve(store, { chainId: 4217, payer: victim, now }),
      ),
    )
    expect(reservations.filter(Boolean)).toHaveLength(10)
    await expect(
      SponsorshipLimit.reserve(store, {
        chainId: 4217,
        payer: victim,
        now: new Date('2026-10-21T00:00:00.000Z'),
      }),
    ).resolves.toBe(true)
  })

  test('gives back a slot only on the day it was reserved', async () => {
    const store = Store.memory()
    const now = new Date('2026-10-20T12:00:00.000Z')
    for (let i = 0; i < 10; i++)
      await SponsorshipLimit.reserve(store, { chainId: 4217, payer: victim, now })
    await SponsorshipLimit.release(store, {
      chainId: 4217,
      payer: victim,
      now: new Date('2026-10-19T12:00:00.000Z'),
    })
    await expect(
      SponsorshipLimit.reserve(store, { chainId: 4217, payer: victim, now }),
    ).resolves.toBe(false)
    await SponsorshipLimit.release(store, { chainId: 4217, payer: victim, now })
    await expect(
      SponsorshipLimit.reserve(store, { chainId: 4217, payer: victim, now }),
    ).resolves.toBe(true)
  })

  test('counts chains and payers separately', async () => {
    const store = Store.memory()
    const now = new Date('2026-10-20T12:00:00.000Z')
    const reserve = (parameters: { chainId: number; payer: string }) =>
      SponsorshipLimit.reserve(store, { ...parameters, now, perDay: 1 })
    await expect(reserve({ chainId: 4217, payer: victim })).resolves.toBe(true)
    await expect(reserve({ chainId: 4217, payer: victim })).resolves.toBe(false)
    await expect(reserve({ chainId: 42431, payer: victim })).resolves.toBe(true)
    await expect(reserve({ chainId: 4217, payer: payer.address })).resolves.toBe(true)
  })

  test("keeps counting a day's usage recorded as separate opens and top-ups", async () => {
    const store = Store.memory()
    await store.put(`mppx:session:sponsorship:4217:${victim}`, {
      day: '2026-10-20',
      open: 5,
      topUp: 4,
    })
    const now = new Date('2026-10-20T12:00:00.000Z')
    await expect(
      SponsorshipLimit.reserve(store, { chainId: 4217, payer: victim, now }),
    ).resolves.toBe(true)
    await expect(
      SponsorshipLimit.reserve(store, { chainId: 4217, payer: victim, now }),
    ).resolves.toBe(false)
  })
})

describe('SponsorshipLimit.limitFeePayer', () => {
  test('stops sponsoring a payer that used its daily opens', async () => {
    const limit = { perDay: 2, store: Store.memory() }
    const limitFeePayer = async (nonce: number) =>
      SponsorshipLimit.limitFeePayer({
        chainId: 4217,
        feePayer: true as const,
        limit,
        payload: openPayload(await signedTransaction(nonce)),
      })
    await expect(limitFeePayer(0)).resolves.toBe(true)
    await expect(limitFeePayer(1)).resolves.toBe(true)
    await expect(limitFeePayer(2)).resolves.toBeUndefined()
  })

  test('counts a replayed transaction once', async () => {
    const store = Store.memory()
    const limit = { perDay: 2, store }
    for (let i = 0; i < 5; i++)
      await expect(
        SponsorshipLimit.limitFeePayer({
          chainId: 4217,
          feePayer: true as const,
          limit,
          payload: openPayload(),
        }),
      ).resolves.toBe(true)
    await expect(
      SponsorshipLimit.reserve(store, { chainId: 4217, payer: payer.address, perDay: 2 }),
    ).resolves.toBe(true)
    await expect(
      SponsorshipLimit.reserve(store, { chainId: 4217, payer: payer.address, perDay: 2 }),
    ).resolves.toBe(false)
  })

  test('does not spend the quota of the descriptor payer for another signer', async () => {
    const store = Store.memory()
    await SponsorshipLimit.limitFeePayer({
      chainId: 4217,
      feePayer: true,
      limit: { perDay: 1, store },
      payload: openPayload(),
    })
    await expect(
      SponsorshipLimit.reserve(store, { chainId: 4217, payer: victim, perDay: 1 }),
    ).resolves.toBe(true)
  })

  test('does not sponsor a transaction whose signatures prove no payer', async () => {
    await expect(
      SponsorshipLimit.limitFeePayer({
        chainId: 4217,
        feePayer: true,
        limit: { perDay: 10, store: Store.memory() },
        payload: openPayload('0x76deadbeef'),
      }),
    ).resolves.toBeUndefined()
  })

  test('leaves vouchers, unsponsored requests, and unlimited servers alone', async () => {
    const store = Store.memory()
    const voucher: SessionCredentialPayload = {
      action: 'voucher',
      channelId: `0x${'11'.repeat(32)}`,
      cumulativeAmount: '1',
      descriptor: openPayload().descriptor!,
      signature: '0x1234',
    }
    await expect(
      SponsorshipLimit.limitFeePayer({
        chainId: 4217,
        feePayer: true,
        limit: { perDay: 0, store },
        payload: voucher,
      }),
    ).resolves.toBe(true)
    await expect(
      SponsorshipLimit.limitFeePayer({
        chainId: 4217,
        feePayer: undefined,
        limit: { perDay: 0, store },
        payload: openPayload(),
      }),
    ).resolves.toBeUndefined()
    await expect(
      SponsorshipLimit.limitFeePayer({
        chainId: 4217,
        feePayer: true,
        limit: undefined,
        payload: openPayload(),
      }),
    ).resolves.toBe(true)
  })
})
