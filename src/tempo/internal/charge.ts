import type * as Address from '../../Address.js'
import * as Amount from '../../Amount.js'
import * as TempoAddress from './address.js'

/** A split as it appears in a Challenge request. */
export type Split = {
  amount: string
  memo?: string | null | undefined
  recipient: string
}

/** A transfer a charge expects: the amount parsed to atomic units, the recipient normalized. */
export type Transfer = {
  amount: Amount.Amount
  memo?: string | undefined
  recipient: Address.Address
}

/** Every TIP-20 token address starts with `0x20c0` followed by ten zero bytes. */
const tip20AddressPattern = /^0x20c0{21}[0-9a-f]{16}$/i

/**
 * Whether a charge's currency is one a client may pay. A paid charge calls its currency to transfer
 * it, at the payer's gas cost unless sponsored, so only a TIP-20 token, whose transfer cost the
 * protocol fixes, may be that call target, as the Tempo charge spec requires. A zero-amount proof
 * calls nothing. Values that aren't strings are never coerced, and the amount is compared as text,
 * so an oversized one is not parsed.
 */
export function isPayableCurrency(request: { amount: unknown; currency: unknown }): boolean {
  const { amount, currency } = request
  if (typeof amount === 'string' && /^0*$/.test(amount)) return true
  return typeof currency === 'string' && tip20AddressPattern.test(currency)
}

/**
 * The server memo a charge request sets (`methodDetails.memo`), or `undefined` when it sets none.
 * A received `null` memo sets none, as an absent one (`req-tempo-charge-062`).
 */
export function getServerMemo(methodDetails: unknown): unknown {
  const memo = (methodDetails as { memo?: unknown } | null | undefined)?.memo
  return memo === null ? undefined : memo
}

/**
 * Parses a charge request into the transfers it expects: the primary transfer (the amount less the
 * splits) followed by each split. Amounts are parsed once from the request's digits, so a split
 * such as `"0300"` matches a 300 transfer.
 */
export function getTransfers(request: {
  amount: string
  methodDetails?: { memo?: string | null | undefined; splits?: readonly Split[] | undefined }
  recipient: string
}): Transfer[] {
  const totalAmount = Amount.fromAtomic(request.amount)
  const splits = (request.methodDetails?.splits ?? []).map((split) => ({
    amount: Amount.fromAtomic(split.amount),
    // A received `null` split memo is absent, as for the primary memo (`req-tempo-charge-062`).
    memo: split.memo ?? undefined,
    recipient: TempoAddress.from(split.recipient),
  }))

  const splitTotal = splits.reduce((sum, split) => sum + split.amount.atomic, 0n)
  if (splitTotal >= totalAmount.atomic)
    throw new Error('Invalid charge request: split total must be less than total amount.')

  return [
    {
      amount: Amount.fromAtomic(totalAmount.atomic - splitTotal),
      memo: getServerMemo(request.methodDetails) as string | undefined,
      recipient: TempoAddress.from(request.recipient),
    },
    ...splits,
  ]
}
