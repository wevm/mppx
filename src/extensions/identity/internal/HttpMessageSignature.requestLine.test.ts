import * as http from 'node:http'

import express from 'express'
import { Method, Store, z } from 'mppx'
import { Mppx as Mppx_express } from 'mppx/express'
import * as Tap from 'mppx/extensions/identity/tap'
import { Mppx } from 'mppx/server'
import { afterEach, expect, test } from 'vp/test'
import * as Http from '~test/Http.js'
import { keyPair } from '~test/Identity.js'

import * as RequestLine from '../../../server/internal/requestLine.js'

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
    { verify: (async () => ({}) as never) as never },
  )
}

/** Sends `target` byte for byte: Fetch would percent-encode it first. */
function send(origin: string, target: string, headers: Record<string, string>) {
  const { host, hostname, port } = new URL(origin)
  return new Promise<number>((resolve, reject) => {
    const request = http.request(
      { headers: { ...headers, host }, hostname, method: 'GET', path: target, port },
      (response) => {
        response.resume()
        resolve(response.statusCode!)
      },
    )
    request.on('error', reject)
    request.end()
  })
}

/** A signature over the target as sent passes identity (402); one over Fetch's spelling does not. */
async function expectRawTarget(origin: string, keys: CryptoKeyPair) {
  const authority = new URL(origin).host
  const sign = (query: string) =>
    signature(keys, { authority, method: 'GET', path: '/resource', query })
  expect(await send(origin, rawTarget, await sign("?q='a'&b=%2f"))).toBe(402)
  expect(await send(origin, rawTarget, await sign(normalizedQuery))).toBe(401)
}

test('Mppx.toNodeListener verifies @query over the target as sent', async () => {
  const keys = await keyPair()
  const mppx = Mppx.create({ methods: [method()], realm, secretKey })
  const handler = mppx.charge({ amount: '1', currency: 'USD', identity: [verifier(keys)] })
  const toListener = (host: string) => Mppx.toNodeListener(handler, { allowedHosts: [host] })
  let listener: ReturnType<typeof toListener> | undefined
  const server = await Http.createServer(async (req, res) => {
    const result = await listener!(req, res)
    if (result.status === 402) return
    res.end()
  })
  servers.push(server)
  listener = toListener(new URL(server.url).host)
  await expectRawTarget(server.url, keys)
})

test('express verifies @query over the target as sent', async () => {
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
  app.get(
    '/resource',
    mppx.charge({ amount: '1', currency: 'USD', identity: [verifier(keys)] }),
    (_req, res) => {
      res.end()
    },
  )
  await expectRawTarget(server.url, keys)
})
