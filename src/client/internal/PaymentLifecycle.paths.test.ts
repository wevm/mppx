import * as fs from 'node:fs'
import * as path from 'node:path'

import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { McpError } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, test } from 'vp/test'

import * as Challenge from '../../Challenge.js'
import * as Constants from '../../Constants.js'
import * as Credential from '../../Credential.js'
import * as core_Mcp from '../../Mcp.js'
import * as McpClient from '../../mcp/client/McpClient.js'
import * as Method from '../../Method.js'
import * as z from '../../zod.js'
import * as Mppx from '../Mppx.js'
import * as Fetch from './Fetch.js'
import * as PaymentLifecycle from './PaymentLifecycle.js'

// The one path that creates a payment: every call of a payment method's `createCredential` in the
// client goes through `PaymentLifecycle.createCredential`, which runs only when the lifecycle's
// `create` transition allows it.

const src = path.resolve(import.meta.dirname, '../..')

/**
 * Every `<receiver>.createCredential` call or read (`?.` included) in the library, outside tests
 * and comment lines, as `<path from src, with forward slashes>: <receiver>`, marked `(read)` when
 * it isn't called there, so a signer kept under another name is listed too. Only whole comment
 * lines are dropped, so a call can't hide in what looks like a comment inside a string.
 */
function createCredentialCalls(): string[] {
  const calls: string[] = []
  const visit = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) visit(file)
      else if (entry.name.endsWith('.ts') && !/\.(test|test-d|gen|d)\.ts$/.test(entry.name)) {
        const code = fs
          .readFileSync(file, 'utf8')
          .split('\n')
          .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
          .join('\n')
        const relative = path.relative(src, file).split(path.sep).join('/')
        for (const match of code.matchAll(
          /([\w$]+(?:\??\.[\w$]+)*)\s*\??\.\s*createCredential\b(\s*(?:\?\.)?\s*\()?/g,
        ))
          calls.push(`${relative}: ${match[1]}${match[2] ? '' : ' (read)'}`)
      }
    }
  }
  visit(src)
  return calls.sort()
}

describe('one payment path', () => {
  test('only the lifecycle executor calls a method’s createCredential', () => {
    const calls = createCredentialCalls()
    // The scan finds the executor itself, so it can't pass by finding nothing.
    expect(calls).toContain('client/internal/PaymentLifecycle.ts: method')
    // Every entry below must still be found, and nothing else.
    expect(calls).toEqual(
      [
        // The executor: the one call of a method's `createCredential` in the client.
        'client/internal/PaymentLifecycle.ts: method',
        // Flows create their own Credential through the executor.
        'client/internal/Fetch.ts: PaymentLifecycle',
        'client/internal/Fetch.ts: PaymentLifecycle',
        'client/Mppx.ts: PaymentLifecycle',
        'mcp/client/McpClient.ts: PaymentLifecycle',
        'cli/cli.ts: PaymentLifecycle',
        // `Mppx.createCredential` and prepared payments, which create through the executor.
        'client/Mppx.ts: payment',
        'client/Mppx.ts: prepared',
        'cli/cli.ts: mppx',
        'cli/cli.ts: mppx',
        'cli/cli.ts: mppx',
        'cli/cli.ts: mppx',
        'cli/validate/payment.ts: mppx',
        'cli/validate/payment.ts: mppx',
        // A CLI plugin's own signer (the `tempo` CLI). The request loop runs it through the executor.
        'cli/cli.ts: pluginResult',
        'cli/cli.ts: pluginResult',
        'cli/cli.ts: pluginResult (read)',
        'cli/cli.ts: pluginResult (read)',
        // `mppx validate` keeps a plugin's own signer to sign its one validation Credential.
        'cli/validate/payment.ts: pluginResult (read)',
        'cli/validate/payment.ts: pluginResult (read)',
        // Hook payloads pass on the flow's own `createCredential` helper.
        'client/Mppx.ts: parameters (read)',
        'client/internal/Fetch.ts: parameters (read)',
        // Payment methods composing the methods they wrap.
        'evm/client/Charge.ts: x402_Exact',
        'tempo/client/Charge.ts: method',
        'tempo/client/Charge.ts: method (read)',
        'tempo/session/client/Session.ts: method',
        // The Tempo session manager opens and tops up its own channels.
        'tempo/session/client/SessionManager.ts: chargeMethod',
        'tempo/session/client/SessionManager.ts: method',
        // Payment pages a server renders for browsers.
        'stripe/server/internal/html/main.ts: method',
        'stripe/server/internal/html/main.ts: method',
        'tempo/server/internal/html/main.ts: method',
      ].sort(),
    )
  })

  const challenge = Challenge.from({
    id: 'lifecycle',
    intent: 'charge',
    method: 'mock',
    realm: 'api.example.com',
    request: { amount: '1', currency: 'MOCK', decimals: 6, recipient: '0x01' },
  })
  const unpaid = () =>
    new Response(null, {
      headers: { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) },
      status: 402,
    })

  /** A method that records the call stack each time it creates a Credential. */
  function recordingMethod() {
    const stacks: string[] = []
    const method = Method.toClient(
      Method.from({
        name: 'mock',
        intent: 'charge',
        schema: {
          credential: { payload: z.object({ token: z.string() }) },
          request: z.object({
            amount: z.string(),
            currency: z.string(),
            decimals: z.number(),
            recipient: z.string(),
          }),
        },
      }),
      {
        async createCredential({ challenge }) {
          stacks.push(new Error().stack ?? '')
          return Credential.serialize({ challenge, payload: { token: 'paid' } })
        },
      },
    )
    return { method, stacks }
  }

  const throughLifecycle = (stack: string) => stack.includes('PaymentLifecycle.ts')

  test('fetch creates its Credential through the lifecycle', async () => {
    const { method, stacks } = recordingMethod()
    const fetch = Fetch.from({
      fetch: async (_input, init) =>
        new Headers(init?.headers).has('Authorization') ? new Response('paid') : unpaid(),
      methods: [method],
    })

    expect(await (await fetch('https://api.example.com/resource')).text()).toBe('paid')
    expect(stacks).toHaveLength(1)
    expect(stacks.every(throughLifecycle)).toBe(true)
  })

  test('fetch onChallenge creates its Credential through the lifecycle', async () => {
    const { method, stacks } = recordingMethod()
    const fetch = Fetch.from({
      fetch: async (_input, init) =>
        new Headers(init?.headers).has('Authorization') ? new Response('paid') : unpaid(),
      methods: [method],
      onChallenge: (_challenge, { createCredential }) => createCredential(),
    })

    expect((await fetch('https://api.example.com/resource')).status).toBe(200)
    expect(stacks).toHaveLength(1)
    expect(stacks.every(throughLifecycle)).toBe(true)
  })

  test('a fetch createCredential helper kept from an earlier round creates nothing', async () => {
    const { method, stacks } = recordingMethod()
    const next = Challenge.from({ ...challenge, id: 'next' })
    const offers = [challenge, next]
    let calls = 0
    let kept: (() => Promise<string>) | undefined
    let stale: unknown
    const fetch = Fetch.from({
      // The first request and the first paid one get a 402, each with a new Challenge.
      fetch: async () => {
        const offer = offers[calls++]
        if (!offer) return new Response('paid')
        return new Response(null, {
          headers: { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(offer) },
          status: 402,
        })
      },
      methods: [method],
      onChallenge: async (offer, { createCredential }) => {
        // The first round keeps its helper and pays with a Credential of its own.
        if (!kept) {
          kept = createCredential
          return Credential.serialize({ challenge: offer, payload: { token: 'supplied' } })
        }
        stale = await kept().catch((error) => error)
        return createCredential()
      },
    })

    expect((await fetch('https://api.example.com/resource')).status).toBe(200)
    expect(stale).toBeInstanceOf(PaymentLifecycle.TransitionError)
    expect(stacks).toHaveLength(1)
  })

  test('Mppx.createCredential, which the CLI uses, creates through the lifecycle', async () => {
    const { method, stacks } = recordingMethod()
    const mppx = Mppx.create({ methods: [method], polyfill: false })

    await mppx.createCredential(unpaid())
    const prepared = await mppx.preparePayment(unpaid())
    await prepared.createCredential()
    await prepared.createCredential()

    expect(stacks).toHaveLength(2)
    expect(stacks.every(throughLifecycle)).toBe(true)
  })

  test('the MCP client creates its Credential through the lifecycle', async () => {
    const { method, stacks } = recordingMethod()
    const mcp = McpClient.wrap(
      {
        async callTool(params: { _meta?: Record<string, unknown> }) {
          if (!params._meta?.[core_Mcp.credentialMetaKey])
            throw new McpError(core_Mcp.paymentRequiredCode, 'Payment Required', {
              challenges: [challenge],
              httpStatus: 402,
            })
          return { content: [{ type: 'text', text: 'paid' }] }
        },
      } as unknown as Pick<Client, 'callTool'>,
      { methods: [method] },
    )

    expect((await mcp.callTool({ name: 'paid_tool' })).content).toEqual([
      { type: 'text', text: 'paid' },
    ])
    expect(stacks).toHaveLength(1)
    expect(stacks.every(throughLifecycle)).toBe(true)
  })
})
