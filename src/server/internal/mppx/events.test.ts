import { describe, expect, test } from 'vp/test'

import { createPaymentSuccessContext } from './events.js'

describe('payment event method descriptors', () => {
  const challenge = { id: 'c', intent: 'charge', method: 'alpha', realm: 'r', request: {} }
  const receipt = { method: 'alpha', reference: 'ref', status: 'success', timestamp: 't' }

  test('carry the offer alias when the method has one', () => {
    const context = createPaymentSuccessContext({
      challenge: challenge as never,
      method: { alias: 'pro', intent: 'charge', name: 'alpha' } as never,
      receipt: receipt as never,
      request: {},
    })
    expect(context.method).toEqual({ alias: 'pro', intent: 'charge', name: 'alpha' })
  })

  test('omit the alias when the method has none', () => {
    const context = createPaymentSuccessContext({
      challenge: challenge as never,
      method: { intent: 'charge', name: 'alpha' } as never,
      receipt: receipt as never,
      request: {},
    })
    expect(context.method).toEqual({ intent: 'charge', name: 'alpha' })
    expect('alias' in context.method).toBe(false)
  })
})
