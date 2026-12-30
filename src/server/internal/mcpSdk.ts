import type { CallToolResult, McpError } from '@modelcontextprotocol/sdk/types.js'

import * as Credential from '../../Credential.js'
import * as core_Mcp from '../../Mcp.js'
import * as Transport from '../Transport.js'
import * as McpCore from './mcp.js'

/**
 * MCP SDK tool handler "extra" parameter.
 * Compatible with `@modelcontextprotocol/sdk` RequestHandlerExtra.
 */
export type Extra = {
  _meta?:
    | {
        [core_Mcp.credentialMetaKey]?: Credential.Credential
        [key: string]: unknown
      }
    | undefined
  [key: string]: unknown
}

export type McpSdk = Transport.Transport<Extra, McpError, CallToolResult> & {
  /** Transport name. `handle()` rejects with this transport's Challenge instead of resolving to it. */
  name: 'mcp-sdk'
}

/**
 * MCP SDK transport for server-side payment handling with `@modelcontextprotocol/sdk`.
 *
 * - Reads credentials from `_meta["org.paymentauth/credential"]`
 * - Maps payment errors to their specification-defined JSON-RPC codes
 * - Attaches receipts via `_meta["org.paymentauth/receipt"]` on tool results
 *
 * @example
 * ```ts
 * import { McpServer } from '@modelcontextprotocol/sdk/server/mcp'
 * import { Store } from 'mppx'
 * import { Mppx, Transport } from 'mppx/server'
 *
 * const payment = Mppx.create({
 *   // Store.memory() covers one instance; share an atomic store across instances in production.
 *   method: tempo({ store: Store.memory() }),
 *   secretKey: process.env.SECRET_KEY,
 *   transport: Transport.mcpSdk(),
 * })
 *
 * server.registerTool('premium', { description: '...' }, async (extra) => {
 *   const result = await payment.charge({ request: { ... } })(extra)
 *   if (result.status === 402) throw result.challenge
 *   return result.withReceipt({ content: [...] })
 * })
 * ```
 */
export function mcpSdk(): McpSdk {
  let McpErrorClass: typeof McpError | undefined

  return Transport.from<Extra, McpError, CallToolResult>({
    name: 'mcp-sdk',

    captureRequest() {
      return McpCore.captureRequest('sdk')
    },

    getCredential(extra) {
      return McpCore.getCredential(extra._meta)
    },

    async respondChallenge({ challenge, error }) {
      if (!McpErrorClass) {
        try {
          const mod = await import('@modelcontextprotocol/sdk/types.js')
          McpErrorClass = mod.McpError
        } catch (error) {
          const err = new Error(
            'Missing optional dependency "@modelcontextprotocol/sdk". Install it to use mppx MCP SDK transports.',
          )
          ;(err as Error & { cause?: unknown }).cause = error
          throw err
        }
      }
      const { code, message, data } = McpCore.challengeError({ challenge, error })
      return new McpErrorClass(code, message, data)
    },

    respondReceipt({ receipt, response, challengeId }) {
      const normalizedResponse =
        response instanceof globalThis.Response
          ? ({ content: [] } as CallToolResult)
          : (response as CallToolResult)

      return {
        ...normalizedResponse,
        _meta: McpCore.withReceipt(normalizedResponse._meta, { challengeId, receipt }),
      }
    },
  }) as McpSdk
}
