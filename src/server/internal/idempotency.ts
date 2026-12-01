import { Base64, Hash, Hex, Json } from 'ox'

import type * as Credential from '../../Credential.js'
import * as Expiring from '../../internal/expiring.js'
import type * as Method from '../../Method.js'
import type * as Store from '../../Store.js'

/**
 * Options for a route that honors `Idempotency-Key` on paid requests.
 *
 * A paid request that carries an `Idempotency-Key` header claims the key before its payment
 * settles. A duplicate (the same key, Credential and request) then gets the stored response instead
 * of settling again or running the route's handler, on the non-200 result branch (send
 * `result.challenge` as is). A duplicate that arrives while the first request is still running
 * gets `409`, and the same key with another Credential or request gets `422`, as in the
 * [Idempotency-Key HTTP header draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/).
 */
export type Options = {
  /**
   * Largest response body, in bytes, kept to answer duplicates. A larger response, or an
   * event stream, is delivered once and not stored, and duplicates get `409`. @default 1_048_576
   */
  maxBodySize?: number | undefined
  /**
   * Atomic store shared by every server instance that may receive a retry. Keys are global to the
   * store: give it a `keyPrefix` to keep servers apart.
   */
  store: Store.AtomicStore
  /**
   * How long a key is held, in milliseconds: from the paid request's start until its response is
   * recorded, then from that record. A request whose response is never recorded (its handler
   * threw, or its client stopped reading) holds the key for this long. @default 900_000
   */
  ttl?: number | undefined
}

/** {@link Options} with defaults applied. */
export type Resolved = {
  maxBodySize: number
  store: Store.AtomicStore
  ttl: number
}

/** A paid request's hold on its `Idempotency-Key`. */
export type Claim = Resolved & {
  /** Digest of the Credential and the request it pays for. */
  fingerprint: Hex.Hex
  /** Store key of the `Idempotency-Key`. */
  key: string
  /** Identifies this request's pending record, so it releases only its own. */
  owner: string
  /** Whether this request's response was already handed to {@link record}. */
  recorded: boolean
}

/** What a key's record says about the request that holds it. */
type Record =
  | (Base & { status: 'pending' })
  /** The response was delivered but not stored: too large, an event stream, or not seen. */
  | (Base & { status: 'delivered' })
  | (Base & {
      response: { body: string; headers: [string, string][]; status: number; statusText: string }
      status: 'complete'
    })

type Base = {
  expires: number
  fingerprint: Hex.Hex
  owner: string
  type: 'mppx:idempotency'
}

/** Request header that names a retried request's original (draft-ietf-httpapi-idempotency-key-header). */
export const header = 'Idempotency-Key'

const keyPrefix = 'mppx:idempotency:'

/** Responses whose body their caller sends itself, so they cannot be stored (`Mppx.toNodeListener`). */
const unseen = new WeakSet<Response>()

/** Marks `response` as one whose body is sent elsewhere, so {@link record} does not store it. */
export function headersOnly(response: Response): Response {
  unseen.add(response)
  return response
}

/** Applies defaults to `options` and checks them. */
export function resolve(options: Options): Resolved {
  const { maxBodySize = 1_048_576, store, ttl = 900_000 } = options
  if (!store || typeof store.update !== 'function')
    throw new TypeError('idempotency.store must be an atomic store (with `update`).')
  if (!Number.isSafeInteger(ttl) || ttl <= 0)
    throw new RangeError('idempotency.ttl must be a positive integer number of milliseconds.')
  if (!Number.isSafeInteger(maxBodySize) || maxBodySize < 0)
    throw new RangeError('idempotency.maxBodySize must be a non-negative integer number of bytes.')
  return { maxBodySize, store, ttl }
}

/**
 * The claim a paid request makes on its `Idempotency-Key`, or `undefined` when it carries none.
 * Its fingerprint covers the Credential and the request's method, URL and body digest.
 */
export function from(
  options: Resolved,
  parameters: {
    bodyDigest: string | undefined
    capturedRequest: Method.CapturedRequest
    credential: Credential.Credential
    input: Request
  },
): Claim | undefined {
  const { bodyDigest, capturedRequest, credential, input } = parameters
  const value = input.headers.get(header)?.trim()
  if (!value) return undefined
  const fingerprint = Hash.sha256(
    Hex.fromString(
      Json.stringify([
        capturedRequest.method.toUpperCase(),
        capturedRequest.url.href,
        bodyDigest ?? null,
        credential.challenge.id,
        credential.payload,
        credential.source ?? null,
      ]),
    ),
  )
  return {
    ...options,
    fingerprint,
    key: keyPrefix + Hash.sha256(Hex.fromString(value)).slice(2),
    owner: Hex.random(16),
    recorded: false,
  }
}

/** The response for a duplicate of a request that already holds the key, or `undefined`. */
export async function find(claim: Claim): Promise<Response | undefined> {
  const current = live(await claim.store.get(claim.key))
  return current ? respond(claim, current) : undefined
}

/**
 * Holds the key for this request before its payment settles. Returns `undefined` when it holds
 * the key, or the response for a duplicate when another request already holds it.
 */
export async function claim(claim: Claim): Promise<Response | undefined> {
  const current = await claim.store.update(claim.key, (value) => {
    const current = live(value)
    if (current) return { op: 'noop', result: current }
    return {
      op: 'set',
      value: {
        expires: Date.now() + claim.ttl,
        fingerprint: claim.fingerprint,
        owner: claim.owner,
        status: 'pending',
        type: 'mppx:idempotency',
      } satisfies Record,
      result: undefined,
    }
  })
  return current ? respond(claim, current) : undefined
}

/** Releases this request's pending hold after its payment failed, so the key can be used again. */
export async function release(claim: Claim): Promise<void> {
  await claim.store
    .update(claim.key, (value) => {
      const current = live(value)
      return {
        op: current?.status === 'pending' && current.owner === claim.owner ? 'delete' : 'noop',
        result: undefined,
      }
    })
    .catch(() => {})
}

/**
 * Stores the response delivered for this request, as it is read, to answer its duplicates. The
 * record is written before the returned response's body ends, so a client that read the whole
 * response finds it on retry.
 */
export function record<response>(claim: Claim, response: response): response {
  if (!(response instanceof Response) || claim.recorded) return response
  claim.recorded = true
  let kept =
    !unseen.has(response) &&
    !/^text\/event-stream/i.test(response.headers.get('content-type') ?? '')
  if (!response.body) {
    void save(claim, kept ? toRecord(claim, response, new Uint8Array()) : delivered(claim))
    return response
  }
  const chunks: Uint8Array[] = []
  let size = 0
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        controller.enqueue(chunk)
        if (!kept) return
        size += chunk.byteLength
        if (size > claim.maxBodySize) {
          kept = false
          chunks.length = 0
        } else chunks.push(chunk)
      },
      async flush() {
        await save(claim, kept ? toRecord(claim, response, concat(chunks, size)) : delivered(claim))
      },
    }),
  )
  return new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  }) as response
}

/** The record `value` holds, unless it is missing, of another shape or expired. */
function live(value: unknown): Record | undefined {
  const record = value as Partial<Record> | null
  if (record?.type !== 'mppx:idempotency' || typeof record.expires !== 'number') return undefined
  return record.expires > Date.now() ? (record as Record) : undefined
}

/** The response for a duplicate of the request `current` records. */
function respond(claim: Claim, current: Record): Response {
  if (current.fingerprint !== claim.fingerprint)
    return problem(
      422,
      'Idempotency-Key reused',
      'This Idempotency-Key was already used with another Credential or request.',
    )
  if (current.status === 'pending')
    return problem(
      409,
      'Request in progress',
      'A request with this Idempotency-Key is still being processed.',
    )
  if (current.status === 'delivered')
    return problem(
      409,
      'Response not stored',
      'The response to this Idempotency-Key was delivered and is not stored.',
    )
  const { body, headers, status, statusText } = current.response
  const nullBody = [101, 204, 205, 304].includes(status)
  return new Response(nullBody ? null : (Base64.toBytes(body) as BodyInit), {
    headers,
    status,
    statusText,
  })
}

/** A Problem Details (RFC 9457) response that names no Payment Challenge. */
function problem(status: 409 | 422, title: string, detail: string): Response {
  return new Response(Json.stringify({ detail, status, title }), {
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/problem+json' },
    status,
  })
}

function toRecord(claim: Claim, response: Response, body: Uint8Array): Record {
  return {
    ...base(claim),
    response: {
      body: Base64.fromBytes(body),
      headers: [...response.headers.entries()],
      status: response.status,
      statusText: response.statusText,
    },
    status: 'complete',
  }
}

function delivered(claim: Claim): Record {
  return { ...base(claim), status: 'delivered' }
}

function base(claim: Claim): Base {
  return {
    expires: Date.now() + claim.ttl,
    fingerprint: claim.fingerprint,
    owner: claim.owner,
    type: 'mppx:idempotency',
  }
}

/**
 * Writes the outcome. The record keeps its own expiry, which every reader checks, and the store
 * also expires it where it can. A failed write leaves the key pending until it expires, so
 * duplicates get `409` rather than running again.
 */
async function save(claim: Claim, value: Record): Promise<void> {
  const options: Expiring.OwnExpiryOptions = { [Expiring.ownExpiry]: true, ttlMs: claim.ttl }
  await claim.store.put(claim.key, value, options).catch(() => {})
}

function concat(chunks: readonly Uint8Array[], size: number): Uint8Array {
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}
