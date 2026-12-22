import type { IncomingMessage, ServerResponse } from 'node:http'

import * as NodeListener from '../../NodeListener.js'
import * as Request from '../../Request.js'
import * as Transport from '../../Transport.js'
import * as RequestLine from '../requestLine.js'
import { isMissingReceiptResponseError, settlesAfterHandler } from './methodFn.js'
import type { MethodFn } from './types.js'

/**
 * Wraps a payment handler to create a Node.js HTTP listener.
 *
 * On 402: writes the challenge response and ends the connection.
 * On 200: sets the Payment-Receipt header; caller should write response body.
 *
 * @param handler - Payment handler to adapt.
 * @param options - Node request conversion and body-size options.
 *
 * @example
 * ```ts
 * import * as http from 'node:http'
 * import { Mppx } from 'mppx/server'
 *
 * const payment = Mppx.create({ ... })
 *
 * http.createServer(async (req, res) => {
 *   const result = await Mppx.toNodeListener(
 *     payment.charge({
 *       amount: '1', currency: '...', recipient: '0x...',
 *     }),
 *   )(req, res)
 *   if (result.status === 402) return
 *   res.end('OK')
 * })
 * ```
 */
export function toNodeListener(
  handler: (input: globalThis.Request) => Promise<MethodFn.Response<Transport.Http>>,
  options?: Request.NodeConversionOptions | undefined,
): (req: IncomingMessage, res: ServerResponse) => Promise<MethodFn.Response<Transport.Http>>
export function toNodeListener(
  handler: (input: globalThis.Request) => Promise<MethodFn.Response<Transport.Sse>>,
  options?: Request.NodeConversionOptions | undefined,
): (req: IncomingMessage, res: ServerResponse) => Promise<MethodFn.Response<Transport.Sse>>
export function toNodeListener(
  handler: (input: globalThis.Request) => Promise<MethodFn.Response<any>>,
  options?: Request.NodeConversionOptions | undefined,
): (req: IncomingMessage, res: ServerResponse) => Promise<MethodFn.Response<any>> {
  return async (req, res) => {
    let result: MethodFn.Response<any>
    try {
      const incoming = Request.fromNodeListener(req, res, options)
      // Reads the body before the handler, to enforce its size limit, and hands the handler a
      // readable copy (a route with `digest` hashes it).
      const body = incoming.body
        ? await new globalThis.Response(incoming.body).arrayBuffer().catch(() => undefined)
        : undefined
      await Request.waitForBody(incoming)
      result = await handler(
        body ? RequestLine.copy(incoming, new globalThis.Request(incoming, { body })) : incoming,
      )
    } catch (error) {
      if (
        !(error instanceof Request.RequestBodyTooLargeError) &&
        !(error instanceof Request.UntrustedHostError)
      )
        throw error
      const untrusted = error instanceof Request.UntrustedHostError
      const response = new globalThis.Response(
        untrusted ? 'Misdirected Request' : 'Payload Too Large',
        {
          status: untrusted ? 421 : 413,
          headers: { 'Content-Type': 'text/plain' },
        },
      )
      await NodeListener.sendResponse(res, response)
      return { challenge: response, status: 402 }
    }

    if (result.status === 402) {
      await NodeListener.sendResponse(res, result.challenge as globalThis.Response)
    } else {
      // The handler runs after this returns, so its response can't decide settlement here.
      if (settlesAfterHandler(result))
        throw new TypeError(
          "Mppx.toNodeListener doesn't support settle: 'after-handler'. Use the Hono or Next.js middleware, or call withReceipt() with the handler's response.",
        )
      const managementResponse = await getManagementResponse(
        result as { withReceipt: () => globalThis.Response | Promise<globalThis.Response> },
      )
      if (managementResponse) {
        await NodeListener.sendResponse(res, managementResponse)
        return { challenge: managementResponse, status: 402 }
      }

      const wrapped = await (
        result.withReceipt as (
          response: globalThis.Response,
        ) => globalThis.Response | Promise<globalThis.Response>
      )(new globalThis.Response(null, { status: 204 }))
      if (wrapped.status === 402) {
        await NodeListener.sendResponse(res, wrapped)
        return { challenge: wrapped, status: 402 }
      }
      for (const [name, value] of wrapped.headers) res.setHeader(name, value)
    }

    return result
  }
}

async function getManagementResponse(result: {
  withReceipt: () => globalThis.Response | Promise<globalThis.Response>
}): Promise<globalThis.Response | null> {
  try {
    return await result.withReceipt()
  } catch (error) {
    if (isMissingReceiptResponseError(error)) {
      return null
    }
    throw error
  }
}
