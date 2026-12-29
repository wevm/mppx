import * as fc from 'fast-check'
import { formatUnits, parseUnits as parseUnitsViem } from 'viem'
import { describe, expect, test } from 'vp/test'

import * as Amount from './Amount.js'

describe('fromAtomic', () => {
  test('parses ASCII digits once into a big integer', () => {
    expect(Amount.fromAtomic('0')).toEqual({ atomic: 0n, decimals: undefined })
    expect(Amount.fromAtomic('0300').atomic).toBe(300n)
    expect(Amount.fromAtomic('340282366920938463463374607431768211456', { decimals: 6 })).toEqual({
      atomic: 2n ** 128n,
      decimals: 6,
    })
    expect(Amount.fromAtomic(5n, { decimals: 2 })).toEqual({ atomic: 5n, decimals: 2 })
  })

  test.each(['', ' 1', '1 ', '-1', '+1', '1.5', '1e3', '0x10', '0b11', '１２３', '1_000', '12abc'])(
    'rejects %j',
    (value) => {
      expect(() => Amount.fromAtomic(value)).toThrow(TypeError)
    },
  )

  test('rejects negative bigints and invalid decimals', () => {
    expect(() => Amount.fromAtomic(-1n)).toThrow(TypeError)
    expect(() => Amount.fromAtomic('1', { decimals: -1 })).toThrow(RangeError)
    expect(() => Amount.fromAtomic('1', { decimals: 1.5 })).toThrow(RangeError)
  })
})

describe('fromDecimal', () => {
  test.each([
    { decimals: 2, expected: 100n, value: '1' },
    { decimals: 4, expected: 12_345n, value: '1.2345' },
    { decimals: 4, expected: 12_345n, value: '1.2345000' },
    { decimals: 0, expected: 69n, value: '69.49' },
    { decimals: 0, expected: 70n, value: '69.5' },
    { decimals: 3, expected: 69_235n, value: '69.2349' },
    { decimals: 3, expected: 69_236n, value: '69.2355' },
    { decimals: 9, expected: 1n, value: '0.00000000059' },
    { decimals: 1, expected: 14n, value: '1.4499999999999999999' },
    {
      decimals: 18,
      expected: 6_942_069_420_123_456_789_123_450_000n,
      value: '6942069420.12345678912345',
    },
    { decimals: 2, expected: 50n, value: '.5' },
    { decimals: 2, expected: 100n, value: '1.' },
  ])('converts $value with $decimals decimals', ({ decimals, expected, value }) => {
    expect(Amount.fromDecimal(value, decimals)).toEqual({ atomic: expected, decimals })
    expect(Amount.fromDecimal(value, decimals).atomic).toBe(parseUnitsViem(value, decimals))
  })

  test('matches viem for generated decimal values', () => {
    const digits = (minimumLength: number) =>
      fc
        .array(fc.integer({ max: 9, min: 0 }), { maxLength: 100, minLength: minimumLength })
        .map((value) => value.join(''))
    const decimal = fc.oneof(
      digits(1),
      fc.tuple(digits(1), digits(0)).map(([integer, fraction]) => `${integer}.${fraction}`),
      digits(1).map((fraction) => `.${fraction}`),
    )

    fc.assert(
      fc.property(decimal, fc.integer({ max: 50, min: 0 }), (value, decimals) => {
        expect(Amount.fromDecimal(value, decimals).atomic).toBe(parseUnitsViem(value, decimals))
      }),
      { numRuns: 2_000 },
    )
  })

  test.each(['', '.', '-', '-1', '1.2.3', '1e3', 'NaN', '$1', '1 ', '１'])(
    'rejects invalid value %j',
    (value) => {
      expect(() => Amount.fromDecimal(value, 2)).toThrow(TypeError)
    },
  )

  test('rejects invalid decimals', () => {
    for (const decimals of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => Amount.fromDecimal('1', decimals)).toThrow(RangeError)
  })

  test('exact rejects nonzero excess digits instead of rounding them', () => {
    expect(Amount.fromDecimal('1.50', 1, { exact: true }).atomic).toBe(15n)
    expect(Amount.fromDecimal('1.0000000', 6, { exact: true }).atomic).toBe(1_000_000n)
    expect(() => Amount.fromDecimal('1.0000005', 6, { exact: true })).toThrow(RangeError)
    expect(() => Amount.fromDecimal('0.999', 2, { exact: true })).toThrow(RangeError)
  })
})

describe('floor', () => {
  test('never rounds up when converting to fewer decimals', () => {
    // 14999 raw units at 6 decimals is 0.014999, which is 1 cent (never 2).
    expect(Amount.floor(Amount.fromAtomic('14999', { decimals: 6 }), 2)).toEqual({
      atomic: 1n,
      decimals: 2,
    })
    expect(Amount.floor(Amount.fromAtomic('15000', { decimals: 6 }), 2).atomic).toBe(1n)
    expect(Amount.floor(Amount.fromAtomic('19999', { decimals: 6 }), 2).atomic).toBe(1n)
    expect(Amount.floor(Amount.fromAtomic('20000', { decimals: 6 }), 2).atomic).toBe(2n)
    expect(Amount.floor(Amount.fromAtomic('9999', { decimals: 6 }), 2).atomic).toBe(0n)
  })

  test('is exact when converting to more or equal decimals', () => {
    expect(Amount.floor(Amount.fromAtomic('5', { decimals: 2 }), 6).atomic).toBe(50_000n)
    expect(Amount.floor(Amount.fromAtomic('5', { decimals: 2 }), 2).atomic).toBe(5n)
  })

  test('floors every value, matching integer division', () => {
    fc.assert(
      fc.property(
        fc.bigInt({ max: 2n ** 80n, min: 0n }),
        fc.integer({ max: 18, min: 0 }),
        (atomic, decimals) => {
          const floored = Amount.floor(Amount.fromAtomic(atomic, { decimals: 18 }), decimals)
          expect(floored.atomic).toBe(atomic / 10n ** BigInt(18 - decimals))
          expect(floored.decimals).toBe(decimals)
        },
      ),
    )
  })

  test('needs the amount decimals', () => {
    expect(() => Amount.floor(Amount.fromAtomic('1'), 2)).toThrow(TypeError)
  })
})

describe('toString, toDecimal, toNumber', () => {
  test('serializes as atomic digits', () => {
    expect(Amount.toString(Amount.fromAtomic('0300'))).toBe('300')
  })

  test('formats with decimals as viem does', () => {
    expect(Amount.toDecimal(Amount.fromAtomic('14999', { decimals: 6 }))).toBe('0.014999')
    expect(Amount.toDecimal(Amount.fromAtomic('1500000', { decimals: 6 }))).toBe('1.5')
    expect(Amount.toDecimal(Amount.fromAtomic('0', { decimals: 6 }))).toBe('0')
    expect(Amount.toDecimal(Amount.fromAtomic('7', { decimals: 0 }))).toBe('7')
    fc.assert(
      fc.property(
        fc.bigInt({ max: 2n ** 100n, min: 0n }),
        fc.integer({ max: 30, min: 0 }),
        (atomic, decimals) => {
          expect(Amount.toDecimal(Amount.fromAtomic(atomic, { decimals }))).toBe(
            formatUnits(atomic, decimals),
          )
        },
      ),
    )
    expect(() => Amount.toDecimal(Amount.fromAtomic('1'))).toThrow(TypeError)
  })

  test('toNumber rejects values above the largest safe integer', () => {
    expect(Amount.toNumber(Amount.fromAtomic(String(Number.MAX_SAFE_INTEGER)))).toBe(
      Number.MAX_SAFE_INTEGER,
    )
    expect(() => Amount.toNumber(Amount.fromAtomic(String(2 ** 53)))).toThrow(RangeError)
  })
})
