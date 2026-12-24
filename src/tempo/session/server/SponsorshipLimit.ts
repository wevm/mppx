import { Address, type Hex } from 'ox'
import { KeyAuthorization, SignatureEnvelope, TxEnvelopeTempo } from 'ox/tempo'

import { InternalPaymentError } from '../../../Errors.js'
import type * as Store from '../../../Store.js'
import * as ConfigurableAccount from '../../internal/configurable-account.js'
import type { SessionCredentialPayload } from '../precompile/Protocol.js'

/**
 * Sponsored transactions each verified payer may make per UTC day, across all of its channels:
 * opens, top-ups, and closes that capture nothing new.
 */
export const defaultPerDay = 10

/** Limits on fee-payer-sponsored channel opens, top-ups and closes that capture nothing new. */
export type Parameters = {
  /** Atomic store holding one usage record per payer and chain. @default the session's `store` */
  store?: Store.AtomicStore | undefined
  /**
   * Sponsored transactions per payer per UTC day, across all of its channels: opens, top-ups, and
   * closes that capture nothing new. `0` sponsors none. @default 10
   */
  perDay?: number | undefined
}

/** A limit with its store and daily allowance resolved. */
export type Resolved = {
  store: Store.AtomicStore
  perDay: number
}

/** Sponsored transactions one payer made on one UTC day. */
type Usage = {
  day: string
  count?: number | undefined
  /** Sign hashes of the opens and top-ups counted that day, so a replayed one is not counted again. */
  transactions?: readonly string[] | undefined
  /** Separate counters an earlier version kept; read so an upgrade does not reset the day. */
  open?: number | undefined
  topUp?: number | undefined
}

type ItemMap = {
  [key: `mppx:session:sponsorship:${string}`]: Usage
}

/** Validates a configured limit. */
export function assertParameters(parameters: Parameters | false | undefined): void {
  const perDay = parameters ? parameters.perDay : undefined
  if (perDay !== undefined && (!Number.isSafeInteger(perDay) || perDay < 0))
    throw new Error('`sponsorshipLimit.perDay` must be a non-negative integer.')
}

/**
 * Resolves the configured limit: on by default, counted in `store` (the session's store) unless
 * the limit names its own. `false` turns it off.
 */
export function resolve(
  parameters: Parameters | false | undefined,
  store: Store.AtomicStore,
): Resolved | undefined {
  if (parameters === false) return undefined
  return {
    store: parameters?.store ?? store,
    perDay: parameters?.perDay ?? defaultPerDay,
  }
}

/**
 * The address that provably produced `signature` over `payload`, or null. secp256k1 recovery is
 * inherently verified; P256 and WebAuthn envelopes carry a public key, so their signature is
 * checked against it. Multisig has no single signer.
 */
function verifiedSigner(
  payload: Hex.Hex,
  signature: SignatureEnvelope.SignatureEnvelope,
): Address.Address | null {
  if (signature.type === 'secp256k1')
    return SignatureEnvelope.extractAddress({ payload, signature })
  if (signature.type === 'p256' || signature.type === 'webAuthn') {
    const { publicKey } = signature
    return SignatureEnvelope.verify(signature, { payload, publicKey })
      ? Address.fromPublicKey(publicKey)
      : null
  }
  return null
}

/**
 * Returns the verified signer of a serialized Tempo transaction, lowercased, or null. A
 * credential's `source` is client-supplied and unverified at this point, and so are the 0x78
 * explicit sender slot and a keychain signature's account, so limits key on what the signatures
 * prove:
 * - a direct signature: its signer;
 * - an access key authorized in the same transaction, for the keychain account or no account in
 *   particular: the account that signed the authorization, so fresh keys do not get a fresh
 *   quota. When a TIP-1166 configurable account signed it, the authorization must name the
 *   keychain account and match `options.configCommitment`, as below;
 * - an access key authorized earlier: the key itself (its account link is only checked on chain);
 * - a configurable account signature: its account, only against `options.configCommitment`, the
 *   account's on-chain config commitment (zero for an unregistered account, whose version-zero
 *   config must derive it). Without it, a configurable signature proves no payer, since a
 *   version-zero config's owners may have been rotated out.
 */
export function verifiedPayer(
  serializedTransaction: string,
  options: { configCommitment?: Hex.Hex | undefined } = {},
): Address.Address | null {
  if (!/^0x7[68][0-9a-fA-F]+$/.test(serializedTransaction)) return null
  try {
    const { from: _claimedSender, ...fields } = TxEnvelopeTempo.deserialize(
      serializedTransaction as TxEnvelopeTempo.Serialized,
    )
    const { signature } = fields
    if (!signature) return null
    const envelope = TxEnvelopeTempo.from(fields)
    // A configurable account signature proves its account only against the account's on-chain
    // commitment.
    if (signature.type === 'configurable')
      return options.configCommitment !== undefined &&
        ConfigurableAccount.verify(signature, {
          account: signature.account,
          commitment: options.configCommitment,
          payload: TxEnvelopeTempo.getSignPayload(envelope),
        })
        ? lower(signature.account)
        : null
    if (signature.type !== 'keychain')
      return lower(verifiedSigner(TxEnvelopeTempo.getSignPayload(envelope), signature))
    // Keychain V2 signs over the account too: keccak256(0x04 || sigHash || userAddress).
    const accessKey = verifiedSigner(
      TxEnvelopeTempo.getSignPayload(
        envelope,
        signature.version === 'v2' ? { from: signature.userAddress } : {},
      ),
      signature.inner,
    )
    if (!accessKey) return null
    const authorization = fields.keyAuthorization
    if (!authorization) return lower(accessKey)
    if (!authorization.signature || !Address.isEqual(authorization.address, accessKey)) return null
    // A grant bound to another account installs the key there, so it proves nothing about the sender.
    if (
      authorization.account != null &&
      !Address.isEqual(authorization.account, signature.userAddress)
    )
      return null
    // A TIP-1166 configurable account authorized the key. Naming the account proves nothing, since
    // anyone can sign for a config of their own owners; only the account's on-chain commitment binds
    // the config, so without it there is no payer.
    if (authorization.signature.type === 'configurable')
      return options.configCommitment !== undefined &&
        ConfigurableAccount.verify(authorization.signature, {
          account: signature.userAddress,
          commitment: options.configCommitment,
          payload: KeyAuthorization.getSignPayload(authorization),
        })
        ? lower(signature.userAddress)
        : null
    return lower(
      verifiedSigner(KeyAuthorization.getSignPayload(authorization), authorization.signature),
    )
  } catch {
    return null
  }
}

/**
 * Returns the account whose config commitment proves a transaction's payer: the account of a
 * configurable account signature, or the keychain account of an access key that a configurable
 * account authorizes in the same transaction. Null otherwise.
 */
function configurableAccount(serializedTransaction: string): Address.Address | null {
  if (!/^0x7[68][0-9a-fA-F]+$/.test(serializedTransaction)) return null
  try {
    const { keyAuthorization, signature } = TxEnvelopeTempo.deserialize(
      serializedTransaction as TxEnvelopeTempo.Serialized,
    )
    if (signature?.type === 'configurable') return signature.account
    if (signature?.type === 'keychain' && keyAuthorization?.signature?.type === 'configurable')
      return signature.userAddress
    return null
  } catch {
    return null
  }
}

/**
 * The sender's sign hash of a serialized Tempo transaction, or null. It is the same for every copy
 * of one signed transaction, so a replayed open or top-up counts once.
 */
export function transactionId(serializedTransaction: string): Hex.Hex | null {
  if (!/^0x7[68][0-9a-fA-F]+$/.test(serializedTransaction)) return null
  try {
    const { from: _claimedSender, ...fields } = TxEnvelopeTempo.deserialize(
      serializedTransaction as TxEnvelopeTempo.Serialized,
    )
    return TxEnvelopeTempo.getSignPayload(TxEnvelopeTempo.from(fields)).toLowerCase() as Hex.Hex
  } catch {
    return null
  }
}

function lower(address: Address.Address | null): Address.Address | null {
  return address ? (address.toLowerCase() as Address.Address) : null
}

/**
 * Records one sponsored transaction for `payer` on the current UTC day. Opens, top-ups and
 * closes that capture nothing new share one count per payer and chain, so closing a channel and opening another
 * does not reset it. A `transactionId` already counted that day is allowed again without counting
 * it twice. Returns false, recording nothing, once the payer has used `perDay`.
 */
export async function reserve(
  store: Store.AtomicStore,
  parameters: {
    chainId: number
    payer: string
    perDay?: number | undefined
    now?: Date | undefined
    transactionId?: string | undefined
  },
): Promise<boolean> {
  const { chainId, payer, perDay = defaultPerDay, transactionId } = parameters
  const day = (parameters.now ?? new Date()).toISOString().slice(0, 10)
  const key = `mppx:session:sponsorship:${chainId}:${payer.toLowerCase()}` as const
  return (store as Store.AtomicStore<ItemMap>).update(key, (current) => {
    const today = current?.day === day ? current : undefined
    const used = today ? (today.count ?? (today.open ?? 0) + (today.topUp ?? 0)) : 0
    const transactions = today?.transactions ?? []
    if (transactionId && transactions.includes(transactionId)) return { op: 'noop', result: true }
    if (used >= perDay) return { op: 'noop', result: false }
    return {
      op: 'set',
      value: {
        day,
        count: used + 1,
        ...(transactionId || transactions.length
          ? { transactions: transactionId ? [...transactions, transactionId] : transactions }
          : {}),
      },
      result: true,
    }
  })
}

/** Gives back one transaction {@link reserve} recorded on the same UTC day, when it provably did not land. */
export async function release(
  store: Store.AtomicStore,
  parameters: {
    chainId: number
    payer: string
    now?: Date | undefined
  },
): Promise<void> {
  const { chainId, payer } = parameters
  const day = (parameters.now ?? new Date()).toISOString().slice(0, 10)
  const key = `mppx:session:sponsorship:${chainId}:${payer.toLowerCase()}` as const
  await (store as Store.AtomicStore<ItemMap>).update(key, (current) => {
    // Only the day the slot was reserved on: a newer day's record holds other requests.
    if (current?.day !== day) return { op: 'noop', result: undefined }
    const used = current.count ?? (current.open ?? 0) + (current.topUp ?? 0)
    if (used <= 0) return { op: 'noop', result: undefined }
    return {
      op: 'set',
      value: {
        day,
        count: used - 1,
        ...(current.transactions ? { transactions: current.transactions } : {}),
      },
      result: undefined,
    }
  })
}

/**
 * Returns `feePayer` when the credential's open or top-up may be sponsored, and `undefined` once
 * its verified payer used the day's sponsored transactions, or when no signature proves a payer.
 * The transaction is then broadcast as the payer signed it, paying its own fees. Closes are counted
 * where their capture is known, by {@link reserve}.
 */
export async function limitFeePayer<feePayer>(parameters: {
  chainId: number
  feePayer: feePayer | undefined
  limit: Resolved | undefined
  payload: SessionCredentialPayload
  /** Reads an account's on-chain TIP-1107 config commitment, to verify a configurable payer. */
  readConfigCommitment?: ((account: Address.Address) => Promise<Hex.Hex>) | undefined
}): Promise<feePayer | undefined> {
  const { chainId, feePayer, limit, payload, readConfigCommitment } = parameters
  if (!feePayer || !limit) return feePayer
  if (payload.action !== 'open' && payload.action !== 'topUp') return feePayer
  const account = configurableAccount(payload.transaction)
  // A failed read proves nothing either way, so the client retries instead of losing sponsorship.
  const configCommitment =
    account && readConfigCommitment
      ? await readConfigCommitment(account).catch((cause) => {
          throw new InternalPaymentError({ cause, retryAfter: 1 })
        })
      : undefined
  const payer = verifiedPayer(payload.transaction, { configCommitment })
  if (!payer) return undefined
  const allowed = await reserve(limit.store, {
    chainId,
    payer,
    perDay: limit.perDay,
    transactionId: transactionId(payload.transaction) ?? undefined,
  })
  return allowed ? feePayer : undefined
}
