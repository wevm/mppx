import { createHash } from 'node:crypto'
import * as http from 'node:http'

import { Elysia } from 'elysia'
import express from 'express'
import { BodyDigest, Challenge, Credential, Method, Store, z } from 'mppx'
import { Mppx as Mppx_elysia } from 'mppx/elysia'
import { Mppx as Mppx_express, payment } from 'mppx/express'
import * as Tap from 'mppx/extensions/identity/tap'
import type * as Identity from 'mppx/identity'
import { Mppx } from 'mppx/server'
import { afterEach, expect, test, vi } from 'vp/test'
import * as Http from '~test/Http.js'
import { keyPair } from '~test/Identity.js'

const secretKey = 'test-secret-key-test-secret-key-32'
const realm = 'example.test'
const routeOptions = { amount: '1', currency: 'USD', digest: true } as const
const path = '/paid?b=2&a=%20one'
// Whitespace a JSON parser drops, so a re-serialized body no longer matches.
const body = '{ "prompt" : "hello" }'
const signatureHeader = 'x-test-signature'

/** Signs the request target (path and query) and the raw body, as a body-covering signature does. */
function sign(target: string, payload: string) {
  return createHash('sha256').update(`${target}\n${payload}`).digest('hex')
}

/** A request-stage identity verifier that checks the signature over the target and raw body. */
const verifier: Identity.Verifier = {
  async verify(request) {
    const url = new URL(request.url)
    const payload = await request.clone().text()
    return request.headers.get(signatureHeader) === sign(`${url.pathname}${url.search}`, payload)
      ? { status: 'valid', value: true }
      : { status: 'invalid', reason: 'Signature does not cover this request.' }
  },
}

function methods() {
  const verify = vi.fn(async () => ({
    method: 'mock',
    reference: 'paid',
    status: 'success' as const,
    timestamp: new Date().toISOString(),
  }))
  const method = Method.toServer(
    Method.from({
      name: 'mock',
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      },
    }),
    { broadcast: verify as never },
  )
  return { method, verify }
}

/** Runs the signed 402 then paid flow against a server and checks every step. */
async function expectSignedFlow(
  origin: string,
  verify: ReturnType<typeof vi.fn>,
  handle: (input: string, init: RequestInit) => Promise<Response> = fetch,
  checkBody = true,
) {
  const signature = sign(path, body)
  const send = (headers: Record<string, string> = {}, target = path) =>
    handle(`${origin}${target}`, {
      body,
      headers: { 'content-type': 'application/json', [signatureHeader]: signature, ...headers },
      method: 'POST',
    })

  // The signature covers the original query: a different target does not verify.
  expect((await send({}, '/paid?a=%20one&b=2')).status).toBe(401)

  const issued = await send()
  expect(issued.status).toBe(402)
  const challenge = Challenge.fromResponse(issued)
  expect(challenge.digest).toBe(BodyDigest.compute(body))

  const authorization = Credential.serialize({ challenge, payload: { token: 'valid' } })
  const paid = await send({ Authorization: authorization })
  expect(paid.status).toBe(200)
  expect(paid.headers.has('Payment-Receipt')).toBe(true)
  if (checkBody) expect(await paid.json()).toEqual({ prompt: 'hello' })
  expect(verify).toHaveBeenCalledTimes(1)
}

const servers: Http.TestServer[] = []
afterEach(() => {
  for (const server of servers.splice(0)) server.close()
})

function listen(app: express.Express) {
  return new Promise<Http.TestServer>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number }
      const wrapped = Http.wrapServer(server, { port, url: `http://127.0.0.1:${port}` })
      servers.push(wrapped)
      resolve(wrapped)
    })
  })
}

test('express: a body parser verify callback keeps the raw body for signatures and digests', async () => {
  const { method, verify } = methods()
  const mppx = Mppx_express.create({ methods: [method], realm, secretKey })
  const app = express()
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        ;(req as { rawBody?: Buffer }).rawBody = buf
      },
    }),
  )
  app.post('/paid', mppx.charge({ ...routeOptions, identity: [verifier] }), (req, res) => {
    res.json(req.body)
  })
  const server = await listen(app)
  await expectSignedFlow(server.url, verify)
})

test('express: express.raw() bodies reach mppx as sent', async () => {
  const { method, verify } = methods()
  const mppx = Mppx_express.create({ methods: [method], realm, secretKey })
  const app = express()
  const router = express.Router()
  router.post(
    '/paid',
    express.raw({ type: '*/*' }),
    mppx.charge({ ...routeOptions, identity: [verifier] }),
    (req, res) => {
      res.json(JSON.parse((req.body as Buffer).toString()))
    },
  )
  app.use(router)
  const server = await listen(app)
  await expectSignedFlow(server.url, verify)
})

test.each([
  { name: 'JSON', parser: express.json(), body, type: 'application/json' },
  {
    name: 'form',
    parser: express.urlencoded(),
    body: 'prompt=hello&n=1',
    type: 'application/x-www-form-urlencoded',
  },
])(
  'express: a digest route refuses a parsed $name body without raw bytes',
  async ({ body, parser, type }) => {
    const { method, verify } = methods()
    const mppx = Mppx_express.create({ methods: [method], realm, secretKey })
    const errors: unknown[] = []
    const app = express()
    app.use(parser)
    app.post('/paid', mppx.charge(routeOptions), (req, res) => {
      res.json(req.body)
    })
    app.post('/unbound', mppx.charge({ amount: '1', currency: 'USD' }), (req, res) => {
      res.json(req.body)
    })
    app.use(
      (
        error: unknown,
        _req: express.Request,
        res: express.Response,
        _next: express.NextFunction,
      ) => {
        errors.push(error)
        res.status(500).send('Internal Server Error')
      },
    )
    const server = await listen(app)
    const send = (target: string, headers: Record<string, string> = {}) =>
      fetch(`${server.url}${target}`, {
        body,
        headers: { 'content-type': type, ...headers },
        method: 'POST',
      })

    const issued = await send(path)
    expect(issued.status).toBe(500)
    expect(issued.headers.has('WWW-Authenticate')).toBe(false)
    expect(String(errors[0])).toContain('A route with `digest` needs the request body as sent.')

    // A Credential for a Challenge that binds the client's bytes is refused the same way.
    const challenge = Challenge.from({
      digest: BodyDigest.compute(body),
      intent: 'charge',
      method: 'mock',
      realm,
      request: { amount: '1', currency: 'USD' },
      secretKey,
    })
    const paid = await send(path, {
      Authorization: Credential.serialize({ challenge, payload: { token: 'valid' } }),
    })
    expect(paid.status).toBe(500)
    expect(paid.headers.has('Payment-Receipt')).toBe(false)
    expect(verify).not.toHaveBeenCalled()

    // A route without `digest` still takes a parsed body.
    const unbound = await send('/unbound')
    expect(unbound.status).toBe(402)
    expect(Challenge.fromResponse(unbound).digest).toBeUndefined()
    expect(errors).toHaveLength(2)
  },
)

test('express: a digest route binds no digest to an empty body a parser replaced with {}', async () => {
  const { method } = methods()
  const mppx = Mppx_express.create({ methods: [method], realm, secretKey })
  const app = express()
  app.use(express.json())
  app.post('/paid', mppx.charge(routeOptions), (req, res) => {
    res.json(req.body)
  })
  const server = await listen(app)
  const issued = await fetch(`${server.url}${path}`, {
    body: '',
    headers: { 'content-type': 'application/json' },
    method: 'POST',
  })
  expect(issued.status).toBe(402)
  expect(Challenge.fromResponse(issued).digest).toBeUndefined()

  // `Content-Length: 00` declares an empty body too.
  const { port } = new URL(server.url)
  const padded = await new Promise<{ status: number; challenge: string | undefined }>(
    (resolve, reject) => {
      const req = http.request(
        {
          headers: { 'content-length': '00', 'content-type': 'application/json' },
          host: '127.0.0.1',
          method: 'POST',
          path,
          port,
        },
        (res) => {
          res.resume()
          resolve({
            challenge: res.headers['www-authenticate'] as string | undefined,
            status: res.statusCode!,
          })
        },
      )
      req.on('error', reject)
      req.end()
    },
  )
  expect(padded.status).toBe(402)
  expect(padded.challenge).toBeDefined()
  expect(padded.challenge).not.toContain('digest=')
})

test('express: a composed route drops only a digest offer whose body reached mppx parsed', async () => {
  const { method } = methods()
  const other = Method.toServer(
    Method.from({
      name: 'other',
      intent: 'charge',
      schema: {
        credential: { payload: z.object({ token: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      },
    }),
    { broadcast: vi.fn() as never },
  )
  const mppx = Mppx.create({ methods: [method, other], realm, secretKey })
  const mixed = mppx.compose([method, routeOptions], [other, { amount: '1', currency: 'USD' }])
  const digestOnly = mppx.compose([method, routeOptions])
  const errors: unknown[] = []
  const app = express()
  app.use(express.json())
  app.post('/mixed', payment((() => mixed) as never, {} as never), (req, res) => res.json(req.body))
  app.post('/digest-only', payment((() => digestOnly) as never, {} as never), (req, res) =>
    res.json(req.body),
  )
  app.use(
    (error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      errors.push(error)
      res.status(500).send('Internal Server Error')
    },
  )
  const server = await listen(app)
  const send = (target: string) =>
    fetch(`${server.url}${target}`, {
      body,
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })

  const issued = await send('/mixed')
  expect(issued.status).toBe(402)
  const challenges = Challenge.fromResponseList(issued)
  expect(challenges.map((challenge) => challenge.method)).toEqual(['other'])
  expect(challenges[0]!.digest).toBeUndefined()
  expect(errors).toHaveLength(0)

  // With no other offer left, the route fails as a route with one offer does.
  expect((await send('/digest-only')).status).toBe(500)
  expect(String(errors[0])).toContain('A route with `digest` needs the request body as sent.')
})

test("elysia: a guarded route with parse: 'none' verifies the raw body and query", async () => {
  const { method, verify } = methods()
  const mppx = Mppx_elysia.create({ methods: [method], realm, secretKey })
  const app = new Elysia().guard(mppx.charge({ ...routeOptions, identity: [verifier] }), (app) =>
    app.post('/paid', async ({ request }) => JSON.parse(await request.text()), { parse: 'none' }),
  )
  await expectSignedFlow('http://localhost', verify, (input, init) =>
    app.handle(new Request(input, init)),
  )
})

test.each([true, false])(
  'elysia (aot: %s): a digest route that reads body is refused without a Challenge',
  async (aot) => {
    const { method, verify } = methods()
    const mppx = Mppx_elysia.create({ methods: [method], realm, secretKey })
    const app = new Elysia({ aot }).guard(mppx.charge(routeOptions), (app) =>
      app.post('/paid', ({ body }) => body as Record<string, unknown>),
    )
    const response = await app.handle(
      new Request(`http://localhost${path}`, {
        body,
        headers: { 'content-type': 'application/json' },
        method: 'POST',
      }),
    )
    expect(response.status).toBe(500)
    expect(response.headers.has('WWW-Authenticate')).toBe(false)
    expect(verify).not.toHaveBeenCalled()
  },
)

test('Mppx.toNodeListener: the handler gets the raw body and query', async () => {
  const { method, verify } = methods()
  const mppx = Mppx.create({ methods: [method], realm, secretKey })
  const listener = Mppx.toNodeListener(mppx.charge({ ...routeOptions, identity: [verifier] }))
  const server = await Http.createServer(async (req, res) => {
    const result = await listener(req, res)
    if (result.status === 402) return
    res.setHeader('content-type', 'application/json')
    res.end(body)
  })
  servers.push(server)
  await expectSignedFlow(server.url.replace(/\/$/, ''), verify)
})

/** A TAP prover and verifier that sign and require `@query` and `content-digest`. */
async function tap() {
  const keys = await keyPair()
  const prover = Tap.Client.prover({
    components: ['@method', '@query', 'content-digest'],
    intent: Tap.Constants.intents.payment,
    key: keys,
    keyId: 'agent',
    scope: '*',
  })
  const verifier = Tap.Server.verifier({
    keyResolver: () => keys.publicKey,
    nonceStore: Store.memory(),
    requiredComponents: { payment: ['@query', 'content-digest'] },
  })
  return { prover, verifier }
}

/** Sends a request TAP-signed over `path` and `body`, with a fresh nonce for each call. */
async function tapSend(
  prover: Identity.Prover,
  origin: string,
  handle: (input: string, init: RequestInit) => Promise<Response>,
  options: { authorization?: string; body?: string; target?: string } = {},
) {
  const signed = await prover.prove(
    new Request(`${origin}${path}`, {
      body,
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    }),
    { created: Math.floor(Date.now() / 1_000), nonce: crypto.randomUUID() },
  )
  const headers = new Headers(signed.headers)
  if (options.authorization) headers.set('authorization', options.authorization)
  return handle(`${origin}${options.target ?? path}`, {
    body: options.body ?? body,
    headers,
    method: 'POST',
  })
}

/** Runs a TAP-signed 402 then paid flow, and checks the signature binds the query and body. */
async function expectTapFlow(
  prover: Identity.Prover,
  origin: string,
  verify: ReturnType<typeof vi.fn>,
  handle: (input: string, init: RequestInit) => Promise<Response> = fetch,
) {
  // A query or body other than the one signed does not verify.
  expect((await tapSend(prover, origin, handle, { target: '/paid?a=%20one&b=2' })).status).toBe(401)
  expect((await tapSend(prover, origin, handle, { body: '{"prompt":"hello"}' })).status).toBe(401)

  const issued = await tapSend(prover, origin, handle)
  expect(issued.status).toBe(402)
  const challenge = Challenge.fromResponse(issued)
  const authorization = Credential.serialize({ challenge, payload: { token: 'valid' } })
  const paid = await tapSend(prover, origin, handle, { authorization })
  expect(paid.status).toBe(200)
  expect(paid.headers.has('Payment-Receipt')).toBe(true)
  expect(verify).toHaveBeenCalledTimes(1)
}

/** An Express app for TAP: it listens first, since signed requests need `allowedHosts`. */
async function tapExpress(method: ReturnType<typeof methods>['method']) {
  const app = express()
  const server = await listen(app)
  const mppx = Mppx_express.create({
    allowedHosts: [new URL(server.url).host],
    methods: [method],
    realm,
    secretKey,
  })
  return { app, mppx, server }
}

test('tap: express with a body parser verify callback verifies @query and Content-Digest', async () => {
  const { method, verify } = methods()
  const { prover, verifier } = await tap()
  const { app, mppx, server } = await tapExpress(method)
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        ;(req as { rawBody?: Buffer }).rawBody = buf
      },
    }),
  )
  app.post('/paid', mppx.charge({ ...routeOptions, identity: [verifier] }), (req, res) => {
    res.json(req.body)
  })
  await expectTapFlow(prover, server.url, verify)
})

test('tap: express.raw() verifies @query and Content-Digest', async () => {
  const { method, verify } = methods()
  const { prover, verifier } = await tap()
  const { app, mppx, server } = await tapExpress(method)
  app.post(
    '/paid',
    express.raw({ type: '*/*' }),
    mppx.charge({ ...routeOptions, identity: [verifier] }),
    (_req, res) => {
      res.json({})
    },
  )
  await expectTapFlow(prover, server.url, verify)
})

test.each([
  ['a parsed body without raw bytes', [express.json()]],
  ['no body parser', []],
])('tap: express refuses to check a Content-Digest with %s', async (_, parsers) => {
  const { method, verify } = methods()
  const { prover, verifier } = await tap()
  const { app, mppx, server } = await tapExpress(method)
  const errors: unknown[] = []
  app.post(
    '/paid',
    ...parsers,
    mppx.charge({ amount: '1', currency: 'USD', identity: [verifier] }),
    (_req, res) => {
      res.json({})
    },
  )
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: unknown) => {
    errors.push(error)
    res.status(500).end()
  })
  const response = await tapSend(prover, server.url, fetch)
  expect(response.status).toBe(500)
  expect(response.headers.has('WWW-Authenticate')).toBe(false)
  expect(String(errors[0])).toContain('A signature covering Content-Digest cannot be checked')
  expect(verify).not.toHaveBeenCalled()
})

/** Sends a GET with a body, which Fetch cannot, TAP-signed over an empty Content-Digest. */
async function tapGetWithBody(origin: string, prover: Identity.Prover) {
  const signed = await prover.prove(new Request(`${origin}${path}`), {
    created: Math.floor(Date.now() / 1_000),
    nonce: crypto.randomUUID(),
  })
  const { host, hostname, port } = new URL(origin)
  return new Promise<number>((resolve, reject) => {
    const request = http.request(
      {
        headers: { ...Object.fromEntries(signed.headers), 'content-length': '7', host },
        hostname,
        method: 'GET',
        path,
        port,
      },
      (response) => {
        response.resume()
        resolve(response.statusCode!)
      },
    )
    request.on('error', reject)
    request.end('payload')
  })
}

/** A TAP prover and verifier that sign and require `content-digest`, without `@method`. */
async function tapDigest() {
  const keys = await keyPair()
  const prover = Tap.Client.prover({
    components: ['content-digest'],
    intent: Tap.Constants.intents.browse,
    key: keys,
    keyId: 'agent',
    scope: '*',
  })
  const verifier = Tap.Server.verifier({
    keyResolver: () => keys.publicKey,
    nonceStore: Store.memory(),
    requiredComponents: { browse: ['content-digest'] },
  })
  return { prover, verifier }
}

test('tap: express refuses to check a Content-Digest over a GET body it drops', async () => {
  const { method, verify } = methods()
  const { prover, verifier } = await tapDigest()
  const { app, mppx, server } = await tapExpress(method)
  app.use(express.raw({ type: '*/*' }))
  app.get(
    '/paid',
    mppx.charge({ amount: '1', currency: 'USD', identity: [verifier] }),
    (_, res) => {
      res.end()
    },
  )
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: unknown) => {
    res.status(500).end()
  })
  expect(await tapGetWithBody(server.url, prover)).toBe(500)
  expect(verify).not.toHaveBeenCalled()
})

test('tap: Mppx.toNodeListener refuses to check a Content-Digest over a GET body it drops', async () => {
  const { method, verify } = methods()
  const { prover, verifier } = await tapDigest()
  const mppx = Mppx.create({ methods: [method], realm, secretKey })
  const handler = mppx.charge({ amount: '1', currency: 'USD', identity: [verifier] })
  const toListener = (host: string) => Mppx.toNodeListener(handler, { allowedHosts: [host] })
  let listener: ReturnType<typeof toListener> | undefined
  const server = await Http.createServer(async (req, res) => {
    try {
      const result = await listener!(req, res)
      if (result.status === 402) return
      res.end()
    } catch {
      res.statusCode = 500
      res.end()
    }
  })
  servers.push(server)
  listener = toListener(new URL(server.url).host)
  expect(await tapGetWithBody(server.url.replace(/\/$/, ''), prover)).toBe(500)
  expect(verify).not.toHaveBeenCalled()
})

test('tap: elysia refuses to check a Content-Digest over a body it parsed', async () => {
  const { method, verify } = methods()
  const { prover, verifier } = await tap()
  const mppx = Mppx_elysia.create({ methods: [method], realm, secretKey })
  const app = new Elysia().guard(
    mppx.charge({ amount: '1', currency: 'USD', identity: [verifier] }),
    (app) => app.post('/paid', ({ body }) => body as Record<string, unknown>),
  )
  const response = await tapSend(prover, 'http://localhost', (input, init) =>
    app.handle(new Request(input, init)),
  )
  expect(response.status).toBe(500)
  expect(response.headers.has('WWW-Authenticate')).toBe(false)
  expect(verify).not.toHaveBeenCalled()
})

test("tap: elysia with parse: 'none' verifies @query and Content-Digest", async () => {
  const { method, verify } = methods()
  const { prover, verifier } = await tap()
  const mppx = Mppx_elysia.create({ methods: [method], realm, secretKey })
  const app = new Elysia().guard(mppx.charge({ ...routeOptions, identity: [verifier] }), (app) =>
    app.post('/paid', async ({ request }) => JSON.parse(await request.text()), { parse: 'none' }),
  )
  await expectTapFlow(prover, 'http://localhost', verify, (input, init) =>
    app.handle(new Request(input, init)),
  )
})

test('tap: Mppx.toNodeListener verifies @query and Content-Digest', async () => {
  const { method, verify } = methods()
  const { prover, verifier } = await tap()
  const mppx = Mppx.create({ methods: [method], realm, secretKey })
  const handler = mppx.charge({ ...routeOptions, identity: [verifier] })
  const toListener = (host: string) => Mppx.toNodeListener(handler, { allowedHosts: [host] })
  let listener: ReturnType<typeof toListener> | undefined
  const server = await Http.createServer(async (req, res) => {
    const result = await listener!(req, res)
    if (result.status === 402) return
    res.end()
  })
  servers.push(server)
  listener = toListener(new URL(server.url).host)
  await expectTapFlow(prover, server.url.replace(/\/$/, ''), verify)
})
