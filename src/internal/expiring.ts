/**
 * A value written with `ttlMs` by a store that keeps the expiry with the value:
 * the value and when it expires, in Unix milliseconds.
 */
export type Expiring = {
  expires: number
  type: 'mppx:expiring'
  value: unknown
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

/** A stored value as callers see it: an {@link Expiring} record's value, or `null` once it expired. */
export function unwrap(value: unknown): unknown {
  if (!isExpiring(value)) return value
  return value.expires > Date.now() ? value.value : null
}
