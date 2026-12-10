// Policy unit checks: `pnpm exec tsx scripts/check-policy.ts` (no network except DNS, no key needed).
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import { fetch as undiciFetch } from 'undici'
import { pad } from 'viem'

import { config } from '../src/config.ts'
import {
  blockedHost,
  checkPayment,
  fetchPublicMedia,
  isPrivateIp,
  pollsAllowed,
  publicDispatcher,
  publicLookup,
  type Quote,
  type Resolve,
} from '../src/policy.ts'

let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
  if (!ok) failed++
}

config.dryRun = false
// Pin the budget so these checks don't depend on config defaults.
config.budget = { totalUsd: 1.0, inferenceUsd: 0.5, toolsUsd: 0.5, perCallUsd: 0.1 }
for (const h of [
  'localhost',
  'printer.local',
  '127.0.0.1',
  '10.1.2.3',
  '172.20.0.1',
  '192.168.1.1',
  '169.254.169.254',
  '[::1]',
  '[fd00::1]',
  '[::ffff:127.0.0.1]',
  new URL('http://[::ffff:127.0.0.1]/').hostname,
  'db.consul',
  'consul',
  'host.local',
  'localtest.me' /* public name resolving to 127.0.0.1 */,
])
  check(`blocked host ${h}`, !!(await blockedHost(h)), (await blockedHost(h)) ?? '')
for (const h of ['exa.mpp.tempo.xyz', 'mpp.dev', '8.8.8.8', '172.32.0.1'])
  check(`allowed host ${h}`, (await blockedHost(h)) === null)
// Special-use ranges, IPv4 and IPv6, including IPv4 addresses carried in IPv6.
for (const ip of [
  '0.0.0.0',
  '100.64.0.1',
  '100.127.255.254',
  '192.0.0.8',
  '192.0.2.1',
  '198.18.0.1',
  '198.51.100.1',
  '203.0.113.1',
  '224.0.0.1',
  '240.0.0.1',
  '255.255.255.255',
  '::',
  '::1',
  '::7f00:1',
  '::ffff:100.64.0.1',
  '::ffff:a00:1',
  '64:ff9b::10.0.0.1',
  '64:ff9b:1::1',
  '100::1',
  '2001::1',
  '2001:db8::1',
  '2002:7f00:1::1',
  '3fff::1',
  '5f00::1',
  'fc00::1',
  'fe80::1',
  'fe80::1%eth0',
  'fec0::1',
  'ff02::1',
  'not-an-ip',
])
  check(`private address ${ip}`, isPrivateIp(ip))
for (const ip of [
  '8.8.8.8',
  '100.63.255.255',
  '100.128.0.1',
  '198.20.0.1',
  '223.255.255.255',
  '::ffff:8.8.8.8',
  '64:ff9b::8.8.8.8',
  '2606:4700::1111',
  '2001:4860:4860::8888',
])
  check(`public address ${ip}`, !isPrivateIp(ip))
check('blocked host 100.64.0.1', !!(await blockedHost('100.64.0.1')))
check('blocked host [64:ff9b::a9fe:a9fe]', !!(await blockedHost('[64:ff9b::a9fe:a9fe]')))

const zero = { totalUsd: 0, llm: 0, http: 0 }
const q = (o: Partial<Quote>): Quote => ({
  quotedUsd: 0.005,
  chainId: config.chain.id,
  currency: config.token,
  host: 'exa.mpp.tempo.xyz',
  kind: 'http',
  ...o,
})
const decide = (o: Partial<Quote>, spent = zero) => checkPayment(q(o), spent)

check('normal quote allowed', decide({}).decision === 'allow')
for (const host of ['stableemail.dev', 'inbox.agentmail.to', 'api.zinc.io', 'my-billboard.xyz'])
  check(`side effect ${host}`, decide({ host }).reason === 'side effect')
config.allowSideEffectHosts = ['agentmail.to']
check('side effect allowlisted', decide({ host: 'inbox.agentmail.to' }).decision === 'allow')
config.allowSideEffectHosts = []
for (const path of ['/agentmail/v0/inboxes/x/messages/send', '/agentphone/v1/messages'])
  check(
    `side effect path ${path}`,
    decide({ host: 'mpp.orthogonal.com', path }).reason === 'side effect',
  )
check(
  'non-side-effect path allowed',
  decide({ host: 'mpp.orthogonal.com', path: '/serper/search' }).decision === 'allow',
)
check('per-call cap at limit allowed', decide({ quotedUsd: 0.1 }).decision === 'allow')
check('per-call cap exceeded', decide({ quotedUsd: 0.11 }).reason.includes('per-call cap'))
check(
  'invalid NaN quote denied',
  decide({ quotedUsd: Number.NaN }).reason === 'invalid payment quote',
)
check(
  'invalid negative quote denied',
  decide({ quotedUsd: -0.01 }).reason === 'invalid payment quote',
)
check(
  'invalid Infinity quote denied',
  decide({ quotedUsd: Number.POSITIVE_INFINITY }).reason === 'invalid payment quote',
)
check(
  'total budget',
  decide({ quotedUsd: 0.05 }, { totalUsd: 0.98, llm: 0.49, http: 0.49 }).reason.includes('total'),
)
check(
  'tools budget split',
  decide({ quotedUsd: 0.05 }, { totalUsd: 0.5, llm: 0.03, http: 0.47 }).reason.includes(
    'http budget',
  ),
)
check(
  'inference budget split',
  decide(
    { quotedUsd: 0.05, kind: 'llm' },
    { totalUsd: 0.5, llm: 0.47, http: 0.03 },
  ).reason.includes('llm budget'),
)
check(
  'llm allowed while tools exhausted',
  decide({ quotedUsd: 0.05, kind: 'llm' }, { totalUsd: 0.5, llm: 0, http: 0.5 }).decision ===
    'allow',
)
check('wrong chain', decide({ chainId: 1 }).reason === 'unsupported payment method')
check(
  'wrong token',
  decide({ currency: pad('0x01', { size: 20 }) }) /* any token that isn't ours */.reason ===
    'unsupported payment method',
)
const jobs = { ...config.jobs, maxPollsPerWait: 60, maxPollsPerRun: 150 }
check('polls: per-wait cap', pollsAllowed(0, jobs) === 60)
check('polls: run-level cap shrinks a wait', pollsAllowed(140, jobs) === 10)
check(
  'polls: run-level cap exhausted',
  pollsAllowed(150, jobs) === 0 && pollsAllowed(999, jobs) === 0,
)
// Media downloads: https and public hosts only, checked again on every redirect.
const requested: string[] = []
const stubFetch = (async (input: URL | RequestInfo) => {
  const url = String(input)
  requested.push(url)
  if (url === 'https://cdn.example/redirect-private')
    return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } })
  if (url === 'https://cdn.example/redirect-http')
    return new Response(null, { status: 302, headers: { location: 'http://cdn.example/a.png' } })
  if (url === 'https://cdn.example/redirect-public')
    return new Response(null, { status: 302, headers: { location: '/a.png' } })
  return new Response('media')
}) as typeof fetch
const stubBlocked = async (host: string) => (host === 'cdn.example' ? null : blockedHost(host))
const media = async (url: string) =>
  fetchPublicMedia(url, { fetch: stubFetch, blocked: stubBlocked }).then(
    async (r) => `ok:${await r.text()}`,
    (e: Error) => `refused:${e.message}`,
  )
check('media: public https fetched', (await media('https://cdn.example/a.png')) === 'ok:media')
check(
  'media: public redirect followed',
  (await media('https://cdn.example/redirect-public')) === 'ok:media' &&
    requested.at(-1) === 'https://cdn.example/a.png',
)
for (const url of [
  'http://cdn.example/a.png',
  'https://127.0.0.1/a.png',
  'https://[::1]/a.png',
  'https://169.254.169.254/latest/meta-data/',
  'https://localhost/a.png',
  'https://cdn.example/redirect-private',
  'https://cdn.example/redirect-http',
]) {
  const before = requested.length
  const result = await media(url)
  check(`media: refused ${url}`, result.startsWith('refused:'), result)
  check(
    `media: never requested a refused target for ${url}`,
    !requested.slice(before).some((u) => !u.startsWith('https://cdn.example/')),
  )
}

// The connection refuses a private address even when DNS answered with a public one before.
const resolveTo =
  (...addresses: string[]): Resolve =>
  (_hostname, _options, callback) =>
    callback(
      null,
      addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
    )
const lookupResult = (resolve: Resolve, all: boolean) =>
  new Promise<string>((done) =>
    publicLookup(resolve)('media.test', { all }, (error, address) =>
      done(error ? `refused:${error.message}` : JSON.stringify(address)),
    ),
  )
check(
  'lookup: public address used',
  (await lookupResult(resolveTo('8.8.8.8'), false)) === '"8.8.8.8"',
)
check(
  'lookup: all public addresses used',
  (await lookupResult(resolveTo('8.8.8.8', '2001:4860:4860::8888'), true)).includes('2001:4860'),
)
for (const addresses of [['127.0.0.1'], ['8.8.8.8', '10.0.0.1'], ['::1']])
  check(
    `lookup: refused ${addresses.join(', ')}`,
    (await lookupResult(resolveTo(...addresses), true)).startsWith('refused:'),
  )
const server = createServer((_req, res) => res.end('private'))
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
const { port } = server.address() as AddressInfo
const connected = await undiciFetch(`http://media.test:${port}/`, {
  dispatcher: publicDispatcher(resolveTo('127.0.0.1')),
}).then(
  async (r) => `ok:${await r.text()}`,
  (e: Error) => `refused:${(e.cause as Error | undefined)?.message ?? e.message}`,
)
check(
  'connection: refused a name that resolves to loopback',
  connected.startsWith('refused:'),
  connected,
)
server.close()

config.dryRun = true
check('dry run denies', decide({}).reason.startsWith('dry run'))

console.log(failed ? `${failed} FAILED` : 'all policy checks passed')
process.exit(failed ? 1 : 0)
