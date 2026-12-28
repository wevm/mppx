import * as Challenge from '../../../Challenge.js'
import * as Credential from '../../../Credential.js'
import { createParser } from '../../../internal/sse.js'
import * as Mcp from '../../../Mcp.js'
import type { Protocol } from './Protocol.js'
import { paymentRequiredStatus } from './Shared.js'

/** Returns the JSON-RPC request id — only requests can receive a `-32042` response. */
function jsonRpcRequestId(body: unknown): number | string | undefined {
  if (typeof body !== 'string') return undefined
  try {
    const message = JSON.parse(body)
    const id = message?.id
    if (message?.jsonrpc !== '2.0' || typeof message?.method !== 'string') return undefined
    return typeof id === 'string' || typeof id === 'number' ? id : undefined
  } catch {
    return undefined
  }
}

/** Metadata that delegates all payment decisions to the MCP client adapter. */
export const adapterPaymentMetaKey = 'mppx/payment-client'

/** Whether the caller's MCP adapter owns approval and payment retry for this request. */
export function adapterOwnsPayment(request?: RequestInit): boolean {
  if (typeof request?.body !== 'string') return false
  try {
    const message = JSON.parse(request.body)
    return (
      message?.jsonrpc === '2.0' &&
      message?.method === 'tools/call' &&
      message.params?._meta?.[adapterPaymentMetaKey] === true
    )
  } catch {
    return false
  }
}

/** Whether an MCP request already carries a Payment credential in its `_meta`. */
export function hasCredential(request?: RequestInit): boolean {
  return getCredential(request) !== undefined
}

/** Returns the Payment credential in an MCP request's `params._meta` or root-level `_meta`, when present. */
export function getCredential(request?: RequestInit): unknown {
  if (typeof request?.body !== 'string') return undefined
  try {
    const message = JSON.parse(request.body)
    if (message?.jsonrpc !== '2.0') return undefined
    return (
      message.params?._meta?.[Mcp.credentialMetaKey] ??
      message._meta?.[Mcp.credentialMetaKey] ??
      undefined
    )
  } catch {
    return undefined
  }
}

// Bound automatic inspection; the caller retains the original response stream.
const maxInspectionBytes = 1024 * 1024

const responseCache = new WeakMap<Response, Promise<Mcp.Response | undefined>>()

type CorePaymentRequiredData = NonNullable<Mcp.ErrorObject['data']>

export type PaymentRequiredData = Pick<CorePaymentRequiredData, 'challenges'> &
  Partial<Pick<CorePaymentRequiredData, 'httpStatus' | 'problem'>>

function mcpHttpRequestId(request?: RequestInit): number | string | undefined {
  const id = jsonRpcRequestId(request?.body)
  if (id === undefined) return undefined
  const headers = new Headers(request?.headers)
  if (headers.has('mcp-method')) return id
  const accept = headers.get('accept')?.toLowerCase() ?? ''
  return accept.includes('application/json') && accept.includes('text/event-stream')
    ? id
    : undefined
}

function parseMessage(value: unknown): Mcp.Response | undefined {
  if (!value || typeof value !== 'object') return undefined
  const message = value as {
    error?: { code?: unknown; message?: unknown }
    id?: unknown
    jsonrpc?: unknown
    result?: unknown
  }
  const id = message.id
  if (message.jsonrpc !== '2.0') return undefined
  if (id !== undefined && typeof id !== 'string' && typeof id !== 'number') return undefined
  const hasError = 'error' in message
  const hasResult = 'result' in message
  if (hasError === hasResult) return undefined
  if (hasError)
    return Number.isInteger(message.error?.code) && typeof message.error?.message === 'string'
      ? (value as Mcp.Response)
      : undefined
  return id !== undefined && typeof message.result === 'object'
    ? (value as Mcp.Response)
    : undefined
}

function paymentRequiredDataFromValue(data: unknown): PaymentRequiredData | undefined {
  if (!data || typeof data !== 'object') return undefined
  const challenges = (data as { challenges?: unknown } | undefined)?.challenges
  if (!Array.isArray(challenges) || challenges.length === 0) return undefined
  const parsed: Challenge.Challenge[] = []
  for (const challenge of challenges) {
    if (!Challenge.LenientSchema.safeParse(challenge).success) return undefined
    // A well-formed challenge that selects an unsupported credential header gets no credential, but
    // must not stop the client from paying another challenge.
    if (Challenge.hasUnsupportedCredentialHeader(challenge)) continue
    const result = Challenge.Schema.safeParse(challenge)
    if (!result.success) return undefined
    parsed.push(result.data as Challenge.Challenge)
  }
  if (parsed.length === 0) return undefined
  const { httpStatus, problem } = data as {
    httpStatus?: unknown
    problem?: PaymentRequiredData['problem']
  }
  return {
    challenges: parsed,
    ...(typeof httpStatus === 'number' ? { httpStatus } : {}),
    ...(problem !== undefined ? { problem } : {}),
  }
}

/** Extracts validated payment-required data from MCP errors or tool result metadata. */
export function paymentRequiredData(
  message: Mcp.Response | undefined,
): PaymentRequiredData | undefined {
  if (!message) return undefined
  if ('error' in message) {
    if (
      message.error?.code !== Mcp.paymentRequiredCode &&
      message.error?.code !== Mcp.paymentVerificationFailedCode
    )
      return undefined
    return paymentRequiredDataFromValue(message.error.data)
  }
  return paymentRequiredDataFromValue(message.result?._meta?.[Mcp.paymentRequiredMetaKey])
}

function paymentRequiredChallenges(
  message: Mcp.Response | undefined,
  id: number | string,
): Challenge.Challenge[] {
  if (!message || message.id !== id) return []
  return paymentRequiredData(message)?.challenges ?? []
}

async function parseSseJsonRpcResponse(
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
  paidId?: string | number,
): Promise<Mcp.Response | undefined> {
  if (!reader) return undefined
  const decoder = new TextDecoder()
  let received = 0
  let dataEventSeen = false
  let message: Mcp.Response | undefined
  const parser = createParser((event) => {
    if (dataEventSeen || !event.data) return
    // Automatic authorization must stop at the first data event. Observers
    // of an already paid request can wait for its reply past server requests,
    // notifications and replies to other IDs.
    dataEventSeen = paidId === undefined
    if (event.event !== 'message') return
    try {
      const parsed = parseMessage(JSON.parse(event.data))
      if (paidId !== undefined && parsed?.id !== paidId) return
      message = parsed
      dataEventSeen = true
    } catch {}
  })

  try {
    for (;;) {
      if (dataEventSeen) return message
      const { done, value } = await reader.read()
      if (done) {
        parser.feed(decoder.decode())
        return message
      }
      const remaining = maxInspectionBytes - received
      if (value.byteLength > remaining) {
        // An entire paid reply may precede trailing bytes in the same chunk.
        // Never authorize a payment from a truncated discovery response.
        if (paidId === undefined) return undefined
        parser.feed(decoder.decode(value.subarray(0, remaining), { stream: true }))
        return message
      }
      received += value.byteLength
      parser.feed(decoder.decode(value, { stream: true }))
    }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

/** Reads only a bounded JSON response, leaving the caller's stream untouched. */
async function parseJsonResponse(
  reader: ReadableStreamDefaultReader<Uint8Array> | undefined,
  observePaid = false,
): Promise<Mcp.Response | undefined> {
  if (!reader) return undefined
  const decoder = new TextDecoder()
  let received = 0
  let text = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return parseMessage(JSON.parse(text + decoder.decode()))
      received += value.byteLength
      if (received > maxInspectionBytes) return undefined
      text += decoder.decode(value, { stream: true })
    }
  } catch (error) {
    if (observePaid && !(error instanceof SyntaxError)) throw error
    return undefined
  } finally {
    // A tee's cancellation can wait for the original stream; do not await it.
    void reader.cancel().catch(() => {})
  }
}

/** Reads a cloned HTTP body into the first JSON-RPC response message, if any. */
function parseJsonRpcResponse(response: Response): Promise<Mcp.Response | undefined> {
  const cached = responseCache.get(response)
  if (cached) return cached
  const promise = (async (): Promise<Mcp.Response | undefined> => {
    const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
    if (Number(response.headers.get('content-length')) > maxInspectionBytes) return undefined
    if (contentType.includes('application/json'))
      return parseJsonResponse(response.clone().body?.getReader())
    if (contentType.includes('text/event-stream'))
      return parseSseJsonRpcResponse(response.clone().body?.getReader())
    return undefined
  })()
  responseCache.set(response, promise)
  return promise
}

/**
 * MCP-over-HTTP — remote MCP rides Streamable HTTP, so its challenge is a JSON-RPC `-32042` error
 * in a normal 200 body (often `text/event-stream`), and the credential rides back in `_meta`.
 */
export function mcp(): Protocol {
  return {
    getChallenges(response, request) {
      // The 402 schemes own status 402; MCP challenges arrive in a normal 200 body.
      const id = mcpHttpRequestId(request)
      if (response.status === paymentRequiredStatus || id === undefined) return []
      return parseJsonRpcResponse(response).then((message) =>
        paymentRequiredChallenges(message, id),
      )
    },
    setCredential(request, credential) {
      const message = JSON.parse(request.body as string) as Mcp.Request
      const parsed = Credential.deserializeReceived(credential)
      return {
        ...request,
        body: JSON.stringify({
          ...message,
          params: {
            ...message.params,
            ['_meta']: { ...message.params?.['_meta'], [Mcp.credentialMetaKey]: parsed },
          },
        }),
      }
    },
  }
}

/**
 * Whether an MCP-over-HTTP response answers the request with a payment-required error whose
 * problem is `invalid-challenge` (a replayed or otherwise unusable Challenge).
 */
export async function isInvalidChallenge(
  response: Response,
  request?: RequestInit,
): Promise<boolean> {
  return (await problemType(response, request)) === invalidChallengeType
}

/**
 * The problem type of a payment-required error an MCP-over-HTTP response answers the request with,
 * if any.
 */
export async function problemType(
  response: Response,
  request?: RequestInit,
): Promise<string | undefined> {
  const id = mcpHttpRequestId(request)
  if (response.status === paymentRequiredStatus || id === undefined) return undefined
  const message = await parseJsonRpcResponse(response)
  if (!message || message.id !== id) return undefined
  return messageProblemType(message)
}

/** Follow a paid MCP reply until the matching result, byte limit or caller cancellation. */
export function observePrepared(
  response: Response,
  request: RequestInit,
  notify: (outcome: ReturnType<typeof preparedOutcome>, cause?: unknown) => Promise<void>,
): Response {
  const id = mcpHttpRequestId(request)
  if (id === undefined || !response.body) return response
  const type = response.headers.get('content-type')?.toLowerCase() ?? ''
  const sse = type.includes('text/event-stream')
  if (!sse && !type.includes('application/json')) return response

  // A slow tool can still report a payment error. Don't use a wall-clock
  // cutoff, and don't let the inspection branch keep a cancelled request alive.
  const observer = response.clone().body!.getReader()
  const caller = response.body.getReader()
  let cancelled = false
  const message = sse ? parseSseJsonRpcResponse(observer, id) : parseJsonResponse(observer, true)
  void message
    .then(
      (reply) => {
        if (!cancelled) return notify(preparedOutcome(reply, id))
      },
      (cause) => {
        if (!cancelled) return notify(undefined, cause)
      },
    )
    .catch(() => {})

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await caller.read()
      if (cancelled) return
      if (chunk.done) controller.close()
      else controller.enqueue(chunk.value)
    },
    cancel(reason) {
      cancelled = true
      void observer.cancel(reason).catch(() => {})
      return caller.cancel(reason)
    },
  })
  const result = new Response(body, response)
  for (const key of ['redirected', 'type', 'url'] as const)
    Object.defineProperty(result, key, { value: response[key] })
  return result
}

function preparedOutcome(message: Mcp.Response | undefined, id: string | number) {
  if (!message || message.id !== id) return undefined
  if ('result' in message && message.result?._meta?.[Mcp.receiptMetaKey]) return undefined
  // The server also uses standard JSON-RPC codes for internal payment errors
  // and invalid credentials. Require payment data, not just a tool error code.
  const error = message.error
  const data =
    error?.code === Mcp.internalErrorCode || error?.code === Mcp.invalidParamsCode
      ? paymentRequiredDataFromValue(error.data)
      : paymentRequiredData(message)
  // A payment server may fail without offering a usable retry challenge.
  const status = data?.httpStatus ?? paymentEnvelope(message)?.httpStatus
  return {
    problem: data?.problem?.type ?? messageProblemType(message),
    challenged: !!data,
    serverError: typeof status === 'number' && status >= 500,
  }
}

function paymentEnvelope(message: Mcp.Response) {
  // Read without requiring Challenges: payment-outcome-unknown answers a Credential with none.
  // A result with a Receipt settled the payment, so it answers with no problem.
  const data =
    'error' in message
      ? message.error?.code === Mcp.paymentRequiredCode ||
        message.error?.code === Mcp.paymentVerificationFailedCode
        ? message.error.data
        : undefined
      : message.result?._meta?.[Mcp.receiptMetaKey]
        ? undefined
        : message.result?._meta?.[Mcp.paymentRequiredMetaKey]
  return data as { httpStatus?: unknown; problem?: { type?: unknown } } | undefined
}

function messageProblemType(message: Mcp.Response): string | undefined {
  const type = paymentEnvelope(message)?.problem?.type
  return typeof type === 'string' ? type : undefined
}

/** Problem type of an unusable (replayed, expired or unknown) Challenge. */
export const invalidChallengeType = 'https://paymentauth.org/problems/invalid-challenge'
