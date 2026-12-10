import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'

import * as Host from './internal/host.js'
import * as RequestBody from './internal/requestBody.js'
import * as RequestLine from './internal/requestLine.js'
import * as NodeListener from './NodeListener.js'

export type FetchHandler = (request: Request) => Promise<Response> | Response

export type RequestListenerOptions = {
  /** Exact incoming hosts, including ports. Treat the list as immutable; replace the array to change it. Required for signed identity requests unless a fixed Node host is configured; an empty list rejects all hosts. Validate at trusted ingress too; forwarded hosts are not trusted. */
  allowedHosts?: readonly string[] | undefined
  host?: string | undefined
  /** Maximum accepted request body size in bytes. @default 10485760 (10 MiB) */
  maxBodySize?: number | undefined
  onError?: ((error: unknown) => void | Response | Promise<void | Response>) | undefined
  protocol?: string | undefined
}

/** Options used only while converting a Node request to a Fetch request. */
export type NodeConversionOptions = Omit<RequestListenerOptions, 'onError'>

/** Raised when the incoming Host is outside the configured allowlist. */
export class UntrustedHostError extends Error {
  override readonly name = 'UntrustedHostError'
}

const defaultMaxBodySize = 10 * 1024 * 1024
const bodyCompletions = new WeakMap<Request, { completion: Promise<unknown>; drain: () => void }>()

/** Raised when a Node request body exceeds the configured byte limit. */
export class RequestBodyTooLargeError extends Error {
  override readonly name = 'RequestBodyTooLargeError'
}

/**
 * Converts a Fetch API handler into a Node.js HTTP request listener.
 *
 * @param handler - A Fetch API handler: `(request: Request) => Response`.
 * @param options - Optional error handler.
 * @returns A Node.js `(req, res)` listener.
 */
export function toNodeListener(
  handler: FetchHandler,
  options?: RequestListenerOptions | undefined,
): RequestListener {
  const customOnError = options?.onError
  const defaultError = (error: unknown) => {
    if (error instanceof UntrustedHostError)
      return new Response('Misdirected Request', { status: 421 })
    if (error instanceof RequestBodyTooLargeError)
      return new Response('Payload Too Large', {
        status: 413,
        headers: { 'Content-Type': 'text/plain' },
      })
    if (!customOnError) console.error(error)
    return new Response('Internal Server Error', {
      status: 500,
      headers: { 'Content-Type': 'text/plain' },
    })
  }
  const onError = customOnError ?? defaultError

  return (async (req: IncomingMessage, res: ServerResponse) => {
    let response: Response
    try {
      const request = fromNodeListener(req, res, options)
      response = await handler(request)
      await waitForBody(request)
    } catch (error) {
      try {
        response = (await onError(error)) ?? defaultError(error)
      } catch (innerError) {
        console.error(`There was an error in the error handler: ${innerError}`)
        response = new Response('Internal Server Error', {
          status: 500,
          headers: { 'Content-Type': 'text/plain' },
        })
      }
    }
    try {
      await NodeListener.sendResponse(res, response)
    } catch (error) {
      try {
        await onError(error)
      } catch (innerError) {
        console.error(`There was an error in the error handler: ${innerError}`)
      } finally {
        // Transmission may already have sent headers; never send a second response.
        if (!res.destroyed) res.destroy()
      }
    }
  }) as RequestListener
}

/**
 * Converts a Node.js `IncomingMessage`/`ServerResponse` pair to a Fetch API `Request`.
 *
 * @param req - The Node.js IncomingMessage.
 * @param res - The Node.js ServerResponse (used for abort signal lifecycle).
 * @returns A Fetch API Request.
 */
export function fromNodeListener(
  req: IncomingMessage,
  res: ServerResponse,
  options?: NodeConversionOptions | undefined,
): Request {
  const headers = createHeaders(req)
  const incomingHost =
    headers.get('Host') ?? (req.headers as Record<string, string>)[':authority'] ?? 'localhost'
  const fixedHost = options?.host !== undefined
  const checkedHost = fixedHost ? (req.headers.host ?? incomingHost) : incomingHost
  if (!Host.isAllowed(req, options?.allowedHosts, checkedHost, fixedHost))
    throw new UntrustedHostError('Incoming host is not allowed.')
  let controller: AbortController | null = new AbortController()
  res.once('close', () => controller?.abort())
  res.once('finish', () => {
    controller = null
  })

  const method = req.method ?? 'GET'
  const protocol =
    options?.protocol ??
    ('encrypted' in req.socket && (req.socket as { encrypted?: boolean }).encrypted
      ? 'https:'
      : 'http:')
  const host = options?.host ?? incomingHost
  const url = createRequestUrl(req.url, `${protocol}//${host}`)

  const init: RequestInit & { duplex?: string } = {
    method,
    headers,
    signal: controller.signal,
  }

  const maxBodySize = options?.maxBodySize ?? defaultMaxBodySize
  validateBodySize(req, maxBodySize)
  let monitored: ReturnType<typeof createBodyStream> | undefined
  let body: ReadableStream<Uint8Array> | undefined
  if (hasBody(headers)) {
    monitored = createBodyStream(req, maxBodySize)
    body = monitored.body
    if (method !== 'GET' && method !== 'HEAD') {
      init.body = body
      init.duplex = 'half'
    } else {
      void consumeBody(body).catch(() => {})
    }
  }

  let request: Request
  try {
    request = new Request(url, init)
  } catch (error) {
    void body?.cancel(error).catch(() => {})
    throw error
  }
  if (monitored)
    bodyCompletions.set(request, { completion: monitored.completion, drain: monitored.drain })
  if (body && (method === 'GET' || method === 'HEAD'))
    RequestBody.markUnavailable(request, 'mppx does not read the body of a GET or HEAD request.')
  // Signatures over the method and target cover them as received, before Fetch normalized them.
  if (req.method !== undefined && req.url !== undefined)
    RequestLine.attach(request, { method: req.method, target: req.url })
  return request
}

/** Waits for a Node-backed request body to finish and enforces its size limit. */
export async function waitForBody(request: Request): Promise<void> {
  const entry = bodyCompletions.get(request)
  if (!entry) return
  // Lets the rest of the body arrive even while a reader holds the stream, such as one paused
  // mid-read, and reads what is left of a body something read part of and released.
  entry.drain()
  if (request.body && !request.body.locked) await consumeBody(request.body)
  const error = await entry.completion
  if (error !== undefined) throw error
}

async function consumeBody(body: ReadableStream<Uint8Array>): Promise<void> {
  const reader = body.getReader()
  try {
    while (!(await reader.read()).done) {}
  } finally {
    reader.releaseLock()
  }
}

function createBodyStream(
  req: IncomingMessage,
  maxBodySize: number,
): { body: ReadableStream<Uint8Array>; completion: Promise<unknown>; drain: () => void } {
  let received = 0
  let closed = false
  // Once draining, the request is no longer paused for backpressure. The stream still queues
  // every chunk for its readers, up to maxBodySize.
  let draining = false
  let cleanup = () => {}
  let resolveCompletion!: (error?: unknown) => void
  const completion = new Promise<unknown>((resolve) => {
    resolveCompletion = resolve
  })

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const finish = (action: () => void, error?: unknown) => {
        if (closed) return
        closed = true
        cleanup()
        action()
        resolveCompletion(error)
      }
      const onData = (value: Buffer | string) => {
        const chunk = typeof value === 'string' ? Buffer.from(value) : value
        received += chunk.byteLength
        if (received > maxBodySize) {
          const error = new RequestBodyTooLargeError(`Request body exceeds ${maxBodySize} bytes`)
          finish(() => controller.error(error), error)
          req.resume()
          return
        }
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength))
        if (!draining && (controller.desiredSize ?? 0) <= 0) req.pause()
      }
      const onEnd = () => finish(() => controller.close())
      const onError = (error: Error) => finish(() => controller.error(error), error)
      const onAborted = () => {
        const error = new Error('request aborted')
        finish(() => controller.error(error), error)
      }
      cleanup = () => {
        req.removeListener('data', onData)
        req.removeListener('end', onEnd)
        req.removeListener('error', onError)
        req.removeListener('aborted', onAborted)
      }
      req.pause()
      req.on('data', onData)
      req.once('end', onEnd)
      req.once('error', onError)
      req.once('aborted', onAborted)
    },
    pull() {
      if (!closed) req.resume()
    },
    cancel(reason) {
      if (closed) return
      closed = true
      cleanup()
      req.destroy(reason instanceof Error ? reason : undefined)
      resolveCompletion(reason)
    },
  })
  const drain = () => {
    if (closed) return
    draining = true
    req.resume()
  }
  return { body, completion, drain }
}

function validateBodySize(req: IncomingMessage, maxBodySize: number): void {
  if (!Number.isSafeInteger(maxBodySize) || maxBodySize < 0)
    throw new TypeError('maxBodySize must be a non-negative safe integer')

  const contentLength = Number(req.headers['content-length'])
  if (Number.isFinite(contentLength) && contentLength > maxBodySize) {
    req.resume()
    throw new RequestBodyTooLargeError(`Request body exceeds ${maxBodySize} bytes`)
  }
}

function hasBody(headers: Headers): boolean {
  const contentLength = headers.get('content-length')
  return (contentLength !== null && contentLength !== '0') || headers.has('transfer-encoding')
}

/**
 * Builds the request `URL` from a request target and a trusted origin.
 *
 * Only the parsed `pathname`/`search` are copied onto the trusted origin, so
 * the target's authority can never override the host (protocol-relative,
 * `///`, backslash, absolute-form, or embedded-authority targets). Components
 * are copied onto a `URL` object rather than concatenated and re-parsed, since
 * a normalized path can itself begin with `//` and be read as an authority.
 */
function createRequestUrl(target: string | undefined, origin: string): URL {
  const url = new URL(origin)
  if (!target) return url

  let parsed: URL
  try {
    parsed = new URL(target, 'http://mppx.invalid')
  } catch {
    throw new TypeError('Invalid request target')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    throw new TypeError('Unsupported request target protocol')

  url.pathname = parsed.pathname
  url.search = parsed.search
  url.hash = ''
  return url
}

function createHeaders(req: IncomingMessage): Headers {
  const headers = new Headers()
  const raw = req.rawHeaders
  for (let i = 0; i < raw.length; i += 2) {
    if (raw[i]!.startsWith(':')) continue
    headers.append(raw[i]!, raw[i + 1]!)
  }
  return headers
}
