/**
 * A non-negative amount in atomic base units (the smallest unit of a currency), parsed once into a
 * big integer, with the currency's `decimals` when they are known.
 *
 * The wire format stays a string: parse it at the boundary with {@link fromAtomic} or
 * {@link fromDecimal}, compare and add the `atomic` bigint, and serialize with {@link toString}.
 */
export type Amount = {
  /** The amount in atomic base units. */
  readonly atomic: bigint
  /** Decimal places of the currency, when known. */
  readonly decimals: number | undefined
}

/**
 * Parses an atomic amount: ASCII digits only (no sign, whitespace, radix prefix, exponent or
 * decimal point), or a non-negative integer `bigint`. Throws a `TypeError` otherwise.
 *
 * @example
 * ```ts
 * Amount.fromAtomic('14999', { decimals: 6 }) // 0.014999
 * ```
 */
export function fromAtomic(value: string | bigint, options: fromAtomic.Options = {}): Amount {
  const { decimals } = options
  assertDecimals(decimals)
  if (typeof value === 'bigint') {
    if (value < 0n) throw new TypeError('Amount must not be negative.')
    return { atomic: value, decimals }
  }
  if (typeof value !== 'string' || !/^[0-9]+$/.test(value))
    throw new TypeError('Atomic amount must be a string of ASCII digits.')
  return { atomic: BigInt(value), decimals }
}

export declare namespace fromAtomic {
  type Options = {
    /** Decimal places of the currency, when known. */
    decimals?: number | undefined
  }
}

/**
 * Parses a decimal amount (such as `"1.5"`) into atomic units at `decimals`. Fractional digits
 * beyond `decimals` are rounded half up, as `viem`'s `parseUnits` does, unless `exact` is set,
 * which rejects them instead (for caps, where rounding could loosen the limit). Throws a
 * `TypeError` for anything but non-negative ASCII decimal notation.
 *
 * @example
 * ```ts
 * Amount.fromDecimal('0.01', 6).atomic // 10000n
 * ```
 */
export function fromDecimal(
  value: string,
  decimals: number,
  options: fromDecimal.Options = {},
): Amount {
  assertDecimals(decimals)
  if (typeof value !== 'string' || !/^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(value))
    throw new TypeError(`Value \`${String(value)}\` is not a valid decimal number.`)

  const [integer = '0', fraction = ''] = value.split('.')
  if (options.exact && /[1-9]/.test(fraction.slice(decimals)))
    throw new RangeError(
      `Value \`${value}\` has more fractional digits than ${decimals} decimals allow.`,
    )

  let atomic = BigInt(`${integer || '0'}${fraction.slice(0, decimals).padEnd(decimals, '0')}`)
  if (!options.exact && fraction.length > decimals && fraction[decimals]! >= '5') atomic += 1n
  return { atomic, decimals }
}

export declare namespace fromDecimal {
  type Options = {
    /** Reject excess fractional digits instead of rounding them. @default false */
    exact?: boolean | undefined
  }
}

/**
 * Converts an amount to `decimals` places, flooring: units beyond the target precision are dropped,
 * never rounded up. Needs the amount's own `decimals`. Converting to more places is exact.
 *
 * @example
 * ```ts
 * // 14999 units at 6 decimals is 1 cent.
 * Amount.floor(Amount.fromAtomic('14999', { decimals: 6 }), 2).atomic // 1n
 * ```
 */
export function floor(amount: Amount, decimals: number): Amount {
  assertDecimals(decimals)
  if (amount.decimals === undefined) throw new TypeError('Amount has no known decimals to convert.')
  if (decimals >= amount.decimals)
    return { atomic: amount.atomic * 10n ** BigInt(decimals - amount.decimals), decimals }
  return { atomic: amount.atomic / 10n ** BigInt(amount.decimals - decimals), decimals }
}

/** Serializes an amount as its atomic digits, the wire format. */
export function toString(amount: Amount): string {
  return amount.atomic.toString()
}

/** Formats an amount with a known number of decimals as a decimal string, such as `"0.014999"`. */
export function toDecimal(amount: Amount): string {
  const { atomic, decimals } = amount
  if (decimals === undefined) throw new TypeError('Amount has no known decimals to format.')
  const digits = atomic.toString().padStart(decimals + 1, '0')
  const integer = digits.slice(0, digits.length - decimals)
  const fraction = digits.slice(digits.length - decimals).replace(/0+$/, '')
  return fraction ? `${integer}.${fraction}` : integer
}

/** Returns the atomic amount as a `number`. Throws a `RangeError` above `Number.MAX_SAFE_INTEGER`. */
export function toNumber(amount: Amount): number {
  if (amount.atomic > BigInt(Number.MAX_SAFE_INTEGER))
    throw new RangeError('Amount exceeds the largest safe integer.')
  return Number(amount.atomic)
}

function assertDecimals(decimals: number | undefined) {
  if (decimals !== undefined && (!Number.isInteger(decimals) || decimals < 0))
    throw new RangeError('Decimals must be a non-negative integer.')
}
