declare const brand: unique symbol

/**
 * A validated EVM address in its normalized (lowercase) form. Compare with {@link isEqual} or
 * `===`: two `Address` values are equal exactly when they name the same account.
 */
export type Address = `0x${string}` & { readonly [brand]: 'Address' }

const pattern = /^0x[0-9a-fA-F]{40}$/

/** Returns true when a value is a 20-byte hex address in any letter case. */
export function validate(value: unknown): value is `0x${string}` {
  return typeof value === 'string' && pattern.test(value)
}

/** Validates a hex address and normalizes it to lowercase. Throws a `TypeError` when invalid. */
export function from(value: string): Address {
  if (!validate(value)) throw new TypeError('Invalid address.')
  return value.toLowerCase() as Address
}

/** Compares two hex addresses case-insensitively. Throws a `TypeError` when either is invalid. */
export function isEqual(a: string, b: string): boolean {
  return from(a) === from(b)
}
