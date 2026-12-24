/**
 * A value written with `ttlMs` by a store that keeps the expiry with the value:
 * the value and when it expires, in Unix milliseconds.
 */
export type Expiring = {
  expires: number
  type: 'mppx:expiring'
  value: unknown
}

/**
 * `expires` of an {@link Expiring} record that only escapes a value of that shape put without an
 * expiry: the largest valid `Date`, so the record never expires.
 */
export const never = 8.64e15

/**
 * Set by mppx's own writers in `Store.put`'s options next to `ttlMs` when the value records its
 * own expiry and every reader checks it: the store then sets only its backend's expiry and keeps
 * the value as written, so readers that predate `ttlMs` read it unchanged. A registered symbol, so
 * a store from another loaded copy of mppx recognises it.
 */
export const ownExpiry: unique symbol = Symbol.for('mppx.ownExpiry')

/** `Store.put` options from a writer whose value records its own expiry (see {@link ownExpiry}). */
export type OwnExpiryOptions = {
  ttlMs: number
  [ownExpiry]: true
}

/** Whether `value` is an {@link Expiring} record. */
export function isExpiring(value: unknown): value is Expiring {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Partial<Expiring>).type === 'mppx:expiring' &&
    typeof (value as Partial<Expiring>).expires === 'number' &&
    'value' in value
  )
}

/**
 * The record to store for `value` written without an expiry: `value` itself, or, when it has the
 * shape of an {@link Expiring} record, a record around it that never expires, so reads return it
 * as written.
 */
export function escape(value: unknown): unknown {
  if (!isExpiring(value)) return value
  return { expires: never, type: 'mppx:expiring', value } satisfies Expiring
}

/** A stored value as callers see it: an {@link Expiring} record's value, or `null` once it expired. */
export function unwrap(value: unknown): unknown {
  if (!isExpiring(value)) return value
  return value.expires > Date.now() ? value.value : null
}
