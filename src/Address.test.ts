import { describe, expect, test } from 'vp/test'

import * as Address from './Address.js'

const mixed = '0x742d35Cc6634C0532925a3b844Bc9e7595F2bD28'
const other = '0x52908400098527886E0F7030069857D2E4169EE7'

describe('from', () => {
  test('normalizes to lowercase once', () => {
    expect(Address.from(mixed)).toBe(mixed.toLowerCase())
    expect(Address.from(mixed)).toBe(Address.from(mixed.toLowerCase()))
  })

  test.each([
    '',
    '0x',
    mixed.slice(0, -1),
    `${mixed}0`,
    mixed.replace('0x', ''),
    `0x${'g'.repeat(40)}`,
    ` ${mixed}`,
    'tempo1abc',
  ])('rejects %j', (value) => {
    expect(() => Address.from(value)).toThrow(TypeError)
    expect(Address.validate(value)).toBe(false)
  })
})

describe('isEqual', () => {
  test('compares case-insensitively', () => {
    expect(Address.isEqual(mixed, mixed.toUpperCase().replace('0X', '0x'))).toBe(true)
    expect(Address.isEqual(mixed, mixed.toLowerCase())).toBe(true)
    expect(Address.isEqual(mixed, other)).toBe(false)
  })
})
