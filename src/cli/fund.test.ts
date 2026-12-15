import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vp/test'
import * as Http from '~test/Http.js'

// Keep fund tests independent of the public Tempo RPC: a stub JSON-RPC server answers the
// faucet, and receipts resolve without a chain.
vi.doMock('viem/actions', async () => {
  const actual = await vi.importActual<typeof import('viem/actions')>('viem/actions')
  return { ...actual, waitForTransactionReceipt: vi.fn(async () => ({ status: 'success' })) }
})

const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-fund-'))
beforeAll(() => vi.stubEnv('XDG_DATA_HOME', dataHome))
afterAll(() => {
  vi.unstubAllEnvs()
  fs.rmSync(dataHome, { recursive: true, force: true })
})

const address = '0x742d35Cc6634c0532925a3b844bC9e7595F8fE00'
const hash = `0x${'ab'.repeat(32)}`

let server: Http.TestServer | undefined
afterEach(() => server?.close())

/** Starts a JSON-RPC stub for Moderato that records the addresses passed to the faucet. */
async function faucetRpc() {
  const funded: unknown[] = []
  server = await Http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, method, params } = JSON.parse(body) as {
      id: number
      method: string
      params: unknown[]
    }
    const result =
      method === 'eth_chainId' ? '0xa5bf' : method === 'tempo_fundAddress' ? [hash] : null
    if (method === 'tempo_fundAddress') funded.push(params[0])
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  return { funded, url: server.url }
}

async function serve(argv: string[]) {
  const { default: cli } = await import('./cli.js')
  let output = ''
  let exitCode: number | undefined
  const origLog = console.log
  console.log = (...args: unknown[]) => {
    output += `${args.map(String).join(' ')}\n`
  }
  try {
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
  }
  return { exitCode, output }
}

describe('account fund --address', () => {
  test('funds the given address without a keychain account', async () => {
    const rpc = await faucetRpc()

    const { exitCode, output } = await serve([
      'account',
      'fund',
      '--address',
      address,
      '--rpc-url',
      rpc.url,
      '--json',
    ])

    expect(exitCode).toBeUndefined()
    expect(rpc.funded).toEqual([address])
    expect(JSON.parse(output)).toEqual({
      address,
      chain: 'testnet',
      transactions: [hash],
    })
  })

  test('prints the address being funded', async () => {
    const rpc = await faucetRpc()

    const { exitCode, output } = await serve([
      'account',
      'fund',
      '--address',
      address,
      '--rpc-url',
      rpc.url,
      '--format',
      'toon',
    ])

    expect(exitCode).toBeUndefined()
    expect(output).toContain(`Funding ${address} on`)
    expect(output).toContain('Funded successfully')
  })

  test('rejects an invalid address', async () => {
    const { exitCode, output } = await serve(['account', 'fund', '--address', '0x1234'])

    expect(exitCode).toBe(2)
    expect(output).toContain('INVALID_ADDRESS')
  })

  test('rejects --address with --account', async () => {
    const { exitCode, output } = await serve([
      'account',
      'fund',
      '--address',
      address,
      '--account',
      'main',
    ])

    expect(exitCode).toBe(2)
    expect(output).toContain('INVALID_ARGUMENTS')
    expect(output).toContain('Pass either --account or --address')
  })

  test('is listed in help', async () => {
    const { output } = await serve(['account', 'fund', '--help'])

    expect(output).toContain('--address <string>')
  })
})
