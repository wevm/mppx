import { Challenge } from 'mppx'
import { AcceptPayment } from 'mppx/server'
import { describe, expect, test } from 'vp/test'

const offer = (method: string, intent = 'charge') =>
  Challenge.from({
    id: `${method}-${intent}`,
    intent,
    method,
    realm: 'api.example.com',
    request: { amount: '1' },
  })
const alpha = offer('alpha')
const beta = offer('beta')
const session = offer('beta', 'session')

describe('negotiate', () => {
  const negotiate = (header: string, challenges = [alpha, beta, session]) =>
    AcceptPayment.negotiate(challenges, new Headers({ 'Accept-Payment': header }))

  test('orders Challenges by q-value', () => {
    expect(negotiate('beta/charge, alpha/charge;q=0.5')).toEqual([beta, alpha])
  })

  test('keeps the given order between ties, whatever the header order', () => {
    expect(negotiate('beta/session, beta/charge, alpha/charge')).toEqual([alpha, beta, session])
    expect(negotiate('*/*', [session, beta, alpha])).toEqual([session, beta, alpha])
  })

  test('leaves out Challenges the client does not accept', () => {
    expect(negotiate('beta/*')).toEqual([beta, session])
    expect(negotiate('*/*;q=0.5, beta/charge;q=0, beta/session')).toEqual([session, alpha])
  })

  test.each([
    ['malformed', 'not a valid header'],
    ['partly malformed', 'beta/charge, alpha'],
    ['given an invalid q-value', 'beta/charge;q=2'],
    ['empty', ''],
    ['without a match', 'gamma/charge'],
    ['opting out of every Challenge', '*/*;q=0'],
  ])('returns every Challenge in order when the header is %s', (_name, header) => {
    expect(negotiate(header)).toEqual([alpha, beta, session])
  })

  test('returns every Challenge in order without the header, in a new array', () => {
    const challenges = [alpha, beta]
    const negotiated = AcceptPayment.negotiate(challenges, new Headers())
    expect(negotiated).toEqual(challenges)
    expect(negotiated).not.toBe(challenges)
    expect(AcceptPayment.negotiate([], new Headers())).toEqual([])
  })

  test('reads the header from a Request, joining repeated lines', () => {
    const headers = new Headers()
    headers.append('accept-payment', 'alpha/charge;q=0.1')
    headers.append('accept-payment', 'beta/charge')
    const request = new Request('https://api.example.com', { headers })

    expect(AcceptPayment.negotiate([alpha, beta], request)).toEqual([beta, alpha])
  })
})
