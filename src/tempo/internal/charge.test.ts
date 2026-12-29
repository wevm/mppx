import type { Address } from 'viem'
import { describe, expect, test } from 'vp/test'

import * as Amount from '../../Amount.js'
import { getServerMemo, getTransfers } from './charge.js'

const recipient = '0x1234567890abcdef1234567890abcdef12345678' as Address

describe('getServerMemo', () => {
  test('returns the memo a request sets', () => {
    const memo = `0x${'11'.repeat(32)}`
    expect(getServerMemo({ memo })).toBe(memo)
  })

  test('treats a null or absent memo as none', () => {
    expect(getServerMemo({ memo: null })).toBeUndefined()
    expect(getServerMemo({})).toBeUndefined()
    expect(getServerMemo(undefined)).toBeUndefined()
  })
})

describe('getTransfers', () => {
  test('gives the primary transfer no memo when the request sets a null memo', () => {
    const transfers = getTransfers({ amount: '100', methodDetails: { memo: null }, recipient })
    expect(transfers).toEqual([{ amount: Amount.fromAtomic('100'), memo: undefined, recipient }])
  })

  test('gives a split transfer no memo when its memo is null', () => {
    const splitRecipient = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as Address
    const transfers = getTransfers({
      amount: '100',
      methodDetails: { splits: [{ amount: '30', memo: null, recipient: splitRecipient }] },
      recipient,
    })
    expect(transfers[1]).toEqual({
      amount: Amount.fromAtomic('30'),
      memo: undefined,
      recipient: splitRecipient,
    })
  })

  test('returns single transfer when no splits', () => {
    const transfers = getTransfers({ amount: '100', recipient })
    expect(transfers).toEqual([{ amount: Amount.fromAtomic('100'), memo: undefined, recipient }])
  })

  test('splits amount between primary and split recipients', () => {
    const splitRecipient = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as Address
    const transfers = getTransfers({
      amount: '100',
      methodDetails: { splits: [{ amount: '30', recipient: splitRecipient }] },
      recipient,
    })
    expect(transfers).toHaveLength(2)
    expect(transfers[0]!.amount.atomic).toBe(70n)
    expect(transfers[0]!.recipient).toBe(recipient)
    expect(transfers[1]!.amount.atomic).toBe(30n)
    expect(transfers[1]!.recipient).toBe(splitRecipient)
  })

  test('canonicalizes split amounts with leading zeros', () => {
    const splitRecipient = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as Address
    const transfers = getTransfers({
      amount: '0100',
      methodDetails: { splits: [{ amount: '030', recipient: splitRecipient }] },
      recipient,
    })
    expect(transfers.map((transfer) => transfer.amount.atomic)).toEqual([70n, 30n])
  })

  test('throws when amount is zero with no splits', () => {
    expect(() => getTransfers({ amount: '0', recipient })).toThrow(
      'split total must be less than total amount',
    )
  })

  test('throws when amount is zero with splits', () => {
    const splitRecipient = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as Address
    expect(() =>
      getTransfers({
        amount: '0',
        methodDetails: { splits: [{ amount: '0', recipient: splitRecipient }] },
        recipient,
      }),
    ).toThrow()
  })

  test('throws when split total equals amount', () => {
    const splitRecipient = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as Address
    expect(() =>
      getTransfers({
        amount: '100',
        methodDetails: { splits: [{ amount: '100', recipient: splitRecipient }] },
        recipient,
      }),
    ).toThrow('split total must be less than total amount')
  })

  test('throws when split total exceeds amount', () => {
    const splitRecipient = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd' as Address
    expect(() =>
      getTransfers({
        amount: '100',
        methodDetails: { splits: [{ amount: '200', recipient: splitRecipient }] },
        recipient,
      }),
    ).toThrow('split total must be less than total amount')
  })

  test('normalizes recipients once, whatever case the request uses', () => {
    const mixed = '0xAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCdEfAbCd' as Address
    const transfers = getTransfers({
      amount: '100',
      methodDetails: { splits: [{ amount: '30', recipient: mixed }] },
      recipient: '0x1234567890ABCDEF1234567890ABCDEF12345678' as Address,
    })
    expect(transfers.map((transfer) => transfer.recipient)).toEqual([
      '0x1234567890abcdef1234567890abcdef12345678',
      mixed.toLowerCase(),
    ])
  })

  test.each(['', '0x10', '1e2', '-1', ' 100', '1.5'])(
    'rejects the malformed amount %j',
    (amount) => {
      expect(() => getTransfers({ amount, recipient })).toThrow(TypeError)
    },
  )
})
