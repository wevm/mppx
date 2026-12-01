import { Base64, Hash, Hex, Json } from 'ox'

import type * as Credential from '../../Credential.js'
import * as Expiring from '../../internal/expiring.js'
import type * as Method from '../../Method.js'
import type * as Store from '../../Store.js'
import * as RequestBody from './requestBody.js'

/**
 * Options for a route that honors `Idempotency-Key` on paid requests.
 *
 * A paid request that carries an `Idempotency-Key` header claims the key before its payment
 * settles. A key belongs to the Credential that sent it, on the route's method and URL, and to the
 * identity proofs the route verified. A
 * duplicate (the same key, Credential and request) then gets the stored response instead of
 * settling again or running the route's handler, on the non-200 result branch (send
 * `result.challenge` as is). A duplicate that arrives while the first request is still running
 * gets `409`, and the same key and Credential with another request body gets `422`, as in the
 * [Idempotency-Key HTTP header draft](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/).
 *
 * On such a route, `withReceipt` of a response without a body returns a `Promise` that resolves
 * once its record is written, so await it.
 */
export type Options = {
  /**
   * Largest response body, in bytes, kept to answer duplicates. A larger response, or an
   * event stream, is delivered once and not stored, and duplicates get `409`. @default 1_048_576
   */
  maxBodySize?: number | undefined
  /**
   * Largest request body, in bytes, that a request with an `Idempotency-Key` may carry. Its body
   * is read to tell duplicates apart, and a larger one gets `413` before its payment is checked.
   * A route with `digest` reuses its body digest instead. @default 1_048_576
   */
  maxRequestBodySize?: number | undefined
  /**
   * Atomic store shared by every server instance that may receive a retry. Give it a `keyPrefix`
   * to keep servers apart.
   */
  store: Store.AtomicStore
  /**
   * How long a key is held, in milliseconds: from the paid request's start until its response is
   * recorded, then from that record. A request whose response is never recorded (its handler
   * threw, or its client stopped reading) holds the key for this long. Make it longer than the
   * longest paid request: one still running after it no longer holds its key. @default 900_000
   */
  ttl?: number | undefined
}

/** {@link Options} with defaults applied. */
export type Resolved = {
  maxBodySize: number
  maxRequestBodySize: number
  store: Store.AtomicStore
  ttl: number
}

/** A paid request's hold on its `Idempotency-Key`. */
export type Claim = Resolved & {
  /** Digest of the request the Credential pays for. */
  fingerprint: Hex.Hex
  /** Whether the request is a `HEAD`, whose response is stored without reading its body. */
  head: boolean
  /** Store key of the `Idempotency-Key`, scoped to the route, the Credential and its identity. */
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
const unseen = new WeakSet<object>()

/** Bodies {@link record} wrapped, with the body each passes through. */
const sources = new WeakMap<ReadableStream, ReadableStream>()

/** Marks `response` as one whose body is sent elsewhere, so {@link record} does not store it. */
export function headersOnly(response: Response): Response {
  unseen.add(response)
  return response
}

/** Whether `value` was marked with {@link headersOnly}. */
export function isHeadersOnly(value: unknown): boolean {
  return typeof value === 'object' && value !== null && unseen.has(value)
}

/** Applies defaults to `options` and checks them. */
export function resolve(options: Options): Resolved {
  const { maxBodySize = 1_048_576, maxRequestBodySize = 1_048_576, store, ttl = 900_000 } = options
  if (!store || typeof store.update !== 'function')
    throw new TypeError('idempotency.store must be an atomic store (with `update`).')
  if (!Number.isSafeInteger(ttl) || ttl <= 0)
    throw new RangeError('idempotency.ttl must be a positive integer number of milliseconds.')
  if (!Number.isSafeInteger(maxBodySize) || maxBodySize < 0)
    throw new RangeError('idempotency.maxBodySize must be a non-negative integer number of bytes.')
  if (!Number.isSafeInteger(maxRequestBodySize) || maxRequestBodySize < 0)
    throw new RangeError(
      'idempotency.maxRequestBodySize must be a non-negative integer number of bytes.',
    )
  return { maxBodySize, maxRequestBodySize, store, ttl }
}

/**
 * The claim a paid request makes on its `Idempotency-Key`, `undefined` when it carries none, or a
 * `413` response when its body is larger than `maxRequestBodySize`.
 *
 * The key is scoped to the route's method and URL and to the Credential, so one Credential's key
 * never answers or blocks another's. The fingerprint covers the request body.
 */
export async function from(
  options: Resolved,
  parameters: {
    /** The body digest the route's Challenge binds, when the route has `digest`. */
    bodyDigest: string | undefined
    capturedRequest: Method.CapturedRequest
    /**
     * Whether the transport built the Credential's Challenge for this request (x402), whose id
     * then changes on every retry.
     */
    challengeFromTransport: boolean
    credential: Credential.Credential
    /**
     * What the route's identity verifiers checked for this request (their proofs and verified
     * values), so a key never answers a request that proved another identity.
     */
    identity: unknown
    input: Request
  },
): Promise<Claim | Response | undefined> {
  const { bodyDigest, capturedRequest, challengeFromTransport, credential, identity, input } =
    parameters
  const value = input.headers.get(header)?.trim()
  if (!value) return undefined
  const body = bodyDigest ?? (await digestBody(input, options.maxRequestBodySize))
  if (body === null)
    return answer(
      problem(
        413,
        'Request too large',
        'The request body is too large for a request with an Idempotency-Key.',
      ),
    )
  const method = capturedRequest.method.toUpperCase()
  const url = capturedRequest.url.href
  const scope = Json.stringify([
    method,
    url,
    // An x402 Credential names no Challenge of its own, so its signed payload binds it.
    challengeFromTransport ? null : credential.challenge.id,
    credential.payload,
    credential.source ?? null,
    identity ?? null,
    value,
  ])
  return {
    ...options,
    fingerprint: Hash.sha256(Hex.fromString(Json.stringify([method, url, body ?? null]))),
    head: method === 'HEAD',
    key: keyPrefix + Hash.sha256(Hex.fromString(scope)).slice(2),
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
  const pending = { ...base(claim), status: 'pending' } satisfies Record
  const current = await claim.store.update(claim.key, (value) => {
    const current = live(value)
    if (current) return { op: 'noop', result: current }
    return { op: 'set', value: pending, result: undefined }
  })
  if (current) return respond(claim, current)
  // `update` sets no store expiry, so write the hold again with one: the store then reclaims a
  // hold whose response is never recorded. No other request can take the live hold meanwhile.
  await put(claim, pending)
  return undefined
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
 * response finds it on retry. A response without a body resolves once its record is written.
 * With `stored: false`, the response is recorded as delivered and its duplicates get `409`.
 */
export function record<response>(
  claim: Claim,
  response: response,
  options: { stored?: boolean | undefined } = {},
): response | Promise<response> {
  if (!(response instanceof Response) || claim.recorded) return response
  claim.recorded = true
  let kept =
    options.stored !== false &&
    !isHeadersOnly(response) &&
    !/^text\/event-stream/i.test(response.headers.get('content-type') ?? '')
  // A HEAD response's body is never sent, so it is stored without one and left as is.
  if (!response.body || claim.head)
    return write(claim, kept ? toRecord(claim, response, new Uint8Array()) : delivered(claim)).then(
      () => response,
    )
  const chunks: Uint8Array[] = []
  let size = 0
  let written = false
  const finish = async () => {
    if (written) return
    written = true
    await write(claim, kept ? toRecord(claim, response, concat(chunks, size)) : delivered(claim))
  }
  // A client that counts to Content-Length holds the whole body before the stream ends, so the
  // chunk that completes it is sent only once the record is written. Other chunks pass at once.
  const length = Number(response.headers.get('content-length') ?? Number.NaN)
  const declared = Number.isSafeInteger(length) && length > 0 ? length : undefined
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      async transform(chunk, controller) {
        if (kept) {
          size += chunk.byteLength
          if (size > claim.maxBodySize) {
            kept = false
            chunks.length = 0
          } else {
            // A copy, since the route's stream or the reader may reuse the chunk's buffer.
            chunks.push(chunk.slice())
          }
        } else size += chunk.byteLength
        if (declared !== undefined && size >= declared) await finish()
        controller.enqueue(chunk)
      },
      async flush() {
        await finish()
      },
    }),
  )
  sources.set(body, response.body)
  return new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  }) as response
}

/**
 * The body that `body` passes through unchanged when {@link record} wrapped it, else `body`, so an
 * adapter can tell it still carries the route's bytes and their trailers.
 */
export function sourceOf(body: ReadableStream | null): ReadableStream | null {
  return (body && sources.get(body)) ?? body
}

/**
 * Digest of `input`'s body, `undefined` when it has none, or `null` when it is larger than
 * `maxSize`. Reads a clone, at most `maxSize` bytes of it, so the body stays available to the
 * route.
 */
async function digestBody(input: Request, maxSize: number): Promise<Hex.Hex | null | undefined> {
  if (input.body === null) {
    // An adapter that did not receive the body cannot tell two requests' bodies apart.
    const reason = RequestBody.unavailable(input)
    if (reason)
      throw new TypeError(`A route with \`idempotency\` needs the request body. ${reason}`)
    return undefined
  }
  const length = Number(input.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(length) && length > maxSize) return null
  if (input.bodyUsed)
    throw new TypeError(
      'A route with `idempotency` needs a request body that has not been read: run it before anything that reads the body.',
    )
  const reader = input.clone().body!.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxSize) {
      // A clone's cancel settles only once the route cancels its own branch too, so it is not awaited.
      void reader.cancel().catch(() => {})
      return null
    }
    chunks.push(value)
  }
  return Hash.sha256(concat(chunks, size), { as: 'Hex' })
}

/** The record `value` holds, unless it is missing, of another shape or expired. */
function live(value: unknown): Record | undefined {
  const record = value as Partial<Record> | null
  if (record?.type !== 'mppx:idempotency' || typeof record.expires !== 'number') return undefined
  return record.expires > Date.now() ? (record as Record) : undefined
}

/** The response for a duplicate of the request `current` records. */
function respond(claim: Claim, current: Record): Response {
  return answer(respondTo(claim, current))
}

/** Responses that answer a request for its Idempotency-Key, so no other offer takes it. */
const answers = new WeakSet<Response>()

function answer(response: Response): Response {
  answers.add(response)
  return response
}

/**
 * Whether `response` answers a request for its `Idempotency-Key`: a stored response, or a `409`,
 * `413` or `422`.
 */
export function isAnswer(response: unknown): boolean {
  return response instanceof Response && answers.has(response)
}

function respondTo(claim: Claim, current: Record): Response {
  if (current.fingerprint !== claim.fingerprint)
    return problem(
      422,
      'Idempotency-Key reused',
      'This Idempotency-Key was already used with another request.',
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
function problem(status: 409 | 413 | 422, title: string, detail: string): Response {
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
 * Writes `value` until its expiry, unless another request claimed the key after this request's
 * hold expired. The record keeps its own expiry, which every reader checks, and the store also
 * expires it, so it reclaims the key. A failed write leaves the key pending until it expires, so
 * duplicates get `409` rather than running again.
 */
async function write(claim: Claim, value: Record): Promise<void> {
  try {
    const owned = await claim.store.update(claim.key, (current) => {
      const record = live(current)
      if (record && record.owner !== claim.owner) return { op: 'noop', result: false }
      return { op: 'set', value, result: true }
    })
    // `update` sets no store expiry, so write the record again with one. It is live and this
    // request's, so no other request can take the key meanwhile.
    if (owned) await put(claim, value)
  } catch {}
}

/** Writes `value` with a store expiry at its own, so the store reclaims it. */
async function put(claim: Claim, value: Record): Promise<void> {
  const options: Expiring.OwnExpiryOptions = {
    [Expiring.ownExpiry]: true,
    ttlMs: Math.max(1, value.expires - Date.now()),
  }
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
