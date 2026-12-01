import * as Challenge from '../Challenge.js'
import * as Constants from '../Constants.js'
import * as Credential from '../Credential.js'
import * as Errors from '../Errors.js'
import * as Html from '../internal/html/config.js'
import { serviceWorker } from '../internal/html/serviceWorker.gen.js'
import * as McpCredential from '../internal/McpCredential.js'
import type { Distribute, MaybePromise, UnionToIntersection } from '../internal/types.js'
import * as core_Mcp from '../Mcp.js'
import type * as Method from '../Method.js'
import * as Receipt from '../Receipt.js'

export { type McpSdk, mcpSdk } from './internal/mcpSdk.js'

/**
 * Server-side transport adapter.
 *
 * Abstracts how challenges are issued and credentials are received
 * across different transport protocols (HTTP, MCP, etc.).
 */
export type Transport<
  in out input = unknown,
  in out challengeOutput = unknown,
  in receiptResponse = challengeOutput,
  out receiptOutput = receiptResponse,
> = {
  /** Transport name for identification. */
  name: string
  /** Whether receipt wrapping accepts route-produced async iterables. */
  supportsStreamingReceipts?: boolean | undefined
  /** HTTP header names from which this transport can read credentials. */
  credentialHeaders?: readonly string[] | undefined
  /** Captures the transport request into an immutable verification snapshot. */
  captureRequest?: ((input: input) => MaybePromise<Method.CapturedRequest>) | undefined
  /**
   * Rebinds a transport-native credential to the route challenge after request
   * normalization. Transports with non-Payment-auth wire formats can parse their
   * payload early, then attach the canonical mppx challenge here.
   */
  bindCredential?:
    | ((options: {
        challenge: Challenge.Challenge
        credential: Credential.Credential
        input: input
      }) => MaybePromise<Credential.Credential>)
    | undefined
  /**
   * Extracts credential from the transport input.
   * Returns `null` if no credential was provided, or throws if malformed.
   */
  getCredential: (input: input) => Credential.Credential | null
  /** Returns whether a transport-native credential targets a configured request. */
  matchCredential?:
    | ((options: { input: input; request: Record<string, unknown> }) => MaybePromise<boolean>)
    | undefined
  /** Creates a transport response for a payment challenge. */
  respondChallenge: (options: {
    challenge: Challenge.Challenge
    error?: Errors.PaymentError | undefined
    html?: Html.Options | undefined
    input: input
  }) => challengeOutput | Promise<challengeOutput>
  /** Attaches a receipt to a successful response. */
  respondReceipt: (options: {
    challengeId: string
    credential: Credential.Credential
    envelope?: Method.VerifiedChallengeEnvelope | undefined
    input: input
    receipt: Receipt.Receipt
    response: receiptResponse
  }) => receiptOutput
}
export type AnyTransport = Transport<any, any, any, any>

export type Http = Transport<Request, Response>

export type Mcp = Transport<core_Mcp.JsonRpcRequest, core_Mcp.Response>

/**
 * SSE receipt wrapping is asynchronous so accounting completes before even a
 * bodyless response can be returned to the application.
 */
export type Sse<stream = any> = Transport<
  Request,
  Response,
  Response | AsyncIterable<string> | ((stream: stream) => AsyncIterable<string>),
  Promise<Response>
>

/** Extracts the input type from a transport. */
export type InputOf<transport extends AnyTransport = AnyTransport> =
  transport extends Transport<infer input, any, any> ? input : never

/** Extracts the challenge output type from a transport. */
export type ChallengeOutputOf<transport extends AnyTransport = AnyTransport> =
  transport extends Transport<any, infer challengeOutput, any> ? challengeOutput : never

/** Extracts the receipt output type from a transport. */
export type ReceiptResponseOf<transport extends AnyTransport = AnyTransport> =
  transport extends Transport<any, any, infer response, any> ? response : never

/** Extracts the resolved receipt type (return type of respondReceipt). */
export type ReceiptOutputOf<transport extends AnyTransport = AnyTransport> =
  transport extends Transport<any, any, any, infer output> ? output : never

/**
 * The `withReceipt` overload set for a given transport.
 *
 * Produces one overload per union member of `ReceiptOutputOf<transport>`,
 * so TypeScript can contextually type generator function parameters.
 */
export type WithReceipt<transport extends AnyTransport = Http> = WithReceiptOverloads<transport>

/**
 * Creates a custom server-side transport.
 *
 * @example
 * ```ts
 * import { Transport } from 'mppx/server'
 *
 * const custom = Transport.from({
 *   name: 'custom',
 *   captureRequest(input) { ... },
 *   getCredential(input) { ... },
 *   respondChallenge({ challenge, input }) { ... },
 *   respondReceipt({ receipt, response, challengeId, credential, envelope, input }) { ... },
 * })
 * ```
 */
export function from<
  input = unknown,
  challengeOutput = unknown,
  receiptOutput = challengeOutput,
  receiptResolved = receiptOutput,
>(
  transport: Transport<input, challengeOutput, receiptOutput, receiptResolved>,
): Transport<input, challengeOutput, receiptOutput, receiptResolved> {
  return transport
}

/**
 * HTTP transport for server-side payment handling.
 *
 * - Reads credentials from the configured payment credential header
 * - Issues challenges via `WWW-Authenticate` header with 402 status, with `Retry-After` when the
 *   error sets `retryAfter`
 * - Attaches receipts via `Payment-Receipt` header
 */
export function http(options: http.Options = {}): Http {
  const credentialHeader = options.requiresAuth
    ? Constants.Headers.paymentAuthorization
    : Constants.Headers.authorization
  return from<Request, Response>({
    name: 'http',
    credentialHeaders: [credentialHeader],

    captureRequest(request) {
      return {
        hasBody: request.body !== null,
        headers: new Headers(request.headers),
        method: request.method,
        url: safeUrl(request.url),
      }
    },

    getCredential(request) {
      // A Payment credential in a field the Challenge didn't select is ignored, but more than
      // one Payment credential across both fields is a bad request.
      // Oversized fields are rejected (selected) or ignored (unselected) before any parsing.
      const header = request.headers.get(credentialHeader)
      if (header && header.length > maxCredentialHeaderLength)
        throw new Credential.InvalidCredentialEncodingError()
      if (paymentCredentialCount(request.headers) > 1) throw new Errors.MultipleCredentialsError()
      if (!header) return null
      const payment = Credential.extractPaymentScheme(header)
      if (!payment) return null
      return Credential.deserialize(payment)
    },

    async respondChallenge(options) {
      const { challenge, error, input } = options

      // A 403 means the payment was valid but cannot pay for this request.
      // Omit the challenge so clients do not pay again. A request with more than
      // one Payment credential gets 400 and no challenge too.
      if (error?.status === 403 || error instanceof Errors.MultipleCredentialsError)
        return new Response(JSON.stringify(error.toProblemDetails()), {
          status: error.status,
          headers: {
            'Cache-Control': 'no-store',
            'Content-Type': 'application/problem+json',
          },
        })

      if (options.html && new URL(input.url).searchParams.has(Html.params.serviceWorker))
        return new Response(serviceWorker, {
          status: 200,
          headers: {
            'Content-Type': 'application/javascript',
            'Cache-Control': 'no-store',
          },
        })

      const headers: Record<string, string> = {
        [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge),
        'Cache-Control': 'no-store',
      }
      // Tells the client when it may retry a temporary failure (core spec, Retry Behavior).
      if (error?.retryAfter !== undefined) headers['Retry-After'] = String(error.retryAfter)

      const body = await (async () => {
        if (options.html && input.headers.get('Accept')?.includes('text/html')) {
          headers['Content-Type'] = 'text/html; charset=utf-8'

          const { theme, text } = Html.resolveOptions(options.html)
          const amount = await options.html.formatAmount(challenge.request)

          const dataMap = {
            [challenge.id]: {
              label: challenge.method,
              rootId: Html.ids.root,
              formattedAmount: amount,
              config: options.html.config,
              challenge,
              text,
              theme,
            },
          } satisfies Record<string, Html.Data>

          return Html.render({
            entries: [{ challenge, content: await Html.resolveContent(options.html.content) }],
            dataMap,
            formattedAmount: amount,
            text,
            theme,
          })
        }
        if (error) {
          headers['Content-Type'] = 'application/problem+json'
          return JSON.stringify(error.toProblemDetails(challenge.id))
        }
        return null
      })()

      return new Response(body, { status: error?.status ?? 402, headers })
    },

    respondReceipt({ receipt, response }) {
      const headers = new Headers(response.headers)
      headers.set('Cache-Control', withPrivateCacheControl(headers.get('Cache-Control')))
      headers.set(Constants.Headers.paymentReceipt, Receipt.serialize(receipt))
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      })
    },
  })
}

export declare namespace http {
  type Options = {
    /** Uses `Payment-Authorization` for Payment credentials so `Authorization` remains available for application authentication. */
    requiresAuth?: boolean | undefined
  }
}

/** Longest credential field value accepted (65536 octets); longer ones are malformed credentials. */
const maxCredentialHeaderLength = 64 * 1024

/**
 * @internal Counts the Payment credentials across `Authorization` and `Payment-Authorization`,
 * as {@link http} does before it reads one. Fields over 64 KiB count as none.
 */
export function paymentCredentialCount(headers: Headers): number {
  return [Constants.Headers.authorization, Constants.Headers.paymentAuthorization]
    .map((name) => headers.get(name))
    .reduce(
      (total, value) =>
        total +
        (value && value.length <= maxCredentialHeaderLength ? countPaymentCredentials(value) : 0),
      0,
    )
}

/**
 * Counts the Payment credentials (`Payment <token>`) in a comma-joined credential field value.
 * Commas inside quoted strings (another scheme's auth-params) don't separate credentials.
 */
function countPaymentCredentials(value: string): number {
  let count = 0
  let start = 0
  let quoted = false
  for (let i = 0; i <= value.length; i++) {
    const char = value[i]
    if (quoted) {
      if (char === '\\') i++
      else if (char === '"') quoted = false
      continue
    }
    if (char === '"') quoted = true
    else if (char === ',' || i === value.length) {
      if (/^\s*Payment\s+\S/i.test(value.slice(start, i))) count++
      start = i + 1
    }
  }
  return count
}

function withPrivateCacheControl(value: string | null): string {
  if (!value) return 'private'
  const directives = value.split(',').map((directive) => directive.trim().toLowerCase())
  if (directives.includes('private')) return value
  return `${value}, private`
}

/**
 * MCP transport for server-side payment handling with raw JSON-RPC.
 *
 * - Reads credentials from `_meta["org.paymentauth/credential"]`
 * - Issues challenges via JSON-RPC error with code -32042/-32043
 * - Attaches receipts via `_meta["org.paymentauth/receipt"]`
 *
 * Use this transport when handling raw JSON-RPC messages directly.
 * For use with `@modelcontextprotocol/sdk`, use `mcpSdk()` instead.
 */
export function mcp() {
  return from<core_Mcp.JsonRpcRequest, core_Mcp.Response>({
    name: 'mcp',

    captureRequest(request) {
      return {
        // MCP tool invocations are application content requests even though
        // they do not carry HTTP body headers on the transport boundary.
        hasBody: true,
        headers: new Headers(),
        method: 'POST',
        url: new URL(`mcp://request/${encodeURIComponent(request.method ?? 'unknown')}`),
      }
    },

    getCredential(request) {
      const meta = request.params?._meta
      const value = meta?.[core_Mcp.credentialMetaKey]
      if (value === undefined) return null
      const parsed = McpCredential.parse(value)
      if (!parsed) throw new Credential.InvalidCredentialEncodingError()
      return parsed.value
    },

    respondChallenge({ challenge, input, error }) {
      return {
        jsonrpc: '2.0',
        id: input.id,
        error: {
          code: core_Mcp.errorCode(error),
          message: error?.message ?? 'Payment Required',
          data: {
            httpStatus: error?.status ?? 402,
            challenges: [challenge],
            ...(error && { problem: error.toProblemDetails(challenge.id) }),
          },
        },
      }
    },

    respondReceipt({ receipt, response, challengeId }) {
      if ('error' in response) return response

      const mcpReceipt: core_Mcp.Receipt = {
        ...receipt,
        challengeId,
      }

      return {
        ...response,
        result: {
          ...response.result,
          _meta: {
            ...response.result._meta,
            [core_Mcp.receiptMetaKey]: mcpReceipt,
          },
        },
      }
    },
  })
}

export function safeUrl(url: string | URL | undefined): URL {
  try {
    if (url instanceof URL) return new URL(url.toString())
    if (url) return new URL(url)
  } catch {}
  return new URL('about:blank')
}

/** @internal Distributes over the receipt response union to create overloads. */
type WithReceiptOverloads<transport extends AnyTransport = Http> = {
  // biome-ignore lint/style/useShorthandFunctionType: _
  (): ReceiptOutputOf<transport>
} & UnionToIntersection<Distribute<ReceiptResponseOf<transport>, ReceiptOutputOf<transport>>>
