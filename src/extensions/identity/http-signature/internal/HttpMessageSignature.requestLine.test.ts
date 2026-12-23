import * as http from 'node:http'

import { serve } from '@hono/node-server'
import express from 'express'
import { Hono } from 'hono'
import { Method, Store, z } from 'mppx'
import { Mppx as Mppx_express } from 'mppx/express'
import * as Tap from 'mppx/extensions/identity/tap'
import { Mppx as Mppx_hono } from 'mppx/hono'
import { Mppx } from 'mppx/server'
import { afterEach, expect, test } from 'vp/test'
import * as Http from '~test/Http.js'
import { keyPair } from '~test/Identity.js'

import * as Replay from '../../../../proxy/internal/Replay.js'
import * as RequestLine from '../../../../server/internal/requestLine.js'
import * as ServerRequest from '../../../../server/Request.js'

const secretKey = 'test-secret-key-test-secret-key-32'
const realm = 'example.test'
// A raw apostrophe that Fetch's URL parser percent-encodes, beside an escape it keeps.
const rawTarget = "/resource?q='a'&b=%2f"
const normalizedQuery = '?q=%27a%27&b=%2f'

/** Signs `@method`, `@authority`, `@path` and `@query` independently of mppx's signer. */
async function signature(
  keys: CryptoKeyPair,
  values: { authority: string; method: string; path: string; query: string },
) {
  const created = Math.floor(Date.now() / 1_000)
  const input = `("@method" "@authority" "@path" "@query");created=${created};expires=${created + 60};keyid="agent";alg="ed25519";nonce="${crypto.randomUUID()}";tag="agent-browser-auth"`
  const base = [
    `"@method": ${values.method}`,
    `"@authority": ${values.authority}`,
    `"@path": ${values.path}`,
    `"@query": ${values.query}`,
    `"@signature-params": ${input}`,
  ].join('\n')
  const signed = await crypto.subtle.sign(
    'Ed25519',
    keys.privateKey,
    new TextEncoder().encode(base),
  )
  return {
    'signature-input': `tap=${input}`,
    signature: `tap=:${Buffer.from(signed).toString('base64')}:`,
  }
}

function verifier(keys: CryptoKeyPair) {
  return Tap.Server.verifier({ keyResolver: () => keys.publicKey, nonceStore: Store.memory() })
}

test('verifies @method, @path and @query from an attached request line', async () => {
  const keys = await keyPair()
  const authority = 'merchant.example'
  const request = async (values: { method: string; path: string; query: string }) =>
    RequestLine.attach(
      new Request(`https://${authority}/a%7Bb%7D${normalizedQuery}`, {
        headers: await signature(keys, { authority, ...values }),
      }),
      { method: 'GET', target: `/a{b}?q='a'&b=%2f` },
    )
  const verify = verifier(keys)
  expect(
    await verify.verify(await request({ method: 'GET', path: '/a{b}', query: "?q='a'&b=%2f" })),
  ).toMatchObject({ status: 'valid' })
  for (const values of [
    { method: 'GET', path: '/a{b}', query: normalizedQuery },
    { method: 'GET', path: '/a%7Bb%7D', query: "?q='a'&b=%2f" },
    { method: 'get', path: '/a{b}', query: "?q='a'&b=%2f" },
  ])
    expect(await verify.verify(await request(values))).toMatchObject({ status: 'invalid' })
})

test.each([
  ['an absolute-form target', `https://merchant.example${rawTarget}`, 'GET'],
  ['a target starting with //', `//merchant.example${rawTarget}`, 'GET'],
  ['a target with a space', "/resource?q='a b'", 'GET'],
  ['a method that is not a token', rawTarget, 'G T'],
])('ignores a request line with %s', async (_, target, method) => {
  const keys = await keyPair()
  const authority = 'merchant.example'
  const request = RequestLine.attach(
    new Request(`https://${authority}/resource${normalizedQuery}`, {
      headers: await signature(keys, {
        authority,
        method: 'GET',
        path: '/resource',
        query: normalizedQuery,
      }),
    }),
    { method, target },
  )
  expect(RequestLine.get(request)).toBeUndefined()
  expect(await verifier(keys).verify(request)).toMatchObject({ status: 'valid' })
})

test('signs a request with a received request line as Fetch sends it', async () => {
  const keys = await keyPair()
  const prover = Tap.Client.prover({
    intent: Tap.Constants.intents.browse,
    key: keys,
    keyId: 'agent',
    scope: '*',
  })
  // A request a Node adapter built: its URL is Fetch's spelling of the target it received.
  const received = RequestLine.attach(
    new Request(`https://merchant.example/a%7Bb%7D${normalizedQuery}`),
    { method: 'GET', target: "/a{b}?q='a'&b=%2f" },
  )
  const signed = await prover.prove(received, {
    created: Math.floor(Date.now() / 1_000),
    nonce: crypto.randomUUID(),
  })
  // The returned request carries no received line, so it verifies over the path it sends.
  expect(RequestLine.get(signed)).toBeUndefined()
  expect(new URL(signed.url).pathname).toBe('/a%7Bb%7D')
  expect(await verifier(keys).verify(signed)).toMatchObject({ status: 'valid' })
})

const servers: Http.TestServer[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

function method() {
  return Method.toServer(
    Method.from({
      name: 'mock',
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      },
    }),
    { broadcast: (async () => ({}) as never) as never },
  )
}

/** Sends `target` byte for byte, with `body` when given: Fetch would percent-encode it first. */
function send(
  origin: string,
  target: string,
  headers: Record<string, string>,
  body?: string | undefined,
) {
  const { host, hostname, port } = new URL(origin)
  return new Promise<number>((resolve, reject) => {
    const request = http.request(
      {
        headers: {
          ...headers,
          ...(body === undefined
            ? {}
            : { 'content-length': String(Buffer.byteLength(body)), 'content-type': 'text/plain' }),
          host,
        },
        hostname,
        method: body === undefined ? 'GET' : 'POST',
        path: target,
        port,
      },
      (response) => {
        response.resume()
        resolve(response.statusCode!)
      },
    )
    request.on('error', reject)
    request.end(body)
  })
}

/**
 * A signature over the target as sent passes identity (402); one over Fetch's spelling does not.
 * With `body`, the request is a POST carrying it.
 */
async function expectRawTarget(origin: string, keys: CryptoKeyPair, body?: string | undefined) {
  const authority = new URL(origin).host
  const method = body === undefined ? 'GET' : 'POST'
  const sign = (query: string) => signature(keys, { authority, method, path: '/resource', query })
  expect(await send(origin, rawTarget, await sign("?q='a'&b=%2f"), body)).toBe(402)
  expect(await send(origin, rawTarget, await sign(normalizedQuery), body)).toBe(401)
}

/** The opposite: behind an adapter that only sees Fetch's Request, its spelling is what verifies. */
async function expectFetchTarget(origin: string, keys: CryptoKeyPair, body?: string | undefined) {
  const authority = new URL(origin).host
  const method = body === undefined ? 'GET' : 'POST'
  const sign = (query: string) => signature(keys, { authority, method, path: '/resource', query })
  expect(await send(origin, rawTarget, await sign(normalizedQuery), body)).toBe(402)
  expect(await send(origin, rawTarget, await sign("?q='a'&b=%2f"), body)).toBe(401)
}

test('copies a request line onto a rebuilt request', () => {
  const from = RequestLine.attach(new Request('https://merchant.example/resource'), {
    method: 'GET',
    target: rawTarget,
  })
  const to = new Request(from)
  expect(RequestLine.get(to)).toBeUndefined()
  expect(RequestLine.copy(from, to)).toBe(to)
  expect(RequestLine.get(to)).toEqual(RequestLine.get(from))
  // Copying from a request without a line leaves the target's own.
  expect(RequestLine.get(RequestLine.copy(new Request(to), to))).toEqual(RequestLine.get(from))
})

test('Replay.withBody keeps the request line', () => {
  const request = RequestLine.attach(
    new Request('https://merchant.example/resource', { body: 'payload', method: 'POST' }),
    { method: 'POST', target: rawTarget },
  )
  const replayed = Replay.withBody(request, new TextEncoder().encode('payload'))
  expect(replayed).not.toBe(request)
  expect(RequestLine.get(replayed)).toEqual(RequestLine.get(request))
})

test.each([
  ['without a body', undefined, false],
  ['with a body', 'payload', false],
  ['with a body bound by digest', 'payload', true],
])('Mppx.toNodeListener verifies @query over the target as sent %s', async (_, body, digest) => {
  const keys = await keyPair()
  const mppx = Mppx.create({ methods: [method()], realm, secretKey })
  const handler = mppx.charge({
    amount: '1',
    currency: 'USD',
    ...(digest ? { digest: true } : {}),
    identity: [verifier(keys)],
  })
  const toListener = (host: string) => Mppx.toNodeListener(handler, { allowedHosts: [host] })
  let listener: ReturnType<typeof toListener> | undefined
  const server = await Http.createServer(async (req, res) => {
    const result = await listener!(req, res)
    if (result.status === 402) return
    res.end()
  })
  servers.push(server)
  listener = toListener(new URL(server.url).host)
  await expectRawTarget(server.url, keys, body)
})

test.each([
  ['without a body', undefined],
  ['with a body', 'payload'],
])('Request.toNodeListener verifies @query over the target as sent %s', async (_, body) => {
  const keys = await keyPair()
  const mppx = Mppx.create({ methods: [method()], realm, secretKey })
  const handler = mppx.charge({ amount: '1', currency: 'USD', identity: [verifier(keys)] })
  let listener: ReturnType<typeof ServerRequest.toNodeListener> | undefined
  const server = await Http.createServer((req, res) => listener!(req, res))
  servers.push(server)
  listener = ServerRequest.toNodeListener(
    async (request) => {
      const result = await handler(request)
      return result.status === 402 ? result.challenge : new Response(null)
    },
    { allowedHosts: [new URL(server.url).host] },
  )
  await expectRawTarget(server.url, keys, body)
})

test.each([
  ['without a body', undefined],
  ['with a body', 'payload'],
])('hono verifies @query as Fetch spells it %s', async (_, body) => {
  const keys = await keyPair()
  const mppx = Mppx_hono.create({ methods: [method()], realm, secretKey })
  const app = new Hono()
  app.on(
    ['GET', 'POST'],
    '/resource',
    mppx.charge({ amount: '1', currency: 'USD', identity: [verifier(keys)] }),
    (c) => c.body(null),
  )
  const server = await new Promise<Http.TestServer>((resolve) => {
    const listening = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }, (info) =>
      resolve(
        Http.wrapServer(listening as unknown as http.Server, {
          port: info.port,
          url: `http://127.0.0.1:${info.port}`,
        }),
      ),
    )
  })
  servers.push(server)
  await expectFetchTarget(server.url, keys, body)
})

test.each([
  ['without a body', undefined],
  ['with a body', 'payload'],
])('express verifies @query over the target as sent %s', async (_, body) => {
  const keys = await keyPair()
  const app = express()
  const server = await new Promise<Http.TestServer>((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => {
      const { port } = listening.address() as { port: number }
      resolve(Http.wrapServer(listening, { port, url: `http://127.0.0.1:${port}` }))
    })
  })
  servers.push(server)
  const mppx = Mppx_express.create({
    allowedHosts: [new URL(server.url).host],
    methods: [method()],
    realm,
    secretKey,
  })
  app.all(
    '/resource',
    express.text(),
    mppx.charge({ amount: '1', currency: 'USD', identity: [verifier(keys)] }),
    (_req, res) => {
      res.end()
    },
  )
  await expectRawTarget(server.url, keys, body)
})
