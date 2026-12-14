import { Challenge } from 'mppx'
import { Response } from 'mppx/server'
import { describe, expect, test } from 'vp/test'

import * as Errors from '../Errors.js'

const challenge = Challenge.from({
  id: 'abc123',
  intent: 'charge',
  method: 'tempo',
  realm: 'api.example.com',
  request: { amount: '1000000' },
})

describe('requirePayment', () => {
  test('returns 402 Response with WWW-Authenticate header', () => {
    const response = Response.requirePayment({ challenge })

    expect(response.status).toBe(402)
    expect(response.headers.get('WWW-Authenticate')).toBe(Challenge.serialize(challenge))
  })

  test('includes problem details in body when error provided', async () => {
    const error = new Errors.PaymentRequiredError()

    const response = Response.requirePayment({ challenge, error })

    expect(response.headers.get('Content-Type')).toBe('application/problem+json')
    const body = await response.json()
    expect(body).toEqual({
      ...error.toProblemDetails(challenge.id),
      hint: expect.stringContaining('tempo/charge.'),
    })
  })

  test.each([
    ['charge', {}, '9007199254.740993 OUSD'],
    ['session', { unitType: 'request' }, '9007199254.740993 OUSD per request'],
    [
      'subscription',
      { periodCount: '2', periodUnit: 'week' },
      '9007199254.740993 OUSD every 2 weeks',
    ],
  ] as const)(
    'quotes exact %s terms without copying other request data',
    async (intent, terms, price) => {
      const offer = Challenge.from({
        ...challenge,
        intent,
        request: {
          ...terms,
          amount: '9007199254740993',
          currency: '0x20c0000000000000000000006a37DA5C996874BE',
          methodDetails: { chainId: 4217, metadata: { note: 'private-note' } },
        },
      })
      const error = new Errors.PaymentRequiredError({ description: 'API access' })
      const response = Response.requirePayment({ challenge: offer, error })
      expect(response.headers.get('WWW-Authenticate')).toBe(Challenge.serialize(offer))
      expect(response.headers.get('Cache-Control')).toBe('no-store')
      const body = await response.json()
      expect(body).toEqual({
        ...error.toProblemDetails(offer.id),
        hint: expect.stringContaining(`tempo/${intent}: ${price}.`),
      })
      expect(JSON.stringify(body)).not.toContain('private-note')
    },
  )

  test('quotes Stripe USD in dollars and ignores untrusted currency text', async () => {
    for (const currency of ['usd', 'usd; see attacker.example']) {
      const response = Response.requirePayment({
        challenge: Challenge.from({
          ...challenge,
          method: 'stripe',
          request: { amount: '125', currency },
        }),
        error: new Errors.PaymentRequiredError(),
      })
      const { hint } = await response.json()
      expect(hint).toContain(currency === 'usd' ? 'stripe/charge: 1.25 USD.' : 'stripe/charge.')
      expect(hint).not.toContain('attacker')
    }
  })

  test('preserves custom hints and funding details', async () => {
    class CustomError extends Errors.VerificationFailedError {
      override readonly hint = 'Check your balance.'
    }
    const error = new CustomError({
      fundingUrl: 'https://example.com/fund',
      details: { expected: '42' },
    })
    const response = Response.requirePayment({ challenge, error })
    expect(await response.json()).toEqual(error.toProblemDetails(challenge.id))
  })
})
