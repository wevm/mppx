import { describe, expect, test } from 'vp/test'

import { closeSummary } from './tempo.js'

describe('closeSummary', () => {
  test('reports the spent amount from the close receipt', () => {
    expect(closeSummary({ acceptedCumulative: '484', spent: '84' }, 484n)).toEqual({
      label: 'Spent',
      amount: 84n,
    })
  })

  test('labels the signed total as authorized without a receipt spent', () => {
    expect(closeSummary(undefined, 484n)).toEqual({ label: 'Authorized', amount: 484n })
    expect(closeSummary({ txHash: '0x01' }, 484n)).toEqual({ label: 'Authorized', amount: 484n })
  })

  test('ignores a receipt spent above the signed total or not an integer', () => {
    expect(closeSummary({ spent: '500' }, 484n)).toEqual({ label: 'Authorized', amount: 484n })
    expect(closeSummary({ spent: '1.5' }, 484n)).toEqual({ label: 'Authorized', amount: 484n })
  })
})
