import * as fs from 'node:fs'
import type * as http from 'node:http'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { tempo as tempoMainnet, tempoModerato } from 'viem/tempo/chains'
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vp/test'
import * as Http from '~test/Http.js'

import * as Challenge from '../Challenge.js'
import * as Constants from '../Constants.js'
import * as Receipt from '../Receipt.js'
import { validateRealmMatchesHost } from '../validation/challenge.js'
import { missingDiscoverySuggestion } from '../validation/messages.js'

// Keep validate tests out of JSON mode by default, even when the suite runs inside an agent.
const isAgentEnvironmentMock = vi.fn(() => false)
const getBalanceMock = vi.fn(async () => ({ amount: 1_000_000n }))
const getMetadataMock = vi.fn(async () => ({ decimals: 6, symbol: 'PathUSD' }))
const readContractMock = vi.fn(async (_client: unknown, parameters: { functionName: string }) => {
  if (parameters.functionName === 'balanceOf') return 1_000_000n
  if (parameters.functionName === 'decimals') return 6
  if (parameters.functionName === 'symbol') return 'USDC'
  throw new Error(`unexpected contract read: ${parameters.functionName}`)
})

// Installed CLI skills must not append host-specific notices to captured JSON.
const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-validate-'))
beforeAll(() => vi.stubEnv('XDG_DATA_HOME', dataHome))
afterAll(() => {
  vi.unstubAllEnvs()
  fs.rmSync(dataHome, { recursive: true, force: true })
})

// Keep CLI orchestration tests independent of the public Tempo RPC and faucet.
vi.doMock('viem/tempo', async () => {
  const actual = await vi.importActual<typeof import('viem/tempo')>('viem/tempo')
  return {
    ...actual,
    Actions: {
      ...actual.Actions,
      faucet: { ...actual.Actions.faucet, fund: vi.fn(async () => []) },
      // The payment step reads the payer's fee-token preference: none.
      fee: { ...actual.Actions.fee, getUserToken: vi.fn(async () => null) },
      token: {
        ...actual.Actions.token,
        getBalance: getBalanceMock,
        getMetadata: getMetadataMock,
      },
    },
  }
})

vi.doMock('viem/actions', async () => {
  const actual = await vi.importActual<typeof import('viem/actions')>('viem/actions')
  return {
    ...actual,
    prepareTransactionRequest: vi.fn(async () => ({})),
    readContract: readContractMock,
    signTransaction: vi.fn(async () => '0xdeadbeef'),
  }
})

// The signer above returns a placeholder; `Charge.signed.test.ts` covers this check.
vi.doMock('../tempo/Charge.js', async () => ({
  ...(await vi.importActual<typeof import('../tempo/Charge.js')>('../tempo/Charge.js')),
  assertSigned: () => {},
}))

vi.doMock('./utils.js', async () => {
  const actual = await vi.importActual<typeof import('./utils.js')>('./utils.js')
  return {
    ...actual,
    isAgentEnvironment: isAgentEnvironmentMock,
  }
})

// Auto-cleanup for test servers
const servers: Http.TestServer[] = []
afterEach(() => {
  servers.forEach((s) => s.close())
  servers.length = 0
  isAgentEnvironmentMock.mockReturnValue(false)
  getBalanceMock.mockReset()
  getBalanceMock.mockResolvedValue({ amount: 1_000_000n })
  getMetadataMock.mockReset()
  getMetadataMock.mockResolvedValue({ decimals: 6, symbol: 'PathUSD' })
  readContractMock.mockClear()
})

async function testServer(handler: http.RequestListener) {
  const s = await Http.createServer(handler)
  servers.push(s)
  return s
}

async function serve(argv: string[]) {
  const { default: validate } = await import('./validate/index.js')
  let output = ''
  let exitCode: number | undefined
  const origLog = console.log
  const origStdout = process.stdout.write
  const origStderr = process.stderr.write
  console.log = (...args: unknown[]) => {
    output += `${args.map(String).join(' ')}\n`
  }
  process.stdout.write = ((chunk: unknown) => {
    output += typeof chunk === 'string' ? chunk : String(chunk)
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: unknown) => {
    output += typeof chunk === 'string' ? chunk : String(chunk)
    return true
  }) as typeof process.stderr.write
  try {
    const { Cli } = await import('incur')
    const cli = Cli.create('mppx', {})
    cli.command(validate)
    if (argv[0] === 'inspect') cli.command((await import('./validate/inspect.js')).default)
    await cli.serve(argv, {
      stdout(s: string) {
        output += s
      },
      exit(code: number) {
        exitCode = code
      },
    })
  } finally {
    console.log = origLog
    process.stdout.write = origStdout
    process.stderr.write = origStderr
  }
  return { output, exitCode }
}

function makeChallenge(overrides?: Partial<Challenge.Challenge>) {
  return {
    id: 'test-id-123',
    realm: 'localhost',
    method: 'tempo',
    intent: 'charge',
    request: {
      amount: '10000',
      currency: '0x20c0000000000000000000000000000000000000',
      recipient: '0x1234567890123456789012345678901234567890',
      methodDetails: { chainId: 42431 },
    },
    expires: new Date(Date.now() + 300_000).toISOString(),
    ...overrides,
  } as Challenge.Challenge
}

function makeDiscoveryDoc(
  endpoints: Record<string, { method?: string; amount?: string; requestBody?: unknown }> = {},
) {
  const paths: Record<string, unknown> = {}
  for (const [path, opts] of Object.entries(endpoints)) {
    const op: Record<string, unknown> = {
      'x-payment-info': { method: 'tempo', intent: 'charge', amount: opts.amount ?? '10000' },
      responses: { '402': { description: 'Payment required' } },
    }
    if (opts.requestBody) op.requestBody = opts.requestBody
    paths[path] = { [opts.method?.toLowerCase() ?? 'post']: op }
  }
  return JSON.stringify({ openapi: '3.1.0', info: { title: 'Test', version: '1.0.0' }, paths })
}

async function mppServer(
  challenge: Challenge.Challenge,
  opts?: { errorStatus?: number; postPaymentStatus?: number; llms?: boolean; sse?: string },
) {
  return testServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost')
    if (url.pathname === '/llms.txt') {
      res.writeHead(opts?.llms === false ? 404 : 200, { 'Content-Type': 'text/plain' })
      res.end('# Test API\n\nPayment API documentation.')
      return
    }
    if (url.pathname === '/openapi.json') {
      res.setHeader('Content-Type', 'application/json')
      res.end(makeDiscoveryDoc({ '/api/test': {} }))
      return
    }
    const hasAuth = req.headers[Challenge.credentialHeader(challenge).toLowerCase()]
    if (hasAuth && hasAuth !== `${Constants.Schemes.payment} dGhpcyBpcyBnYXJiYWdl`) {
      const status = opts?.postPaymentStatus ?? 200
      if (opts?.sse !== undefined) {
        res.writeHead(status, { 'content-type': 'text/event-stream' })
        res.end(opts.sse)
        return
      }
      const receipt = Receipt.serialize({
        method: 'tempo',
        status: 'success',
        reference: '0x' + 'ab'.repeat(32),
        timestamp: new Date().toISOString(),
      })
      res.writeHead(status, {
        [Constants.Headers.paymentReceipt]: receipt,
        'content-type': 'application/json',
      })
      res.end(JSON.stringify({ result: 'ok' }))
    } else if (hasAuth) {
      const errorStatus = opts?.errorStatus ?? 402
      if (errorStatus === 402) {
        res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
      } else {
        res.writeHead(errorStatus)
      }
      res.end()
    } else {
      res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
      res.end()
    }
  })
}

describe('validate: discovery', () => {
  test('reports missing llms.txt as suggested without failing', async () => {
    const challenge = makeChallenge()
    challenge.request.methodDetails = { chainId: 4217 }
    const server = await mppServer(challenge, { llms: false })
    const { output, exitCode } = await serve(['validate', server.url, '--outputJson'])
    const result = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1))

    expect(exitCode ?? 0).toBe(0)
    expect(result.discovery.checks).toContainEqual(
      expect.objectContaining({ label: 'llms.txt found and nonempty', severity: 'suggested' }),
    )
    expect(result.summary.suggested).toBe(1)
    expect(result.summary.failed).toBe(0)
  })

  test('succeeds with valid discovery doc', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge())
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Document found and parseable')
    expect(output).toContain('Valid OpenAPI structure')
    expect(output).toContain('Paid endpoints found')
  })

  test('reports missing discovery doc', { timeout: 15_000 }, async () => {
    const server = await testServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const { output, exitCode } = await serve(['validate', server.url])
    expect(exitCode).toBe(1)
    for (const line of missingDiscoverySuggestion.split('\n').filter(Boolean))
      expect(output).toContain(line)
  })

  test('strips /openapi.json from input URL', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge())
    const { output } = await serve(['validate', `${server.url}/openapi.json`])
    expect(output).toContain('Document found and parseable')
  })

  test('discovers openapi.json at root when subpath given', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge())
    const { output } = await serve(['validate', `${server.url}/mpp`])
    expect(output).toContain('Document found and parseable')
  })

  test('reports invalid JSON', { timeout: 15_000 }, async () => {
    const server = await testServer((req, res) => {
      if (req.url?.includes('openapi.json')) {
        res.setHeader('Content-Type', 'application/json')
        res.end('not json{{{')
      } else {
        res.writeHead(404)
        res.end()
      }
    })
    const { output, exitCode } = await serve(['validate', server.url])
    expect(exitCode).toBe(1)
    expect(output).toContain('Invalid JSON')
  })

  test('handles no paid endpoints in discovery', { timeout: 15_000 }, async () => {
    const server = await testServer((req, res) => {
      if (req.url?.includes('openapi.json')) {
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            openapi: '3.1.0',
            info: { title: 'T', version: '1' },
            paths: { '/health': { get: { responses: { '200': {} } } } },
          }),
        )
      } else {
        res.writeHead(200)
        res.end()
      }
    })
    const { output, exitCode } = await serve(['validate', server.url])
    expect(exitCode).toBe(1)
    expect(output).toContain('Paid endpoints found (No endpoints with x-payment-info)')
    expect(output).toContain('Use --endpoint to specify endpoints manually.')
  })

  test('falls back to 402 response heuristic', { timeout: 15_000 }, async () => {
    const challenge = makeChallenge()
    const server = await testServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/openapi.json') {
        res.setHeader('Content-Type', 'application/json')
        res.end(
          JSON.stringify({
            openapi: '3.1.0',
            info: { title: 'T', version: '1' },
            paths: {
              '/api/data': { get: { responses: { '402': { description: 'Payment required' } } } },
            },
          }),
        )
      } else {
        res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
        res.end()
      }
    })
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Paid endpoints found')
    expect(output).toContain('Challenge parseable')
  })
})

test('funds the operator and handles the testnet session response', async () => {
  const { Actions } = await import('viem/tempo')
  const { Credential, Method, z } = await import('../index.js')
  const MethodResponse = await import('../client/internal/MethodResponse.js')
  const Tempo = await import('../tempo/client/index.js')
  const fund = vi.mocked(Actions.faucet.fund)
  fund.mockClear()

  const method = Method.toClient(
    Method.from({
      name: 'tempo',
      intent: 'session',
      schema: {
        credential: { payload: z.object({}) },
        request: z.object({ amount: z.string() }),
      },
    }),
    {
      async createCredential({ challenge }) {
        return Credential.serialize({ challenge, payload: {} })
      },
    },
  )
  const sessionReceipt = {
    acceptedCumulative: '1000',
    challengeId: 'challenge',
    channelId: `0x${'11'.repeat(32)}`,
    intent: 'session',
    method: 'tempo',
    reference: `0x${'11'.repeat(32)}`,
    spent: '1000',
    status: 'success',
    timestamp: new Date().toISOString(),
  }
  const sse = (body: string) =>
    new Response(body, { headers: { 'content-type': 'Text/Event-Stream' } })
  const handleResponse = vi.fn(() =>
    sse(`data: {}\n\nevent: payment-receipt\ndata: ${JSON.stringify(sessionReceipt)}\n\n`),
  )
  MethodResponse.register(method, handleResponse)
  const methods = vi.spyOn(Tempo, 'tempo').mockReturnValue([method] as never)

  const operator = '0x1234567890123456789012345678901234567890'
  const challenge = makeChallenge({ intent: 'session' })
  challenge.request.methodDetails = { chainId: tempoModerato.id, operator }
  const server = await mppServer(challenge)

  try {
    const { output, exitCode } = await serve(['validate', server.url])

    expect(fund).toHaveBeenCalledTimes(2)
    expect(fund).toHaveBeenCalledWith(expect.objectContaining({ chain: tempoModerato }), {
      account: operator,
    })
    expect(handleResponse).toHaveBeenCalledOnce()
    expect(output).toContain('Payment: successful')
    expect(output).toContain('Payment receipt in event stream')
    expect(exitCode ?? 0).toBe(0)

    handleResponse.mockImplementation(() => sse('data: {}\n\n'))
    const missing = await serve(['validate', server.url])
    expect(missing.output).toContain('Payment receipt in event stream')
    expect(missing.exitCode).toBe(1)

    handleResponse.mockImplementation(
      () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
    )
    const plain = await serve(['validate', server.url])
    expect(plain.output).toContain('Payment-Receipt header present')
    expect(plain.exitCode).toBe(1)

    // The session client consumes the stream and strips the receipt event; validate sees the
    // receipt as the client reads it, including lone-CR line endings.
    handleResponse.mockImplementation((async ({ response }: { response: Response }) => {
      await response.text()
      return sse('data: {}\n\n')
    }) as never)
    const streamed = await mppServer(challenge, {
      sse: `data: {}\r\revent: payment-receipt\rdata: ${JSON.stringify(sessionReceipt)}\r\r`,
    })
    const stripped = await serve(['validate', streamed.url])
    expect(stripped.output).toContain('Payment receipt in event stream')
    expect(stripped.exitCode ?? 0).toBe(0)

    const unpaid = await mppServer(challenge, { sse: 'data: {}\r\r' })
    const absent = await serve(['validate', unpaid.url])
    expect(absent.output).toContain('Payment receipt in event stream')
    expect(absent.exitCode).toBe(1)
  } finally {
    methods.mockRestore()
  }
})

describe('validate: faucet balance polling', () => {
  test.each([1, 3, 10])('waits for %i balance polls without real delays', async (attempts) => {
    for (let attempt = 1; attempt < attempts; attempt++)
      getBalanceMock.mockResolvedValueOnce({ amount: 0n })
    const server = await mppServer(makeChallenge())

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const result = serve(['validate', server.url])
    try {
      await vi.waitFor(() => expect(getBalanceMock).toHaveBeenCalled())
      await vi.advanceTimersByTimeAsync((attempts - 1) * 500)
    } finally {
      vi.useRealTimers()
      await result
    }
    const { exitCode } = await result
    expect(exitCode ?? 0).toBe(0)
    // After the funded balance appears, the payment step reads it once more.
    expect(getBalanceMock).toHaveBeenCalledTimes(attempts + 1)
  })
})

describe('validate: challenge', () => {
  test('validates correct MPP challenge', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge())
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Challenge parseable (tempo/charge)')
    expect(output).toContain('Challenge has id')
    expect(output).toContain('Challenge has realm')
    expect(output).toContain('Valid recipient address')
    expect(output).toContain('Valid currency address (testnet)')
    expect(output).toContain('Amount is valid integer string')
  })

  test('fails on expired challenge', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge({ expires: '2020-01-01T00:00:00Z' }))
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Challenge expires in the future (Expired at 2020-01-01T00:00:00Z)')
    expect(output).toContain('The expires timestamp must be in the future')
  })

  test('fails on realm mismatch without attempting payment', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge({ realm: 'other.example.com' }))
    const { output, exitCode } = await serve(['validate', server.url, '--outputJson'])
    const result = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1))

    expect(exitCode).toBe(1)
    expect(result.endpoints[0].challenge).toContainEqual(
      expect.objectContaining({
        detail: 'realm="other.example.com" vs host="localhost"',
        label: 'Realm matches server hostname',
        severity: 'fail',
      }),
    )
    expect(result.endpoints[0].payment).toEqual([])
  })

  test('accepts hostname realms with different casing', () => {
    const results: Parameters<typeof validateRealmMatchesHost>[2] = []
    validateRealmMatchesHost([makeChallenge({ realm: 'LOCALHOST' })], 'localhost', results)

    expect(results).toContainEqual(
      expect.objectContaining({ label: 'Realm matches server hostname', severity: 'pass' }),
    )
  })

  test('rejects an empty realm', () => {
    const results: Parameters<typeof validateRealmMatchesHost>[2] = []
    validateRealmMatchesHost([makeChallenge({ realm: '' })], 'localhost', results)

    expect(results).toContainEqual(
      expect.objectContaining({
        detail: 'realm="" vs host="localhost"',
        label: 'Realm matches server hostname',
        severity: 'fail',
      }),
    )
  })

  test('rejects a changed realm on the fresh payment challenge', { timeout: 15_000 }, async () => {
    const initial = makeChallenge()
    const changed = makeChallenge({ id: 'changed-id', realm: 'other.example.com' })
    let challengeRequests = 0
    let paymentAttempted = false
    const server = await testServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/llms.txt') {
        res.writeHead(200, { 'Content-Type': 'text/plain' })
        res.end('# Test API')
        return
      }
      if (url.pathname === '/openapi.json') {
        res.setHeader('Content-Type', 'application/json')
        res.end(makeDiscoveryDoc({ '/api/test': {} }))
        return
      }
      const authorization = req.headers.authorization
      if (authorization && authorization !== `${Constants.Schemes.payment} dGhpcyBpcyBnYXJiYWdl`)
        paymentAttempted = true
      const challenge = challengeRequests++ === 0 ? initial : changed
      res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
      res.end()
    })

    const { output } = await serve(['validate', server.url, '--outputJson'])
    const result = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1))

    expect(result.endpoints[0].payment).toContainEqual(
      expect.objectContaining({ label: 'Realm matches server hostname', severity: 'fail' }),
    )
    expect(paymentAttempted).toBe(false)
  })

  test('reports a changed fresh realm through the result callback', async () => {
    const changed = makeChallenge({ realm: 'other.example.com' })
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(null, {
        status: 402,
        headers: { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(changed) },
      }),
    )
    const onResults = vi.fn()
    const { validatePaymentFlow } = await import('./validate/payment.js')

    try {
      await validatePaymentFlow('https://localhost', { path: '/', method: 'GET' }, false, {
        onResults,
        silent: true,
      })

      expect(onResults).toHaveBeenCalledWith([
        expect.objectContaining({ label: 'Realm matches server hostname', severity: 'fail' }),
      ])
    } finally {
      fetch.mockRestore()
    }
  })

  test('fails on invalid recipient address', { timeout: 15_000 }, async () => {
    const challenge = makeChallenge()
    ;(challenge.request as Record<string, unknown>).recipient = 'not-an-address'
    const server = await mppServer(challenge)
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Valid recipient address (Got: not-an-address)')
    expect(output).toContain('Set request.recipient to a valid 0x-prefixed 40-hex-char address')
  })

  test('fails on invalid amount', { timeout: 15_000 }, async () => {
    const challenge = makeChallenge()
    ;(challenge.request as Record<string, unknown>).amount = '12.5'
    const server = await mppServer(challenge)
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Amount is valid integer string (Got: 12.5)')
    expect(output).toContain('request.amount must be a string of digits')
  })

  test('detects non-MPP endpoint (x402)', { timeout: 15_000 }, async () => {
    const server = await testServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/openapi.json') {
        res.setHeader('Content-Type', 'application/json')
        res.end(makeDiscoveryDoc({ '/api/test': {} }))
      } else {
        res.writeHead(402, { 'payment-required': 'eyJ0ZXN0IjoxfQ==' })
        res.end()
      }
    })
    const { output, exitCode } = await serve(['validate', server.url])
    expect(output).toContain('Not an MPP endpoint')
    expect(output).toContain('x402 protocol detected')
    expect(output).toContain('x402 payment challenge')
    expect(exitCode).toBe(1)
  })

  test('skips 200 response', { timeout: 15_000 }, async () => {
    const server = await testServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/openapi.json') {
        res.setHeader('Content-Type', 'application/json')
        res.end(makeDiscoveryDoc({ '/api/test': { method: 'GET' } }))
      } else {
        res.writeHead(200)
        res.end('ok')
      }
    })
    const { output } = await serve(['validate', server.url])
    expect(output).toContain(
      'Returns 402 without credentials (Got 200 (endpoint may not require payment in all cases))',
    )
  })

  test('skips 401 as auth-gated', { timeout: 15_000 }, async () => {
    const server = await testServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/openapi.json') {
        res.setHeader('Content-Type', 'application/json')
        res.end(makeDiscoveryDoc({ '/api/test': {} }))
      } else {
        res.writeHead(401)
        res.end()
      }
    })
    const { output } = await serve(['validate', server.url])
    expect(output).toContain(
      'Returns 402 without credentials (Got 401 (endpoint requires auth before payment gate))',
    )
  })

  test('retries with body on 400', { timeout: 15_000 }, async () => {
    const challenge = makeChallenge()
    const doc = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'T', version: '1' },
      paths: {
        '/api/test': {
          post: {
            'x-payment-info': { method: 'tempo', intent: 'charge', amount: '10000' },
            responses: { '402': {} },
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['q'],
                    properties: { q: { type: 'string', example: 'hello' } },
                  },
                },
              },
            },
          },
        },
      },
    })
    let requestCount = 0
    const server = await testServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/openapi.json') {
        res.setHeader('Content-Type', 'application/json')
        res.end(doc)
      } else {
        requestCount++
        const hasAuth = req.headers[Challenge.credentialHeader(challenge).toLowerCase()]
        if (hasAuth) {
          res.writeHead(402, {
            [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge),
          })
          res.end()
        } else if (requestCount === 1) {
          res.writeHead(400)
          res.end()
        } else {
          res.writeHead(402, {
            [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge),
          })
          res.end()
        }
      }
    })
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Challenge parseable')
    expect(requestCount).toBeGreaterThan(1)
  })
})

describe('validate: error handling', () => {
  test('passes when malformed credential returns 402', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge())
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Malformed credential returns 402 (not 500)')
  })

  test('fails when malformed credential returns 500', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge(), { errorStatus: 500 })
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Malformed credential returns 402 (Got 500 (server error))')
    expect(output).toContain(
      'When the Authorization header contains an invalid credential, respond with 402 (not 500)',
    )
  })

  test('warns when malformed credential returns other status', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge(), { errorStatus: 422 })
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Malformed credential returns 402 (Got 422)')
    expect(output).toContain('Returning 422 prevents the client from retrying with a valid payment')
  })
  test(
    'fails a challenge that selects an unsupported credential header',
    { timeout: 15_000 },
    async () => {
      const challenge = Challenge.serialize(makeChallenge())
      const server = await testServer((_req, res) => {
        res.writeHead(402, {
          [Constants.Headers.wwwAuthenticate]: `${challenge}, header="X-Payment"`,
        })
        res.end()
      })
      const { output } = await serve(['validate', server.url, '--endpoint', 'POST:/api/test'])
      expect(output).toContain('Unsupported credential header')
    },
  )

  test(
    'fails a challenge that selects an unsupported credential header next to a valid one',
    { timeout: 15_000 },
    async () => {
      const valid = Challenge.serialize(makeChallenge())
      const unsupported = `${Challenge.serialize(makeChallenge({ id: 'unsupported' }))}, header="X-Payment"`
      const server = await testServer((_req, res) => {
        res.writeHead(402, {
          [Constants.Headers.wwwAuthenticate]: `${unsupported}, ${valid}`,
        })
        res.end()
      })
      const { output } = await serve(['validate', server.url, '--endpoint', 'POST:/api/test'])
      expect(output).toContain(
        '1 of 2 challenges select a credential header other than Payment-Authorization',
      )
    },
  )

  test('names the probed credential header in the hint', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge({ header: 'Payment-Authorization' }), {
      errorStatus: 500,
    })
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('When the Payment-Authorization header contains an invalid credential')
  })

  test(
    'sends -H headers and the Challenge credential header with the malformed Credential',
    { timeout: 15_000 },
    async () => {
      const challenge = makeChallenge({ header: 'Payment-Authorization' })
      const garbage = `${Constants.Schemes.payment} dGhpcyBpcyBnYXJiYWdl`
      const probes: http.IncomingHttpHeaders[] = []
      const server = await testServer((req, res) => {
        const url = new URL(req.url!, 'http://localhost')
        if (url.pathname === '/openapi.json') {
          res.setHeader('Content-Type', 'application/json')
          res.end(makeDiscoveryDoc({ '/api/test': {} }))
          return
        }
        if (req.headers['x-api-key'] !== 'secret') {
          res.writeHead(401)
          res.end()
          return
        }
        if (req.headers['payment-authorization'] === garbage) probes.push(req.headers)
        res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
        res.end()
      })
      const { output } = await serve(['validate', server.url, '-H', 'X-Api-Key: secret'])
      expect(output).toContain('Malformed credential returns 402 (not 500)')
      expect(probes).toHaveLength(1)
      expect(probes[0]!.authorization).toBeUndefined()
    },
  )
})

describe('validate: --endpoint flag', () => {
  test('validates a route URL directly without discovery', { timeout: 15_000 }, async () => {
    const challenge = makeChallenge()
    const paths: string[] = []
    const server = await testServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      paths.push(`${req.method} ${url.pathname}`)
      if (url.pathname !== '/paid') {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
      res.end()
    })
    const { output } = await serve(['validate', `${server.url}/paid`, '--outputJson'])
    const result = JSON.parse(output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1))
    expect(result.discovery.direct).toBe(true)
    expect(result.discovery.checks).toContainEqual(
      expect.objectContaining({ label: 'Document found', severity: 'warn' }),
    )
    expect(result.endpoints[0]).toMatchObject({ method: 'GET', path: '/paid' })
    expect(result.endpoints[0].challenge).toContainEqual(
      expect.objectContaining({ label: 'Challenge parseable', severity: 'pass' }),
    )
    expect(result.suggestions).not.toContain(missingDiscoverySuggestion)
    expect(paths).toContain('GET /paid')
  })

  test('keeps the route URL query when validating directly', { timeout: 15_000 }, async () => {
    const challenge = makeChallenge()
    const urls: string[] = []
    const server = await testServer((req, res) => {
      urls.push(req.url!)
      if (!req.url!.startsWith('/paid')) {
        res.writeHead(404)
        res.end()
        return
      }
      res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
      res.end()
    })
    await serve(['validate', `${server.url}/paid?sku=123`, '--outputJson'])
    expect(urls).toContain('/paid?sku=123')
  })

  test(
    'fails a directly validated route with no Payment challenge',
    { timeout: 15_000 },
    async () => {
      const server = await testServer((_req, res) => {
        res.writeHead(_req.url === '/health' ? 200 : 404)
        res.end()
      })
      const { exitCode } = await serve(['validate', `${server.url}/health`, '--outputJson'])
      expect(exitCode).toBe(1)
    },
  )

  test('checks discovery even with --endpoint', { timeout: 15_000 }, async () => {
    const challenge = makeChallenge()
    const server = await testServer((_req, res) => {
      res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
      res.end()
    })
    const { output } = await serve(['validate', server.url, '--endpoint', 'POST:/api/test'])
    expect(output).toContain('Discovery (/openapi.json)')
    // Discovery fails (server only returns 402) but doesn't block --endpoint testing
    expect(output).toContain('Document found')
    expect(output).toContain('Challenge parseable')
  })

  test('uses --body directly with --endpoint', { timeout: 15_000 }, async () => {
    const challenge = makeChallenge()
    const bodies: string[] = []
    const server = await testServer((req, res) => {
      let body = ''
      req.on('data', (chunk) => {
        body += chunk
      })
      req.on('end', () => {
        bodies.push(body)
        res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
        res.end()
      })
    })
    await serve(['validate', server.url, '--endpoint', 'POST:/api/test', '--body', '{"test":true}'])
    // Challenge phase: bare request first (no body)
    expect(bodies[0]).toBe('')
    // Payment phase: sends body with the credential request
    const paymentRequest = bodies.find((b) => b === '{"test":true}')
    expect(paymentRequest).toBe('{"test":true}')
  })
})

describe('validate: no MPP endpoints', () => {
  test('exits non-zero when all endpoints are x402', { timeout: 15_000 }, async () => {
    const server = await testServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/openapi.json') {
        res.setHeader('Content-Type', 'application/json')
        res.end(makeDiscoveryDoc({ '/api/a': {}, '/api/b': {} }))
      } else {
        res.writeHead(402, { 'payment-required': 'eyJ0ZXN0IjoxfQ==' })
        res.end()
      }
    })
    const { output, exitCode } = await serve(['validate', server.url])
    expect(exitCode).toBe(1)
    expect(output).toContain('No MPP endpoints found.')
    expect(output).toContain('This server may use x402 or another payment protocol.')
  })

  test('shows auth-gated message when all return 401', { timeout: 15_000 }, async () => {
    const server = await testServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/openapi.json') {
        res.setHeader('Content-Type', 'application/json')
        res.end(makeDiscoveryDoc({ '/api/a': {}, '/api/b': {} }))
      } else {
        res.writeHead(401)
        res.end()
      }
    })
    const { output, exitCode } = await serve(['validate', server.url])
    expect(exitCode).toBe(1)
    expect(output).toContain(
      'Could not reach payment gate on any endpoint (all returned 401/403/200).',
    )
    expect(output).toContain('The server may require authentication before payment.')
  })

  test(
    'mixed: some MPP, some not -- does not show "no MPP" message',
    { timeout: 15_000 },
    async () => {
      const challenge = makeChallenge()
      const server = await testServer((req, res) => {
        const url = new URL(req.url!, 'http://localhost')
        if (url.pathname === '/openapi.json') {
          res.setHeader('Content-Type', 'application/json')
          res.end(makeDiscoveryDoc({ '/api/paid': {}, '/api/free': {} }))
        } else if (url.pathname === '/api/paid') {
          res.writeHead(402, {
            [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge),
          })
          res.end()
        } else {
          res.writeHead(402, { 'payment-required': 'eyJ0ZXN0IjoxfQ==' })
          res.end()
        }
      })
      const { output } = await serve(['validate', server.url])
      expect(output).toContain('Challenge parseable')
      expect(output).toContain('Not an MPP endpoint')
      expect(output).not.toContain('No MPP endpoints found')
    },
  )
})

describe('validate: summary', () => {
  test('shows pass count in summary', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge())
    const { output } = await serve(['validate', server.url])
    expect(output).toMatch(/\d+ passed/)
    expect(output).toContain('Summary:')
  })

  test('shows skipped count when endpoints are skipped', { timeout: 15_000 }, async () => {
    const challenge = makeChallenge()
    const server = await testServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/openapi.json') {
        res.setHeader('Content-Type', 'application/json')
        res.end(makeDiscoveryDoc({ '/api/mpp': {}, '/api/free': { method: 'GET' } }))
      } else if (url.pathname === '/api/mpp') {
        res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
        res.end()
      } else {
        res.writeHead(200)
        res.end('ok')
      }
    })
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('skipped')
  })

  test('exits non-zero when there are failures', { timeout: 15_000 }, async () => {
    const server = await mppServer(makeChallenge(), { errorStatus: 500 })
    const { output, exitCode } = await serve(['validate', server.url])
    expect(exitCode).toBe(1)
    expect(output).toContain('failed')
  })
})

describe('validate: multi-challenge', () => {
  function makeStripeChallenge(): Challenge.Challenge {
    return {
      id: 'stripe-id-123',
      realm: 'localhost',
      method: 'stripe',
      intent: 'charge',
      request: {
        amount: '100',
        currency: 'usd',
        methodDetails: {
          networkId: 'profile_test123',
          paymentMethodTypes: ['card'],
        },
      },
      expires: new Date(Date.now() + 300_000).toISOString(),
    } as Challenge.Challenge
  }

  function makeEvmChallenge(): Challenge.Challenge {
    return {
      id: 'evm-id-123',
      realm: 'localhost',
      method: 'evm',
      intent: 'charge',
      request: {
        amount: '10000',
        currency: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        recipient: '0x1234567890123456789012345678901234567890',
        methodDetails: { chainId: 8453, credentialTypes: ['authorization'], decimals: 6 },
      },
      expires: new Date(Date.now() + 300_000).toISOString(),
    } as Challenge.Challenge
  }

  function multiChallengeServer(challenges: Challenge.Challenge[]) {
    const header = challenges.map((c) => Challenge.serialize(c)).join(', ')
    return testServer((req, res) => {
      const url = new URL(req.url!, 'http://localhost')
      if (url.pathname === '/openapi.json') {
        res.setHeader('Content-Type', 'application/json')
        res.end(makeDiscoveryDoc({ '/api/test': {} }))
        return
      }
      res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: header })
      res.end()
    })
  }

  test('parses multiple challenges', { timeout: 15_000 }, async () => {
    const server = await multiChallengeServer([makeChallenge(), makeStripeChallenge()])
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('2 methods: tempo/charge, stripe/charge')
  })

  test('validates Stripe fields', { timeout: 15_000 }, async () => {
    const server = await multiChallengeServer([makeStripeChallenge()])
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Amount is valid integer string')
    expect(output).toContain('Valid currency code (USD)')
    expect(output).toContain('Has networkId')
    expect(output).toContain('Has paymentMethodTypes (card)')
  })

  test('validates EVM fields', { timeout: 15_000 }, async () => {
    const server = await multiChallengeServer([makeEvmChallenge()])
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Valid recipient address')
    expect(output).toContain('Valid currency address')
    expect(output).toContain('Amount is valid integer string')
    expect(output).toContain('Has chainId (8453)')
  })

  test('tags method names when multiple challenges present', { timeout: 15_000 }, async () => {
    const server = await multiChallengeServer([
      makeChallenge(),
      makeStripeChallenge(),
      makeEvmChallenge(),
    ])
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('[tempo] Valid recipient address')
    expect(output).toContain('[stripe] Valid currency code')
    expect(output).toContain('[evm] Has chainId')
  })

  test('no tags with single challenge', { timeout: 15_000 }, async () => {
    const server = await multiChallengeServer([makeChallenge()])
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Valid recipient address')
    expect(output).not.toContain('[tempo]')
  })

  test('Tempo requires recipient or splits', { timeout: 15_000 }, async () => {
    const noRecipient = makeChallenge({
      request: {
        amount: '10000',
        currency: '0x20c0000000000000000000000000000000000000',
        methodDetails: { chainId: 42431 },
      },
    } as Partial<Challenge.Challenge>)
    const server = await multiChallengeServer([noRecipient])
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Missing recipient (and no splits defined)')
  })

  test('Tempo accepts splits without recipient', { timeout: 15_000 }, async () => {
    const withSplits = makeChallenge({
      request: {
        amount: '10000',
        currency: '0x20c0000000000000000000000000000000000000',
        methodDetails: {
          chainId: 42431,
          splits: [
            { amount: '5000', recipient: '0x1234567890123456789012345678901234567890' },
            { amount: '5000', recipient: '0x0987654321098765432109876543210987654321' },
          ],
        },
      },
    } as Partial<Challenge.Challenge>)
    const server = await multiChallengeServer([withSplits])
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Uses splits (no single recipient)')
    expect(output).not.toContain('Missing recipient')
  })

  test('fails on invalid Stripe amount', { timeout: 15_000 }, async () => {
    const bad = makeStripeChallenge()
    ;(bad.request as Record<string, unknown>).amount = '1.50'
    const server = await multiChallengeServer([bad])
    const { output } = await serve(['validate', server.url])
    expect(output).toContain('Amount is valid integer string (Got: 1.50)')
  })

  test("tempo doesn't block other testnet methods", { timeout: 15_000 }, async () => {
    // makeChallenge() defaults to a tempo testnet challenge (chainId 42431),
    // which takes the ephemeral-wallet fast path. That path used to return
    // immediately, so a server offering evm/stripe alongside tempo would
    // never have those methods exercised. It should now fall through and
    // try them too, same as it does for tempo mainnet challenges.
    const server = await multiChallengeServer([makeChallenge(), makeEvmChallenge()])
    const { output } = await serve(['validate', server.url, '--outputJson', '--yes'])
    const jsonStart = output.indexOf('{')
    const jsonEnd = output.lastIndexOf('}')
    const result = JSON.parse(output.slice(jsonStart, jsonEnd + 1))
    const paymentLabels = result.endpoints[0].payment.map((r: { label: string }) => r.label)
    expect(paymentLabels).toContain('Payment: submitted')
    expect(paymentLabels.some((l: string) => l.includes('[evm]'))).toBe(true)
  })
})

describe('validate: payment methods coverage', () => {
  test(
    'every method in Constants.Methods produces a payment result',
    { timeout: 15_000 },
    async () => {
      const methods = Object.values(Constants.Methods)
      const challenges = methods.map((method) => ({
        id: `${method}-id`,
        realm: 'localhost',
        method,
        intent: 'charge',
        request:
          method === Constants.Methods.stripe
            ? {
                amount: '100',
                currency: 'usd',
                methodDetails: { networkId: 'test', paymentMethodTypes: ['card'] },
              }
            : {
                amount: '100',
                currency: '0x20c0000000000000000000000000000000000000',
                recipient: '0x1234567890123456789012345678901234567890',
                methodDetails: method === Constants.Methods.evm ? { chainId: 1 } : {},
              },
        expires: new Date(Date.now() + 300_000).toISOString(),
      })) as Challenge.Challenge[]

      const header = challenges.map((c) => Challenge.serialize(c)).join(', ')
      const server = await testServer((req, res) => {
        const url = new URL(req.url!, 'http://localhost')
        if (url.pathname === '/openapi.json') {
          res.setHeader('Content-Type', 'application/json')
          res.end(
            JSON.stringify({
              openapi: '3.1.0',
              info: { title: 'T', version: '1' },
              paths: {
                '/api/test': {
                  post: { 'x-payment-info': { amount: '100' }, responses: { '402': {} } },
                },
              },
            }),
          )
          return
        }
        res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: header })
        res.end()
      })
      const { output } = await serve(['validate', server.url, '--outputJson', '--yes'])
      const jsonStart = output.indexOf('{')
      const jsonEnd = output.lastIndexOf('}')
      const result = JSON.parse(output.slice(jsonStart, jsonEnd + 1))
      const paymentLabels = result.endpoints[0].payment.map((r: { label: string }) => r.label)
      for (const method of methods) {
        expect(paymentLabels.some((l: string) => l.includes(`[${method}]`))).toBe(true)
      }
    },
  )
})

describe('validate: payment extensions', () => {
  test('runs configured extensions before credential creation', { timeout: 15_000 }, async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-validate-extension-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
    fs.writeFileSync(
      configPath,
      `
import { defineConfig, Extension } from '${cliModuleUrl}'

export default defineConfig({
  extensions: [
    Extension.from({
      preparePayment() {
        throw new Error('blocked by validate extension')
      },
    }),
  ],
})
      `.trim(),
    )
    const challenge = makeChallenge({
      method: 'stripe',
      request: {
        amount: '100',
        currency: 'usd',
        methodDetails: {
          networkId: 'profile_test123',
          paymentMethodTypes: ['card'],
        },
      },
    } as Partial<Challenge.Challenge>)
    const server = await mppServer(challenge)
    const previousConfig = process.env.MPPX_CONFIG
    const previousStripeKey = process.env.MPPX_STRIPE_SECRET_KEY
    process.env.MPPX_CONFIG = configPath
    process.env.MPPX_STRIPE_SECRET_KEY = 'sk_test_example'

    try {
      const { output } = await serve(['validate', server.url, '--outputJson', '--yes'])
      expect(output).toContain('blocked by validate extension')
      expect(output).not.toContain('Payment: submitted')
    } finally {
      if (previousConfig === undefined) delete process.env.MPPX_CONFIG
      else process.env.MPPX_CONFIG = previousConfig
      if (previousStripeKey === undefined) delete process.env.MPPX_STRIPE_SECRET_KEY
      else process.env.MPPX_STRIPE_SECRET_KEY = previousStripeKey
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  })
})

describe('validate: JSON mode', () => {
  function mainnetChallenge() {
    return makeChallenge({
      request: {
        amount: '10000',
        currency: '0x20c0000000000000000000000000000000000000',
        recipient: '0x1234567890123456789012345678901234567890',
        methodDetails: { chainId: 4217 },
      },
    } as Partial<Challenge.Challenge>)
  }

  function parseJson(output: string) {
    const jsonStart = output.indexOf('{')
    const jsonEnd = output.lastIndexOf('}')
    return JSON.parse(output.slice(jsonStart, jsonEnd + 1))
  }

  test('does not prompt (non-interactive)', { timeout: 15_000 }, async () => {
    const server = await mppServer(mainnetChallenge())
    const { output } = await serve(['validate', server.url, '--outputJson'])
    const result = parseJson(output)
    const allPayment = result.endpoints.flatMap((ep: { payment: unknown[] }) => ep.payment)
    expect(allPayment.length).toBeGreaterThan(0)
    expect(allPayment.every((r: { severity: string }) => r.severity === 'skip')).toBe(true)
  })

  test(
    'auto-enables JSON output when an agent environment is detected',
    { timeout: 15_000 },
    async () => {
      const server = await mppServer(mainnetChallenge())
      isAgentEnvironmentMock.mockReturnValue(true)
      const { output } = await serve(['validate', server.url])
      const result = parseJson(output)
      expect(result.summary.skipped).toBeGreaterThan(0)
      expect(result.endpoints.length).toBeGreaterThan(0)
    },
  )

  test('no console leaks before JSON', { timeout: 15_000 }, async () => {
    const server = await mppServer(mainnetChallenge())
    const { output } = await serve(['validate', server.url, '--outputJson', '--yes'])
    const jsonStart = output.indexOf('{')
    expect(jsonStart).toBeGreaterThanOrEqual(0)
    const beforeJson = output.slice(0, jsonStart)
    expect(beforeJson).not.toContain('Using wallet')
    expect(beforeJson).not.toContain('Auto-approved')
    expect(beforeJson).not.toContain('Attempting')
  })

  test('includes suggestions', { timeout: 15_000 }, async () => {
    const server = await mppServer(mainnetChallenge())
    const { output } = await serve(['validate', server.url, '--outputJson', '--yes'])
    const result = parseJson(output)
    expect(Array.isArray(result.suggestions)).toBe(true)
  })

  test('includes missing discovery suggestions', { timeout: 15_000 }, async () => {
    const server = await testServer((_req, res) => {
      res.writeHead(404)
      res.end()
    })
    const { output } = await serve(['validate', server.url, '--outputJson'])
    const result = parseJson(output)
    expect(result.suggestions).toEqual([missingDiscoverySuggestion])
  })
})

test('Stripe test key skips a live mode challenge', async () => {
  const challenge = makeChallenge({
    method: 'stripe',
    request: {
      amount: '100',
      currency: 'usd',
      methodDetails: { networkId: 'profile_test123', paymentMethodTypes: ['card'], livemode: true },
    },
  })
  let paid = false
  const server = await mppServer(challenge)
  const previousKey = process.env.MPPX_STRIPE_SECRET_KEY
  process.env.MPPX_STRIPE_SECRET_KEY = 'sk_test_example'
  const previousFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('api.stripe.com')) paid = true
    return previousFetch(input, init)
  }) as typeof fetch
  try {
    const { output, exitCode } = await serve(['validate', server.url, '--outputJson'])
    expect(output).toContain('server is in livemode')
    expect(output).not.toContain('Payment [stripe]: submitted')
    expect(exitCode ?? 0).toBe(0)
    expect(paid).toBe(false)
  } finally {
    globalThis.fetch = previousFetch
    if (previousKey === undefined) delete process.env.MPPX_STRIPE_SECRET_KEY
    else process.env.MPPX_STRIPE_SECRET_KEY = previousKey
  }
})

test.each([
  { kind: 'method', yes: true, status: 200 },
  { kind: 'method', yes: true, status: 500 },
  { kind: 'method', yes: false, status: 200 },
  { kind: 'plugin', yes: true, status: 200 },
  { kind: 'plugin', yes: true, status: 500 },
  { kind: 'plugin', yes: false, status: 200 },
])(
  'configured Stripe $kind ignores ambient test key ($yes, $status)',
  async ({ kind, yes, status }) => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-stripe-config-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const moduleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
    fs.writeFileSync(
      configPath,
      `
    import { Credential, Method, z } from '${moduleUrl}'
    const method = Method.toClient(Method.from({
      name: 'stripe', intent: 'charge',
      schema: {
        credential: { payload: z.object({ spt: z.string() }) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      },
    }), { async createCredential({ challenge }) {
      return Credential.serialize({ challenge, payload: { spt: 'configured-token' } })
    } })
    export default ${
      kind == 'plugin'
        ? `{ plugins: [{ method: 'stripe', async setup() {
      return { methods: [method], tokenSymbol: 'USD', tokenDecimals: 2 }
    } }] }`
        : '{ methods: [method] }'
    }
  `,
    )
    const challenge = makeChallenge({
      method: 'stripe',
      request: {
        amount: '100',
        currency: 'usd',
        methodDetails: { networkId: 'profile_test123', paymentMethodTypes: ['card'] },
      },
    })
    const server = await mppServer(challenge, { postPaymentStatus: status })
    const previousKey = process.env.MPPX_STRIPE_SECRET_KEY
    process.env.MPPX_STRIPE_SECRET_KEY = 'sk_test_unrelated'
    const previousConfig = process.env.MPPX_CONFIG
    process.env.MPPX_CONFIG = configPath
    try {
      const { output } = await serve([
        'validate',
        server.url,
        '--outputJson',
        ...(yes ? ['--yes'] : []),
      ])
      expect(output).not.toContain('server is in livemode')
      if (yes) {
        expect(output).toContain('Payment [stripe]: submitted')
        if (status === 500) expect(output).toContain('Got 500')
      } else {
        expect(output).toContain('non-interactive mode, use --yes to approve')
        expect(output).not.toContain('Payment [stripe]: submitted')
      }
    } finally {
      if (previousKey === undefined) delete process.env.MPPX_STRIPE_SECRET_KEY
      else process.env.MPPX_STRIPE_SECRET_KEY = previousKey
      if (previousConfig === undefined) delete process.env.MPPX_CONFIG
      else process.env.MPPX_CONFIG = previousConfig
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  },
)

test.each([
  ['tempo', 4217, undefined],
  ['tempo', 42431, undefined],
  ['evm', 1, undefined],
  ['tempo', 42431, 'Payment-Authorization'],
  ['tempo', undefined, undefined],
] as const)(
  'validate uses configured %s payer on chain %i without a CLI wallet',
  async (method, chainId, header) => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-direct-config-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const moduleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
    fs.writeFileSync(
      configPath,
      `
      import { Credential, Method, z } from '${moduleUrl}'
      export default { methods: [[Method.toClient(Method.from({
        name: '${method}', intent: 'charge',
        schema: { credential: { payload: z.object({}) }, request: z.object({ amount: z.string() }) }
      }), { async createCredential({ challenge }) { return Credential.serialize({ challenge, payload: {} }) } })]] }
    `,
    )
    const previousConfig = process.env.MPPX_CONFIG
    const previousAccount = process.env.MPPX_ACCOUNT
    process.env.MPPX_CONFIG = configPath
    process.env.MPPX_ACCOUNT = 'missing-validation-wallet'
    const challenge = makeChallenge({
      method,
      ...(header ? { header } : {}),
      request: {
        amount: '10000',
        currency: '0x20c0000000000000000000000000000000000000',
        recipient: '0x1234567890123456789012345678901234567890',
        methodDetails: { chainId },
      },
    })
    const server = await mppServer(challenge)
    try {
      const { output } = await serve(['validate', server.url, '--outputJson', '--yes'])
      if (chainId === undefined) {
        expect(output).toContain('unable to resolve payment chain and verify token decimals')
        expect(output).not.toContain(`Payment [${method}]: submitted`)
        expect(output).not.toContain('Payment: successful')
        return
      }
      expect(output).toContain(`Payment [${method}]: submitted`)
      if (method === 'tempo') {
        const chain = chainId === tempoModerato.id ? tempoModerato : tempoMainnet
        expect(output).toContain(`${chain.blockExplorers.default.url}/receipt/`)
      }
      expect(output).toContain('Payment: successful')
      expect(output).not.toContain('no wallet configured')
      expect(output).not.toContain('insufficient balance')
      expect(output).not.toContain('ephemeral testnet wallet')
      if (method === 'evm')
        expect(readContractMock).not.toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ functionName: 'balanceOf' }),
        )
    } finally {
      if (previousConfig === undefined) delete process.env.MPPX_CONFIG
      else process.env.MPPX_CONFIG = previousConfig
      if (previousAccount === undefined) delete process.env.MPPX_ACCOUNT
      else process.env.MPPX_ACCOUNT = previousAccount
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  },
)

test.each(['accepted', 'rejected', 'network failure'] as const)(
  'configured session validation settles pending state after %s',
  async (outcome) => {
    const { Credential, Method, z } = await import('../index.js')
    const MethodChallenge = await import('../client/internal/MethodChallenge.js')
    const MethodResponse = await import('../client/internal/MethodResponse.js')
    const internal = await import('./internal.js')
    const events: unknown[] = []
    const method = Method.toClient(
      Method.from({
        name: 'tempo',
        intent: 'session',
        schema: {
          credential: { payload: z.object({}) },
          request: z.object({ amount: z.string() }),
        },
      }),
      {
        async createCredential(parameters) {
          const attempt = MethodResponse.getAttempt(parameters)
          events.push({ attempt: !!attempt })
          if (attempt)
            attempt.settle = (outcome) => {
              events.push({ settled: outcome.status })
              return true
            }
          return Credential.serialize({ challenge: parameters.challenge, payload: {} })
        },
      },
    )
    MethodChallenge.register(method, async () => {})
    MethodResponse.register(method, ({ response }) => response)
    const loadConfig = vi
      .spyOn(internal, 'loadConfig')
      .mockResolvedValue({ config: { methods: [method] }, path: '' })
    const challenge = makeChallenge({
      method: 'tempo',
      intent: 'session',
      request: {
        amount: '100',
        currency: '0x20c0000000000000000000000000000000000000',
        methodDetails: { chainId: 4217 },
      },
    })
    const server = await testServer((req, res) => {
      if (!req.headers.authorization) {
        res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
        res.end()
        return
      }
      if (outcome === 'network failure') {
        req.socket.destroy()
        return
      }
      res.writeHead(outcome === 'accepted' ? 200 : 402)
      res.end('{}')
    })
    try {
      const { validatePaymentFlow } = await import('./validate/payment.js')
      await validatePaymentFlow(server.url, { path: '/', method: 'GET' }, false, {
        yes: true,
        silent: true,
      })
      expect(events).toEqual([
        { attempt: true },
        { settled: outcome === 'accepted' ? 'accepted' : 'rejected' },
      ])
    } finally {
      loadConfig.mockRestore()
    }
  },
)

test('captureEventStream drops the tail of an oversized event', async () => {
  const { captureEventStream } = await import('./validate/payment.js')
  const receipt = {
    acceptedCumulative: '1000',
    challengeId: 'challenge',
    channelId: `0x${'11'.repeat(32)}`,
    intent: 'session',
    method: 'tempo',
    reference: `0x${'11'.repeat(32)}`,
    spent: '1000',
    status: 'success',
    timestamp: new Date().toISOString(),
  }
  const read = async (chunks: readonly string[]) => {
    const encoder = new TextEncoder()
    const capture = captureEventStream(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
              controller.close()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    )
    await (await capture.fetch('https://example.com')).text()
    return capture.receipt()
  }
  const tail = `\nevent: payment-receipt\ndata: ${JSON.stringify(receipt)}\n\n`
  expect(await read([`data: ${'x'.repeat(1_100_000)}`, tail])).toBeNull()
  // A CR boundary split around the overflow still ends the oversized event.
  expect(
    await read([
      `data: ${'x'.repeat(1_048_570)}`,
      '\r\n\r',
      '\n',
      `event: payment-receipt\ndata: ${JSON.stringify(receipt)}\n\n`,
    ]),
  ).toMatchObject({ reference: receipt.reference })
  // A boundary split across chunks after the drop still ends the oversized event.
  expect(await read([`data: ${'x'.repeat(1_100_000)}\n`, tail])).toMatchObject({
    reference: receipt.reference,
  })
  expect(
    await read([
      'data: {}\r',
      `\n\r\nevent: payment-receipt\ndata: ${JSON.stringify(receipt)}\r\n\r\n`,
    ]),
  ).toMatchObject({
    reference: receipt.reference,
  })
})

describe('validate: live mppx server', () => {
  // An unmodified mppx server issues a fresh `_mpp_nonce` per Challenge and sits behind an API key,
  // so this catches validate drifting from what real servers send.
  test('validates an unmodified mppx server behind an API key', { timeout: 30_000 }, async () => {
    const { Mppx, tempo } = await import('../server/index.js')
    const mppx = Mppx.create({
      realm: 'localhost',
      secretKey: 'test-secret-key-test-secret-key-32',
      methods: [
        tempo.charge({
          account: '0x2222222222222222222222222222222222222222',
          store: (await import('../Store.js')).memory(),
          testnet: true,
        }),
      ],
    })
    const paid = Mppx.toNodeListener(mppx.charge({ amount: '0.01', decimals: 6 }))
    const server = await testServer(async (req, res) => {
      if (req.headers['x-api-key'] !== 'secret') {
        res.writeHead(401)
        res.end()
        return
      }
      const result = await paid(req, res)
      if (result.status === 402) return
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify({ ok: true }))
    })

    const { output } = await serve([
      'validate',
      server.url,
      '--endpoint',
      'GET:/paid',
      '-H',
      'X-Api-Key: secret',
    ])
    expect(output).toContain('Challenge parseable')
    expect(output).toContain('Malformed credential returns 402 (not 500)')
    expect(output).toContain('Error response includes fresh challenge')
    // The CLI fetches a fresh Challenge before paying; its new nonce is not a changed payment.
    expect(output).toContain('Payment: submitted')
    expect(output).not.toContain('Payment request changed on retry')
  })
})

describe('validateStream: custom payment validator', () => {
  async function paymentEvent(payment: import('../validation/index.js').PaymentValidator) {
    const { validateStream } = await import('../validation/index.js')
    const server = await mppServer(makeChallenge())
    for await (const event of validateStream({ url: server.url, payment }))
      if (event.phase === 'payment') return event
    throw new Error('no payment event')
  }

  test('uses the succeeded flag a validator returns', async () => {
    const results = [{ severity: 'pass' as const, label: 'Paid with my wallet' }]
    const event = await paymentEvent(async () => ({ results, succeeded: true }))
    expect(event.results).toEqual(results)
    expect(event.succeeded).toBe(true)
  })

  test('reports failure when a validator says so', async () => {
    const event = await paymentEvent(async () => ({ results: [], succeeded: false }))
    expect(event.succeeded).toBe(false)
    expect(event.results).toContainEqual(
      expect.objectContaining({ severity: 'fail', label: 'Payment: failed' }),
    )
  })

  test('forwards a synthesized payment failure to onPaymentResults', async () => {
    const { validateStream } = await import('../validation/index.js')
    const server = await mppServer(makeChallenge())
    const streamed: import('../validation/index.js').CheckResult[] = []
    for await (const _ of validateStream({
      url: server.url,
      payment: async () => ({ results: [], succeeded: false }),
      onPaymentResults: (results) => streamed.push(...results),
    }));
    expect(streamed).toContainEqual(
      expect.objectContaining({ severity: 'fail', label: 'Payment: failed' }),
    )
  })

  test('onPaymentResults cannot erase a synthesized payment failure', async () => {
    const { validate } = await import('../validation/index.js')
    const result = await validate({
      url: (await mppServer(makeChallenge())).url,
      payment: async () => ({ results: [], succeeded: false }),
      onPaymentResults: (results) => {
        for (const r of results) r.severity = 'warn'
      },
    })
    expect(result.endpoints[0]!.payment).toContainEqual(
      expect.objectContaining({ severity: 'fail', label: 'Payment: failed' }),
    )
    expect(result.summary.failed).toBeGreaterThan(0)
  })

  test('only promises wallet provisioning when a payment validator is configured', async () => {
    const { validate } = await import('../validation/index.js')
    const run = async (payment?: import('../validation/index.js').PaymentValidator) => {
      const challenge = makeChallenge()
      challenge.request.methodDetails = { chainId: 4217 }
      return validate({ url: (await mppServer(challenge)).url, ...(payment && { payment }) })
    }
    const testnet = (s: string) => s.startsWith('Validate your testnet server')

    const without = (await run()).suggestions.find(testnet)
    expect(without).toBeDefined()
    expect(without).not.toContain('are automatically provisioned')
    expect(without).toContain('mppx validate')

    const withValidator = await run(async () => ({ results: [], succeeded: true }))
    expect(withValidator.suggestions.find(testnet)).toContain('are automatically provisioned')
  })

  test('validate() keeps the succeeded flag and counts a reported failure', async () => {
    const { validate } = await import('../validation/index.js')
    const run = async (succeeded: boolean) =>
      validate({
        url: (await mppServer(makeChallenge())).url,
        payment: async () => ({
          results: [{ severity: 'pass', label: 'Paid with my wallet' }],
          succeeded,
        }),
      })

    const failed = await run(false)
    expect(failed.endpoints[0]!.paymentSucceeded).toBe(false)
    expect(failed.endpoints[0]!.payment).toContainEqual(
      expect.objectContaining({ severity: 'fail', label: 'Payment: failed' }),
    )
    expect(failed.summary.failed).toBeGreaterThan(0)

    const passed = await run(true)
    expect(passed.endpoints[0]!.paymentSucceeded).toBe(true)
    expect(passed.endpoints[0]!.payment).not.toContainEqual(
      expect.objectContaining({ label: 'Payment: failed' }),
    )
    expect(passed.summary.failed).toBe(failed.summary.failed - 1)
  })

  test('treats a passing success check as succeeded when only checks are returned', async () => {
    const { paymentSuccessLabel } = await import('../validation/index.js')
    const event = await paymentEvent(async () => [{ severity: 'pass', label: paymentSuccessLabel }])
    expect(event.succeeded).toBe(true)
  })
})

test('inspect: prepares one Moderato Credential and replays the exact bytes only after a valid Receipt', async () => {
  const { Actions } = await import('viem/tempo')
  const fund = vi.mocked(Actions.faucet.fund)
  fund.mockClear()
  const offer = makeChallenge({ header: 'Payment-Authorization' })
  const credentials: string[] = []
  const server = await testServer((req, res) => {
    const value = req.headers['payment-authorization']
    if (typeof value === 'string') credentials.push(value)
    if (credentials.length === 1) {
      res.writeHead(200, {
        'Payment-Receipt': Receipt.serialize({
          method: 'tempo',
          status: 'success',
          reference: '0x' + '12'.repeat(32),
          timestamp: new Date().toISOString(),
        }),
      })
    } else {
      res.writeHead(402, {
        'WWW-Authenticate': Challenge.serialize({
          ...offer,
          id: credentials.length ? 'next' : offer.id,
        }),
      })
    }
    res.end()
  })
  const { output } = await serve(['inspect', server.url, '--pay-testnet', '--replay', '-j'])
  expect(fund).toHaveBeenCalledOnce()
  expect(credentials).toHaveLength(2)
  expect(credentials[0]).toBe(credentials[1])
  expect(output).not.toContain(credentials[0]!)
  expect(output).not.toContain('12'.repeat(32))
  expect(JSON.parse(output)).toMatchObject({
    outcome: 'replay rejected',
    payment: 'testnet Receipt parsed',
    timeline: [
      { status: 402 },
      { probe: 'prepare testnet payment' },
      { status: 200, receipt: true },
      { status: 402 },
    ],
  })
})
