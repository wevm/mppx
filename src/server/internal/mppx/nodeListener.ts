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
    let input: globalThis.Request
    try {
      const incoming = Request.fromNodeListener(req, res, options)
      // Reads the body before the handler, to enforce its size limit, and hands the handler a
      // readable copy (a route with `digest` hashes it).
      const body = incoming.body
        ? await new globalThis.Response(incoming.body).arrayBuffer().catch(() => undefined)
        : undefined
      await Request.waitForBody(incoming)
      input = body
        ? RequestLine.copy(incoming, new globalThis.Request(incoming, { body }))
        : incoming
    } catch (error) {
      // The request couldn't be read: answer it here rather than rejecting, so a server that
      // awaits this listener without a catch keeps running.
      const response = requestErrorResponse(req, error)
      await NodeListener.sendResponse(res, response)
      return { challenge: response, status: 402 }
    }

    const result: MethodFn.Response<any> = await handler(input)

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

/** Fetch can't represent these methods, so a request using one can't reach the handler. */
const unsupportedMethods = new Set(['CONNECT', 'TRACE', 'TRACK'])

/** The response to a request `toNodeListener` couldn't read. */
function requestErrorResponse(req: IncomingMessage, error: unknown): globalThis.Response {
  const [status, text]: [number, string] =
    error instanceof Request.UntrustedHostError
      ? [421, 'Misdirected Request']
      : error instanceof Request.RequestBodyTooLargeError
        ? [413, 'Payload Too Large']
        : unsupportedMethods.has(req.method?.toUpperCase() ?? '')
          ? [405, 'Method Not Allowed']
          : [400, 'Bad Request']
  return new globalThis.Response(text, { status, headers: { 'Content-Type': 'text/plain' } })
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
