import { BodyDigest, Challenge, Errors } from 'mppx'
import { Base64, Hash } from 'ox'
import { describe, expect, test, vi } from 'vp/test'

import * as Fetch from './Fetch.js'
import * as MethodResponse from './MethodResponse.js'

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

  test.each([
    { name: 'bytes', body: () => new TextEncoder().encode(body) },
    { name: 'an ArrayBuffer', body: () => new TextEncoder().encode(body).buffer },
    { name: 'a Blob', body: () => new Blob([body]) },
    { name: 'URLSearchParams', body: () => new URLSearchParams({ op: 'read' }) },
  ])('checks a digest against $name', async ({ body: makeBody }) => {
    const sent = makeBody()
    const digest = BodyDigest.compute(new Uint8Array(await new Response(makeBody()).arrayBuffer()))
    const { fetch, paid } = setup([
      challengeHeader('a', BodyDigest.compute('{"op":"delete"}')),
      challengeHeader('b', digest),
    ])
    const response = await fetch(url, { body: sent, method: 'POST' })
    expect(response.status).toBe(200)
    expect(paid()).toEqual(['Payment b'])
  })

  test('checks a digest against a FormData upload larger than 1 MiB', async () => {
    const form = () => {
      const form = new FormData()
      form.append('file', new Blob([new Uint8Array(1_100_000)]))
      return form
    }
    const refused = setup([challengeHeader('a', BodyDigest.compute('{"op":"delete"}'))])
    await expect(refused.fetch(url, { body: form(), method: 'POST' })).rejects.toThrow(
      'Refusing to pay a Challenge whose digest does not match the request body.',
    )
    expect(refused.createCredential).not.toHaveBeenCalled()

    // The server binds the digest of the multipart bytes it receives, as mppx routes do.
    const sent: string[] = []
    const fetch = Fetch.from({
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init)
        const auth = request.headers.get('authorization')
        if (auth) return (sent.push(auth), new Response('OK'))
        const digest = BodyDigest.compute(new Uint8Array(await request.arrayBuffer()))
        const headers = { 'www-authenticate': challengeHeader('a', digest) }
        return new Response(null, { headers, status: 402 })
      }) as typeof globalThis.fetch,
      methods: [
        {
          context: undefined,
          createCredential: async () => 'Payment a',
          intent: 'test',
          name: 'test',
        } as never,
      ],
    })
    expect((await fetch(url, { body: form(), method: 'POST' })).status).toBe(200)
    expect(sent).toEqual(['Payment a'])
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

  test('returns the 402 for a Request whose body is still uploading', async () => {
    const { createCredential, fetch } = setup([challengeHeader('a', BodyDigest.compute(body))])
    // A body that keeps streaming is read only until the inspection timeout.
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(Uint8Array.of(1))
      },
    })
    const request = new Request(url, {
      body: stream,
      duplex: 'half',
      method: 'POST',
    } as RequestInit)
    let elapsed = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => (elapsed += 500))
    try {
      expect((await fetch(request)).status).toBe(402)
      expect(createCredential).not.toHaveBeenCalled()
    } finally {
      clock.mockRestore()
    }
  })

  test('reports a push payment when every later offer binds another body', async () => {
    const createCredential = vi.fn(async () => 'Payment pushed')
    const method = MethodResponse.registerBroadcastHash(
      { context: undefined, createCredential, intent: 'test', name: 'test' } as never,
      () => '0xhash',
    )
    let requests = 0
    const baseFetch = vi.fn(async () => {
      requests++
      const challenge =
        requests === 1
          ? challengeHeader('a')
          : challengeHeader('b', BodyDigest.compute('{"op":"delete"}'))
      return new Response(null, { headers: { 'www-authenticate': challenge }, status: 402 })
    })
    const fetch = Fetch.from({ fetch: baseFetch as typeof globalThis.fetch, methods: [method] })
    const error = await fetch(url, { body, method: 'POST' }).catch((error) => error)
    expect(error).toBeInstanceOf(Errors.PaymentOutcomeUnknownError)
    expect(error).toMatchObject({ credential: 'Payment pushed', transactionHash: '0xhash' })
    expect(createCredential).toHaveBeenCalledOnce()
    expect(requests).toBe(2)
  })
})
