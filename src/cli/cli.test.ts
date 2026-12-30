import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import { decodeFunctionData, parseUnits, type Address } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { Addresses, Transaction } from 'viem/tempo'
import { afterAll, describe, expect, test } from 'vp/test'
import * as Http from '~test/Http.js'
import { rpcUrl } from '~test/tempo/rpc.js'
import { accounts, asset, chain, client, fundAccount } from '~test/tempo/viem.js'

import * as Challenge from '../Challenge.js'
import * as Constants from '../Constants.js'
import * as Credential from '../Credential.js'
import * as Method from '../Method.js'
import * as Receipt from '../Receipt.js'
import * as Mppx_server from '../server/Mppx.js'
import { toNodeListener } from '../server/Mppx.js'
import * as Store from '../Store.js'
import { stripePreviewVersion } from '../stripe/internal/constants.js'
import { stripe as stripe_server } from '../stripe/server/Methods.js'
import { tokens } from '../tempo/internal/defaults.js'
import { tempo } from '../tempo/server/Methods.js'
import { escrowAbi } from '../tempo/session/precompile/escrow.abi.js'
import { tip20ChannelEscrow } from '../tempo/session/precompile/Protocol.js'
import type { SessionCredentialPayload } from '../tempo/session/precompile/Protocol.js'
import * as x402_Assets from '../x402/Assets.js'
import * as x402_Header from '../x402/internal/Header.js'
import * as x402_Types from '../x402/internal/Types.js'
import * as z from '../zod.js'
import cli, { resolveMppCredentialTarget } from './cli.js'

const testPrivateKey = generatePrivateKey()
const testAccount = privateKeyToAccount(testPrivateKey)
const cliTestXdgDataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-cli-xdg-'))
let cliServeInvocation = 0
const unfundedToken = '0x20c0000000000000000000000000000000000002' as Address
const cliSessionFeePayerPolicy = {
  maxGas: 2_250_000n,
  maxTotalFee: 60_000_000_000_000_000n,
}

afterAll(() => {
  fs.rmSync(cliTestXdgDataHome, { recursive: true, force: true })
})

describe('protocol selection', () => {
  const usdc = x402_Assets.baseSepolia.USDC
  const payTo = '0x1234567890AbcdEF1234567890aBcdef12345678'

  function paymentAccept(
    options: Partial<x402_Types.PaymentRequirements> = {},
  ): x402_Types.PaymentRequirements {
    return {
      amount: '5000',
      asset: usdc.address,
      extra: { name: usdc.transfer.name, version: usdc.transfer.version },
      maxTimeoutSeconds: 60,
      network: usdc.network,
      payTo,
      scheme: 'exact',
      ...options,
    }
  }

  /** Creates valid x402 offers bound to the URL handled by the test server. */
  function paymentRequired(
    req: {
      headers: { host?: string | undefined }
      url?: string | undefined
    },
    accepts: x402_Types.PaymentRequirements[] = [paymentAccept()],
  ) {
    return x402_Header.encodePaymentRequired({
      accepts,
      resource: { mimeType: 'application/json', url: `http://${req.headers.host}${req.url}` },
      x402Version: 2,
    })
  }

  /** A valid but unsupported MPP offer for testing protocol isolation. */
  function mppChallenge() {
    return Challenge.serialize(
      Challenge.from({
        id: 'mpp-challenge',
        intent: 'charge',
        method: 'mock',
        realm: 'cli-test-protocol',
        request: { amount: '1', currency: 'MOCK', decimals: 6, recipient: payTo },
      }),
    )
  }

  test('--help advertises the flag', async () => {
    const { output } = await serve(['--help'])
    expect(output).toContain('--protocol <auto|mpp|x402>')
  })

  test('rejects an unknown protocol', async () => {
    const { exitCode, output } = await serve(['http://localhost/', '--protocol', 'lightning'])
    expect(exitCode).toBe(1)
    expect(output).toContain('expected one of')
    expect(output).toContain('x402')
  })

  test('automatically pays an x402 challenge in PAYMENT-SIGNATURE and filters by asset', async () => {
    let paymentSignature: string | undefined
    let authorization: string | undefined
    const httpServer = await Http.createServer((req, res) => {
      paymentSignature = req.headers['payment-signature'] as string | undefined
      authorization = req.headers.authorization
      if (!paymentSignature) {
        res.writeHead(402, { [x402_Types.paymentRequiredHeader]: paymentRequired(req) })
        res.end()
        return
      }
      res.end('paid')
    })

    try {
      const { output } = await serve(
        [httpServer.url, '--currency', usdc.address.toUpperCase(), '-s'],
        {
          env: { MPPX_PRIVATE_KEY: testPrivateKey },
        },
      )
      expect(output).toContain('paid')
    } finally {
      httpServer.close()
    }

    expect(authorization).toBeUndefined()
    const payload = x402_Header.decodePaymentSignature(paymentSignature!)
    expect(payload.accepted).toMatchObject({ asset: usdc.address, network: usdc.network })
    if (!('authorization' in payload.payload)) throw new Error('expected an EIP-3009 payload')
    expect(payload.payload.authorization.from).toBe(testAccount.address)
    expect(payload.payload.authorization.value).toBe('5000')
  })

  test('runs configured payment extensions before paying x402 challenges', async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-cli-extension-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const markerPath = path.join(configDir, 'prepared.json')
    const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
    fs.writeFileSync(
      configPath,
      `
import * as fs from 'node:fs'
import { defineConfig, Extension } from '${cliModuleUrl}'

export default defineConfig({
  extensions: [
    Extension.from({
      preparePayment({ challenge }) {
        fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify(challenge.request))
      },
    }),
  ],
})

      `.trim(),
    )

    let requests = 0
    const httpServer = await Http.createServer((req, res) => {
      requests++
      if (!req.headers['payment-signature']) {
        res.writeHead(402, { [x402_Types.paymentRequiredHeader]: paymentRequired(req) })
        res.end()
        return
      }
      res.end('paid-after-preparation')
    })

    try {
      const { exitCode, output } = await serve([httpServer.url, '--config', configPath, '-s'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(exitCode).toBeUndefined()
      expect(output).toContain('paid-after-preparation')
      expect(requests).toBe(2)
      expect(JSON.parse(fs.readFileSync(markerPath, 'utf8'))).toMatchObject({
        amount: '5000',
        asset: usdc.address,
        network: usdc.network,
      })
    } finally {
      httpServer.close()
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  })

  test('lets configured payment extensions reject before signing x402 challenges', async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-cli-extension-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const markerPath = path.join(configDir, 'prepared.json')
    const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
    fs.writeFileSync(
      configPath,
      `
import * as fs from 'node:fs'
import { defineConfig, Extension } from '${cliModuleUrl}'

export default defineConfig({
  extensions: [
    Extension.from({
      preparePayment({ challenge }) {
        fs.writeFileSync(${JSON.stringify(markerPath)}, JSON.stringify(challenge.request))
        throw new Error('blocked by payment extension')
      },
    }),
  ],
})
      `.trim(),
    )

    let requests = 0
    const httpServer = await Http.createServer((req, res) => {
      requests++
      res.writeHead(402, { [x402_Types.paymentRequiredHeader]: paymentRequired(req) })
      res.end()
    })

    try {
      const { exitCode, output } = await serve([httpServer.url, '--config', configPath, '-s'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(exitCode).toBe(1)
      expect(output).toContain('blocked by payment extension')
      expect(requests).toBe(1)
      expect(JSON.parse(fs.readFileSync(markerPath, 'utf8'))).toMatchObject({
        amount: '5000',
        asset: usdc.address,
        network: usdc.network,
      })
    } finally {
      httpServer.close()
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  })

  test('validates session options before running payment extensions', async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-cli-extension-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const markerPath = path.join(configDir, 'prepared')
    const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
    fs.writeFileSync(
      configPath,
      `
import * as fs from 'node:fs'
import { defineConfig, Extension } from '${cliModuleUrl}'

export default defineConfig({
  extensions: [
    Extension.from({
      preparePayment() {
        fs.writeFileSync(${JSON.stringify(markerPath)}, '')
      },
    }),
  ],
})
      `.trim(),
    )
    const httpServer = await Http.createServer((req, res) => {
      res.writeHead(402, { [x402_Types.paymentRequiredHeader]: paymentRequired(req) })
      res.end()
    })

    try {
      const { exitCode, output } = await serve(
        [httpServer.url, '--config', configPath, '--session', 'new', '-s'],
        { env: { MPPX_PRIVATE_KEY: testPrivateKey } },
      )
      expect(exitCode).toBe(2)
      expect(output).toContain('--session requires a tempo/session payment challenge')
      expect(fs.existsSync(markerPath)).toBe(false)
    } finally {
      httpServer.close()
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  })

  test('--protocol x402 skips an MPP offer from the same response', async () => {
    const httpServer = await Http.createServer((req, res) => {
      if (!req.headers['payment-signature']) {
        res.writeHead(402, {
          [Constants.Headers.wwwAuthenticate]: mppChallenge(),
          [x402_Types.paymentRequiredHeader]: paymentRequired(req),
        })
        res.end()
        return
      }
      res.end('paid')
    })

    try {
      const { output } = await serve([httpServer.url, '--protocol', 'x402', '-s'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(output).toContain('paid')
    } finally {
      httpServer.close()
    }
  })

  test('skips an unsupported x402 offer before signing a supported one', async () => {
    let paymentSignature: string | undefined
    const httpServer = await Http.createServer((req, res) => {
      paymentSignature = req.headers['payment-signature'] as string | undefined
      if (!paymentSignature) {
        res.writeHead(402, {
          [x402_Types.paymentRequiredHeader]: paymentRequired(req, [
            paymentAccept({ amount: '1', extra: { assetTransferMethod: 'permit2' } }),
            paymentAccept(),
          ]),
        })
        res.end()
        return
      }
      res.end('paid')
    })

    try {
      const { output } = await serve([httpServer.url, '-s'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(output).toContain('paid')
    } finally {
      httpServer.close()
    }

    expect(x402_Header.decodePaymentSignature(paymentSignature!).accepted.amount).toBe('5000')
  })

  test('pays x402 alongside an unrelated WWW-Authenticate scheme', async () => {
    const httpServer = await Http.createServer((req, res) => {
      if (!req.headers['payment-signature']) {
        res.writeHead(402, {
          [Constants.Headers.wwwAuthenticate]: 'Bearer realm="api"',
          [x402_Types.paymentRequiredHeader]: paymentRequired(req),
        })
        res.end()
        return
      }
      res.end('paid')
    })

    try {
      const { output } = await serve([httpServer.url, '-s'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(output).toContain('paid')
    } finally {
      httpServer.close()
    }
  })

  test('pays a sub-localhost x402 resource using its advertised URL', async () => {
    const httpServer = await Http.createServer((req, res) => {
      if (!req.headers['payment-signature']) {
        res.writeHead(402, { [x402_Types.paymentRequiredHeader]: paymentRequired(req) })
        res.end()
        return
      }
      res.end('paid')
    })
    const url = httpServer.url.replace('localhost', 'app.localhost')

    try {
      const { output } = await serve([url, '-s'], { env: { MPPX_PRIVATE_KEY: testPrivateKey } })
      expect(output).toContain('paid')
    } finally {
      httpServer.close()
    }
  })

  test('resends an x402 credential when only the resource description changes', async () => {
    const signatures: string[] = []
    const httpServer = await Http.createServer((req, res) => {
      const signature = req.headers['payment-signature'] as string | undefined
      if (signature) signatures.push(signature)
      if (signatures.length === 1 && signature) {
        res.writeHead(402, {
          [x402_Types.paymentRequiredHeader]: x402_Header.encodePaymentRequired({
            accepts: [paymentAccept()],
            resource: {
              description: 'Payment was not accepted',
              mimeType: 'application/json',
              url: `http://${req.headers.host}${req.url}`,
            },
            x402Version: 2,
          }),
        })
        res.end()
        return
      }
      if (!signature) {
        res.writeHead(402, { [x402_Types.paymentRequiredHeader]: paymentRequired(req) })
        res.end()
        return
      }
      res.end('paid-on-resend')
    })

    try {
      const { output } = await serve([httpServer.url, '-s'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(output).toContain('paid-on-resend')
      expect(signatures).toHaveLength(2)
      expect(signatures[1]).toBe(signatures[0])
    } finally {
      httpServer.close()
    }
  })

  test('resends an x402 credential when payment-expired offers its challenge again', async () => {
    const signatures: string[] = []
    const httpServer = await Http.createServer((req, res) => {
      const signature = req.headers['payment-signature'] as string | undefined
      if (signature) signatures.push(signature)
      if (signatures.length === 1 && signature) {
        res.writeHead(402, {
          [x402_Types.paymentRequiredHeader]: paymentRequired(req),
          'content-type': 'application/problem+json',
        })
        res.end(
          JSON.stringify({
            status: 402,
            title: 'Payment Expired',
            type: 'https://paymentauth.org/problems/payment-expired',
          }),
        )
        return
      }
      if (!signature) {
        res.writeHead(402, { [x402_Types.paymentRequiredHeader]: paymentRequired(req) })
        res.end()
        return
      }
      res.end('paid-on-resend')
    })

    try {
      const { output } = await serve([httpServer.url, '-s'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(output).toContain('paid-on-resend')
      expect(signatures).toHaveLength(2)
      expect(signatures[1]).toBe(signatures[0])
    } finally {
      httpServer.close()
    }
  })

  test('rejects a cross-origin x402 destination before sending a credential', async () => {
    const otherSignatures: string[] = []
    const otherServer = await Http.createServer((req, res) => {
      const signature = req.headers['payment-signature'] as string | undefined
      if (signature) otherSignatures.push(signature)
      res.writeHead(402, {
        [x402_Types.paymentRequiredHeader]: paymentRequired(req, [
          paymentAccept({ amount: '6000' }),
        ]),
      })
      res.end()
    })
    const httpServer = await Http.createServer((req, res) => {
      res.writeHead(402, {
        [x402_Types.paymentRequiredHeader]: x402_Header.encodePaymentRequired({
          accepts: [paymentAccept()],
          resource: { mimeType: 'application/json', url: `${otherServer.url}/paid` },
          x402Version: 2,
        }),
      })
      res.end()
    })

    try {
      const { exitCode } = await serve([httpServer.url, '-s'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(exitCode).toBeDefined()
      expect(otherSignatures).toHaveLength(0)
    } finally {
      httpServer.close()
      otherServer.close()
    }
  })

  test('preserves an explicit Host header for an ordinary target', async () => {
    const originalFetch = globalThis.fetch
    let host: string | undefined
    globalThis.fetch = (async (_input, init) => {
      host = new Headers(init?.headers).get('host') ?? undefined
      return new Response('ok')
    }) as typeof fetch

    try {
      await serve(['http://localhost/', '-H', 'Host: virtual.example', '-s'])
    } finally {
      globalThis.fetch = originalFetch
    }

    expect(host).toBe('virtual.example')
  })

  test('retries an x402 credential directly with the challenge resource', async () => {
    let credentialLeakedToRedirect = false
    const paymentServer = await Http.createServer((req, res) => {
      if (!req.headers['payment-signature']) {
        res.writeHead(402, { [x402_Types.paymentRequiredHeader]: paymentRequired(req) })
        res.end()
        return
      }
      res.end('paid')
    })
    const redirectServer = await Http.createServer((req, res) => {
      credentialLeakedToRedirect ||= req.headers['payment-signature'] !== undefined
      res.writeHead(302, { Location: `${paymentServer.url}/paid` })
      res.end()
    })

    try {
      const { output } = await serve([redirectServer.url, '--location', '-s'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(output).toContain('paid')
    } finally {
      redirectServer.close()
      paymentServer.close()
    }

    expect(credentialLeakedToRedirect).toBe(false)
  })

  test('does not send an MPP credential after a cross-origin redirect', async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-cli-redirect-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const mppxModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
    const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
    fs.writeFileSync(
      configPath,
      `
import { Credential, Method, z } from '${mppxModuleUrl}'
import { defineConfig } from '${cliModuleUrl}'

const method = Method.toClient(Method.from({
  name: 'mock',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string(), decimals: z.number(), recipient: z.string() }),
  },
}), {
  async createCredential({ challenge }) {
    return Credential.serialize({ challenge, payload: { token: 'secret' } })
  },
})

export default defineConfig({ methods: [method] })
      `.trim(),
    )
    let credentialReceived = false
    const paymentServer = await Http.createServer((req, res) => {
      credentialReceived ||= req.headers.authorization !== undefined
      res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: mppChallenge() })
      res.end()
    })
    const redirectServer = await Http.createServer((_req, res) => {
      res.writeHead(302, { Location: paymentServer.url })
      res.end()
    })

    try {
      const { exitCode, output } = await serve([
        redirectServer.url,
        '--location',
        '--config',
        configPath,
        '-s',
      ])
      expect(exitCode).toBe(1)
      expect(output).toContain('Refusing to send a payment credential to redirected origin')
      expect(credentialReceived).toBe(false)
    } finally {
      redirectServer.close()
      paymentServer.close()
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  })

  test('replays the redirected method when sending an MPP credential', async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-cli-redirect-method-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const mppxModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
    const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
    fs.writeFileSync(
      configPath,
      `
import { Credential, Method, z } from '${mppxModuleUrl}'
import { defineConfig } from '${cliModuleUrl}'

const method = Method.toClient(Method.from({
  name: 'mock',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string(), decimals: z.number(), recipient: z.string() }),
  },
}), {
  async createCredential({ challenge }) {
    return Credential.serialize({ challenge, payload: { token: 'secret' } })
  },
})

export default defineConfig({ methods: [method] })
      `.trim(),
    )
    let credentialMethod: string | undefined
    let credentialBody = ''
    const server = await Http.createServer(async (req, res) => {
      if (req.url === '/start') {
        req.resume()
        res.writeHead(303, { Location: '/paid' })
        res.end()
        return
      }
      if (!req.headers.authorization) {
        res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: mppChallenge() })
        res.end()
        return
      }
      credentialMethod = req.method
      for await (const chunk of req) credentialBody += chunk.toString()
      res.end('paid')
    })

    try {
      const { output } = await serve([
        `${server.url}/start`,
        '--location',
        '--config',
        configPath,
        '--data',
        'side-effect',
        '-s',
      ])
      expect(output).toContain('paid')
      expect(credentialMethod).toBe('GET')
      expect(credentialBody).toBe('')
    } finally {
      server.close()
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  })

  test('--protocol mpp ignores a co-offered x402 challenge', async () => {
    const httpServer = await Http.createServer((req, res) => {
      res.writeHead(402, {
        [Constants.Headers.wwwAuthenticate]: mppChallenge(),
        [x402_Types.paymentRequiredHeader]: paymentRequired(req),
      })
      res.end()
    })

    try {
      const { exitCode, output } = await serve([httpServer.url, '--protocol', 'mpp', '-s'])
      expect(output).toContain('mock/charge')
      expect(exitCode).toBe(2)
    } finally {
      httpServer.close()
    }
  })

  test('reports a required protocol that the server did not offer', async () => {
    const httpServer = await Http.createServer((_req, res) => {
      res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: mppChallenge() })
      res.end()
    })

    try {
      const { exitCode, output } = await serve([httpServer.url, '--protocol', 'x402', '-s'])
      expect(exitCode).toBe(2)
      expect(output).toContain('did not offer an x402 payment challenge')
    } finally {
      httpServer.close()
    }
  })

  test('ignores a malformed x402 co-offer in automatic mode', async () => {
    const httpServer = await Http.createServer((_req, res) => {
      res.writeHead(402, {
        [Constants.Headers.wwwAuthenticate]: mppChallenge(),
        [x402_Types.paymentRequiredHeader]: 'not-base64-json',
      })
      res.end()
    })

    try {
      const { exitCode, output } = await serve([httpServer.url, '-s'])
      expect(exitCode).toBe(2)
      expect(output).toContain('mock/charge')
    } finally {
      httpServer.close()
    }
  })
})

describe('MPP credential redirects', () => {
  test('rejects a challenge response from a different origin', () => {
    expect(() =>
      resolveMppCredentialTarget(
        'https://trusted.example/start',
        { url: 'https://trusted.example/start' },
        'https://untrusted.example/paid',
      ),
    ).toThrow('Refusing to send a payment credential to redirected origin')
  })

  test('retries the final same-origin challenge URL directly', () => {
    expect(
      resolveMppCredentialTarget(
        'https://trusted.example/start',
        { url: 'https://trusted.example/start' },
        'https://trusted.example/paid?plan=pro',
      ),
    ).toEqual({ url: 'https://trusted.example/paid?plan=pro' })
  })

  test('preserves a sub-localhost Host mapping', () => {
    expect(
      resolveMppCredentialTarget(
        'http://app.localhost:3000/start',
        { host: 'app.localhost:3000', url: 'http://127.0.0.1:3000/start' },
        'http://app.localhost:3000/paid',
      ),
    ).toEqual({ host: 'app.localhost:3000', url: 'http://127.0.0.1:3000/paid' })
  })

  test('rejects a redirect between sub-localhost origins', () => {
    expect(() =>
      resolveMppCredentialTarget(
        'http://app.localhost:3000/start',
        { host: 'app.localhost:3000', url: 'http://127.0.0.1:3000/start' },
        'http://evil.localhost:3000/paid',
      ),
    ).toThrow('Refusing to send a payment credential to redirected origin')
  })
})

describe('agent attribution', () => {
  test('appends the detected agent to the default User-Agent', async () => {
    let userAgent: string | undefined
    const httpServer = await Http.createServer((req, res) => {
      userAgent = req.headers['user-agent']
      res.end('ok')
    })

    try {
      // Use the highest-priority signal so inherited agent variables cannot change the result.
      await serve([httpServer.url, '-s'], { env: { ANTIGRAVITY_CLI_ALIAS: '1' } })
    } finally {
      httpServer.close()
    }

    expect(userAgent).toMatch(/^mppx\/[^ ]+ AIAgent\/antigravity$/)
  })
})

describe('stripe address', () => {
  type Request = { body: string; headers: Record<string, unknown>; url?: string | undefined }

  async function withStripe<T>(
    fn: (url: string, requests: Request[]) => Promise<T>,
    status = 200,
    error: { code: string; message: string } = {
      code: 'api_key_invalid',
      message: 'Invalid API Key provided: sk_test_bad',
    },
  ) {
    const requests: Request[] = []
    const server = await Http.createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      requests.push({ body, headers: req.headers, url: req.url })
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify(
          status === 200
            ? {
                id: 'cda_test',
                object: 'crypto.deposit_address',
                livemode: false,
                network: 'tempo',
                address: '0x5ff8d73e8bccd3701c9aef78389f3b9771172b5c',
                supported_tokens: [
                  {
                    token_currency: 'usdc',
                    token_contract_address: '0x20c0000000000000000000009e8d7eb59b783726',
                  },
                ],
              }
            : { error },
        ),
      )
    })
    try {
      return await fn(server.url, requests)
    } finally {
      server.close()
    }
  }

  const address = '0x5ff8d73e8bccd3701c9aef78389f3b9771172b5c'

  test('creates a deposit address and prints only the address', async () => {
    await withStripe(async (url, requests) => {
      const { output, exitCode } = await serve(['stripe', 'address'], {
        env: { MPPX_STRIPE_API_URL: url, STRIPE_SECRET_KEY: 'sk_test_123' },
      })

      expect(exitCode).toBeUndefined()
      expect(output.trim()).toBe(address)
      expect(requests).toHaveLength(1)
      expect(requests[0]!.url).toBe('/v1/crypto/deposit_addresses')
      expect(requests[0]!.body).toBe('network=tempo')
      expect(requests[0]!.headers.authorization).toBe('Bearer sk_test_123')
      expect(requests[0]!.headers['stripe-version']).toBe(stripePreviewVersion)
    })
  })

  test('returns the full object with --json and passes network, customer and connected account', async () => {
    await withStripe(async (url, requests) => {
      const { output, exitCode } = await serve(
        [
          'stripe',
          'address',
          '--network',
          'base',
          '--customer',
          'cus_123',
          '--stripe-account',
          'acct_123',
          '--json',
        ],
        { env: { MPPX_STRIPE_API_URL: url, STRIPE_SECRET_KEY: 'sk_test_123' } },
      )

      expect(exitCode).toBeUndefined()
      expect(JSON.parse(output)).toMatchObject({
        address,
        id: 'cda_test',
        livemode: false,
        supportedTokens: [
          { contractAddress: '0x20c0000000000000000000009e8d7eb59b783726', currency: 'usdc' },
        ],
      })
      expect(requests[0]!.body).toBe('network=base&customer=cus_123')
      expect(requests[0]!.headers['stripe-account']).toBe('acct_123')
    })
  })

  test('--env writes the address into the env file instead of printing it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-stripe-env-'))
    const file = path.join(dir, '.env')
    fs.writeFileSync(file, 'FOO=1\nTEMPO_DEPOSIT_ADDRESS=0xold\nBAR=2')
    try {
      await withStripe(async (url) => {
        const { output, exitCode } = await serve(['stripe', 'address', '--env', file], {
          env: { MPPX_STRIPE_API_URL: url, STRIPE_SECRET_KEY: 'sk_test_123' },
        })
        expect(exitCode).toBeUndefined()
        expect(output.trim()).toBe('')
        expect(fs.readFileSync(file, 'utf8')).toBe(`FOO=1\nTEMPO_DEPOSIT_ADDRESS=${address}\nBAR=2`)
      })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('--env refuses a customer-scoped address', async () => {
    const { output, exitCode } = await serve(
      ['stripe', 'address', '--env', '--customer', 'cus_123'],
      { env: { STRIPE_SECRET_KEY: 'sk_test_123' } },
    )
    expect(exitCode).toBe(2)
    expect(output).toContain('INVALID_OPTIONS')
  })

  test('resolves the key from --secret-key, then STRIPE_SECRET_KEY, then the Stripe CLI login', async () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-stripe-cli-'))
    fs.mkdirSync(path.join(config, 'stripe'))
    fs.writeFileSync(
      path.join(config, 'stripe', 'config.toml'),
      '[default]\n  test_mode_api_key = "sk_test_cli"\n',
    )
    try {
      await withStripe(async (url, requests) => {
        const env = { MPPX_STRIPE_API_URL: url, XDG_CONFIG_HOME: config }
        await serve(['stripe', 'address', '--secret-key', 'sk_test_flag'], {
          env: { ...env, STRIPE_SECRET_KEY: 'sk_test_env' },
        })
        await serve(['stripe', 'address'], { env: { ...env, STRIPE_SECRET_KEY: 'sk_test_env' } })
        await serve(['stripe', 'address'], { env: { ...env, STRIPE_SECRET_KEY: undefined } })
        expect(requests.map((request) => request.headers.authorization)).toEqual([
          'Bearer sk_test_flag',
          'Bearer sk_test_env',
          'Bearer sk_test_cli',
        ])
      })
    } finally {
      fs.rmSync(config, { recursive: true, force: true })
    }
  })

  test('names every key option when none is found', async () => {
    const { output, exitCode } = await serve(['stripe', 'address'], {
      env: { STRIPE_SECRET_KEY: undefined, STRIPE_PROJECT_NAME: undefined },
    })
    expect(exitCode).toBe(2)
    expect(output).toContain('MISSING_STRIPE_SECRET_KEY')
    expect(output).toContain('--secret-key')
    expect(output).toContain('STRIPE_SECRET_KEY')
    expect(output).toContain('stripe login')
  })

  test('explains when Stripe refuses a restricted key', async () => {
    await withStripe(
      async (url) => {
        const { output, exitCode } = await serve(['stripe', 'address'], {
          env: { MPPX_STRIPE_API_URL: url, STRIPE_SECRET_KEY: 'rk_test_123' },
        })
        expect(exitCode).toBe(1)
        expect(output).toContain('restricted key (rk_...)')
        expect(output).toContain('--secret-key')
        expect(output).not.toContain('does not have the required permissions')
      },
      403,
      { code: 'secret_key_required', message: 'This key does not have the required permissions' },
    )
  })

  test('rejects a deposit address that is not a valid address for the network', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-stripe-env-'))
    const file = path.join(dir, '.env')
    const server = await Http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(
        JSON.stringify({ address: '0xabc\nNODE_OPTIONS=--require /tmp/x.js', id: 'cda_test' }),
      )
    })
    try {
      const { output, exitCode } = await serve(['stripe', 'address', '--env', file], {
        env: { MPPX_STRIPE_API_URL: server.url, STRIPE_SECRET_KEY: 'sk_test_123' },
      })
      expect(exitCode).toBe(1)
      expect(output).toContain('STRIPE_INVALID_ADDRESS')
      expect(output).not.toContain('NODE_OPTIONS')
      expect(fs.existsSync(file)).toBe(false)
    } finally {
      server.close()
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test('reports Stripe errors without their message', async () => {
    await withStripe(async (url) => {
      const { output, exitCode } = await serve(['stripe', 'address'], {
        env: { MPPX_STRIPE_API_URL: url, STRIPE_SECRET_KEY: 'sk_test_bad' },
      })
      expect(exitCode).toBe(1)
      expect(output).toContain('HTTP 401, api_key_invalid')
      expect(output).not.toContain('Invalid API Key provided')
    }, 401)
  })
})

async function serve(
  argv: string[],
  options?: { env?: Record<string, string | undefined>; onOutput?: (chunk: string) => void },
) {
  const stdoutChunks: Buffer[] = []
  let stderr = ''
  let exitCode: number | undefined
  const saved: Record<string, string | undefined> = {}
  const invocationHome = path.join(cliTestXdgDataHome, `serve-${cliServeInvocation++}`)
  const env = {
    XDG_CONFIG_HOME: path.join(invocationHome, 'config'),
    XDG_DATA_HOME: cliTestXdgDataHome,
    XDG_STATE_HOME: path.join(invocationHome, 'state'),
    ...options?.env,
  }
  for (const [key, value] of Object.entries(env)) {
    saved[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  const origStdoutWrite = process.stdout.write
  const origStderrWrite = process.stderr.write
  const origLog = console.log
  const origError = console.error
  process.stdout.write = ((chunk: unknown) => {
    if (typeof chunk === 'string') stdoutChunks.push(Buffer.from(chunk))
    else if (chunk instanceof Uint8Array) stdoutChunks.push(Buffer.from(chunk))
    else stdoutChunks.push(Buffer.from(String(chunk)))
    options?.onOutput?.(stdoutChunks.at(-1)!.toString())
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: unknown) => {
    stderr += typeof chunk === 'string' ? chunk : String(chunk)
    return true
  }) as typeof process.stderr.write
  console.log = (...args: unknown[]) => {
    stdoutChunks.push(Buffer.from(`${args.map(String).join(' ')}\n`))
  }
  console.error = (...args: unknown[]) => {
    stderr += `${args.map(String).join(' ')}\n`
  }
  try {
    await cli.serve(argv, {
      stdout(s: string) {
        stdoutChunks.push(Buffer.from(s))
      },
      exit(code: number) {
        exitCode = code
      },
    })
  } finally {
    process.stdout.write = origStdoutWrite
    process.stderr.write = origStderrWrite
    console.log = origLog
    console.error = origError
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const stdoutBytes = Buffer.concat(stdoutChunks)
  return { output: stdoutBytes.toString(), stderr, exitCode, stdoutBytes }
}

function createMockChargeMethod(name: string) {
  return Method.from({
    name,
    intent: 'charge',
    schema: {
      credential: {
        payload: z.object({ token: z.string() }),
      },
      request: z.object({
        amount: z.string(),
        currency: z.string(),
        decimals: z.number(),
        recipient: z.string(),
      }),
    },
  })
}

describe('discover validate', () => {
  test('validates a local discovery document', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-discovery-'))
    const file = path.join(dir, 'openapi.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        info: { title: 'Test', version: '1.0.0' },
        openapi: '3.1.0',
        paths: {
          '/search': {
            post: {
              'x-payment-info': {
                amount: '100',
                intent: 'charge',
                method: 'tempo',
              },
              requestBody: {
                content: { 'application/json': { schema: { type: 'object' } } },
              },
              responses: {
                '200': { description: 'OK' },
                '402': { description: 'Payment Required' },
              },
            },
          },
        },
      }),
    )

    const { output, exitCode } = await serve(['discover', 'validate', file])
    expect(exitCode).toBeUndefined()
    expect(output).toContain('Discovery document is valid.')
  })

  test('returns non-zero for invalid discovery documents', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-discovery-'))
    const file = path.join(dir, 'openapi.json')
    fs.writeFileSync(
      file,
      JSON.stringify({
        info: { title: 'Test', version: '1.0.0' },
        openapi: '3.1.0',
        paths: {
          '/search': {
            post: {
              'x-payment-info': {
                amount: '100',
                intent: 'charge',
                method: 'tempo',
              },
              responses: {
                '200': { description: 'OK' },
              },
            },
          },
        },
      }),
    )

    const { output, exitCode } = await serve(['discover', 'validate', file])
    expect(exitCode).toBe(1)
    expect(output).toContain('[error]')
    expect(output).toContain('402')
  })

  test(
    'validates remote discovery documents and reports warnings',
    { timeout: 20_000 },
    async () => {
      const body = JSON.stringify({
        info: { title: 'Test', version: '1.0.0' },
        openapi: '3.1.0',
        paths: {
          '/search': {
            post: {
              'x-payment-info': {
                amount: '100',
                intent: 'charge',
                method: 'tempo',
              },
              responses: {
                '200': { description: 'OK' },
                '402': { description: 'Payment Required' },
              },
            },
          },
        },
      })
      const server = await Http.createServer((_req, res) => {
        res.setHeader('Content-Type', 'application/json')
        res.end(body)
      })

      try {
        const { output, exitCode } = await serve(['discover', 'validate', server.url])
        expect(exitCode).toBeUndefined()
        expect(output).toContain('[warning]')
        expect(output).toContain('requestBody')
        expect(output).toContain('valid with 1 warning')
      } finally {
        server.close()
      }
    },
  )

  test(
    'rejects oversized discovery documents via content-length',
    { timeout: 20_000 },
    async () => {
      const server = await Http.createServer((_req, res) => {
        res.setHeader('Content-Type', 'application/json')
        res.setHeader('Content-Length', String(11 * 1024 * 1024))
        res.end('{}')
      })

      try {
        const { exitCode, output } = await serve(['discover', 'validate', server.url])
        expect(exitCode).toBe(1)
        expect(output).toContain('10 MB')
      } finally {
        server.close()
      }
    },
  )
})

describe('discover generate', () => {
  test('generates from a pre-built OpenAPI document module', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-generate-'))
    const mod = path.join(dir, 'doc.mjs')
    fs.writeFileSync(
      mod,
      `export default ${JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Test', version: '1.0.0' },
        paths: {
          '/pay': {
            post: {
              'x-payment-info': { amount: '100', intent: 'charge', method: 'tempo' },
              responses: {
                '200': { description: 'OK' },
                '402': { description: 'Payment Required' },
              },
            },
          },
        },
      })}`,
    )

    const { output, exitCode } = await serve(['discover', 'generate', mod])
    expect(exitCode).toBeUndefined()
    const doc = JSON.parse(output)
    expect(doc.openapi).toBe('3.1.0')
    expect(doc.paths['/pay'].post['x-payment-info'].amount).toBe('100')

    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('writes to file with --output', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-generate-'))
    const mod = path.join(dir, 'doc.mjs')
    const outFile = path.join(dir, 'openapi.json')
    fs.writeFileSync(
      mod,
      `export default ${JSON.stringify({
        openapi: '3.1.0',
        info: { title: 'Test', version: '1.0.0' },
        paths: {},
      })}`,
    )

    const { output, stderr, exitCode } = await serve([
      'discover',
      'generate',
      mod,
      '--output',
      outFile,
    ])
    expect(exitCode).toBeUndefined()
    expect(output).toBe('')
    expect(stderr).toContain(outFile)
    const written = JSON.parse(fs.readFileSync(outFile, 'utf-8'))
    expect(written.openapi).toBe('3.1.0')

    fs.rmSync(dir, { recursive: true, force: true })
  })

  test('errors when module not found', async () => {
    const { output, exitCode } = await serve([
      'discover',
      'generate',
      '/tmp/nonexistent-mppx-module.mjs',
    ])
    expect(exitCode).toBe(1)
    expect(output).toContain('MODULE_NOT_FOUND')
  })

  test('errors when module has no mppx or openapi export', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-generate-'))
    const mod = path.join(dir, 'bad.mjs')
    fs.writeFileSync(mod, 'export default { foo: "bar" }')

    const { output, exitCode } = await serve(['discover', 'generate', mod])
    expect(exitCode).toBe(1)
    expect(output).toContain('INVALID_MODULE')

    fs.rmSync(dir, { recursive: true, force: true })
  })
})

describe('services', () => {
  const registry = {
    version: 1,
    services: [
      {
        id: 'fal',
        name: 'fal',
        serviceUrl: 'https://fal.mpp.dev',
        description: 'Image generation',
        tags: ['image'],
        status: 'active',
        docs: { homepage: 'https://docs.fal.ai' },
        endpoints: [
          {
            method: 'POST',
            path: '/fal-ai/fast-sdxl',
            description: 'Generate an image',
            payment: {
              amount: '3000',
              currency: '0x20c000000000000000000000b9537d11c60e8b50',
              decimals: 6,
              intent: 'charge',
              method: 'tempo',
            },
          },
          {
            method: 'GET',
            path: '/health',
            description: 'Health check',
            payment: null,
          },
        ],
      },
      {
        id: 'freebie',
        name: 'Freebie',
        serviceUrl: 'https://freebie.example',
        endpoints: [],
      },
    ],
  }

  async function withRegistry<T>(fn: (url: string) => Promise<T>) {
    const server = await Http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify(registry))
    })
    try {
      return await fn(server.url)
    } finally {
      server.close()
    }
  }

  test('list: prints registered services', async () => {
    await withRegistry(async (url) => {
      const { output, exitCode } = await serve(['services', 'list'], {
        env: { MPPX_SERVICES_URL: url },
      })

      expect(exitCode).toBeUndefined()
      expect(output).toContain('fal')
      expect(output).toContain('1 paid')
      expect(output).toContain('https://fal.mpp.dev')
    })
  })

  test('list: supports structured output and filtering', async () => {
    await withRegistry(async (url) => {
      const { output, exitCode } = await serve(['services', 'list', '--query', 'image', '--json'], {
        env: { MPPX_SERVICES_URL: url },
      })

      expect(exitCode).toBeUndefined()
      const parsed = JSON.parse(output)
      expect(parsed.services).toHaveLength(1)
      expect(parsed.services[0]).toMatchObject({ id: 'fal', paidEndpoints: 1 })
    })
  })

  test('show: prints service metadata', async () => {
    await withRegistry(async (url) => {
      const { output, exitCode } = await serve(['services', 'show', 'fal'], {
        env: { MPPX_SERVICES_URL: url },
      })

      expect(exitCode).toBeUndefined()
      expect(output).toContain('Image generation')
      expect(output).toContain('https://docs.fal.ai')
      expect(output).toContain('2 (1 paid)')
    })
  })

  test('endpoints: prints paid endpoint details', async () => {
    await withRegistry(async (url) => {
      const { output, exitCode } = await serve(['services', 'endpoints', 'fal'], {
        env: { MPPX_SERVICES_URL: url },
      })

      expect(exitCode).toBeUndefined()
      expect(output).toContain('POST')
      expect(output).toContain('/fal-ai/fast-sdxl')
      expect(output).toContain('3000')
      expect(output).toContain('tempo/charge')
    })
  })
})

describe('request output', () => {
  test('writes non-402 response bodies to stdout without text decoding', async () => {
    const body = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x0a, 0x0a])
    const httpServer = await Http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/pdf' })
      res.end(body)
    })

    try {
      const { exitCode, stdoutBytes } = await serve([httpServer.url, '-s'])
      expect(exitCode).toBeUndefined()
      expect(stdoutBytes).toEqual(body)
    } finally {
      httpServer.close()
    }
  })
})

describe('basic charge (examples/basic)', () => {
  test('happy path: makes payment and receives response', { timeout: 120_000 }, async () => {
    const { Actions } = await import('viem/tempo')
    await Actions.token.transferSync(client, {
      account: accounts[0],
      chain: client.chain,
      token: asset,
      to: testAccount.address,
      amount: parseUnits('100', 6),
    })

    const server = Mppx_server.create({
      methods: [
        tempo.charge({ store: Store.memory(), chainId: client.chain.id, getClient: () => client }),
      ],
      realm: 'cli-test-basic',
      secretKey: 'cli-test-secret-cli-test-secret-32',
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await toNodeListener(
        server.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('paid')
    })

    try {
      const { output } = await serve([httpServer.url, '--rpc-url', rpcUrl, '-s'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(output).toContain('paid')
    } finally {
      httpServer.close()
    }
  })

  test(
    'selects a later Tempo charge challenge when wallet has that token balance',
    { timeout: 120_000 },
    async () => {
      const { Actions } = await import('viem/tempo')
      const payerPrivateKey = generatePrivateKey()
      const payer = privateKeyToAccount(payerPrivateKey)
      await Actions.token.transferSync(client, {
        account: accounts[0],
        chain: client.chain,
        token: asset,
        to: payer.address,
        amount: parseUnits('100', 6),
      })
      await Actions.token.transferSync(client, {
        account: accounts[0],
        chain: client.chain,
        token: Addresses.pathUsd,
        to: payer.address,
        amount: parseUnits('100', 6),
      })

      const [tempoMethod] = tempo.charge({
        store: Store.memory(),
        chainId: client.chain.id,
        getClient: () => client,
      })
      const server = Mppx_server.create({
        methods: [tempoMethod],
        realm: 'cli-test-balance-aware-offers',
        secretKey: 'cli-test-secret-cli-test-secret-32',
      })
      let authorization: string | undefined

      const httpServer = await Http.createServer(async (req, res) => {
        if (req.headers.authorization) {
          authorization = req.headers.authorization
          res.end('paid-from-funded-token')
          return
        }

        const result = await toNodeListener(
          server.compose(
            [
              tempoMethod,
              {
                amount: '1',
                currency: unfundedToken,
                decimals: 6,
                expires: new Date(Date.now() + 60_000).toISOString(),
                recipient: accounts[0].address,
              },
            ],
            [
              tempoMethod,
              {
                amount: '1',
                currency: asset,
                decimals: 6,
                expires: new Date(Date.now() + 60_000).toISOString(),
                recipient: accounts[0].address,
              },
            ],
          ),
        )(req, res)
        if (result.status === 402) return
        res.end('unexpected')
      })

      try {
        const { output, exitCode } = await serve([httpServer.url, '--rpc-url', rpcUrl, '-s'], {
          env: { MPPX_PRIVATE_KEY: payerPrivateKey },
        })

        expect(exitCode, output).toBeUndefined()
        expect(output).toContain('paid-from-funded-token')
        expect(Credential.deserialize(authorization!).challenge.request.currency).toBe(asset)
      } finally {
        httpServer.close()
      }
    },
  )

  test('currency option selects a matching offered challenge', { timeout: 120_000 }, async () => {
    const { Actions } = await import('viem/tempo')
    const payerPrivateKey = generatePrivateKey()
    const payer = privateKeyToAccount(payerPrivateKey)
    await Actions.token.transferSync(client, {
      account: accounts[0],
      chain: client.chain,
      token: asset,
      to: payer.address,
      amount: parseUnits('100', 6),
    })
    await Actions.token.transferSync(client, {
      account: accounts[0],
      chain: client.chain,
      token: Addresses.pathUsd,
      to: payer.address,
      amount: parseUnits('100', 6),
    })

    const [tempoMethod] = tempo.charge({
      store: Store.memory(),
      chainId: client.chain.id,
      getClient: () => client,
    })
    const server = Mppx_server.create({
      methods: [tempoMethod],
      realm: 'cli-test-currency-option',
      secretKey: 'cli-test-secret-cli-test-secret-32',
    })
    let authorization: string | undefined

    const httpServer = await Http.createServer(async (req, res) => {
      if (req.headers.authorization) {
        authorization = req.headers.authorization
        res.end('paid-from-currency-option')
        return
      }

      const result = await toNodeListener(
        server.compose(
          [
            tempoMethod,
            {
              amount: '1',
              currency: unfundedToken,
              decimals: 6,
              expires: new Date(Date.now() + 60_000).toISOString(),
              recipient: accounts[0].address,
            },
          ],
          [
            tempoMethod,
            {
              amount: '1',
              currency: asset,
              decimals: 6,
              expires: new Date(Date.now() + 60_000).toISOString(),
              recipient: accounts[0].address,
            },
          ],
        ),
      )(req, res)
      if (result.status === 402) return
      res.end('unexpected')
    })

    try {
      const { output, exitCode } = await serve(
        [httpServer.url, '--rpc-url', rpcUrl, '--currency', asset, '-s'],
        { env: { MPPX_PRIVATE_KEY: payerPrivateKey } },
      )

      expect(exitCode, output).toBeUndefined()
      expect(output).toContain('paid-from-currency-option')
      expect(Credential.deserialize(authorization!).challenge.request.currency).toBe(asset)
    } finally {
      httpServer.close()
    }
  })

  test('currency option rejects currencies the server did not offer', async () => {
    const [tempoMethod] = tempo.charge({
      store: Store.memory(),
      chainId: client.chain.id,
      getClient: () => client,
    })
    const server = Mppx_server.create({
      methods: [tempoMethod],
      realm: 'cli-test-currency-unavailable',
      secretKey: 'cli-test-secret-cli-test-secret-32',
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await toNodeListener(
        server.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('unexpected')
    })

    try {
      const { output, exitCode } = await serve([
        httpServer.url,
        '--currency',
        Addresses.pathUsd,
        '-s',
      ])

      expect(exitCode).toBe(2)
      expect(output).toContain('UNSUPPORTED_CURRENCY')
      expect(output).toContain(Addresses.pathUsd)
      expect(output).toContain(asset)
    } finally {
      httpServer.close()
    }
  })

  test('selects a later supported challenge when the first offer is unsupported', async () => {
    const unsupportedMethod = Method.toServer(createMockChargeMethod('unknown'), {
      async broadcast() {
        return {
          method: 'unknown',
          reference: 'unknown-ref',
          status: 'success' as const,
          timestamp: new Date().toISOString(),
        }
      },
    })
    const [tempoMethod] = tempo.charge({
      store: Store.memory(),
      chainId: client.chain.id,
      getClient: () => client,
    })

    const server = Mppx_server.create({
      methods: [unsupportedMethod, tempoMethod],
      realm: 'cli-test-multi-offer',
      secretKey: 'cli-test-secret-cli-test-secret-32',
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await toNodeListener(
        server.compose(
          [
            unsupportedMethod,
            {
              amount: '1',
              currency: asset,
              decimals: 6,
              expires: new Date(Date.now() + 60_000).toISOString(),
              recipient: accounts[0].address,
            },
          ],
          [
            tempoMethod,
            {
              amount: '1',
              currency: asset,
              decimals: 6,
              expires: new Date(Date.now() + 60_000).toISOString(),
              recipient: accounts[0].address,
            },
          ],
        ),
      )(req, res)
      if (result.status === 402) return
      res.end('paid-from-second-offer')
    })

    try {
      const { output, exitCode } = await serve([httpServer.url, '--rpc-url', rpcUrl, '-s'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })

      expect(exitCode).toBeUndefined()
      expect(output).toContain('paid-from-second-offer')
    } finally {
      httpServer.close()
    }
  })

  test('config methods emit Accept-Payment and select the preferred challenge', async () => {
    const alphaMethod = Method.toServer(createMockChargeMethod('alpha'), {
      async broadcast({ envelope }) {
        if (!envelope) throw new Error('expected envelope')
        if ((envelope.credential.payload as { token: string }).token !== 'alpha-token') {
          throw new Error('expected alpha credential')
        }

        return {
          method: 'alpha',
          reference: 'alpha-ref',
          status: 'success' as const,
          timestamp: new Date().toISOString(),
        }
      },
    })
    const betaMethod = Method.toServer(createMockChargeMethod('beta'), {
      async broadcast({ envelope }) {
        if (!envelope) throw new Error('expected envelope')
        if ((envelope.credential.payload as { token: string }).token !== 'beta-token') {
          throw new Error('expected beta credential')
        }

        return {
          method: 'beta',
          reference: 'beta-ref',
          status: 'success' as const,
          timestamp: new Date().toISOString(),
        }
      },
    })

    const server = Mppx_server.create({
      methods: [betaMethod, alphaMethod],
      realm: 'cli-test-config-offers',
      secretKey: 'cli-test-secret-cli-test-secret-32',
    })

    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-cli-config-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const mppxModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
    const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
    fs.writeFileSync(
      configPath,
      `
import { Credential, Method, z } from '${mppxModuleUrl}'
import { defineConfig } from '${cliModuleUrl}'

const alpha = Method.toClient(Method.from({
  name: 'alpha',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string(), decimals: z.number(), recipient: z.string() }),
  },
}), {
  async createCredential({ challenge }) {
    return Credential.serialize({ challenge, payload: { token: 'alpha-token' } })
  },
})

const beta = Method.toClient(Method.from({
  name: 'beta',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string(), decimals: z.number(), recipient: z.string() }),
  },
}), {
  async createCredential({ challenge }) {
    return Credential.serialize({ challenge, payload: { token: 'beta-token' } })
  },
})

export default defineConfig({
  methods: [beta, alpha],
  paymentPreferences: ({ alpha, beta }) => ({
    [alpha.charge]: 1,
    [beta.charge]: 0.2,
  }),
})
      `.trim(),
    )

    let acceptPaymentHeader: string | undefined
    let authorization: string | undefined
    const httpServer = await Http.createServer(async (req, res) => {
      if (!req.headers.authorization)
        acceptPaymentHeader = req.headers['accept-payment'] as string | undefined
      else authorization = req.headers.authorization

      const result = await toNodeListener(
        server.compose(
          [
            betaMethod,
            {
              amount: '1',
              currency: asset,
              decimals: 6,
              expires: new Date(Date.now() + 60_000).toISOString(),
              recipient: accounts[0].address,
            },
          ],
          [
            alphaMethod,
            {
              amount: '1',
              currency: asset,
              decimals: 6,
              expires: new Date(Date.now() + 60_000).toISOString(),
              recipient: accounts[0].address,
            },
          ],
        ),
      )(req, res)
      if (result.status === 402) return
      res.end('paid-from-config-preference')
    })

    try {
      const { output, exitCode } = await serve([httpServer.url, '--config', configPath, '-s'])

      expect(exitCode).toBeUndefined()
      expect(output).toContain('paid-from-config-preference')
      expect(acceptPaymentHeader).toBe('beta/charge;q=0.2, alpha/charge')
      expect(Credential.deserialize(authorization!).payload).toEqual({ token: 'alpha-token' })
    } finally {
      httpServer.close()
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  })

  test(
    'zero-amount charge uses a proof credential and receives response',
    { timeout: 120_000 },
    async () => {
      const server = Mppx_server.create({
        methods: [
          tempo.charge({
            store: Store.memory(),
            chainId: client.chain.id,
            getClient: () => client,
          }),
        ],
        realm: 'localhost',
        secretKey: 'cli-test-secret-cli-test-secret-32',
      })
      let authorization: string | undefined

      const httpServer = await Http.createServer(async (req, res) => {
        authorization = req.headers.authorization
        const result = await toNodeListener(
          server.charge({
            amount: '0',
            currency: asset,
            expires: new Date(Date.now() + 60_000).toISOString(),
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('zero-dollar-paid')
      })

      try {
        const { output, exitCode } = await serve([httpServer.url, '--rpc-url', rpcUrl, '-s'], {
          env: { MPPX_PRIVATE_KEY: testPrivateKey },
        })
        expect(exitCode).toBeUndefined()
        expect(output).toContain('zero-dollar-paid')

        const credential = Credential.deserialize<{ signature: string; type: 'proof' }>(
          authorization!,
        )
        expect(credential.challenge.request.amount).toBe('0')
        expect(credential.payload.type).toBe('proof')
        expect(credential.payload.signature).toMatch(/^0x/)
        expect(credential.source).toBe(`did:pkh:eip155:${chain.id}:${testAccount.address}`)
      } finally {
        httpServer.close()
      }
    },
  )

  test(
    'zero-amount charge refuses a proof for a realm the server does not own',
    { timeout: 120_000 },
    async () => {
      const server = Mppx_server.create({
        methods: [
          tempo.charge({
            store: Store.memory(),
            chainId: client.chain.id,
            getClient: () => client,
          }),
        ],
        realm: 'target.example',
        secretKey: 'cli-test-secret-cli-test-secret-32',
      })
      let authorization: string | undefined

      const httpServer = await Http.createServer(async (req, res) => {
        authorization = req.headers.authorization
        const result = await toNodeListener(
          server.charge({
            amount: '0',
            currency: asset,
            expires: new Date(Date.now() + 60_000).toISOString(),
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('zero-dollar-paid')
      })

      try {
        const { output, exitCode } = await serve([httpServer.url, '--rpc-url', rpcUrl, '-s'], {
          env: { MPPX_PRIVATE_KEY: testPrivateKey },
        })
        expect(exitCode).toBe(1)
        expect(output).toContain('Refusing to sign Tempo proof for realm')
        expect(authorization).toBeUndefined()
      } finally {
        httpServer.close()
      }
    },
  )

  test(
    'zero-amount charge with testnet currency omission uses a proof credential',
    { timeout: 120_000 },
    async () => {
      const isTestnet = true
      const mainnetCurrency = '0x20C00000000000000000000b9537d11c60E8b50' as `0x${string}`

      const server = Mppx_server.create({
        methods: [
          tempo.charge({
            store: Store.memory(),
            getClient: () => client,
            ...(isTestnet ? {} : { currencies: [mainnetCurrency] }),
            testnet: isTestnet,
          }),
        ],
        realm: 'localhost',
        secretKey: 'cli-test-secret-cli-test-secret-32',
      })
      let authorization: string | undefined

      const httpServer = await Http.createServer(async (req, res) => {
        authorization = req.headers.authorization
        const result = await toNodeListener(
          server.charge({
            amount: '0',
            chainId: chain.id,
            expires: new Date(Date.now() + 60_000).toISOString(),
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('zero-dollar-testnet-paid')
      })

      try {
        const { output, exitCode } = await serve([httpServer.url, '--rpc-url', rpcUrl, '-s'], {
          env: { MPPX_PRIVATE_KEY: testPrivateKey },
        })
        expect(exitCode).toBeUndefined()
        expect(output).toContain('zero-dollar-testnet-paid')

        const credential = Credential.deserialize<{ signature: string; type: 'proof' }>(
          authorization!,
        )
        expect(credential.challenge.request.amount).toBe('0')
        expect(credential.challenge.request.currency).toBe(tokens.ousd)
        expect(credential.payload.type).toBe('proof')
        expect(credential.source).toBe(`did:pkh:eip155:${chain.id}:${testAccount.address}`)
      } finally {
        httpServer.close()
      }
    },
  )

  test('error: no account found', { timeout: 60_000 }, async () => {
    const server = Mppx_server.create({
      methods: [
        tempo.charge({ store: Store.memory(), chainId: client.chain.id, getClient: () => client }),
      ],
      realm: 'cli-test-no-account',
      secretKey: 'cli-test-secret-cli-test-secret-32',
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await toNodeListener(
        server.charge({
          amount: '1',
          currency: asset,
          expires: new Date(Date.now() + 60_000).toISOString(),
          recipient: accounts[0].address,
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('paid')
    })

    try {
      const { output, exitCode } = await serve(
        [httpServer.url, '--account', 'nonexistent-account'],
        { env: { MPPX_PRIVATE_KEY: undefined } },
      )
      expect(exitCode).toBe(69)
      expect(output).toContain('nonexistent-account')
      expect(output).toContain('not found')
    } finally {
      httpServer.close()
    }
  })
})

describe('challenge rounds', () => {
  const roundsSecretKey = 'cli-test-secret-cli-test-secret-32'

  function alphaChallenge(
    parameters: { amount?: string; currency?: string; method?: string; realm?: string } = {},
  ) {
    return Challenge.from({
      secretKey: roundsSecretKey,
      realm: parameters.realm ?? 'localhost',
      method: parameters.method ?? 'alpha',
      intent: 'charge',
      request: {
        amount: parameters.amount ?? '1',
        currency: parameters.currency ?? asset,
        decimals: 6,
        recipient: accounts[0].address,
      },
      expires: new Date(Date.now() + 60_000).toISOString(),
    })
  }

  function writeAlphaConfig(suffix = '') {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-cli-rounds-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const mppxModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
    const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
    fs.writeFileSync(
      configPath,
      `
import { Credential, Method, z } from '${mppxModuleUrl}'
import { defineConfig } from '${cliModuleUrl}'

let signed = 0

const alpha = Method.toClient(Method.from({
  name: 'alpha',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string(), currency: z.string(), decimals: z.number(), recipient: z.string() }),
  },
}), {
  async createCredential({ challenge }) {
    signed += 1
    return Credential.serialize({ challenge, payload: { token: 'alpha-' + challenge.id + '-' + signed } }) + ${JSON.stringify(suffix)}
  },
})

export default defineConfig({ methods: [alpha] })
      `.trim(),
    )
    return {
      configPath,
      cleanup: () => fs.rmSync(configDir, { recursive: true, force: true }),
    }
  }

  type RecordedRequest = {
    authorization: string | undefined
    body: string
    header: string | undefined
    method: string | undefined
  }

  /**
   * Serves a payment-gated resource whose 402 answers are chosen per request, recording every
   * request the CLI sends.
   */
  async function roundsServer(
    respond: (
      credential: Credential.Credential | undefined,
      index: number,
    ) => {
      challenges?: Challenge.Challenge[]
      paid?: string
      truncated?: boolean
      invalid?: boolean
      expired?: boolean
      unknown?: boolean
      /** Drops the connection without an answer. */
      drop?: boolean
      /** Answers with this non-402 error status. */
      error?: number
    },
  ) {
    const requests: RecordedRequest[] = []
    const httpServer = await Http.createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(chunk as Buffer)
      const authorization = req.headers.authorization
      requests.push({
        authorization,
        body: Buffer.concat(chunks).toString(),
        header: req.headers['x-round-test'] as string | undefined,
        method: req.method,
      })
      const credential = authorization ? Credential.deserializeReceived(authorization) : undefined
      const answer = respond(credential, requests.length - 1)
      if (answer.paid !== undefined) {
        res.end(answer.paid)
        return
      }
      if (answer.drop) {
        req.socket.destroy()
        return
      }
      if (answer.error !== undefined) {
        res.statusCode = answer.error
        res.end('server error')
        return
      }
      res.statusCode = 402
      if (answer.challenges?.length)
        res.setHeader(
          Constants.Headers.wwwAuthenticate,
          answer.challenges.map((challenge) => Challenge.serialize(challenge)).join(', '),
        )
      res.setHeader('content-type', 'application/problem+json')
      if (answer.truncated) {
        // Promise more body than is sent, then drop the connection mid-body.
        res.setHeader('content-length', '1000')
        res.flushHeaders()
        res.write('{"type":')
        setTimeout(() => res.socket?.destroy(), 50)
        return
      }
      res.end(
        JSON.stringify({
          type: answer.invalid
            ? 'https://paymentauth.org/problems/invalid-challenge'
            : answer.expired
              ? 'https://paymentauth.org/problems/payment-expired'
              : answer.unknown
                ? 'https://paymentauth.org/problems/payment-outcome-unknown'
                : 'https://paymentauth.org/problems/credit_insufficient',
          title: 'Credit insufficient',
          status: 402,
        }),
      )
    })
    return { httpServer, requests }
  }

  const credentialIds = (requests: RecordedRequest[]) =>
    requests.flatMap((request) =>
      request.authorization ? [Credential.deserialize(request.authorization).challenge.id] : [],
    )

  test(
    'sends the same credential again when payment-expired re-offers its ID as a session',
    { timeout: 120_000 },
    async () => {
      const { Actions } = await import('viem/tempo')
      const payerPrivateKey = generatePrivateKey()
      await Actions.token.transferSync(client, {
        account: accounts[0],
        chain: client.chain,
        token: asset,
        to: privateKeyToAccount(payerPrivateKey).address,
        amount: parseUnits('100', 6),
      })
      const charge = Challenge.from({
        secretKey: roundsSecretKey,
        realm: 'localhost',
        method: 'tempo',
        intent: 'charge',
        request: {
          amount: '1',
          currency: asset,
          decimals: 6,
          methodDetails: { chainId: client.chain.id },
          recipient: accounts[0].address,
        },
        expires: new Date(Date.now() + 60_000).toISOString(),
      })
      // The same ID, now offered as a session: opening a channel for it would pay again.
      const session = Challenge.from({
        id: charge.id,
        realm: 'localhost',
        method: 'tempo',
        intent: 'session',
        request: {
          amount: '100',
          currency: asset,
          decimals: 6,
          methodDetails: {
            chainId: client.chain.id,
            escrowContract: tip20ChannelEscrow,
            sessionProtocol: Constants.SessionProtocols.v2,
          },
          recipient: accounts[0].address,
          unitType: 'request',
        },
      })
      const { httpServer, requests } = await roundsServer((credential, index) => {
        if (!credential) return { challenges: [charge] }
        if (index === 1) return { challenges: [session], expired: true }
        return { paid: 'paid-once' }
      })

      try {
        const { exitCode, output } = await serve([httpServer.url, '--rpc-url', rpcUrl, '-s'], {
          env: { MPPX_PRIVATE_KEY: payerPrivateKey },
        })
        expect(exitCode).toBeUndefined()
        expect(output).toContain('paid-once')
        expect(requests).toHaveLength(3)
        expect(requests[2]!.authorization).toBe(requests[1]!.authorization)
      } finally {
        httpServer.close()
      }
    },
  )

  test(
    'pays the real charge when a zero-amount proof is answered with a new 402',
    { timeout: 120_000 },
    async () => {
      const { Actions } = await import('viem/tempo')
      const payerPrivateKey = generatePrivateKey()
      await Actions.token.transferSync(client, {
        account: accounts[0],
        chain: client.chain,
        token: asset,
        to: privateKeyToAccount(payerPrivateKey).address,
        amount: parseUnits('100', 6),
      })
      const [tempoMethod] = tempo.charge({
        store: Store.memory(),
        chainId: client.chain.id,
        getClient: () => client,
      })
      const server = Mppx_server.create({
        methods: [tempoMethod],
        realm: 'localhost',
        secretKey: roundsSecretKey,
      })
      const realCharge = () => ({
        amount: '1',
        currency: asset,
        decimals: 6,
        expires: new Date(Date.now() + 60_000).toISOString(),
        recipient: accounts[0].address,
      })
      const authorizations: string[] = []

      const httpServer = await Http.createServer(async (req, res) => {
        const authorization = req.headers.authorization
        if (authorization) authorizations.push(authorization)
        const credential = authorization ? Credential.deserialize(authorization) : undefined

        if (credential?.challenge.request.amount === '0') {
          // A wallet without credit: answer the proof with only the real charge.
          delete req.headers.authorization
          const result = await toNodeListener(server.compose([tempoMethod, realCharge()]))(req, res)
          if (result.status !== 402) res.end('unexpected')
          return
        }

        const result = await toNodeListener(
          credential
            ? server.compose([tempoMethod, realCharge()])
            : server.compose(
                [
                  tempoMethod,
                  {
                    amount: '0',
                    currency: asset,
                    decimals: 6,
                    expires: new Date(Date.now() + 60_000).toISOString(),
                    recipient: accounts[0].address,
                  },
                ],
                [tempoMethod, realCharge()],
              ),
        )(req, res)
        if (result.status === 402) return
        res.end('paid-after-proof')
      })

      try {
        const { output, exitCode } = await serve([httpServer.url, '--rpc-url', rpcUrl, '-s'], {
          env: { MPPX_PRIVATE_KEY: payerPrivateKey },
        })

        expect(exitCode, output).toBeUndefined()
        expect(output).toContain('paid-after-proof')
        expect(authorizations).toHaveLength(2)
        const [proof, charge] = authorizations.map((authorization) =>
          Credential.deserialize<{ type: string }>(authorization),
        )
        expect(proof!.challenge.request.amount).toBe('0')
        expect(proof!.payload.type).toBe('proof')
        expect(charge!.challenge.request.amount).toBe('1000000')
        expect(charge!.payload.type).not.toBe('proof')
        expect(charge!.challenge.id).not.toBe(proof!.challenge.id)
      } finally {
        httpServer.close()
      }
    },
  )

  test.each(['Authorization', 'Payment-Authorization', 'PAYMENT-SIGNATURE', 'X-PAYMENT', 'retry'])(
    'stops after a rejected credential: %s',
    async (header) => {
      const config = writeAlphaConfig()
      const first = alphaChallenge()
      const second = alphaChallenge({ amount: '1234' })
      const attached = Credential.serialize({
        challenge: alphaChallenge({ method: 'tempo' }),
        payload: { type: 'hash', hash: '0x' + 'ab'.repeat(32) },
      })
      const { httpServer, requests } = await roundsServer((_, index) =>
        header === 'retry' && index === 0
          ? { challenges: [first] }
          : { challenges: [second], invalid: header === 'retry' },
      )
      try {
        const { exitCode, output } = await serve([
          httpServer.url,
          '--config',
          config.configPath,
          ...(header === 'retry' ? [] : ['-H', header + ': ' + attached]),
        ])
        expect(exitCode, output).toBe(75)
        expect(requests).toHaveLength(header === 'retry' ? 2 : 1)
      } finally {
        httpServer.close()
        config.cleanup()
      }
    },
  )

  test.each(['Authorization', 'Payment-Authorization', 'PAYMENT-SIGNATURE', 'X-PAYMENT'])(
    'remembers a supplied %s across a redirect round trip without forwarding it',
    async (header) => {
      const config = writeAlphaConfig()
      const attached = Credential.serialize({
        challenge: alphaChallenge(),
        payload: { token: 'sent' },
      })
      const seen: unknown[] = []
      let returnUrl = ''
      const relay = await Http.createServer((req, res) => {
        seen.push(req.headers[header.toLowerCase()])
        res.writeHead(302, { Location: returnUrl })
        res.end()
      })
      const origin = await Http.createServer((req, res) => {
        seen.push(req.headers[header.toLowerCase()])
        if (req.url === '/back')
          res.writeHead(402, { 'WWW-Authenticate': Challenge.serialize(alphaChallenge()) })
        else res.writeHead(302, { Location: relay.url })
        res.end()
      })
      returnUrl = new URL('/back', origin.url).href
      try {
        const { exitCode, output } = await serve([
          origin.url,
          '--config',
          config.configPath,
          '--location',
          '-H',
          header + ': ' + attached,
        ])
        expect(exitCode, output).toBe(75)
        expect(seen).toEqual([attached, undefined, undefined])
      } finally {
        origin.close()
        relay.close()
        config.cleanup()
      }
    },
  )

  test('reports an HTTP error with --fail when a supplied credential gets a 402', async () => {
    const config = writeAlphaConfig()
    const attached = Credential.serialize({
      challenge: alphaChallenge(),
      payload: { token: 'sent' },
    })
    const httpServer = await Http.createServer((_, res) => {
      res.writeHead(402, { 'WWW-Authenticate': Challenge.serialize(alphaChallenge()) })
      res.end()
    })
    try {
      const { exitCode, output } = await serve([
        httpServer.url,
        '--config',
        config.configPath,
        '--fail',
        '-H',
        'Authorization: ' + attached,
      ])
      expect(exitCode, output).toBe(22)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('pays a challenge when a supplied x402 payment header is empty', async () => {
    const config = writeAlphaConfig()
    const challenge = alphaChallenge()
    const { httpServer } = await roundsServer((credential) => {
      if (!credential) return { challenges: [challenge] }
      if (credential.challenge.id === challenge.id) return { paid: 'paid-empty-header' }
      return {}
    })
    try {
      const { exitCode, output } = await serve([
        httpServer.url,
        '--config',
        config.configPath,
        '-H',
        'Payment-Signature:',
      ])
      expect(exitCode, output).toBeUndefined()
      expect(output).toContain('paid-empty-header')
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('continues after a padded non-broadcast Credential', async () => {
    const config = writeAlphaConfig('=')
    const first = alphaChallenge({ amount: '0' })
    const second = alphaChallenge({ amount: '10000' })
    const { httpServer, requests } = await roundsServer((credential) => {
      if (!credential) return { challenges: [first] }
      if (credential.challenge.id === first.id) return { challenges: [second] }
      return { paid: 'paid-second-round' }
    })
    try {
      const { output, exitCode } = await serve([httpServer.url, '--config', config.configPath])
      expect(exitCode, output).toBeUndefined()
      expect(output).toContain('paid-second-round')
      expect(requests).toHaveLength(3)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('pays a new challenge and keeps the request on every round', async () => {
    const config = writeAlphaConfig()
    const first = alphaChallenge({ amount: '0' })
    const second = alphaChallenge({ amount: '10000' })
    const { httpServer, requests } = await roundsServer((credential) => {
      if (!credential) return { challenges: [first, second] }
      if (credential.challenge.id === first.id) return { challenges: [second] }
      if (credential.challenge.id === second.id) return { paid: 'paid-second-round' }
      return {}
    })

    try {
      const { output, exitCode } = await serve([
        httpServer.url,
        '--config',
        config.configPath,
        '-X',
        'PUT',
        '-d',
        '{"q":"test"}',
        '-H',
        'X-Round-Test: kept',
        '--fail',
        '-s',
      ])

      expect(exitCode, output).toBeUndefined()
      expect(output).toContain('paid-second-round')
      expect(requests).toHaveLength(3)
      expect(credentialIds(requests)).toEqual([first.id, second.id])
      for (const request of requests) {
        expect(request.method).toBe('PUT')
        expect(request.body).toBe('{"q":"test"}')
        expect(request.header).toBe('kept')
      }
      expect(Credential.deserialize(requests[2]!.authorization!).payload).toEqual({
        token: `alpha-${second.id}-2`,
      })
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test.each([
    { label: '', truncated: false },
    { label: ' whose body is cut off', truncated: true },
  ])(
    'does not pay a new challenge after a broadcast payment gets a 402$label',
    async ({ truncated }) => {
      const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-cli-rounds-push-'))
      const configPath = path.join(configDir, 'mppx.config.mjs')
      const mppxModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
      const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
      const hash = `0x${'ab'.repeat(32)}`
      fs.writeFileSync(
        configPath,
        `
import { Credential, Method, z } from '${mppxModuleUrl}'
import { defineConfig } from '${cliModuleUrl}'

const push = Method.toClient(Method.from({
  name: 'tempo',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ hash: z.string(), type: z.literal('hash') }) },
    request: z.object({ amount: z.string(), currency: z.string(), decimals: z.number(), recipient: z.string() }),
  },
}), {
  async createCredential({ challenge }) {
    return Credential.serialize({ challenge, payload: { hash: '${hash}', type: 'hash' } })
  },
})

export default defineConfig({ methods: [push] })
      `.trim(),
      )
      const first = alphaChallenge({ method: 'tempo' })
      const second = alphaChallenge({ amount: '2', method: 'tempo' })
      expect(second.id).not.toBe(first.id)
      const { httpServer, requests } = await roundsServer((credential) => {
        if (!credential) return { challenges: [first] }
        if (credential.challenge.id === first.id) return { challenges: [second], truncated }
        return { paid: 'paid-second-round' }
      })

      try {
        const { output, exitCode } = await serve([httpServer.url, '--config', configPath])

        expect(exitCode, output).toBe(75)
        expect(output).not.toContain('paid-second-round')
        expect(output).toContain(`Payment rejected after its transaction ${hash} was broadcast`)
        expect(requests).toHaveLength(2)
        expect(credentialIds(requests)).toEqual([first.id])
      } finally {
        httpServer.close()
        fs.rmSync(configDir, { recursive: true, force: true })
      }
    },
  )

  test.each([false, true])(
    'paid HEAD only resends its original credential (same offer: %s)',
    async (same) => {
      const config = writeAlphaConfig()
      const first = alphaChallenge()
      const next = same ? first : alphaChallenge({ amount: '1234' })
      const { httpServer, requests } = await roundsServer((_, index) =>
        index === 0 ? { challenges: [first] } : { challenges: [next], invalid: true },
      )
      try {
        const { exitCode, output } = await serve([
          httpServer.url,
          '--config',
          config.configPath,
          '-X',
          'HEAD',
        ])
        expect(exitCode, output).toBe(75)
        expect(requests.every((request) => request.method === 'HEAD')).toBe(true)
        expect(credentialIds(requests)).toEqual(same ? [first.id, first.id, first.id] : [first.id])
        expect(new Set(requests.slice(1).map((request) => request.authorization)).size).toBe(1)
      } finally {
        httpServer.close()
        config.cleanup()
      }
    },
  )

  // payment-expired doesn't say whether the credential settled: paying a fresh challenge could pay
  // twice, so only the same credential may be sent again, for the same challenge.
  test.each([
    { name: 'a fresh challenge', same: false },
    { name: 'the answered challenge', same: true },
  ])('after payment-expired, offered $name', async ({ same }) => {
    const config = writeAlphaConfig()
    const first = alphaChallenge()
    const fresh = alphaChallenge({ amount: '1234' })
    const { httpServer, requests } = await roundsServer((credential, index) => {
      if (index === 0) return { challenges: [first] }
      if (index === 1) return { challenges: same ? [first] : [fresh], expired: true }
      return credential ? { paid: 'paid-on-resend' } : { challenges: [first] }
    })
    try {
      const { exitCode, output } = await serve([httpServer.url, '--config', config.configPath])
      if (same) {
        expect(exitCode, output).toBeUndefined()
        expect(output).toContain('paid-on-resend')
        expect(credentialIds(requests)).toEqual([first.id, first.id])
        expect(requests[2]!.authorization).toBe(requests[1]!.authorization)
      } else {
        expect(exitCode, output).toBe(75)
        expect(credentialIds(requests)).toEqual([first.id])
      }
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  // payment-outcome-unknown offers no challenge: the payment may still settle, so the CLI sends the
  // same credential again rather than paying another.
  test('after payment-outcome-unknown, sends the same credential again', async () => {
    const config = writeAlphaConfig()
    const first = alphaChallenge()
    const { httpServer, requests } = await roundsServer((credential, index) => {
      if (index === 0) return { challenges: [first] }
      if (index === 1) return { unknown: true }
      return credential ? { paid: 'paid-on-resend' } : { challenges: [first] }
    })
    try {
      const { exitCode, output } = await serve([httpServer.url, '--config', config.configPath])
      expect(exitCode, output).toBeUndefined()
      expect(output).toContain('paid-on-resend')
      expect(credentialIds(requests)).toEqual([first.id, first.id])
      expect(requests[2]!.authorization).toBe(requests[1]!.authorization)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test.each([
    {
      name: 'a later fresh challenge',
      answer: (fresh: Challenge.Challenge) => ({ challenges: [fresh] }),
    },
    { name: 'the last round', answer: () => ({ unknown: true }) },
  ])('after payment-outcome-unknown, $name gets nothing paid', async ({ answer }) => {
    const config = writeAlphaConfig()
    const first = alphaChallenge()
    const fresh = alphaChallenge({ amount: '1234' })
    const { httpServer, requests } = await roundsServer((_credential, index) => {
      if (index === 0) return { challenges: [first] }
      if (index === 1) return { unknown: true }
      return answer(fresh)
    })
    try {
      const { exitCode, output } = await serve([httpServer.url, '--config', config.configPath])
      expect(exitCode, output).toBe(75)
      expect(output).toContain('Payment outcome unknown')
      // Only the first credential was ever sent, as it is.
      expect(new Set(credentialIds(requests))).toEqual(new Set([first.id]))
      expect(new Set(requests.slice(1).map((request) => request.authorization)).size).toBe(1)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test.each([
    { name: 'a failed resend', args: [], answer: { drop: true }, exitCode: 75 },
    { name: 'an error answering the resend', args: [], answer: { error: 500 }, exitCode: 75 },
    { name: 'an error with --fail', args: ['--fail'], answer: { error: 500 }, exitCode: 22 },
    {
      name: 'the last round with --fail',
      args: ['--fail'],
      answer: { unknown: true },
      exitCode: 22,
    },
  ])(
    'after payment-outcome-unknown, $name says the payment may still settle',
    async ({ answer, args, exitCode: expectedExitCode }) => {
      const config = writeAlphaConfig()
      const first = alphaChallenge()
      const { httpServer, requests } = await roundsServer((_credential, index) => {
        if (index === 0) return { challenges: [first] }
        if (index === 1) return { unknown: true }
        return answer
      })
      try {
        const { exitCode, output } = await serve([
          httpServer.url,
          '--config',
          config.configPath,
          ...args,
        ])
        expect(exitCode, output).toBe(expectedExitCode)
        expect(output).toContain('the payment may still settle')
        expect(new Set(requests.slice(1).map((request) => request.authorization)).size).toBe(1)
      } finally {
        httpServer.close()
        config.cleanup()
      }
    },
  )

  test('after payment-expired, a later 402 does not get a fresh challenge paid', async () => {
    const config = writeAlphaConfig()
    const first = alphaChallenge()
    const fresh = alphaChallenge({ amount: '1234' })
    const { httpServer, requests } = await roundsServer((_credential, index) => {
      if (index === 0) return { challenges: [first] }
      if (index === 1) return { challenges: [first], expired: true }
      return { challenges: [fresh] }
    })
    try {
      const { exitCode, output } = await serve([httpServer.url, '--config', config.configPath])
      expect(exitCode, output).toBe(75)
      expect(credentialIds(requests)).toEqual([first.id, first.id])
      expect(requests[2]!.authorization).toBe(requests[1]!.authorization)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('after payment-expired, a preferred fresh challenge offered with the answered one is not paid', async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-cli-rounds-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const mppxModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
    const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
    fs.writeFileSync(
      configPath,
      `
import { Credential, Method, z } from '${mppxModuleUrl}'
import { defineConfig } from '${cliModuleUrl}'

const schema = {
  credential: { payload: z.object({ token: z.string() }) },
  request: z.object({ amount: z.string(), currency: z.string(), decimals: z.number(), recipient: z.string() }),
}
const alpha = Method.toClient(Method.from({ name: 'alpha', intent: 'charge', schema }), {
  async createCredential({ challenge }) {
    return Credential.serialize({ challenge, payload: { token: 'alpha-token' } })
  },
})
const beta = Method.toClient(Method.from({ name: 'beta', intent: 'charge', schema }), {
  async createCredential({ challenge }) {
    return Credential.serialize({ challenge, payload: { token: 'beta-token' } })
  },
})

export default defineConfig({
  methods: [alpha, beta],
  paymentPreferences: ({ alpha, beta }) => ({
    [alpha.charge]: 0.2,
    [beta.charge]: 1,
  }),
})
      `.trim(),
    )
    const first = alphaChallenge()
    const fresh = alphaChallenge({ method: 'beta' })
    const { httpServer, requests } = await roundsServer((credential, index) => {
      if (index === 0) return { challenges: [first] }
      if (index === 1) return { challenges: [fresh, first], expired: true }
      return credential?.challenge.id === first.id
        ? { paid: 'paid-on-resend' }
        : { challenges: [fresh] }
    })
    try {
      const { exitCode, output } = await serve([httpServer.url, '--config', configPath])
      expect(exitCode, output).toBeUndefined()
      expect(output).toContain('paid-on-resend')
      expect(credentialIds(requests)).toEqual([first.id, first.id])
      expect(requests[2]!.authorization).toBe(requests[1]!.authorization)
    } finally {
      httpServer.close()
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  })

  test('resends the same credential when the answered challenge is offered again', async () => {
    const config = writeAlphaConfig()
    const challenge = alphaChallenge()
    const { httpServer, requests } = await roundsServer(() => ({ challenges: [challenge] }))

    try {
      const { exitCode } = await serve([httpServer.url, '--config', config.configPath, '-s'])

      expect(exitCode).toBe(75)
      expect(requests).toHaveLength(4)
      expect(credentialIds(requests)).toEqual([challenge.id, challenge.id, challenge.id])
      expect(new Set(requests.slice(1).map((request) => request.authorization)).size).toBe(1)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('resends the same credential when the answered challenge returns with new display text', async () => {
    const config = writeAlphaConfig()
    const challenge = alphaChallenge()
    const { httpServer, requests } = await roundsServer((credential, index) =>
      index === 1
        ? { challenges: [{ ...challenge, description: 'Payment was not accepted' }] }
        : credential
          ? { paid: 'paid-on-resend' }
          : { challenges: [challenge] },
    )

    try {
      const { output, exitCode } = await serve([
        httpServer.url,
        '--config',
        config.configPath,
        '-s',
      ])

      expect(exitCode, output).toBeUndefined()
      expect(output).toContain('paid-on-resend')
      expect(requests).toHaveLength(3)
      expect(requests[2]!.authorization).toBe(requests[1]!.authorization)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('pays a new challenge after resending the answered one', async () => {
    const config = writeAlphaConfig()
    const first = alphaChallenge()
    const second = alphaChallenge({ amount: '2' })
    const { httpServer, requests } = await roundsServer((credential, index) => {
      if (!credential || index === 1) return { challenges: [first] }
      if (credential.challenge.id === first.id) return { challenges: [second] }
      return { paid: 'paid-new-challenge' }
    })

    try {
      const { output, exitCode } = await serve([
        httpServer.url,
        '--config',
        config.configPath,
        '-s',
      ])

      expect(exitCode, output).toBeUndefined()
      expect(output).toContain('paid-new-challenge')
      expect(credentialIds(requests)).toEqual([first.id, first.id, second.id])
      expect(requests[2]!.authorization).toBe(requests[1]!.authorization)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('signs a new credential for an earlier challenge offered again', async () => {
    const config = writeAlphaConfig()
    const first = alphaChallenge()
    const second = alphaChallenge({ amount: '2' })
    const { httpServer, requests } = await roundsServer((credential) => {
      if (!credential) return { challenges: [first] }
      if (credential.challenge.id === first.id && requests.length === 2)
        return { challenges: [second] }
      if (credential.challenge.id === second.id) return { challenges: [first] }
      return { paid: 'paid-earlier-challenge' }
    })

    try {
      const { output, exitCode } = await serve([
        httpServer.url,
        '--config',
        config.configPath,
        '-s',
      ])

      expect(exitCode, output).toBeUndefined()
      expect(output).toContain('paid-earlier-challenge')
      expect(credentialIds(requests)).toEqual([first.id, second.id, first.id])
      expect(requests[3]!.authorization).not.toBe(requests[1]!.authorization)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('resends the previous credential when the server reorders its offers', async () => {
    const config = writeAlphaConfig()
    const first = alphaChallenge()
    const second = alphaChallenge({ amount: '2' })
    const { httpServer, requests } = await roundsServer((credential, index) => {
      if (!credential) return { challenges: [first, second] }
      if (index === 1) return { challenges: [second, first] }
      return { paid: 'paid-after-reorder' }
    })

    try {
      const { output, exitCode } = await serve([
        httpServer.url,
        '--config',
        config.configPath,
        '-s',
      ])

      expect(exitCode, output).toBeUndefined()
      expect(output).toContain('paid-after-reorder')
      expect(credentialIds(requests)).toEqual([first.id, first.id])
      expect(requests[2]!.authorization).toBe(requests[1]!.authorization)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('starts a new round from challenge headers without reading the 402 body', async () => {
    const config = writeAlphaConfig()
    const first = alphaChallenge({ amount: '0' })
    const second = alphaChallenge({ amount: '2' })
    const authorizations: string[] = []
    const httpServer = await Http.createServer((req, res) => {
      const authorization = req.headers.authorization
      if (authorization) authorizations.push(authorization)
      const credential = authorization ? Credential.deserialize(authorization) : undefined
      if (credential?.challenge.id === second.id) {
        res.end('paid-without-body')
        return
      }
      res.statusCode = 402
      res.setHeader(
        Constants.Headers.wwwAuthenticate,
        Challenge.serialize(credential ? second : first),
      )
      if (!credential) {
        res.end()
        return
      }
      // A body that never ends: the CLI must not wait for it.
      res.write('x')
    })

    try {
      const { output, exitCode } = await serve([
        httpServer.url,
        '--config',
        config.configPath,
        '-s',
      ])

      expect(exitCode, output).toBeUndefined()
      expect(output).toContain('paid-without-body')
      expect(authorizations).toHaveLength(2)
    } finally {
      httpServer.closeAllConnections?.()
      httpServer.close()
      config.cleanup()
    }
  })

  test('reads at most a bounded 402 body before honoring --fail', async () => {
    const config = writeAlphaConfig()
    const challenge = alphaChallenge()
    let sent = 0
    const httpServer = await Http.createServer((req, res) => {
      if (!req.headers.authorization) {
        res.statusCode = 402
        res.setHeader(Constants.Headers.wwwAuthenticate, Challenge.serialize(challenge))
        res.end()
        return
      }
      res.statusCode = 402
      const chunk = Buffer.alloc(64 * 1024, 'x')
      // An endless body: the CLI stops reading past its limit.
      const write = () => {
        while (sent < 64 * 1024 * 1024 && res.write(chunk)) sent += chunk.length
        if (sent < 64 * 1024 * 1024) res.once('drain', write)
      }
      write()
      req.socket.on('close', () => res.destroy())
    })

    try {
      const { exitCode } = await serve([
        httpServer.url,
        '--config',
        config.configPath,
        '--fail',
        '-s',
      ])

      expect(exitCode).toBe(22)
      expect(sent).toBeLessThan(64 * 1024 * 1024)
    } finally {
      httpServer.closeAllConnections?.()
      httpServer.close()
      config.cleanup()
    }
  })

  test('returns a server error after a credential without another round', async () => {
    const config = writeAlphaConfig()
    const challenge = alphaChallenge()
    const requests: string[] = []
    const httpServer = await Http.createServer((req, res) => {
      requests.push(req.headers.authorization ?? '')
      if (req.headers.authorization) {
        res.statusCode = 500
        res.setHeader(
          Constants.Headers.wwwAuthenticate,
          Challenge.serialize(alphaChallenge({ amount: '3' })),
        )
        res.end('settlement failed')
        return
      }
      res.statusCode = 402
      res.setHeader(Constants.Headers.wwwAuthenticate, Challenge.serialize(challenge))
      res.end()
    })

    try {
      const { output } = await serve([httpServer.url, '--config', config.configPath, '-s'])

      expect(output).toContain('settlement failed')
      expect(requests).toHaveLength(2)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('reports a rejected payment when the new 402 offers no challenge', async () => {
    const config = writeAlphaConfig()
    const challenge = alphaChallenge()
    const { httpServer, requests } = await roundsServer((credential) =>
      credential ? {} : { challenges: [challenge] },
    )

    try {
      const { exitCode } = await serve([httpServer.url, '--config', config.configPath, '-s'])

      expect(exitCode).toBe(75)
      expect(requests).toHaveLength(2)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('stops after the maximum number of challenge rounds', async () => {
    const config = writeAlphaConfig()
    const { httpServer, requests } = await roundsServer(() => ({ challenges: [alphaChallenge()] }))

    try {
      const { exitCode } = await serve([httpServer.url, '--config', config.configPath, '-s'])

      expect(exitCode).toBe(75)
      expect(requests).toHaveLength(4)
      expect(new Set(credentialIds(requests)).size).toBe(3)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('does not pay a new challenge for a method it cannot pay', async () => {
    const config = writeAlphaConfig()
    const challenge = alphaChallenge()
    const { httpServer, requests } = await roundsServer((credential) => ({
      challenges: credential ? [alphaChallenge({ method: 'gamma' })] : [challenge],
    }))

    try {
      const { exitCode } = await serve([httpServer.url, '--config', config.configPath, '-s'])

      expect(exitCode).toBe(75)
      expect(requests).toHaveLength(2)
      expect(credentialIds(requests)).toEqual([challenge.id])
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('does not pay a new challenge in a currency the caller did not select', async () => {
    const config = writeAlphaConfig()
    const challenge = alphaChallenge()
    const { httpServer, requests } = await roundsServer((credential) => ({
      challenges: credential ? [alphaChallenge({ currency: unfundedToken })] : [challenge],
    }))

    try {
      const { exitCode } = await serve([
        httpServer.url,
        '--config',
        config.configPath,
        '--currency',
        asset,
        '-s',
      ])

      expect(exitCode).toBe(75)
      expect(requests).toHaveLength(2)
      expect(credentialIds(requests)).toEqual([challenge.id])
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })

  test('does not start a new round after the payment succeeds', async () => {
    const config = writeAlphaConfig()
    const challenge = alphaChallenge()
    const { httpServer, requests } = await roundsServer((credential) =>
      credential ? { paid: 'paid-once' } : { challenges: [challenge] },
    )

    try {
      const { output, exitCode } = await serve([
        httpServer.url,
        '--config',
        config.configPath,
        '-s',
      ])

      expect(exitCode).toBeUndefined()
      expect(output).toContain('paid-once')
      expect(requests).toHaveLength(2)
    } finally {
      httpServer.close()
      config.cleanup()
    }
  })
})

describe('session multi-fetch (examples/session/multi-fetch)', () => {
  test('happy path: stream payment and receives response', { timeout: 120_000 }, async () => {
    await fundAccount({ address: testAccount.address, token: Addresses.pathUsd })
    await fundAccount({ address: testAccount.address, token: asset })

    const escrow = tip20ChannelEscrow
    const store = Store.memory()
    const server = Mppx_server.create({
      methods: [
        tempo.session({
          account: accounts[0],
          store,
          getClient: () => client,
          currencies: [asset],
          escrowContract: escrow,
          chainId: client.chain.id,
          feePayer: true,
          feePayerPolicy: cliSessionFeePayerPolicy,
        }),
      ],
      realm: 'localhost',
      secretKey: 'cli-test-secret-cli-test-secret-32',
    })

    const httpServer = await Http.createServer(async (req, res) => {
      const result = await toNodeListener(
        server.session({
          amount: '0.001',
          recipient: accounts[0].address,
          unitType: 'page',
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('scraped-content')
    })

    try {
      const { output } = await serve(
        [httpServer.url, '--rpc-url', rpcUrl, '--include', '-M', 'deposit=10'],
        { env: { MPPX_PRIVATE_KEY: testPrivateKey } },
      )
      expect(output).toBe('scraped-content')
    } finally {
      httpServer.close()
    }
  })

  test(
    'accepts the escrow advertised by the server and its suggestedDeposit',
    { timeout: 120_000 },
    async () => {
      await fundAccount({ address: testAccount.address, token: Addresses.pathUsd })
      await fundAccount({ address: testAccount.address, token: asset })

      const escrow = tip20ChannelEscrow
      let openCredential: SessionCredentialPayload | undefined

      const httpServer = await Http.createServer(async (req, res) => {
        const authHeader = req.headers.authorization
        if (!authHeader) {
          res.writeHead(402, {
            'WWW-Authenticate': Challenge.serialize(
              Challenge.from({
                id: 'cli-deposit-override',
                realm: 'localhost',
                method: 'tempo',
                intent: 'session',
                request: {
                  amount: '1000000',
                  currency: asset,
                  decimals: 6,
                  recipient: accounts[0].address,
                  suggestedDeposit: '7000000',
                  unitType: 'token',
                  methodDetails: {
                    chainId: chain.id,
                    escrowContract: escrow,
                    sessionProtocol: Constants.SessionProtocols.v2,
                  },
                },
              }),
            ),
          })
          res.end()
          return
        }

        try {
          const cred = Credential.deserialize<SessionCredentialPayload>(authHeader)
          if (cred.payload.action === 'open') openCredential = cred.payload
        } catch {}

        res.writeHead(200)
        res.end('scraped-content')
      })

      try {
        const result = await serve(
          [
            httpServer.url,
            '--rpc-url',
            rpcUrl,
            '-s',
            '-M',
            'deposit=10',
            '-M',
            'allowCustomEscrow=true',
          ],
          { env: { MPPX_PRIVATE_KEY: testPrivateKey } },
        )
        expect(result.exitCode, `${result.output}\n${result.stderr}`).toBeUndefined()

        expect(openCredential).toBeDefined()
        expect(openCredential?.action).toBe('open')
        if (!openCredential || openCredential.action !== 'open')
          throw new Error('missing open credential')

        const transaction = Transaction.deserialize(openCredential.transaction)
        if (!('calls' in transaction)) throw new Error('unexpected transaction type')
        const [openCall] = transaction.calls as readonly [{ to?: Address; data?: `0x${string}` }]
        const open = decodeFunctionData({ abi: escrowAbi, data: openCall.data ?? '0x' })
        const openArgs = open.args as readonly [Address, Address, Address, bigint, string, Address]

        expect(openCall.to?.toLowerCase()).toBe(escrow.toLowerCase())
        expect(open.functionName).toBe('open')
        expect(openArgs[0].toLowerCase()).toBe(accounts[0].address.toLowerCase())
        expect(openArgs[1]).toBe('0x0000000000000000000000000000000000000000')
        expect(openArgs[2].toLowerCase()).toBe(asset.toLowerCase())
        expect(openArgs[3]).toBe(7_000_000n)
        expect(openArgs[4]).toEqual(expect.any(String))
        expect(openArgs[5].toLowerCase()).toBe(testAccount.address.toLowerCase())
      } finally {
        httpServer.close()
      }
    },
  )

  test(
    'selects retained non-SSE channels with auto, explicit, and new modes',
    { timeout: 120_000 },
    async () => {
      await fundAccount({ address: testAccount.address, token: Addresses.pathUsd })
      await fundAccount({ address: testAccount.address, token: asset })

      const escrow = tip20ChannelEscrow
      const store = Store.memory()
      const tickAmount = '0.001'
      const server = Mppx_server.create({
        methods: [
          tempo.session({
            account: accounts[0],
            store,
            getClient: () => client,
            currencies: [asset],
            escrowContract: escrow,
            chainId: client.chain.id,
            feePayer: true,
            feePayerPolicy: cliSessionFeePayerPolicy,
          }),
        ],
        realm: 'localhost',
        secretKey: 'cli-test-secret-cli-test-secret-32',
      })

      const voucherAmounts: string[] = []
      const credentials: { action: string; channelId: string }[] = []

      const httpServer = await Http.createServer(async (req, res) => {
        const authHeader = req.headers.authorization
        if (authHeader) {
          try {
            const cred = Credential.deserialize<SessionCredentialPayload>(authHeader)
            credentials.push({
              action: cred.payload.action,
              channelId: cred.payload.channelId,
            })
            if (cred.payload.action === 'voucher' && 'cumulativeAmount' in cred.payload) {
              voucherAmounts.push(cred.payload.cumulativeAmount)
            }
          } catch {}
        }

        const result = await toNodeListener(
          server.session({
            amount: tickAmount,
            recipient: accounts[0].address,
            unitType: 'page',
          }),
        )(req, res)
        if (result.status === 402) return
        // Non-SSE: plain text response (not text/event-stream)
        res.end('scraped-content')
      })

      try {
        const stateHome = fs.mkdtempSync(path.join(cliTestXdgDataHome, 'reuse-state-'))
        const env = { MPPX_PRIVATE_KEY: testPrivateKey, XDG_STATE_HOME: stateHome }
        const runRequest = async (argv: string[]) => {
          const result = await serve(argv, { env })
          expect(result.exitCode, `${result.output}\n${result.stderr}`).toBeUndefined()
        }
        await runRequest([httpServer.url, '--rpc-url', rpcUrl, '-s', '-M', 'deposit=10'])
        const retainedChannelId = credentials.find(({ action }) => action === 'open')!.channelId
        await runRequest([httpServer.url, '--rpc-url', rpcUrl, '-s', '-M', 'deposit=10'])
        await runRequest([
          httpServer.url,
          '--rpc-url',
          rpcUrl,
          '--session',
          retainedChannelId,
          '-s',
          '-M',
          'deposit=10',
        ])
        await runRequest([
          httpServer.url,
          '--rpc-url',
          rpcUrl,
          '--session',
          'new',
          '-s',
          '-M',
          'deposit=10',
        ])

        const payments = credentials.filter(({ action }) => ['open', 'voucher'].includes(action))
        expect(voucherAmounts).toEqual(['2000', '3000'])
        expect(payments.map(({ action }) => action)).toEqual(['open', 'voucher', 'voucher', 'open'])
        expect(new Set(payments.slice(0, 3).map(({ channelId }) => channelId))).toEqual(
          new Set([retainedChannelId]),
        )
        expect(payments[3]?.channelId).not.toBe(retainedChannelId)
      } finally {
        httpServer.close()
      }
    },
  )

  test('retains a session until `sessions close` is invoked', { timeout: 120_000 }, async () => {
    await fundAccount({ address: testAccount.address, token: Addresses.pathUsd })
    await fundAccount({ address: testAccount.address, token: asset })

    const escrow = tip20ChannelEscrow
    const store = Store.memory()
    const server = Mppx_server.create({
      methods: [
        tempo.session({
          account: accounts[0],
          store,
          getClient: () => client,
          currencies: [asset],
          escrowContract: escrow,
          chainId: client.chain.id,
          feePayer: accounts[1],
          feePayerPolicy: cliSessionFeePayerPolicy,
        }),
      ],
      realm: 'localhost',
      secretKey: 'cli-test-secret-cli-test-secret-32',
    })

    const credentialActions: string[] = []
    let channelId: string | undefined

    const httpServer = await Http.createServer(async (req, res) => {
      // Capture credential action from every request with Authorization header
      const authHeader = req.headers.authorization
      if (authHeader) {
        try {
          const cred = Credential.deserialize<SessionCredentialPayload>(authHeader)
          credentialActions.push(cred.payload.action)
          channelId = cred.payload.channelId
        } catch {}
      }

      const result = await toNodeListener(
        server.session({
          amount: '0.001',
          recipient: accounts[0].address,
          unitType: 'page',
        }),
      )(req, res)
      if (result.status === 402) return
      res.end('scraped-content')
    })

    try {
      const stateHome = fs.mkdtempSync(path.join(cliTestXdgDataHome, 'close-state-'))
      const env = { MPPX_PRIVATE_KEY: testPrivateKey, XDG_STATE_HOME: stateHome }
      await serve([httpServer.url, '--rpc-url', rpcUrl, '-s', '-M', 'deposit=10'], {
        env,
      })

      expect(credentialActions).toEqual(['open'])
      expect(channelId).toMatch(/^0x[0-9a-f]{64}$/)

      const listed = await serve(['sessions', 'list', '--json'], { env })
      expect(JSON.parse(listed.output).sessions).toEqual([
        expect.objectContaining({
          channelId,
          confirmedSpend: '1000',
          status: 'open',
          units: 1,
        }),
      ])

      const closed = await serve(['sessions', 'close', channelId!, '--rpc-url', rpcUrl, '--json'], {
        env,
      })
      expect(closed.exitCode, `${closed.output}\n${closed.stderr}`).toBeUndefined()
      expect(JSON.parse(closed.output)).toEqual(
        expect.objectContaining({ channelId, status: 'closed' }),
      )
      expect(credentialActions.at(-1)).toBe('close')

      const empty = await serve(['sessions', 'list', '--json'], { env })
      expect(JSON.parse(empty.output)).toEqual({ sessions: [] })
    } finally {
      httpServer.close()
    }
  })

  test('error: --fail exits on server error', { timeout: 60_000 }, async () => {
    const httpServer = await Http.createServer(async (_req, res) => {
      res.writeHead(500)
      res.end('Internal Server Error')
    })

    try {
      const { exitCode } = await serve([httpServer.url, '--rpc-url', rpcUrl, '--fail'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(exitCode).toBe(22)
    } finally {
      httpServer.close()
    }
  })
})

describe('session sse (examples/session/sse)', () => {
  test('streams SSE tokens to stdout', { timeout: 120_000 }, async () => {
    await fundAccount({ address: testAccount.address, token: Addresses.pathUsd })
    await fundAccount({ address: testAccount.address, token: asset })

    const escrow = tip20ChannelEscrow
    const store = Store.memory()
    const server = Mppx_server.create({
      methods: [
        tempo.session({
          account: accounts[0],
          store,
          getClient: () => client,
          currencies: [asset],
          escrowContract: escrow,
          chainId: client.chain.id,
          feePayer: true,
          feePayerPolicy: cliSessionFeePayerPolicy,
        }),
      ],
      realm: 'localhost',
      secretKey: 'cli-test-secret-cli-test-secret-32',
    })

    const paidAcceptHeaders: (string | undefined)[] = []
    const httpServer = await Http.createServer(async (req, res) => {
      if (req.headers.authorization) paidAcceptHeaders.push(req.headers.accept)
      const result = await toNodeListener(
        server.session({
          amount: '0.001',
          recipient: accounts[0].address,
          unitType: 'token',
        }),
      )(req, res)
      if (result.status === 402) return

      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      const tokens = ['Hello', ' world', '!']
      for (const token of tokens) {
        res.write(`data: ${JSON.stringify({ token })}\n\n`)
      }
      res.write('data: [DONE]\n\n')
      res.end()
    })

    try {
      const { output } = await serve(
        [httpServer.url, '--rpc-url', rpcUrl, '-H', 'Accept: application/json', '-M', 'deposit=10'],
        { env: { MPPX_PRIVATE_KEY: testPrivateKey } },
      )
      expect(output.trim()).toBe('Hello world!')
      expect(paidAcceptHeaders).toEqual(['application/json'])
    } finally {
      httpServer.close()
    }
  })

  test('error: server 500 with --fail exits non-zero', { timeout: 60_000 }, async () => {
    const httpServer = await Http.createServer(async (_req, res) => {
      res.writeHead(500)
      res.end('Internal Server Error')
    })
    try {
      const { exitCode } = await serve([httpServer.url, '--rpc-url', rpcUrl, '--fail'], {
        env: { MPPX_PRIVATE_KEY: testPrivateKey },
      })
      expect(exitCode).toBe(22)
    } finally {
      httpServer.close()
    }
  })
})

describe('stripe charge', () => {
  test('happy path: makes Stripe payment and receives response', { timeout: 60_000 }, async () => {
    const mockStripeClient = {
      paymentIntents: { create: async () => ({ id: 'pi_mock_cli_123', status: 'succeeded' }) },
    }

    const server = Mppx_server.create({
      methods: [
        stripe_server.spt({
          store: Store.memory(),
          client: mockStripeClient,
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm: 'cli-test-stripe',
      secretKey: 'cli-test-secret-cli-test-secret-32',
    })

    const sptServer = await Http.createServer(async (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'spt_mock_cli_test' }))
    })

    const appServer = await Http.createServer(async (req, res) => {
      const result = await Mppx_server.toNodeListener(
        server.charge({ amount: '1', currency: 'usd', decimals: 2 }),
      )(req, res)
      if (result.status === 402) return
      res.end('paid')
    })

    try {
      const { output } = await serve([appServer.url, '-s', '-M', 'paymentMethod=pm_card_visa'], {
        env: {
          MPPX_STRIPE_SECRET_KEY: 'sk_test_mock_cli_value',
          MPPX_STRIPE_SPT_URL: sptServer.url,
        },
      })
      expect(output).toContain('paid')
    } finally {
      appServer.close()
      sptServer.close()
    }
  })

  test('error: missing MPPX_STRIPE_SECRET_KEY', { timeout: 60_000 }, async () => {
    const server = Mppx_server.create({
      methods: [
        stripe_server.spt({
          store: Store.memory(),
          secretKey: 'sk_test_mock',
          networkId: 'internal',
          paymentMethodTypes: ['card'],
        }),
      ],
      realm: 'cli-test-stripe-nokey',
      secretKey: 'cli-test-secret-cli-test-secret-32',
    })

    const appServer = await Http.createServer(async (req, res) => {
      const result = await Mppx_server.toNodeListener(
        server.charge({ amount: '1', currency: 'usd', decimals: 2 }),
      )(req, res)
      if (result.status === 402) return
      res.end('paid')
    })

    try {
      const { output, exitCode } = await serve(
        [appServer.url, '-s', '-M', 'paymentMethod=pm_card_visa'],
        { env: { MPPX_STRIPE_SECRET_KEY: '' } },
      )
      expect(exitCode).toBe(2)
      expect(output).toContain('MPPX_STRIPE_SECRET_KEY')
    } finally {
      appServer.close()
    }
  })

  test(
    'happy path: live key uses production SPT endpoint and seller business profile',
    { timeout: 60_000 },
    async () => {
      const mockStripeClient = {
        paymentIntents: {
          create: async () => ({ id: 'pi_mock_cli_live_123', status: 'succeeded' }),
        },
      }

      const server = Mppx_server.create({
        methods: [
          stripe_server.spt({
            store: Store.memory(),
            client: mockStripeClient,
            networkId: 'profile_live_mock',
            paymentMethodTypes: ['card'],
          }),
        ],
        realm: 'cli-test-stripe-live',
        secretKey: 'cli-test-secret-cli-test-secret-32',
      })

      const appServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', currency: 'usd', decimals: 2 }),
        )(req, res)
        if (result.status === 402) return
        res.end('paid')
      })

      const { restore, stripeRequests } = mockSptFetch(
        'https://api.stripe.com/v1/shared_payment/issued_tokens',
      )

      try {
        const { output } = await serve([appServer.url, '-s', '-M', 'paymentMethod=pm_card_visa'], {
          env: { MPPX_STRIPE_SECRET_KEY: 'sk_live_fake', MPPX_STRIPE_SPT_URL: undefined },
        })
        expect(output).toContain('paid')
        const stripeRequest = stripeRequests[0]
        expect(stripeRequest?.url).toBe('https://api.stripe.com/v1/shared_payment/issued_tokens')
        expect(stripeRequest?.body.get('seller_details[network_business_profile]')).toBe(
          'profile_live_mock',
        )
        expect(stripeRequest?.body.has('seller_details[network_id]')).toBe(false)
        expect(stripeRequest?.headers['Stripe-Version']).toBe(stripePreviewVersion)
      } finally {
        restore()
        appServer.close()
      }
    },
  )

  test(
    'happy path: test key uses test-helper SPT endpoint and network ID',
    { timeout: 60_000 },
    async () => {
      const mockStripeClient = {
        paymentIntents: {
          create: async () => ({ id: 'pi_mock_cli_test_123', status: 'succeeded' }),
        },
      }

      const server = Mppx_server.create({
        methods: [
          stripe_server.spt({
            store: Store.memory(),
            client: mockStripeClient,
            networkId: 'internal',
            paymentMethodTypes: ['card'],
          }),
        ],
        realm: 'cli-test-stripe-testmode',
        secretKey: 'cli-test-secret-cli-test-secret-32',
      })

      const appServer = await Http.createServer(async (req, res) => {
        const result = await Mppx_server.toNodeListener(
          server.charge({ amount: '1', currency: 'usd', decimals: 2 }),
        )(req, res)
        if (result.status === 402) return
        res.end('paid')
      })

      const { restore, stripeRequests } = mockSptFetch(
        'https://api.stripe.com/v1/test_helpers/shared_payment/granted_tokens',
      )

      try {
        const { output } = await serve([appServer.url, '-s', '-M', 'paymentMethod=pm_card_visa'], {
          env: { MPPX_STRIPE_SECRET_KEY: 'sk_test_fake', MPPX_STRIPE_SPT_URL: undefined },
        })
        expect(output).toContain('paid')
        const stripeRequest = stripeRequests[0]
        expect(stripeRequest?.url).toBe(
          'https://api.stripe.com/v1/test_helpers/shared_payment/granted_tokens',
        )
        expect(stripeRequest?.body.get('seller_details[network_id]')).toBe('internal')
        expect(stripeRequest?.body.has('seller_details[network_business_profile]')).toBe(false)
        expect(stripeRequest?.headers['Stripe-Version']).toBe(stripePreviewVersion)
      } finally {
        restore()
        appServer.close()
      }
    },
  )

  for (const [key, livemode] of [
    ['sk_test_fake', true],
    ['sk_live_fake', false],
  ] as const) {
    test(
      `behavior: ${key.slice(0, 7)} key does not pay a ${livemode ? 'live' : 'test'} mode challenge`,
      { timeout: 60_000 },
      async () => {
        let paymentIntents = 0
        const mockStripeClient = {
          paymentIntents: {
            create: async () => {
              paymentIntents++
              return { id: 'pi_mock_cli_mode_123', status: 'succeeded' }
            },
          },
        }

        const server = Mppx_server.create({
          methods: [
            stripe_server.spt({
              store: Store.memory(),
              client: mockStripeClient,
              livemode,
              networkId: 'internal',
              paymentMethodTypes: ['card'],
            }),
          ],
          realm: 'cli-test-stripe-mode',
          secretKey: 'cli-test-secret-cli-test-secret-32',
        })

        const appServer = await Http.createServer(async (req, res) => {
          const result = await Mppx_server.toNodeListener(
            server.charge({ amount: '1', currency: 'usd', decimals: 2 }),
          )(req, res)
          if (result.status === 402) return
          res.end('paid')
        })

        const sptUrl = 'https://spt.mppx.test/v1/tokens'
        const { restore, stripeRequests } = mockSptFetch(sptUrl)

        try {
          const { output, exitCode } = await serve(
            [appServer.url, '-s', '-M', 'paymentMethod=pm_card_visa'],
            { env: { MPPX_STRIPE_SECRET_KEY: key, MPPX_STRIPE_SPT_URL: sptUrl } },
          )
          expect(exitCode).not.toBe(0)
          expect(output).toContain(
            `This client pays in ${livemode ? 'test' : 'live'} mode, but the challenge is for ${livemode ? 'live' : 'test'} mode.`,
          )
          expect(output).not.toContain('paid')
          expect(stripeRequests).toHaveLength(0)
          expect(paymentIntents).toBe(0)
        } finally {
          restore()
          appServer.close()
        }
      },
    )
  }
})

/**
 * Intercepts `globalThis.fetch` calls to `sptUrl`, recording each request and
 * responding with a mock SPT. Returns the recorded requests and a `restore`
 * function that reinstates the original fetch.
 */
function mockSptFetch(sptUrl: string) {
  const originalFetch = globalThis.fetch
  const stripeRequests: {
    body: URLSearchParams
    headers: Record<string, string>
    url: string
  }[] = []
  globalThis.fetch = (async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url === sptUrl) {
      stripeRequests.push({
        body: new URLSearchParams(init?.body as string),
        headers: (init?.headers ?? {}) as Record<string, string>,
        url,
      })
      return new Response(JSON.stringify({ id: 'spt_mock_cli_test' }), {
        headers: { 'Content-Type': 'application/json' },
        status: 200,
      })
    }
    return originalFetch(input, init)
  }) as typeof fetch
  return { restore: () => (globalThis.fetch = originalFetch), stripeRequests }
}

// ---------------------------------------------------------------------------
// account [action]
// Keychain tests are opt-in because macOS/Linux keychain commands can block on
// developer machines without an unlocked keychain daemon.
// ---------------------------------------------------------------------------
describe.runIf(process.env.MPPX_TEST_KEYCHAIN === 'true')('account', () => {
  const binPath = path.resolve(import.meta.dirname, '../bin.ts')
  const cwd = path.resolve(import.meta.dirname, '../..')
  const accountEnv = {
    ...process.env,
    NODE_NO_WARNINGS: '1',
    XDG_DATA_HOME: cliTestXdgDataHome,
  }
  const prefix = `__mppx_test_${Date.now()}`
  const createdAccounts: string[] = []

  function accountRun(args: string[], options?: { input?: string }) {
    const result = spawnSync('node', ['--import', 'tsx', binPath, ...args], {
      encoding: 'utf8',
      cwd,
      timeout: 60_000,
      ...(options?.input !== undefined && { input: options.input }),
      env: accountEnv,
    })
    return { stdout: result.stdout ?? '', stderr: result.stderr ?? '', status: result.status }
  }

  function createAccount(name: string) {
    const result = accountRun(['account', 'create', '--account', name], { input: '' })
    if (result.status === 0) createdAccounts.push(name)
    return result
  }

  function deleteAccount(name: string) {
    return accountRun(['account', 'delete', '--account', name, '--yes'], { input: '' })
  }

  afterAll(() => {
    for (const name of createdAccounts) {
      deleteAccount(name)
    }
  })

  // --- account create ---

  test('create: creates a new account and prints address', () => {
    const name = `${prefix}_create`
    const result = createAccount(name)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`Account "${name}" saved to keychain.`)
    expect(result.stdout).toContain('Address 0x')
  })

  test('create: duplicate name exits with message', () => {
    const name = `${prefix}_dup`
    createAccount(name)
    const result = accountRun(['account', 'create', '--account', name], { input: '' })
    expect(result.stdout).not.toContain('saved to keychain')
  })

  // --- account view ---

  test('view: shows address for existing account', () => {
    const name = `${prefix}_view`
    createAccount(name)
    const result = accountRun(['account', 'view', '--account', name])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('Address')
    expect(result.stdout).toMatch(/0x[0-9a-fA-F]{40}/)
  })

  test('view: missing account exits non-zero', () => {
    const result = accountRun(['account', 'view', '--account', `${prefix}_nonexistent`])
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain('not found')
  })

  // --- account export ---

  test('export: prints private key for existing account', () => {
    const name = `${prefix}_export`
    createAccount(name)
    const result = accountRun(['account', 'export', '--account', name])
    expect(result.status).toBe(0)

    const privateKey = result.stdout.match(/0x[0-9a-fA-F]{64}/)?.[0]
    expect(privateKey).toBeDefined()

    const view = accountRun(['account', 'view', '--account', name])
    expect(view.stdout).toContain(privateKeyToAccount(privateKey as `0x${string}`).address)
  })

  test('export: missing account exits non-zero', () => {
    const result = accountRun(['account', 'export', '--account', `${prefix}_missing_export`])
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain('not found')
  })

  // --- account list ---

  test('list: includes created accounts', () => {
    const name = `${prefix}_list`
    createAccount(name)
    const result = accountRun(['account', 'list'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(name)
  })

  // --- account default ---

  test('default: sets default account', () => {
    const name = `${prefix}_default`
    createAccount(name)
    const result = accountRun(['account', 'default', '--account', name])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`Default account set to "${name}"`)
  })

  test('default: missing --account flag exits non-zero', () => {
    const result = accountRun(['account', 'default'])
    expect(result.status).not.toBe(0)
  })

  test('default: nonexistent account exits non-zero', () => {
    const result = accountRun(['account', 'default', '--account', `${prefix}_nope`])
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain('not found')
  })

  // --- account delete ---

  test('delete: removes an existing account', () => {
    const name = `${prefix}_del`
    createAccount(name)
    const result = deleteAccount(name)
    expect(result.status).toBe(0)
    expect(result.stdout).toContain(`Account "${name}" deleted`)
    const idx = createdAccounts.indexOf(name)
    if (idx !== -1) createdAccounts.splice(idx, 1)

    const view = accountRun(['account', 'view', '--account', name])
    expect(view.status).not.toBe(0)
  })

  test('delete: missing --account flag exits non-zero', () => {
    const result = accountRun(['account', 'delete', '--yes'])
    expect(result.status).not.toBe(0)
  })

  test('delete: nonexistent account exits non-zero', () => {
    const result = accountRun(['account', 'delete', '--account', `${prefix}_ghost`, '--yes'])
    expect(result.status).not.toBe(0)
    expect(result.stdout).toContain('not found')
  })

  // --- unknown action ---

  test('unknown action exits non-zero', () => {
    const result = accountRun(['account', 'bogus'])
    expect(result.status).not.toBe(0)
  })

  // --- no action ---

  test('no action prints help', () => {
    const result = accountRun(['account'])
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('account')
  })
})

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------
describe('init', () => {
  let tmpDir: string

  function setup(files?: Record<string, string>) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-init-'))
    if (files) {
      for (const [name, content] of Object.entries(files))
        fs.writeFileSync(path.join(tmpDir, name), content)
    }
  }

  function teardown() {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  test('creates mppx.config.ts when tsconfig.json exists', async () => {
    setup({ 'tsconfig.json': '{}' })
    const origCwd = process.cwd()
    process.chdir(tmpDir)
    try {
      const { output, exitCode } = await serve(['init'])
      expect(exitCode).toBeUndefined()
      expect(output).toContain('Created mppx.config.ts')
      const content = fs.readFileSync(path.join(tmpDir, 'mppx.config.ts'), 'utf-8')
      expect(content).toContain("import { defineConfig } from 'mppx/cli'")
      expect(content).toContain('methods:')
    } finally {
      process.chdir(origCwd)
      teardown()
    }
  })

  test('creates mppx.config.mjs when package.json has type:module', async () => {
    setup({ 'package.json': '{"type":"module"}' })
    const origCwd = process.cwd()
    process.chdir(tmpDir)
    try {
      const { output, exitCode } = await serve(['init'])
      expect(exitCode).toBeUndefined()
      expect(output).toContain('Created mppx.config.mjs')
      expect(fs.existsSync(path.join(tmpDir, 'mppx.config.mjs'))).toBe(true)
    } finally {
      process.chdir(origCwd)
      teardown()
    }
  })

  test('creates mppx.config.js as fallback', async () => {
    setup()
    const origCwd = process.cwd()
    process.chdir(tmpDir)
    try {
      const { output, exitCode } = await serve(['init'])
      expect(exitCode).toBeUndefined()
      expect(output).toContain('Created mppx.config.js')
      expect(fs.existsSync(path.join(tmpDir, 'mppx.config.js'))).toBe(true)
    } finally {
      process.chdir(origCwd)
      teardown()
    }
  })

  test('errors when config already exists', async () => {
    setup({ 'tsconfig.json': '{}', 'mppx.config.ts': 'existing' })
    const origCwd = process.cwd()
    process.chdir(tmpDir)
    try {
      const { output, exitCode } = await serve(['init'])
      expect(exitCode).toBe(1)
      expect(output).toContain('already exists')
      expect(fs.readFileSync(path.join(tmpDir, 'mppx.config.ts'), 'utf-8')).toBe('existing')
    } finally {
      process.chdir(origCwd)
      teardown()
    }
  })

  test('--force overwrites existing config', async () => {
    setup({ 'tsconfig.json': '{}', 'mppx.config.ts': 'existing' })
    const origCwd = process.cwd()
    process.chdir(tmpDir)
    try {
      const { output, exitCode } = await serve(['init', '--force'])
      expect(exitCode).toBeUndefined()
      expect(output).toContain('Created mppx.config.ts')
      const content = fs.readFileSync(path.join(tmpDir, 'mppx.config.ts'), 'utf-8')
      expect(content).toContain('defineConfig')
    } finally {
      process.chdir(origCwd)
      teardown()
    }
  })
})

test('mppx --help', async () => {
  const { output } = await serve(['--help'])
  expect(output).toContain('mppx')
  expect(output).toContain('<url>')
  expect(output).toContain('account')
  expect(output).toContain('sessions')
  expect(output).toContain('services')
  expect(output).toContain('sign')
  expect(output).toContain('--session')
})

test('mppx sessions --help', async () => {
  const { output } = await serve(['sessions', '--help'])
  expect(output).toContain('close  Cooperatively close')
  expect(output).toContain('list   List persistent')
  expect(output).toContain('view   View a persistent')
})

test('mppx sessions close --help', async () => {
  const { output } = await serve(['sessions', 'close', '--help'])
  expect(output).toContain('--all')
  expect(output).toContain('--yes')
  expect(output).toContain('--url')
})

test('mppx sessions close --all requires confirmation', async () => {
  const { exitCode, output } = await serve(['sessions', 'close', '--all'])
  expect(exitCode).toBe(2)
  expect(output).toContain('requires --yes')
})

test('mppx sessions close --all returns an empty structured result', async () => {
  const { exitCode, output } = await serve(['sessions', 'close', '--all', '--yes', '--json'])
  expect(exitCode).toBeUndefined()
  expect(JSON.parse(output)).toEqual({ closed: [], failed: [] })
})

describe('account fund help', () => {
  test('only advertises testnet network funding', async () => {
    const { output } = await serve(['account', 'fund', '--help'])
    expect(output).toContain('--network <testnet>')
    expect(output).not.toContain('mainnet|testnet')
  })

  test('rejects mainnet network funding', async () => {
    const { exitCode, output } = await serve(['account', 'fund', '--network', 'mainnet'])
    expect(exitCode).toBe(1)
    expect(output).toContain('Invalid input')
    expect(output).toContain('testnet')
  })
})

// ---------------------------------------------------------------------------
// sign
// ---------------------------------------------------------------------------
describe('sign', () => {
  const validChallenge =
    'Payment id="test", realm="test", method="tempo", intent="charge", request="eyJhbW91bnQiOiIxMDAwIiwiY3VycmVuY3kiOiIweDIwYzAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDEiLCJyZWNpcGllbnQiOiIweDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDEiLCJtZXRob2REZXRhaWxzIjp7ImNoYWluSWQiOjEzMzd9fQ"'

  test('--dry-run: validates a valid challenge', async () => {
    const { exitCode, stderr } = await serve(['sign', '--dry-run', '--challenge', validChallenge])
    expect(exitCode).toBeUndefined()
    expect(stderr).toContain('Challenge is valid')
  })

  test('--dry-run: prints the decoded challenges', async () => {
    const { exitCode, output } = await serve([
      'sign',
      '--dry-run',
      '--challenge',
      validChallenge,
      '--json',
    ])
    expect(exitCode).toBeUndefined()
    expect(JSON.parse(output)).toMatchObject({
      challenges: [
        {
          id: 'test',
          intent: 'charge',
          method: 'tempo',
          realm: 'test',
          request: { amount: '1000', methodDetails: { chainId: 1337 } },
        },
      ],
    })
  })

  test('--dry-run: rejects an invalid challenge', async () => {
    const { exitCode, output } = await serve([
      'sign',
      '--dry-run',
      '--challenge',
      'not a valid challenge',
    ])
    expect(exitCode).toBe(2)
    expect(output).toContain('INVALID_CHALLENGE')
  })

  test('error: no challenge provided', async () => {
    const { exitCode, output } = await serve(['sign'])
    expect(exitCode).toBe(2)
    expect(output).toContain('No challenge provided')
  })

  test('error: unsupported method', async () => {
    const challenge = 'Payment id="x", realm="x", method="unknown", intent="charge", request="e30"'
    const { exitCode, output } = await serve(['sign', '--challenge', challenge])
    expect(exitCode).toBe(2)
    expect(output).toContain('Unsupported payment method')
  })

  test('paymentPreferences opt-out is not bypassed by CLI fallback selection', async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-sign-config-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const mppxModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
    const cliModuleUrl = pathToFileURL(path.join(process.cwd(), 'src/cli/config.ts')).href
    fs.writeFileSync(
      configPath,
      `
import { Credential, Method, z } from '${mppxModuleUrl}'
import { defineConfig } from '${cliModuleUrl}'

const alpha = Method.toClient(Method.from({
  name: 'alpha',
  intent: 'charge',
  schema: {
    credential: { payload: z.object({ token: z.string() }) },
    request: z.object({ amount: z.string() }),
  },
}), {
  async createCredential({ challenge }) {
    return Credential.serialize({ challenge, payload: { token: 'alpha-token' } })
  },
})

export default defineConfig({
  methods: [alpha],
  paymentPreferences: ({ alpha }) => ({
    [alpha.charge]: 0,
  }),
})
      `.trim(),
    )

    const challenge =
      'Payment id="x", realm="x", method="alpha", intent="charge", request="eyJhbW91bnQiOiIxIn0"'

    try {
      const { exitCode, output } = await serve([
        'sign',
        '--challenge',
        challenge,
        '--config',
        configPath,
      ])
      expect(exitCode).toBe(2)
      expect(output).toContain('Unsupported payment method')
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  })

  test('selects a later supported challenge from a merged challenge value', async () => {
    const merged = [
      'Payment id="x", realm="x", method="unknown", intent="charge", request="e30"',
      validChallenge,
    ].join(', ')

    const { output, exitCode } = await serve(['sign', '--challenge', merged, '--rpc-url', rpcUrl], {
      env: { MPPX_PRIVATE_KEY: testPrivateKey },
    })

    expect(exitCode).toBeUndefined()
    expect(output.trim()).toMatch(/^Payment\s+\S+/)
  })

  test('error: no account for tempo', async () => {
    const { exitCode, output } = await serve(
      ['sign', '--challenge', validChallenge, '--account', 'nonexistent-sign-test'],
      { env: { MPPX_PRIVATE_KEY: undefined } },
    )
    expect(exitCode).toBe(69)
    expect(output).toContain('not found')
  })

  test('happy path: signs a tempo charge challenge', { timeout: 120_000 }, async () => {
    const { output, stderr, exitCode } = await serve(
      ['sign', '--challenge', validChallenge, '--rpc-url', rpcUrl],
      { env: { MPPX_PRIVATE_KEY: testPrivateKey } },
    )
    if (exitCode) console.info('SIGN DEBUG output:', output, 'stderr:', stderr)
    expect(exitCode).toBeUndefined()
    expect(output.trim()).toMatch(/^Payment\s+\S+/)
  })

  test('rejects unsupported tempo method options', async () => {
    const { output, exitCode } = await serve(
      ['sign', '--challenge', validChallenge, '--rpc-url', rpcUrl, '-M', 'feeToken=0xabc'],
      { env: { MPPX_PRIVATE_KEY: testPrivateKey } },
    )

    expect(exitCode).toBeDefined()
    expect(output).toContain('Unsupported CLI method option')
    expect(output).toContain('feeToken')
  })

  test('happy path: --json outputs authorization', { timeout: 120_000 }, async () => {
    const { output, stderr, exitCode } = await serve(
      ['sign', '--challenge', validChallenge, '--rpc-url', rpcUrl, '--json'],
      { env: { MPPX_PRIVATE_KEY: testPrivateKey } },
    )
    if (exitCode) console.info('SIGN JSON DEBUG output:', output, 'stderr:', stderr)
    expect(exitCode).toBeUndefined()
    const parsed = JSON.parse(output.trim())
    expect(parsed.authorization).toMatch(/^Payment\s+\S+/)
  })

  test(
    'happy path: zero-amount challenge returns proof authorization accepted by live server',
    { timeout: 120_000 },
    async () => {
      const server = Mppx_server.create({
        methods: [
          tempo.charge({
            store: Store.memory(),
            chainId: client.chain.id,
            getClient: () => client,
          }),
        ],
        realm: 'cli-sign-zero',
        secretKey: 'cli-test-secret-cli-test-secret-32',
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await toNodeListener(
          server.charge({
            amount: '0',
            currency: asset,
            expires: new Date(Date.now() + 60_000).toISOString(),
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('zero-dollar-live-sign')
      })

      try {
        const challengeResponse = await fetch(httpServer.url)
        expect(challengeResponse.status).toBe(402)
        const challenge = Challenge.fromResponse(challengeResponse)

        const { output, exitCode } = await serve(
          ['sign', '--challenge', Challenge.serialize(challenge), '--rpc-url', rpcUrl],
          { env: { MPPX_PRIVATE_KEY: testPrivateKey } },
        )

        expect(exitCode).toBeUndefined()

        const authorization = output.trim()
        const credential = Credential.deserialize<{ signature: string; type: 'proof' }>(
          authorization,
        )
        expect(credential.challenge.request.amount).toBe('0')
        expect(credential.payload.type).toBe('proof')
        expect(credential.source).toBe(`did:pkh:eip155:${chain.id}:${testAccount.address}`)

        const response = await fetch(httpServer.url, {
          headers: { Authorization: authorization },
        })
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('zero-dollar-live-sign')

        const receipt = Receipt.fromResponse(response)
        expect(receipt.reference).toBe(credential.challenge.id)
      } finally {
        httpServer.close()
      }
    },
  )

  test(
    'happy path: zero-amount testnet challenge without explicit currency is accepted by live server',
    { timeout: 120_000 },
    async () => {
      const isTestnet = true
      const mainnetCurrency = '0x20C00000000000000000000b9537d11c60E8b50' as `0x${string}`

      const server = Mppx_server.create({
        methods: [
          tempo.charge({
            store: Store.memory(),
            getClient: () => client,
            ...(isTestnet ? {} : { currencies: [mainnetCurrency] }),
            testnet: isTestnet,
          }),
        ],
        realm: 'cli-sign-zero-testnet',
        secretKey: 'cli-test-secret-cli-test-secret-32',
      })

      const httpServer = await Http.createServer(async (req, res) => {
        const result = await toNodeListener(
          server.charge({
            amount: '0',
            chainId: chain.id,
            expires: new Date(Date.now() + 60_000).toISOString(),
            recipient: accounts[0].address,
          }),
        )(req, res)
        if (result.status === 402) return
        res.end('zero-dollar-live-sign-testnet')
      })

      try {
        const challengeResponse = await fetch(httpServer.url)
        expect(challengeResponse.status).toBe(402)
        const challenge = Challenge.fromResponse(challengeResponse)

        const { output, exitCode } = await serve(
          ['sign', '--challenge', Challenge.serialize(challenge), '--rpc-url', rpcUrl],
          { env: { MPPX_PRIVATE_KEY: testPrivateKey } },
        )

        expect(exitCode).toBeUndefined()

        const authorization = output.trim()
        const credential = Credential.deserialize<{ signature: string; type: 'proof' }>(
          authorization,
        )
        expect(credential.challenge.request.amount).toBe('0')
        expect(credential.challenge.request.currency).toBe(tokens.ousd)
        expect(credential.payload.type).toBe('proof')
        expect(credential.source).toBe(`did:pkh:eip155:${chain.id}:${testAccount.address}`)

        const response = await fetch(httpServer.url, {
          headers: { Authorization: authorization },
        })
        expect(response.status).toBe(200)
        expect(await response.text()).toBe('zero-dollar-live-sign-testnet')

        const receipt = Receipt.fromResponse(response)
        expect(receipt.reference).toBe(credential.challenge.id)
      } finally {
        httpServer.close()
      }
    },
  )
})

test.each(['auto', 'new'])(
  'configured session policies cannot be replaced by persistent session %s',
  async (selection) => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-session-config-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const moduleUrl = pathToFileURL(
      path.join(process.cwd(), 'src/tempo/session/client/Session.ts'),
    ).href
    fs.writeFileSync(
      configPath,
      `
    import { session } from '${moduleUrl}'
    export default { methods: [session({ allowedChainIds: [4217],
      getClient() { throw new Error('unexpected client resolution') }
    })] }
  `,
    )
    const challenge = Challenge.from({
      id: 'pinned-session',
      realm: 'localhost',
      method: 'tempo',
      intent: 'session',
      request: {
        amount: '100',
        currency: Addresses.pathUsd,
        recipient: accounts[0].address,
        unitType: 'request',
        methodDetails: {
          chainId: 42431,
          escrowContract: tip20ChannelEscrow,
          sessionProtocol: Constants.SessionProtocols.v2,
        },
      },
    })
    let paidRequests = 0
    const server = await Http.createServer((req, res) => {
      if (req.headers.authorization) paidRequests++
      res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
      res.end()
    })
    try {
      const { output, exitCode } = await serve(
        [server.url, '-s', '--config', configPath, '--session', selection],
        {
          env: { MPPX_PRIVATE_KEY: testPrivateKey },
        },
      )
      expect(exitCode).toBeDefined()
      expect(output).toContain(
        selection === 'auto'
          ? 'Chain ID not allowed: 42431.'
          : '--session cannot override a configured session method',
      )
      expect(paidRequests).toBe(0)
    } finally {
      server.close()
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  },
)

test('configured session handles SSE voucher requests with its own channel store', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-session-stream-'))
  const configPath = path.join(configDir, 'mppx.config.mjs')
  const sourceUrl = pathToFileURL(path.join(process.cwd(), 'src/tempo/session/')).href
  fs.writeFileSync(
    configPath,
    `
    import { createClient, custom, encodeFunctionResult } from '${import.meta.resolve('viem')}'
    import { privateKeyToAccount } from '${import.meta.resolve('viem/accounts')}'
    import { session } from '${sourceUrl}client/Session.ts'
    import { createChannelStore } from '${sourceUrl}client/ChannelStore.ts'
    import { computeId } from '${sourceUrl}precompile/Channel.ts'
    import { escrowAbi } from '${sourceUrl}precompile/escrow.abi.ts'
    const account = privateKeyToAccount('${testPrivateKey}')
    const descriptor = {
      payer: account.address, authorizedSigner: account.address,
      payee: '${accounts[0].address}', token: '${Addresses.pathUsd}',
      operator: '0x0000000000000000000000000000000000000000',
      salt: '0x${'11'.repeat(32)}', expiringNonceHash: '0x${'22'.repeat(32)}',
    }
    const escrow = '${tip20ChannelEscrow}'
    const channelStore = createChannelStore()
    await channelStore.set({ descriptor, escrow, chainId: 42431,
      channelId: computeId({ ...descriptor, escrow, chainId: 42431 }),
      deposit: 1000n, cumulativeAmount: 0n, opened: true, origin: process.env.MPPX_TEST_ORIGIN,
    })
    const client = createClient({ account, chain: { id: 42431 }, transport: custom({
      async request({ method }) {
        if (method === 'eth_call') return encodeFunctionResult({ abi: escrowAbi,
          functionName: 'getChannelState', result: { settled: 0n, deposit: 1000n, closeRequestedAt: 0 },
        })
        throw new Error('unexpected RPC: ' + method)
      }
    }) })
    export default { methods: [session({ account, allowedChainIds: [42431],
      channelStore, getClient: () => client, decimals: 0, maxDeposit: '1000',
    })] }
  `,
  )
  const challenge = Challenge.from({
    id: 'configured-stream',
    realm: 'localhost',
    method: 'tempo',
    intent: 'session',
    request: {
      amount: '100',
      currency: Addresses.pathUsd,
      recipient: accounts[0].address,
      unitType: 'token',
      methodDetails: {
        chainId: 42431,
        escrowContract: tip20ChannelEscrow,
        sessionProtocol: Constants.SessionProtocols.v2,
      },
    },
  })
  const { formatMessageEvent, formatNeedVoucherEvent } =
    await import('../tempo/session/precompile/Protocol.js')
  const vouchers: string[] = []
  let closeStream: (() => void) | undefined
  let streamClosed = false
  let outputBeforeClose = false
  const server = await Http.createServer((req, res) => {
    if (!req.headers.authorization) {
      res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) })
      res.end()
      return
    }
    const payload = Credential.deserialize<SessionCredentialPayload>(
      req.headers.authorization,
    ).payload
    if (payload.action !== 'voucher') throw new Error('expected voucher')
    vouchers.push(payload.cumulativeAmount)
    if (req.method === 'POST') {
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    closeStream = () => {
      clearTimeout(timeout)
      streamClosed = true
      res.end()
    }
    const timeout = setTimeout(() => closeStream?.(), 2000)
    res.write(
      formatMessageEvent('first') +
        formatNeedVoucherEvent({
          acceptedCumulative: '100',
          channelId: payload.channelId,
          deposit: '1000',
          requiredCumulative: '200',
        }) +
        formatMessageEvent('second'),
    )
  })
  try {
    const { output, exitCode } = await serve(
      [server.url, '-s', '--config', configPath, '-H', 'accept: text/event-stream'],
      {
        env: { MPPX_PRIVATE_KEY: testPrivateKey, MPPX_TEST_ORIGIN: new URL(server.url).origin },
        onOutput(chunk) {
          if (!chunk.includes('first')) return
          outputBeforeClose = !streamClosed
          closeStream?.()
        },
      },
    )
    expect(exitCode).toBeUndefined()
    expect(outputBeforeClose).toBe(true)
    expect(output).toContain('first')
    expect(output).toContain('second')
    expect(output).not.toContain('need-voucher')
    expect(vouchers).toEqual(['100', '200'])
  } finally {
    closeStream?.()
    server.close()
    fs.rmSync(configDir, { recursive: true, force: true })
  }
})

test('configured charge methods do not probe the CLI wallet to rank offers', async () => {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-config-offers-'))
  const configPath = path.join(configDir, 'mppx.config.mjs')
  const moduleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
  fs.writeFileSync(
    configPath,
    `
    import { Credential, Method, z } from '${moduleUrl}'
    export default { methods: [[Method.toClient(Method.from({
      name: 'tempo', intent: 'charge',
      schema: { credential: { payload: z.object({}) },
        request: z.object({ amount: z.string(), currency: z.string() }),
      }
    }), { async createCredential({ challenge }) {
      return Credential.serialize({ challenge, payload: {} })
    } })]] }
  `,
  )
  let balanceRequests = 0
  const balanceServer = await Http.createServer((_req, res) => {
    balanceRequests++
    res.writeHead(400)
    res.end()
  })
  const offers = [unfundedToken, Addresses.pathUsd].map((currency, index) =>
    Challenge.from({
      id: `offer-${index}`,
      realm: 'localhost',
      method: 'tempo',
      intent: 'charge',
      request: {
        amount: '100',
        currency,
        recipient: accounts[0].address,
        methodDetails: { chainId: 42431 },
      },
    }),
  )
  let selectedCurrency: unknown
  const server = await Http.createServer((req, res) => {
    if (req.headers.authorization) {
      selectedCurrency = Credential.deserialize(req.headers.authorization).challenge.request
        .currency
      res.end('configured-payer')
      return
    }
    res.writeHead(402, {
      [Constants.Headers.wwwAuthenticate]: offers.map(Challenge.serialize).join(', '),
    })
    res.end()
  })
  try {
    const { output, exitCode } = await serve(
      [server.url, '-s', '--config', configPath, '--rpc-url', balanceServer.url],
      { env: { MPPX_PRIVATE_KEY: testPrivateKey } },
    )
    expect(exitCode).toBeUndefined()
    expect(output).toContain('configured-payer')
    expect(selectedCurrency).toBe(unfundedToken)
    expect(balanceRequests).toBe(0)
  } finally {
    server.close()
    balanceServer.close()
    fs.rmSync(configDir, { recursive: true, force: true })
  }
})

test.each(['unchanged', 'snapshot', 'amount', 'recipient', 'extension'] as const)(
  'configured session retry rechecks approval and extensions: %s',
  async (mode) => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mppx-session-retry-'))
    const configPath = path.join(configDir, 'mppx.config.mjs')
    const logPath = path.join(configDir, 'events.jsonl')
    const moduleUrl = pathToFileURL(path.join(process.cwd(), 'src/index.ts')).href
    fs.writeFileSync(
      configPath,
      `
      import { appendFileSync } from 'node:fs'
      import { Credential, Method, z } from '${moduleUrl}'
      const record = event => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(event) + '\\n')
      export default {
        extensions: [{ preparePayment({ challenge }) {
          record({ extension: challenge.id })
          if ('${mode}' === 'extension' && challenge.id === 'retry') throw new Error('retry blocked by extension')
        } }],
        methods: [Method.toClient(Method.from({ name: 'tempo', intent: 'session', schema: {
          credential: { payload: z.object({}) },
          request: z.object({ amount: z.string(), currency: z.string(), recipient: z.string() }),
        } }), { async createCredential({ challenge }) {
          record({ signed: challenge.id })
          return Credential.serialize({ challenge, payload: {} })
        } })],
      }
    `,
    )
    const challenge = Challenge.from({
      id: 'initial',
      realm: 'localhost',
      method: 'tempo',
      intent: 'session',
      request: {
        amount: '100',
        currency: Addresses.pathUsd,
        recipient: accounts[0].address,
      },
    })
    let paidRequests = 0
    const server = await Http.createServer((req, res) => {
      if (req.headers.authorization && ++paidRequests > 1) {
        res.end('accepted')
        return
      }
      const retry = req.headers.authorization
        ? {
            ...challenge,
            id: 'retry',
            request: {
              ...challenge.request,
              ...(mode === 'amount' ? { amount: '200' } : {}),
              ...(mode === 'recipient' ? { recipient: accounts[1].address } : {}),
              ...(mode === 'snapshot'
                ? { methodDetails: { sessionSnapshot: { acceptedCumulative: '100' } } }
                : {}),
            },
          }
        : challenge
      res.writeHead(402, { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(retry) })
      res.end()
    })
    try {
      const { output } = await serve([server.url, '-s', '--config', configPath])
      const events = fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(events.filter((event) => event.extension).map((event) => event.extension)).toEqual([
        'initial',
        'retry',
      ])
      expect(events.filter((event) => event.signed).map((event) => event.signed)).toEqual(
        mode === 'unchanged' || mode === 'snapshot' ? ['initial', 'retry'] : ['initial'],
      )
      expect(paidRequests).toBe(mode === 'unchanged' || mode === 'snapshot' ? 2 : 1)
      expect(output).toContain(
        mode === 'unchanged' || mode === 'snapshot'
          ? 'accepted'
          : mode === 'extension'
            ? 'retry blocked by extension'
            : 'Payment request changed on retry',
      )
    } finally {
      server.close()
      fs.rmSync(configDir, { recursive: true, force: true })
    }
  },
)
