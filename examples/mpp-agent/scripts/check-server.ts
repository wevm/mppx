// Offline HTTP host/origin validation checks: `pnpm exec tsx scripts/check-server.ts`
import { rmSync } from 'node:fs'
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'

import { createRun, emit, runs } from '../src/events.ts'
import { createHandler, fromThisPage, send } from '../src/http.ts'

let failed = 0
const check = (name: string, ok: boolean, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` (${detail})` : ''}`)
  if (!ok) failed++
}

const sessionToken = 'test-session-token-1234'
const walletAddress = '0x1111111111111111111111111111111111111111'
const keyAddress = '0x2222222222222222222222222222222222222222'

const sampleRun = createRun('check server host validation', false)
emit(sampleRun, 'run.started', {
  task: sampleRun.task,
  hints: false,
  subagents: false,
  model: 'test-model',
  network: 'mainnet',
  budget: sampleRun.budget,
  wallet: { address: walletAddress, balanceUsd: 10, mode: 'tempo-wallet', accessKey: keyAddress },
})
sampleRun.finished = true
const createdRunIds = [sampleRun.id]

let port = 0
const handle = createHandler({
  walletAddress,
  keyAddress,
  mode: 'tempo-wallet',
  walletSnapshot: async () => ({ balanceUsd: 10, allowanceUsd: 5, allowanceLimitUsd: 10 }),
  verifyRun: async () => ({ ok: true, txCount: 0 }),
  verifyWallet: async () => ({ ok: true, scope: 'runs', address: walletAddress }),
  runAgent: async (run) => {
    createdRunIds.push(run.id)
    run.finished = true
  },
  getPort: () => port,
  sessionToken,
})

const server = createServer((req, res) =>
  handle(req, res).catch((err) => send(res, 500, { error: String(err?.message ?? err) })),
)
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
port = (server.address() as AddressInfo).port

function req(
  path: string,
  opts: { method?: string; headers?: Record<string, string | undefined>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {}
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      if (v !== undefined) headers[k] = v
    }
    const r = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method: opts.method ?? 'GET',
        headers,
      },
      (res) => {
        let body = ''
        res.on('data', (chunk) => (body += chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }))
      },
    )
    r.on('error', reject)
    if (opts.body) r.write(opts.body)
    r.end()
  })
}

const readPaths = [
  '/',
  '/try.html',
  '/api/wallet',
  '/api/site/index',
  `/api/site/runs/${sampleRun.id}`,
  `/api/runs/${sampleRun.id}/verify`,
  '/api/verify/wallet',
  `/api/runs/${sampleRun.id}/events`,
]

// Non-loopback Host headers must be rejected on every read endpoint and never leak session/wallet/run data.
for (const badHost of [
  `rebind.example:${port}`,
  `127.0.0.1.example.test:${port}`,
  `sub.localhost:${port}`,
  `0.0.0.0:${port}`,
]) {
  for (const path of readPaths) {
    const r = await req(path, { headers: { host: badHost } })
    check(
      `rejects non-loopback Host ${badHost} on GET ${path}`,
      r.status === 403 && !r.body.includes(sessionToken) && !r.body.includes(walletAddress),
      `status=${r.status}`,
    )
  }
}

// Missing Host header rejected by unit check.
check(
  'fromThisPage rejects missing Host header',
  !fromThisPage({ headers: {} } as IncomingMessage, port),
)

// Foreign or wrong-port Origin headers must be rejected even with a loopback Host.
for (const badOrigin of [
  `http://rebind.example:${port}`,
  `http://127.0.0.1:${port + 1}`,
  `https://127.0.0.1:${port}`,
  'null',
]) {
  const r = await req('/api/wallet', {
    headers: { host: `127.0.0.1:${port}`, origin: badOrigin },
  })
  check(
    `rejects Origin ${badOrigin} on GET /api/wallet`,
    r.status === 403 && !r.body.includes(walletAddress),
    `status=${r.status}`,
  )
}

// Valid loopback Host headers succeed across read endpoints.
for (const goodHost of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
  const r = await req('/api/wallet', { headers: { host: goodHost } })
  check(
    `allows loopback Host ${goodHost} on GET /api/wallet`,
    r.status === 200 && r.body.includes(walletAddress),
    `status=${r.status}`,
  )
}

for (const path of readPaths) {
  const r = await req(path, { headers: { host: `127.0.0.1:${port}` } })
  check(`allows loopback Host on GET ${path}`, r.status === 200, `status=${r.status}`)
}

// POST /api/runs still requires loopback Host, matching Origin, and session token.
{
  const body = JSON.stringify({ task: 'hello' })
  const bad = await req('/api/runs', {
    method: 'POST',
    headers: {
      host: `rebind.example:${port}`,
      origin: `http://rebind.example:${port}`,
      'content-type': 'application/json',
      'x-mpp-session': sessionToken,
    },
    body,
  })
  check('rejects POST /api/runs with non-loopback Host', bad.status === 403, `status=${bad.status}`)

  const noSession = await req('/api/runs', {
    method: 'POST',
    headers: {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      'content-type': 'application/json',
    },
    body,
  })
  check(
    'rejects POST /api/runs without session token',
    noSession.status === 403,
    `status=${noSession.status}`,
  )

  const good = await req('/api/runs', {
    method: 'POST',
    headers: {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      'content-type': 'application/json',
      'x-mpp-session': sessionToken,
    },
    body,
  })
  check(
    'allows POST /api/runs with loopback Host, Origin, and session',
    good.status === 200,
    `status=${good.status}`,
  )
}

server.close()
for (const id of createdRunIds) {
  rmSync(`runs/${id}.jsonl`, { force: true })
  runs.delete(id)
}
console.log(failed ? `${failed} FAILED` : 'all server checks passed')
process.exit(failed ? 1 : 0)
