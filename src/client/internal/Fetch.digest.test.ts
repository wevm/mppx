import { BodyDigest, Challenge } from 'mppx'
import { Base64, Hash } from 'ox'
import { describe, expect, test, vi } from 'vp/test'

import * as Fetch from './Fetch.js'

const body = '{"op":"read"}'
const url = 'https://api.example.com/resource'

type Input = [input: RequestInfo | URL, init?: RequestInit | undefined]

/** A Challenge header for an offer to `recipient` that binds `digest`, if any. */
function challengeHeader(recipient: string, digest?: string | undefined) {
  return Challenge.serialize(
    Challenge.from({
      digest,
      intent: 'test',
      method: 'test',
      realm: 'api.example.com',
      request: { amount: '1', recipient },
      secretKey: 'test-secret-key-test-secret-key-32',
    }),
  )
}

/**
 * A fetch that answers an unpaid request with a 402 offering `challenges` and a paid one with
 * 200, and a method whose Credential names the recipient of the offer it pays.
 */
function setup(challenges: readonly string[]) {
  const requests: Request[] = []
  const baseFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    requests.push(request)
    if (request.headers.has('authorization')) return new Response('OK')
    const headers = new Headers()
    for (const challenge of challenges) headers.append('www-authenticate', challenge)
    return new Response(null, { headers, status: 402 })
  })
  const createCredential = vi.fn(
    async ({ challenge }: { challenge: Challenge.Challenge }) =>
      `Payment ${(challenge.request as { recipient: string }).recipient}`,
  )
  const onChallenge = vi.fn(async () => undefined)
  const fetch = Fetch.from({
    fetch: baseFetch as typeof globalThis.fetch,
    methods: [{ context: undefined, createCredential, intent: 'test', name: 'test' } as never],
    onChallenge,
  })
  const paid = () => requests.map((request) => request.headers.get('authorization')).filter(Boolean)
  return { createCredential, fetch, onChallenge, paid, requests }
}

describe('Fetch.from: Challenge digest', () => {
  const bare = `sha-256=${Base64.fromBytes(Hash.sha256(new TextEncoder().encode(body), { as: 'Bytes' }))}`

  test.each([
    { name: 'matching digest', digest: BodyDigest.compute(body) },
    { name: 'matching digest without colons', digest: bare },
    { name: 'no digest', digest: undefined },
  ])('pays a Challenge with $name', async ({ digest }) => {
    const { fetch, paid } = setup([challengeHeader('a', digest)])
    const response = await fetch(url, { body, method: 'POST' })
    expect(response.status).toBe(200)
    expect(paid()).toEqual(['Payment a'])
  })

  test('pays a Challenge that binds the empty body of a request without one', async () => {
    const { fetch, paid } = setup([challengeHeader('a', BodyDigest.compute(''))])
    const response = await fetch(url)
    expect(response.status).toBe(200)
    expect(paid()).toEqual(['Payment a'])
  })

  test('pays a Challenge that binds the body of a Request input', async () => {
    const { fetch, paid } = setup([challengeHeader('a', BodyDigest.compute(body))])
    const response = await fetch(new Request(url, { body, method: 'POST' }))
    expect(response.status).toBe(200)
    expect(paid()).toEqual(['Payment a'])
  })

  test.each([
    {
      name: 'the digest of another body',
      digest: BodyDigest.compute('{"op":"delete"}'),
      input: (): Input => [url, { body, method: 'POST' }],
    },
    {
      name: 'the digest of a body on a request without one',
      digest: BodyDigest.compute(body),
      input: (): Input => [url, undefined],
    },
    {
      name: 'the digest of another body than its Request input',
      digest: BodyDigest.compute('{"op":"delete"}'),
      input: (): Input => [new Request(url, { body, method: 'POST' }), undefined],
    },
  ])('refuses a Challenge that binds $name', async ({ digest, input }) => {
    const { createCredential, fetch, onChallenge, requests } = setup([challengeHeader('a', digest)])
    await expect(fetch(...input())).rejects.toThrowErrorMatchingInlineSnapshot(
      `[Error: Refusing to pay a Challenge whose digest does not match the request body.]`,
    )
    expect(onChallenge).not.toHaveBeenCalled()
    expect(createCredential).not.toHaveBeenCalled()
    expect(requests).toHaveLength(1)
  })

  test('skips an offer whose digest does not match and pays a later one that does', async () => {
    const { createCredential, fetch, onChallenge, paid } = setup([
      challengeHeader('a', BodyDigest.compute('{"op":"delete"}')),
      challengeHeader('b', BodyDigest.compute(body)),
    ])
    const response = await fetch(url, { body, method: 'POST' })
    expect(response.status).toBe(200)
    expect(onChallenge).toHaveBeenCalledOnce()
    expect(createCredential).toHaveBeenCalledOnce()
    expect(paid()).toEqual(['Payment b'])
  })
})
