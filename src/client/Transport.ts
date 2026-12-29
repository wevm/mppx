import * as Challenge from '../Challenge.js'
import * as Credential from '../Credential.js'
import * as Mcp from '../Mcp.js'
import { mcp as mcpProtocol, paymentRequiredData } from './internal/protocols/Mcp.js'
import { mpp as mppProtocol } from './internal/protocols/Mpp.js'
import type { Protocol } from './internal/protocols/Protocol.js'
import {
  paymentRequiredStatus,
  sharedCredentialHeaders,
  withoutHeaders,
} from './internal/protocols/Shared.js'

export type { Protocol } from './internal/protocols/Protocol.js'

/**
 * Client-side transport adapter.
 *
 * Abstracts how challenges are received and credentials are sent
 * across different transport protocols (HTTP, MCP, etc.).
 */
export type Transport<in out request = unknown, in out response = unknown> = {
  /** Transport name for identification. */
  name: string
  /**
   * Checks if a response indicates payment is required. May inspect the request (to gate
   * body reads) and be async (to read a response body).
   */
  isPaymentRequired: (response: response, request?: request) => boolean | Promise<boolean>
  /** Extracts all challenges from a payment-required response. */
  getChallenges: (
    response: response,
    request?: request,
  ) => Challenge.Challenge[] | Promise<Challenge.Challenge[]>
  /** Attaches a credential to a request. */
  setCredential: (
    request: request,
    credential: string,
    options?: setCredential.Options | undefined,
  ) => request
  /**
   * Request headers that carry a credential in a protocol this transport speaks, beyond the
   * Payment credential. A request already carrying one counts as a paid attempt.
   */
  credentialHeaders?: readonly string[] | undefined
  /**
   * Reads a receipt in a protocol this transport speaks, beyond the MPP `Payment-Receipt`, from a
   * paid response; `undefined` when it carries none.
   */
  readReceipt?: Protocol['readReceipt']
}
export type AnyTransport = Transport<any, any>

export declare namespace setCredential {
  type Options = {
    /** Challenge selected for credential creation. */
    challenge?: Challenge.Challenge | undefined
  }
}

/** Extracts the response type from a transport. */
export type ResponseOf<transport extends Transport> =
  transport extends Transport<any, infer response> ? response : never

/** Extracts the request type from a transport. */
export type RequestOf<transport extends Transport> =
  transport extends Transport<infer request, any> ? request : never

/**
 * Creates a custom client-side transport.
 *
 * @example
 * ```ts
 * import { Transport } from 'mppx/client'
 *
 * const custom = Transport.from({
 *   name: 'custom',
 *   isPaymentRequired(response) { ... },
 *   getChallenges(response) { ... },
 *   setCredential(request, credential) { ... },
 * })
 * ```
 */
export function from<request, response>(
  transport: Transport<request, response>,
): Transport<request, response> {
  return transport
}

/**
 * HTTP transport that composes payment protocols while keeping `fetch` as the single boundary.
 *
 * It speaks MPP and MCP. Pass `protocols` to add others, such as x402 from `mppx/x402`.
 *
 * @example
 * ```ts
 * import { Mppx, Transport } from 'mppx/client'
 * import { x402 } from 'mppx/x402'
 *
 * const mppx = Mppx.create({
 *   methods: [...],
 *   transport: Transport.http({ protocols: [x402.protocol()] }),
 * })
 * ```
 */
export function http(options: http.Options = {}): Transport<RequestInit, Response> {
  const protocols: readonly Protocol[] = [
    mppProtocol(),
    ...(options.protocols ?? []),
    mcpProtocol(),
  ]
  // Authorization and Payment-Authorization are never purged whole: a credential writer drops only
  // their Payment members, so an application's own credential in them survives an MPP retry.
  const staleHeaders = protocols
    .flatMap((protocol) => protocol.staleHeaders ?? [])
    .filter((name) => !sharedCredentialHeaders.has(name.toLowerCase()))
  const credentialHeaders = protocols.flatMap((protocol) => protocol.credentialHeaders ?? [])
  const protocolForChallenge = new WeakMap<Challenge.Challenge, Protocol>()

  // A response body can be read once, so each response is probed once, however many times the
  // transport is asked about it.
  const collected = new WeakMap<Response, Challenge.Challenge[] | Promise<Challenge.Challenge[]>>()

  const remember = (protocol: Protocol, challenges: Challenge.Challenge[]) => {
    for (const challenge of challenges) protocolForChallenge.set(challenge, protocol)
    return challenges
  }

  // Collect every protocol offer. Header-only 402 paths stay synchronous; MCP returns a promise
  // only when it has to inspect a JSON-RPC/SSE body.
  const collect = (
    response: Response,
    request?: RequestInit,
  ): Challenge.Challenge[] | Promise<Challenge.Challenge[]> => {
    const collectFrom = (
      index: number,
      collected: Challenge.Challenge[],
    ): Challenge.Challenge[] | Promise<Challenge.Challenge[]> => {
      for (let i = index; i < protocols.length; i++) {
        const protocol = protocols[i]!
        const challenges = protocol.getChallenges(response, request)
        // An application's protocol may return a promise from another realm, which
        // `instanceof Promise` misses.
        if (!Array.isArray(challenges))
          return Promise.resolve(challenges).then((list) =>
            collectFrom(i + 1, [...collected, ...remember(protocol, list)]),
          )
        collected.push(...remember(protocol, challenges))
      }
      return collected
    }
    const known = collected.get(response)
    if (known) return known instanceof Promise ? known.then((list) => [...list]) : [...known]
    const result = collectFrom(0, [])
    collected.set(response, result)
    return result
  }

  return from<RequestInit, Response>({
    name: 'http',

    credentialHeaders,

    readReceipt(response) {
      for (const protocol of protocols) {
        const receipt = protocol.readReceipt?.(response)
        if (receipt) return receipt
      }
      return undefined
    },

    isPaymentRequired(response, request) {
      if (response.status === paymentRequiredStatus) return true // HTTP 402 — sync fast path
      const challenges = collect(response, request)
      return challenges instanceof Promise
        ? challenges.then((list) => list.length > 0)
        : challenges.length > 0
    },

    getChallenges(response, request) {
      return collect(response, request)
    },

    setCredential(request, credential, options) {
      const protocol = options?.challenge ? protocolForChallenge.get(options.challenge) : undefined
      const fallback = protocols[0]
      if (!protocol && !fallback) throw new Error('No protocol to attach the credential.')
      // Another protocol's stale credential never rides along with this one.
      return (protocol ?? fallback)!.setCredential(
        withoutHeaders(request, staleHeaders),
        credential,
        options,
      )
    },
  })
}

export declare namespace http {
  type Options = {
    /** Payment protocols to speak beside MPP and MCP, such as `x402.protocol()` from `mppx/x402`. */
    protocols?: readonly Protocol[] | undefined
  }
}

function mcpPaymentRequiredChallenges(response: Mcp.Response) {
  const data = paymentRequiredData(response)
  if (!data) throw new Error('No challenge in response.')
  return data.challenges
}

/**
 * MCP protocol transport for direct JSON-RPC objects.
 *
 * Prefer {@link http} for MCP-over-HTTP fetches; this remains for callers that already operate on
 * parsed MCP request/response objects.
 */
export function mcp() {
  return from<Mcp.Request, Mcp.Response>({
    name: 'mcp',

    isPaymentRequired(response) {
      return !!paymentRequiredData(response)
    },

    getChallenges(response) {
      return mcpPaymentRequiredChallenges(response)
    },

    setCredential(request, credential) {
      const parsed = Credential.deserializeReceived(credential)
      return {
        ...request,
        params: {
          ...request.params,
          ['_meta']: {
            ...request.params?.['_meta'],
            [Mcp.credentialMetaKey]: parsed,
          },
        },
      }
    },
  })
}
