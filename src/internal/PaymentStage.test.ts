import { describe, expect, test } from 'vp/test'

import * as PaymentStage from './PaymentStage.js'

describe('PaymentStage', () => {
  test('records the step of a synchronous or asynchronous failure', async () => {
    const sync = new Error('sync')
    const async = new Error('async')
    expect(() =>
      PaymentStage.run('assertTransactionPolicy', () => {
        throw sync
      }),
    ).toThrow(sync)
    await expect(PaymentStage.run('sendRawTransaction', () => Promise.reject(async))).rejects.toBe(
      async,
    )
    expect(PaymentStage.of(sync)).toBe('assertTransactionPolicy')
    expect(PaymentStage.of(async)).toBe('sendRawTransaction')
  })

  test('keeps the innermost step and finds it through the cause chain', async () => {
    const cause = new Error('reverted')
    await expect(
      PaymentStage.run('preflightSponsorship', () =>
        PaymentStage.run('fillHostedFeePayerTransaction', () => Promise.reject(cause)),
      ),
    ).rejects.toBe(cause)
    expect(PaymentStage.of(cause)).toBe('fillHostedFeePayerTransaction')
    expect(PaymentStage.of(new Error('wrapped', { cause }))).toBe('fillHostedFeePayerTransaction')
  })

  test('returns results unchanged and nothing for unrecorded errors', async () => {
    expect(PaymentStage.run('tryClaim', () => 1)).toBe(1)
    expect(await PaymentStage.run('tryClaim', async () => 2)).toBe(2)
    expect(PaymentStage.of(new Error('other'))).toBeUndefined()
    expect(PaymentStage.of('not an error')).toBeUndefined()
  })
})
