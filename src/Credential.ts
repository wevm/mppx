import { Base64 } from 'ox'

import * as Challenge from './Challenge.js'
import * as Constants from './Constants.js'
import { warnOnce } from './internal/warnOnce.js'
import * as PaymentRequest from './PaymentRequest.js'

// Allow the echoed challenge and payment payload to expand during JSON/base64 encoding.
const maxAuthorizationLength = 64 * 1024

/**
 * A payment credential containing the challenge and payment proof.
 */
export type Credential<
  payload = unknown,
  challenge extends Challenge.Challenge = Challenge.Challenge,
> = {
  /** The challenge from the 402 response. */
  challenge: challenge
  /** Method-specific payment proof. */
  payload: payload
  /** Optional payer identifier as a DID (e.g., "did:pkh:eip155:1:0x..."). */
  source?: string
}

export class MissingAuthorizationHeaderError extends Error {
  override readonly name = 'MissingAuthorizationHeaderError'

  constructor(header: string = Constants.Headers.authorization) {
    super(`Missing ${header} header.`)
  }
}

export class MissingPaymentSchemeError extends Error {
  override readonly name = 'MissingPaymentSchemeError'

  constructor() {
    super('Missing Payment scheme.')
  }
}

export class InvalidCredentialEncodingError extends Error {
  override readonly name = 'InvalidCredentialEncodingError'

  constructor() {
    super('Invalid base64url or JSON.')
  }
}

/**
 * Deserializes a Payment credential header value to a credential.
 * Requires spaces after the scheme, unpadded base64url and a lowercase ASCII method.
 * Use `fromRequest` to read requests from legacy clients.
 * Rejects values longer than 64 KiB before decoding.
 * Accepts the spec-compliant base64url `opaque` string shape and the legacy
 * object-shaped `opaque` form emitted by older mppx versions.
 *
 * @param value - The Authorization header value.
 * @returns The deserialized credential.
 *
 * @example
 * ```ts
 * import { Credential } from 'mppx'
 *
 * const credential = Credential.deserialize(header)
 * ```
 */
export function deserialize<payload = unknown>(value: string): Credential<payload> {
  return parse<payload>(value, false)
}

/** @internal Read legacy encodings without losing details of an already submitted payment. */
export function deserializeReceived<payload = unknown>(value: string): Credential<payload> {
  return parse<payload>(value, true)
}

function parse<payload>(value: string, allowLegacy: boolean): Credential<payload> {
  if (value.length > maxAuthorizationLength) throw new InvalidCredentialEncodingError()
  // The payload starts at a non-space character, so the separator matches in one way and a long
  // run of spaces cannot make the match take quadratic time.
  const prefixMatch = value.match(new RegExp(`^${Constants.Schemes.payment}\\s+(\\S.*)$`, 'i'))
  if (!prefixMatch?.[1]) throw new MissingPaymentSchemeError()
  try {
    const legacy = !/^Payment +[A-Za-z0-9_-]+$/i.test(value)
    if (legacy && !allowLegacy) throw new InvalidCredentialEncodingError()
    const json = Base64.toString(prefixMatch[1])
    const parsed = JSON.parse(json) as {
      challenge: Omit<Challenge.Challenge, 'meta' | 'opaque' | 'request'> & {
        meta?: unknown
        opaque?: unknown
        request: string
      }
      payload: payload
      source?: string
    }
    // The payload is a required JSON object and the source an optional string.
    if (!isObject(parsed.payload)) throw new Error('Invalid payload.')
    if (parsed.source !== undefined && typeof parsed.source !== 'string')
      throw new Error('Invalid source.')
    const { opaque: challengeOpaque, request, meta: _meta, ...challengeFields } = parsed.challenge
    const { meta, opaque } = normalizeCredentialOpaque(challengeOpaque)
    const challenge = Challenge.Schema.parse({
      ...challengeFields,
      ...(meta !== undefined && { meta }),
      ...(opaque !== undefined && { opaque }),
      request: PaymentRequest.deserialize(request),
    })
    if (!allowLegacy) Challenge.assertMethod(challenge.method)
    else if (legacy || !/^[a-z]+$/.test(challenge.method))
      warnOnce(
        'legacy-payment-credential',
        'Received a nonstandard Payment Credential. Use spaces, unpadded base64url and a lowercase method name.',
      )
    return {
      challenge,
      payload: parsed.payload,
      ...(parsed.source && { source: parsed.source }),
    } as Credential<payload>
  } catch {
    throw new InvalidCredentialEncodingError()
  }
}

function normalizeCredentialOpaque(value: unknown): {
  meta?: Record<string, string> | undefined
  opaque?: string | undefined
} {
  if (value === undefined) return {}
  if (typeof value === 'string') return { opaque: value }
  if (!isStringRecord(value)) throw new Error('Invalid opaque.')

  // Older mppx clients emitted credential challenge `opaque` as an expanded
  // object. Keep accepting that legacy shape, but normalize it back to the
  // spec-required base64url string.
  return {
    meta: value,
    opaque: PaymentRequest.serialize(value),
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isObject(value)) return false
  return Object.values(value).every((entry) => typeof entry === 'string')
}

/**
 * Creates a credential from the given parameters.
 *
 * @param parameters - Credential parameters with a Challenge object.
 * @returns A credential.
 *
 * @example
 * ```ts
 * import { Credential, Challenge } from 'mppx'
 *
 * const credential = Credential.from({
 *   challenge,
 *   payload: { signature: '0x...' },
 * })
 * ```
 */
export function from<const parameters extends from.Parameters>(
  parameters: parameters,
): Credential<parameters['payload'], parameters['challenge']> {
  const { challenge, payload, source } = parameters
  return {
    challenge,
    payload,
    ...(source && { source }),
  } as Credential<parameters['payload'], parameters['challenge']>
}

export declare namespace from {
  type Parameters = {
    /** The challenge from the 402 response. */
    challenge: Challenge.Challenge
    /** Method-specific payment proof. */
    payload: unknown
    /** Optional payer identifier as a DID (e.g., "did:pkh:eip155:1:0x..."). */
    source?: string
  }
}

/**
 * Extracts the credential from a Request's configured credential header.
 *
 * @param request - The HTTP request.
 * @returns The deserialized credential.
 *
 * @example
 * ```ts
 * import { Credential } from 'mppx'
 *
 * const credential = Credential.fromRequest(request)
 * ```
 */
export function fromRequest<payload = unknown>(
  request: Request,
  options: fromRequest.Options = {},
): Credential<payload> {
  const header = request.headers.get(options.header ?? Constants.Headers.authorization)
  if (!header) throw new MissingAuthorizationHeaderError(options.header)
  const payment = extractPaymentScheme(header)
  if (!payment) throw new MissingPaymentSchemeError()
  return deserializeReceived<payload>(payment)
}

export declare namespace fromRequest {
  type Options = {
    /** HTTP field containing the Payment credential. @default 'Authorization' */
    header?: string | undefined
  }
}

/**
 * Serializes a credential to the Payment credential header format.
 * When present, `challenge.opaque` is emitted unchanged as the base64url string
 * required by the Payment auth credential format.
 *
 * @param credential - The credential to serialize.
 * @returns A string suitable for the Authorization header value.
 *
 * @example
 * ```ts
 * import { Credential } from 'mppx'
 *
 * const header = Credential.serialize(credential)
 * // => 'Payment eyJjaGFsbGVuZ2UiOnsi...'
 * ```
 */
export function serialize(credential: Credential): string {
  const { meta, opaque, request, ...challenge } = credential.challenge
  const wireOpaque = opaque ?? (meta !== undefined ? PaymentRequest.serialize(meta) : undefined)
  const wire = {
    challenge: {
      ...challenge,
      ...(wireOpaque !== undefined && { opaque: wireOpaque }),
      request: PaymentRequest.serialize(request),
    },
    payload: credential.payload,
    ...(credential.source && { source: credential.source }),
  }
  const json = JSON.stringify(wire)
  const encoded = Base64.fromString(json, { pad: false, url: true })
  return `${Constants.Schemes.payment} ${encoded}`
}

/**
 * Extracts the `Payment` scheme from an Authorization header value
 * that may contain multiple schemes (comma-separated per RFC 9110).
 *
 * Values longer than 64 KiB are rejected before splitting.
 *
 * @param header - The raw Authorization header value.
 * @returns The `Payment ...` scheme string, or `null` if not found.
 */
export function extractPaymentScheme(header: string): string | null {
  if (header.length > maxAuthorizationLength) return null
  return paymentSchemes(header)[0] ?? null
}

/**
 * Returns the `Payment <token>` members of a comma-joined credential field value, trimmed.
 * Commas inside quoted strings (another scheme's auth-params) don't separate members, so the
 * server's credential count and the Credential it reads always agree. @internal
 */
export function paymentSchemes(value: string): string[] {
  const schemes: string[] = []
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
      const member = value.slice(start, i).trim()
      // `Payment = value` is another scheme's auth-param, not a Payment credential.
      if (/^Payment\s+[^\s=]/i.test(member)) schemes.push(member)
      start = i + 1
    }
  }
  return schemes
}
