import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, expect, test, vi } from 'vp/test'

import * as Challenge from '../Challenge.js'
import * as Constants from '../Constants.js'
import * as Credential from '../Credential.js'
import cli from './cli.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('the CLI creates its Credential through the payment lifecycle', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-cli-lifecycle-'))
  const configPath = path.join(configDir, 'mppx.config.mjs')
  const mppxModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
  const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
  // The method reports in its Credential whether `PaymentLifecycle.createCredential` called it.
  fs.writeFileSync(
    configPath,
    `
import { Credential, Method, z } from ${JSON.stringify(mppxModuleUrl)}
import { defineConfig } from ${JSON.stringify(cliModuleUrl)}

const method = Method.toClient(Method.from({
  name: 'mock',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string(), decimals: z.number(), recipient: z.string() }),
  },
}), {
  async createCredential({ challenge }) {
    const token = (new Error().stack ?? '').includes('PaymentLifecycle.ts') ? 'lifecycle' : 'direct'
    return Credential.serialize({ challenge, payload: { token } })
  },
})

export default defineConfig({ methods: [method] })
    `.trim(),
  )
  const challenge = Challenge.serialize(
    Challenge.from({
      id: 'lifecycle',
      intent: 'charge',
      method: 'mock',
      realm: 'api.example.com',
      request: { amount: '1', currency: 'MOCK', decimals: 6, recipient: '0x01' },
    }),
  )
  const tokens: unknown[] = []
  vi.stubGlobal('fetch', async (_input: unknown, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get('Authorization')
    if (!authorization)
      return new Response(null, {
        headers: { [Constants.Headers.wwwAuthenticate]: challenge },
        status: 402,
      })
    tokens.push(Credential.deserialize(authorization).payload)
    return new Response('paid')
  })

  const output: string[] = []
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    output.push(String(chunk))
    return true
  })
  try {
    let exitCode: number | undefined
    await cli.serve(['https://api.example.com/resource', '--config', configPath, '--silent'], {
      stdout() {},
      exit(code) {
        exitCode = code
      },
    })
    expect(exitCode).toBeUndefined()
    expect(output.join('')).toContain('paid')
    expect(tokens).toEqual([{ token: 'lifecycle' }])
  } finally {
    fs.rmSync(configDir, { force: true, recursive: true })
  }
})
