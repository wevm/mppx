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
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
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
    for (const [, options] of fetch.mock.calls)
      expect(options).toMatchObject({ redirect: 'error', [skipPayment]: true })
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
