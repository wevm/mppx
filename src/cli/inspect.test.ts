import { afterEach, expect, test, vi } from 'vp/test'

import * as Challenge from '../Challenge.js'
import { skipPayment } from '../client/internal/Fetch.js'
import * as Credential from '../Credential.js'
import * as Receipt from '../Receipt.js'
import { tokens } from '../tempo/internal/defaults.js'
import cli from './cli.js'
import * as utils from './utils.js'
import * as payment from './validate/payment.js'

const tempo: Challenge.Challenge = {
  id: 'private-id',
  realm: 'example.test',
  method: 'tempo',
  intent: 'charge',
  description: 'private-description',
  meta: { order: 'private-order' },
  expires: '2099-01-01T00:00:00.000Z',
  request: {
    amount: '10000',
    currency: '0x20c0000000000000000000000000000000000000',
    recipient: '0x1234567890123456789012345678901234567890',
    methodDetails: { chainId: 4217, memo: 'private-memo' },
  },
}
const stripe: Challenge.Challenge = {
  ...tempo,
  id: 'private-stripe',
  method: 'stripe',
  header: 'Payment-Authorization',
  request: {
    amount: '150',
    currency: 'usd',
    methodDetails: { networkId: 'private-network', paymentMethodTypes: ['card'] },
  },
}

function challenge(...offers: Challenge.Challenge[]) {
  return new Response('private-response', {
    status: 402,
    headers: { 'WWW-Authenticate': offers.map(Challenge.serialize).join(', ') },
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function run(
  args: string[],
  respond = (_request: Request) => challenge(tempo, stripe),
  url = 'https://example.test/private-path?key=private-query',
) {
  const requests: Request[] = []
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const request = new Request(input, init)
    requests.push(request)
    return respond(request)
  })
  vi.stubGlobal('fetch', fetch)
  vi.spyOn(utils, 'isAgentEnvironment').mockReturnValue(false)
  const log = vi
    .spyOn(console, 'log')
    .mockImplementation(() => {})
    .mockClear()
  const previous = process.exitCode
  try {
    process.exitCode = 0
    await cli.serve(['inspect', url, ...args], {
      exit: (code) => {
        process.exitCode = code
      },
      stdout: (s) => console.log(s),
    })
    const output = log.mock.calls.flat().join('\n')
    expect(output).not.toContain('private-')
    expect(output).not.toContain(tempo.request.recipient)
    for (const [target, options] of fetch.mock.calls)
      expect(options).toMatchObject({
        redirect: String(target) === 'https://example.test/openapi.json' ? 'error' : 'manual',
        [skipPayment]: true,
      })
    return { requests, output, code: process.exitCode }
  } finally {
    process.exitCode = previous
  }
}

test('one unpaid request decodes both offers without exposing the URL, headers or body', async () => {
  const { requests, output, code } = await run(['--json'])
  expect(code).toBe(0)
  expect(requests).toHaveLength(1)
  expect([...requests[0]!.headers]).toEqual([])
  expect(JSON.parse(output)).toMatchObject({
    method: 'GET',
    offers: [
      {
        method: 'tempo',
        intent: 'charge',
        amount: '10000',
        price: '0.01 pathUSD',
        chainId: 4217,
        recipient: '0x1234…7890',
      },
      {
        method: 'stripe',
        currency: 'usd',
        amount: '150',
        price: '$1.50 USD',
        header: 'Payment-Authorization',
      },
    ],
    timeline: [
      { probe: 'no Credential', status: 402, receipt: false, elapsedMs: expect.any(Number) },
    ],
    outcome: 'inspected',
    payment: 'not attempted',
  })
})

test('failure suite repeats only the selected endpoint, with no real proof', async () => {
  const { requests, output, code } = await run([
    '--failures',
    '--offer',
    '2',
    '-j',
    '--body',
    '{"order":"private-order"}',
  ])
  expect(code).toBe(0)
  expect(requests).toHaveLength(5)
  for (const request of requests) {
    expect(request.url).toBe(requests[0]!.url)
    expect(request.method).toBe('POST')
    expect(request.headers.has('Authorization')).toBe(false)
    expect(await request.text()).toBe('{"order":"private-order"}')
  }
  const header = 'Payment-Authorization'
  expect(requests[0]!.headers.has(header)).toBe(false)
  expect(requests[1]!.headers.get(header)).toMatch(/^Payment /)
  expect(() => Credential.fromRequest(requests[1]!, { header })).toThrow()
  const echoes = requests.slice(2).map((req) => Credential.fromRequest(req, { header }))
  expect(echoes.map((echo) => echo.payload)).toEqual([{}, {}, {}])
  expect(echoes[0]!.challenge.id).toBe(stripe.id)
  expect(echoes[1]!.challenge.id).not.toBe(stripe.id)
  expect(Date.parse(echoes[2]!.challenge.expires!)).toBeLessThan(Date.now())
  expect(JSON.parse(output)).toMatchObject({
    testedOffer: 2,
    outcome: 'invalid Credentials rejected',
  })
  expect(JSON.parse(output).timeline).toHaveLength(5)
})

test.each([true, false])(
  'a terminal asks before sending probes (confirmation: %s)',
  async (yes) => {
    vi.spyOn(utils, 'confirm').mockResolvedValue(yes)
    vi.stubGlobal(
      'process',
      Object.create(process, {
        stdin: { value: { isTTY: true } },
        stdout: { value: { isTTY: true } },
      }),
    )
    const { requests, output } = await run([])
    expect(utils.confirm).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(yes ? 5 : 1)
    expect(output).toContain('Offer 1 · tempo/charge')
    expect(output).toContain('No payment attempted.')
  },
)

test.each([
  [200, 'Verify payment'],
  [500, 'Catch verification errors'],
  [402, 'WWW-Authenticate'],
  [429, 'rate limit'],
] as const)('stops and diagnoses a broken retry (%s)', async (status, fix) => {
  const { requests, output, code } = await run(['--failures', '-j'], (req) =>
    req.headers.has('Authorization') ? new Response('private-error', { status }) : challenge(tempo),
  )
  expect(code).toBe(1)
  expect(requests).toHaveLength(2)
  expect(JSON.parse(output).timeline[1]).toMatchObject({
    status,
    fix: expect.stringContaining(fix),
  })
})

test('flags an unexpected Receipt without revealing its contents', async () => {
  const { code, output, requests } = await run(
    ['--failures', '-j'],
    () => new Response(null, { status: 402, headers: { 'Payment-Receipt': 'private-receipt' } }),
  )
  expect(requests).toHaveLength(1)
  expect(code).toBe(1)
  expect(JSON.parse(output).timeline[0].receipt).toBe(true)
})

test('reports invalid fields using the validator hints, not the raw values', async () => {
  const { code, output, requests } = await run(['--failures', '-j'], () =>
    challenge({
      ...tempo,
      realm: 'private-realm',
      request: { ...tempo.request, amount: 'private-amount' },
    }),
  )
  expect(code).toBe(1)
  expect(requests).toHaveLength(1)
  expect(output).toContain('Set the realm')
  expect(output).toContain('request.amount must be a string of digits')
})

test('does not probe an unavailable offer', async () => {
  const { code, output, requests } = await run(['--failures', '--offer', '3', '-j'])
  expect(code).toBe(1)
  expect(requests).toHaveLength(1)
  expect(output).toContain('Choose --offer between 1 and 2')
})

test('never prints network errors', async () => {
  const { code, output } = await run(['-j'], () => {
    throw new Error('private-host')
  })
  expect(code).toBe(1)
  expect(output).toContain('Redirects are not followed')
})

test.each([
  'https://user:private-password@example.test',
  'http://example.test',
  'file:///private-path',
])('refuses unsafe URLs before sending a request: %s', async (url) => {
  const { code, requests } = await run(['--failures', '-j'], undefined, url)
  expect(requests).toHaveLength(0)
  expect(code).toBe(1)
})

test('rejects an expired retry Challenge without continuing the suite', async () => {
  const { code, output, requests } = await run(['--failures', '-j'], (req) =>
    req.headers.has('Authorization')
      ? challenge({ ...tempo, expires: new Date(0).toISOString() })
      : challenge(tempo),
  )
  expect(code).toBe(1)
  expect(requests).toHaveLength(2)
  expect(output).toContain('unexpired Challenge')
})

test('does not leak malformed expiry values or server-supplied hints', async () => {
  const { code, output, requests } = await run(['-j', '--failures'], () =>
    challenge({
      ...tempo,
      expires: 'private-expiration',
      request: { ...tempo.request, hint: 'private-hint' },
    }),
  )
  expect(code).toBe(1)
  expect(requests).toHaveLength(1)
  expect(output).toContain('WWW-Authenticate')
})

test.each([
  tempo,
  stripe,
  { ...tempo, intent: 'session' },
  { ...tempo, request: { ...tempo.request, methodDetails: { chainId: 123 } } },
])('will not pay or replay an ineligible offer ($method/$intent)', async (offer) => {
  const { code, requests, output } = await run(['--pay-testnet', '--replay', '-j'], () =>
    challenge(offer),
  )
  expect(code).toBe(1)
  expect(requests).toHaveLength(1)
  expect(output).toContain('Moderato (chain 42431)')
  expect(JSON.parse(output).payment).toBe('not attempted')
})

test('replay needs explicit permission to make a testnet payment', async () => {
  const { code, requests } = await run(['--replay', '-j'])
  expect(code).toBe(1)
  expect(requests).toHaveLength(0)
})

test.each(['rejected', 'missing receipt', 'replay accepted'])(
  'stops safely on a bad payment trace: %s',
  async (fault) => {
    const sign = vi
      .spyOn(payment, 'createTestnetCredential')
      .mockResolvedValue('Payment private-credential')
    const moderato = { ...tempo, request: { ...tempo.request, methodDetails: { chainId: 42431 } } }
    const { code, output, requests } = await run(['--pay-testnet', '--replay', '-j'], (req) => {
      if (!req.headers.has('Authorization') || fault === 'rejected') return challenge(moderato)
      if (fault === 'missing receipt') return new Response()
      return new Response(null, {
        headers: {
          'Payment-Receipt': Receipt.serialize({
            method: 'tempo',
            status: 'success',
            reference: '0x' + 'ab'.repeat(32),
            timestamp: new Date().toISOString(),
          }),
        },
      })
    })
    expect(code).toBe(1)
    expect(sign).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(fault === 'replay accepted' ? 3 : 2)
    expect(output).not.toContain('ab'.repeat(32))
    if (fault === 'replay accepted') expect(output).toContain('Reject a reused Credential')
    else expect(JSON.parse(output).payment).toBe('testnet outcome unknown')
  },
)

test.each([
  [tokens.usdc, 'USDC.e'],
  [tokens.ousd, 'OUSD'],
])('formats %s without losing atomic precision', async (currency, symbol) => {
  const amount = '123456789012345678901'
  const { output } = await run(['-j'], () =>
    challenge({ ...tempo, request: { ...tempo.request, currency, amount } }),
  )
  expect(JSON.parse(output).offers[0]).toMatchObject({
    amount,
    price: `123456789012345.678901 ${symbol}`,
  })
})

test.each([true, false])(
  'distinguishes possible recovery from a different Receipt (same: %s)',
  async (same) => {
    vi.spyOn(payment, 'createTestnetCredential').mockResolvedValue('Payment private-credential')
    const offer = {
      ...tempo,
      meta: { _mpp_nonce: 'private-nonce' },
      request: { ...tempo.request, methodDetails: { chainId: 42431 } },
    }
    let count = 0
    const { code, output, requests } = await run(['--pay-testnet', '--replay', '-j'], (req) => {
      if (!req.headers.has('Authorization')) return challenge(offer)
      const reference = '0x' + (++count === 1 || same ? 'ab' : 'cd').repeat(32)
      return new Response(null, {
        headers: {
          'Payment-Receipt': Receipt.serialize({
            method: 'tempo',
            status: 'success',
            reference,
            timestamp: '2026-01-01T00:00:00.000Z',
          }),
        },
      })
    })
    expect(requests).toHaveLength(3)
    expect(code).toBe(same ? 0 : 1)
    expect(JSON.parse(output).outcome).toContain(same ? 'inconclusive' : 'failed')
    expect(output).not.toContain('ab'.repeat(32))
  },
)

function needsUrl() {
  return Response.json(
    {
      missing: ['url', 'api_key'],
      input: { queryParams: { url: { type: 'string', example: 'https://private-host' } } },
      message: 'private-message',
    },
    { status: 400 },
  )
}

test('returns a stable missing parameter diagnostic without echoing upstream text', async () => {
  const { output, code, requests } = await run(['--json'], needsUrl)
  expect(code).toBe(1)
  expect(requests).toHaveLength(1)
  expect(JSON.parse(output)).toMatchObject({
    code: 'missing_query_parameter',
    parameter: 'url',
    outcome: 'needs_input',
    timeline: [{ diagnostic: { fields: [{ name: 'url', in: 'query', type: 'string' }] } }],
  })
  expect(output).not.toContain('api_key')
})
test.each([true, false])(
  'only retries the original unpaid GET with a local example after confirmation: %s',
  async (yes) => {
    const confirm = vi.spyOn(utils, 'confirm').mockResolvedValueOnce(yes).mockResolvedValue(false)
    vi.stubGlobal(
      'process',
      Object.create(process, {
        stdin: { value: { isTTY: true } },
        stdout: { value: { isTTY: true } },
      }),
    )
    const { requests, output, code } = await run([], (req) =>
      new URL(req.url).searchParams.has('url') ? challenge(tempo) : needsUrl(),
    )
    expect(confirm.mock.calls[0]?.[0]).toContain('url=https://example.com')
    expect(requests).toHaveLength(yes ? 2 : 1)
    expect(code).toBe(yes ? 0 : 1)
    if (yes) {
      expect(new URL(requests[1]!.url).searchParams.get('url')).toBe('https://example.com')
      expect(requests[1]!.headers.has('Authorization')).toBe(false)
      expect(output).toContain('0.01 pathUSD')
    }
  },
)
test('OpenAPI lookup requires opt-in, stays on the original origin, and ignores refs and examples', async () => {
  const { requests, output } = await run(['--json', '--openapi'], (req) =>
    new URL(req.url).pathname === '/openapi.json'
      ? Response.json({
          paths: {
            '/private-path': {
              get: {
                parameters: [
                  {
                    in: 'query',
                    name: 'domain',
                    required: true,
                    schema: { type: 'string', example: 'private-example' },
                  },
                  { $ref: 'https://private-host' },
                ],
              },
            },
          },
        })
      : new Response(null, { status: 400 }),
  )
  expect(requests).toHaveLength(2)
  expect(requests[1]!.url).toBe('https://example.test/openapi.json')
  expect(JSON.parse(output).parameter).toBe('domain')
})
test('oversized error bodies and terminal escapes do not become diagnostics', async () => {
  for (const body of [
    { missing: ['bad\x1b[2J', 'private-token'] },
    { missing: ['url'], extra: 'a'.repeat(33000) },
  ]) {
    const { output } = await run(['--json'], () => Response.json(body, { status: 400 }))
    expect(JSON.parse(output).code).toBe('invalid_input')
  }
})
test('shows the redirect origin only, without following', async () => {
  const { requests, output } = await run(['--json'], () =>
    Response.redirect('https://example.org/private-path?token=private-token'),
  )
  expect(requests).toHaveLength(1)
  expect(JSON.parse(output)).toMatchObject({
    code: 'redirect',
    timeline: [{ status: 302, diagnostic: { destination: 'https://example.org' } }],
  })
})
test.each([
  [200, 'access_granted'],
  [401, 'authentication_required'],
  [403, 'access_denied'],
  [404, 'not_found'],
  [429, 'rate_limited'],
  [503, 'server_error'],
] as const)('diagnoses HTTP %i without assuming a broken gate', async (status, expected) => {
  const { code, output } = await run(['--json'], () => new Response(null, { status }))
  expect(JSON.parse(output).code).toBe(expected)
  expect(code).toBe(status === 200 ? 0 : 1)
})
test('unpaid 200 cannot pass explicit negative or paid checks', async () => {
  for (const option of ['--failures', '--pay-testnet']) {
    const { code, requests } = await run(['--json', option], () => new Response())
    expect(code).toBe(1)
    expect(requests).toHaveLength(1)
  }
})
test('warns on a noncanonical charge realm but never relaxes signing', async () => {
  const sign = vi.spyOn(payment, 'createTestnetCredential')
  const ch = {
    ...tempo,
    realm: 'private-realm',
    request: { ...tempo.request, methodDetails: { chainId: 42431 } },
  }
  const { output, code } = await run(['--json'], () => challenge(ch))
  expect(code).toBe(0)
  expect(JSON.parse(output)).toMatchObject({
    outcome: 'inspected',
    code: 'realm_mismatch',
    offers: [{ errors: [], warnings: [expect.stringContaining('Realm differs')] }],
  })
  const paid = await run(['--json', '--pay-testnet'], () => challenge(ch))
  expect(paid.code).toBe(1)
  expect(sign).not.toHaveBeenCalled()
})
test('proof and session realms must match the host even when a parent domain is supplied', async () => {
  for (const intent of ['charge', 'session']) {
    const { code, output } = await run(
      ['--json'],
      () => challenge({ ...tempo, intent, request: { ...tempo.request, amount: '0' } }),
      'https://sub.example.test',
    )
    expect(code).toBe(1)
    expect(output).toContain('exact hostname')
  }
})
test('recognizes USDC only on a matching chain and contract', async () => {
  const ch = {
    ...tempo,
    method: 'evm',
    request: {
      ...tempo.request,
      amount: '1000',
      currency: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      methodDetails: { chainId: 8453 },
    },
  }
  const { output } = await run(['--json'], () =>
    challenge(ch, {
      ...ch,
      id: 'other',
      request: { ...ch.request, methodDetails: { chainId: 1 } },
    }),
  )
  const offers = JSON.parse(output).offers
  expect(offers[0]).toMatchObject({ price: '0.001 USDC', network: 'Base' })
  expect(offers[1].price).toBeUndefined()
})
test('groups equal charges, not recipients with identical shortened addresses', async () => {
  const other = { ...tempo, id: 'two', request: { ...tempo.request, currency: tokens.ousd } }
  const serve = () =>
    challenge(tempo, other, {
      ...other,
      id: 'three',
      request: { ...other.request, recipient: '0x1234000000000000000000000000000000007890' },
    })
  const { output } = await run([], serve)
  expect(output).toContain('Offers 1–2')
  expect(output).toContain('Offer 3')
  expect(output).toContain('pathUSD, OUSD')
  const detail = await run(['--details'], serve)
  expect(detail.output).toContain('Offer 2')
  expect(detail.output).toContain(tempo.expires)
})
test('generated JavaScript keeps request data out of source', async () => {
  const { output } = await run(['--code', '--json', '--body', '{"input":"private-body"}'])
  const { snippet } = JSON.parse(output)
  expect(snippet).toContain("method: 'POST'")
  expect(snippet).toContain('process.env.BODY')
})

test('method discovery on 404 does not follow a different route', async () => {
  const { output, requests } = await run(['--json', '--openapi'], (req) =>
    new URL(req.url).pathname === '/openapi.json'
      ? Response.json({ paths: { '/private-path': { post: {} } } })
      : new Response(null, { status: 404 }),
  )
  expect(requests).toHaveLength(2)
  expect(output).toContain('Documented methods for this path: POST')
})
test('an error body that never completes does not stall inspection', async () => {
  const cancel = vi.fn()
  const { output } = await run(
    ['--json'],
    () =>
      new Response(new ReadableStream({ cancel }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
  )
  expect(cancel).toHaveBeenCalledOnce()
  expect(JSON.parse(output).code).toBe('invalid_input')
})
