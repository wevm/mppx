import { Challenge, Credential, Method } from 'mppx'
import { Mppx } from 'mppx/client'
import * as Link from 'mppx/extensions/identity/link'
import { Methods } from 'mppx/stripe'
import { afterEach, expect, test, vi } from 'vp/test'

const url = 'https://api.example.com/resource'

afterEach(() => {
  Mppx.restore()
})

test('maxPayment refuses a Stripe charge above what one Link spend request can pay', async () => {
  const createCredential = vi.fn(async ({ challenge }: { challenge: Challenge.Challenge }) =>
    Credential.serialize({ challenge, payload: { spt: 'spt_123' } }),
  )
  const stripe = Method.toClient(Methods.charge, { createCredential })
  const offer = (amount: string) => async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (new Headers(init?.headers).has('Authorization')) return new Response('ok')
    const challenge = Challenge.from({
      id: 'paid',
      intent: 'charge',
      method: 'stripe',
      realm: 'api.example.com',
      request: { amount, currency: 'usd', methodDetails: { networkId: 'profile_123' } },
    })
    return new Response(null, {
      headers: { 'WWW-Authenticate': Challenge.serialize(challenge) },
      status: 402,
    })
  }
  const create = (amount: string) =>
    Mppx.create({
      fetch: offer(amount) as typeof globalThis.fetch,
      maxPayment: [Link.maxPayment],
      methods: [stripe],
      polyfill: false,
    })

  expect((await create('50000').fetch(url)).status).toBe(200)
  await expect(create('50001').fetch(url)).rejects.toMatchObject({ reason: 'amount' })
  expect(createCredential).toHaveBeenCalledTimes(1)
})
