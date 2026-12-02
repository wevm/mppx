import { Base64, Bytes, Hash, Hex } from 'ox'

import * as Credential from '../../Credential.js'
import * as Store from '../../Store.js'

/** Request header that names a paid request a client may retry. */
export const header = 'Idempotency-Key'

/** Methods idempotency applies to. */
const methods = new Set(['DELETE', 'PATCH', 'POST', 'PUT'])

/** Longest `Idempotency-Key` value accepted, in characters. */
export const maxKeyLength = 255

/** Options for a route's `idempotency` option. */
export type Options = {
  /** Largest response body stored for replay, in bytes. A duplicate of a larger response gets `409`. @default 1048576 */
  maxBodyBytes?: number | undefined
  /** Store for the key records. Share an atomic store across instances. @default Store.memory() */
  store?: Store.AtomicStore | undefined
  /** How long a key's record lasts, in milliseconds. @default 900000 (15 minutes) */
  ttlMs?: number | undefined
}

/** Resolved idempotency configuration of a route. */
export type Config = {
  maxBodyBytes: number
  store: Store.AtomicStore
  ttlMs: number
}

type Entry = {
  expires: number
  fingerprint: string
  owner?: string | undefined
  response?: { body: string; headers: [string, string][]; status: number } | undefined
}

/** The parts of a route's result this module reads and wraps. */
type Result = { status: number; withReceipt?: ((response?: any) => any) | undefined }

/** Resolves a route's `idempotency` option, or returns `undefined` when it is off. */
export function resolve(option: boolean | Options | undefined): Config | undefined {
  if (!option) return undefined
  const {
    maxBodyBytes = 1024 * 1024,
    store = Store.memory(),
    ttlMs = 15 * 60 * 1000,
  } = option === true ? {} : option
  if (!(Number.isSafeInteger(maxBodyBytes) && maxBodyBytes >= 0))
    throw new TypeError('idempotency.maxBodyBytes must be a non-negative integer.')
  if (!(Number.isSafeInteger(ttlMs) && ttlMs > 0))
    throw new TypeError('idempotency.ttlMs must be a positive integer.')
  return { maxBodyBytes, store, ttlMs }
}

/**
 * Runs a paid POST, PUT, PATCH or DELETE request at most once per `Idempotency-Key` and route (method and path).
 *
 * The first request claims the key before payment. A duplicate with the same Credential and
 * request line gets the stored response; it gets `409` while the first is in progress or when
 * its response was not stored, and `422` when the key was used with another Credential or URL.
 * The claim is released when the first request ends without a paid result, so a retry can pay.
 * Requests without the header or without a Payment Credential run as usual.
 */
export async function run<result extends Result>(
  config: Config,
  input: Request,
  credentialHeader: string,
  fn: () => Promise<result>,
): Promise<result> {
  // Only non-idempotent methods: GET and HEAD retries are already safe.
  if (!methods.has(input.method)) return fn()
  const key = input.headers.get(header)
  const authorization = input.headers.get(credentialHeader)
  const payment = authorization === null ? null : Credential.extractPaymentScheme(authorization)
  if (key === null || payment === null) return fn()
  try {
    Credential.deserialize(payment)
  } catch {
    return fn()
  }
  if (key.length === 0 || key.length > maxKeyLength)
    return problem(400, `${header} must be 1 to ${maxKeyLength} characters.`) as never

  const { maxBodyBytes, store, ttlMs } = config
  const url = new URL(input.url)
  const id = `mppx:idempotency:${hash(`${input.method} ${url.pathname}\n${key}`)}`
  const fingerprint = hash(`${input.method} ${url.pathname}${url.search}\n${payment}`)
  const owner = crypto.randomUUID()

  const found = await store.update(id, (current) => {
    const entry = current as Entry | null
    if (entry && entry.expires > Date.now()) return { op: 'noop', result: entry }
    const value: Entry = { expires: Date.now() + ttlMs, fingerprint, owner }
    return { op: 'set', value, result: null }
  })
  // Written again with the backend's expiry, so a claim that is never completed is reclaimed.
  if (!found) await store.put(id, { expires: Date.now() + ttlMs, fingerprint, owner }, { ttlMs })
  if (found) {
    if (found.fingerprint !== fingerprint)
      return problem(422, `${header} was already used with a different request.`) as never
    if (!found.response)
      return problem(
        409,
        `A request with this ${header} is in progress or was not stored.`,
      ) as never
    const { body, headers, status } = found.response
    const response = new Response(Base64.toBytes(body) as Uint8Array<ArrayBuffer>, {
      headers,
      status,
    })
    return { challenge: response, status: 402 } as never
  }

  const release = () =>
    store.update(id, (current) => {
      const entry = current as Entry | null
      return entry?.owner === owner && !entry.response
        ? { op: 'delete', result: undefined }
        : { op: 'noop', result: undefined }
    })
  let result: result
  try {
    result = await fn()
  } catch (error) {
    await release()
    throw error
  }
  // Nothing was paid for, so a retry may use the key with a new Credential.
  if (result.status !== 200 || !result.withReceipt) {
    await release()
    return result
  }

  const save = (response: Response, body: Uint8Array) => {
    const value: Entry = {
      expires: Date.now() + ttlMs,
      fingerprint,
      response: {
        body: Base64.fromBytes(body),
        headers: [...response.headers],
        status: response.status,
      },
    }
    return store.put(id, value, { ttlMs })
  }
  const record = (response: unknown) => {
    // Bodiless and streamed responses are not stored: the key stays claimed until it expires, so
    // a duplicate gets `409` instead of running again.
    if (
      !(response instanceof Response) ||
      !response.body ||
      response.headers.get('Content-Type')?.includes('text/event-stream')
    )
      return response
    const reader = response.body.getReader()
    let chunks: Uint8Array[] | undefined = []
    let size = 0
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const { done, value } = await reader.read()
        if (done) {
          // Stored before the body ends, so a client that read all of it finds the record.
          if (chunks) await save(response, Bytes.concat(...chunks)).catch(() => {})
          controller.close()
          return
        }
        size += value.byteLength
        if (size > maxBodyBytes) chunks = undefined
        // Copied: a producer may reuse the buffer it enqueued.
        chunks?.push(value.slice())
        controller.enqueue(value)
      },
      cancel(reason) {
        return reader.cancel(reason)
      },
    })
    return new Response(body, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    })
  }
  const { withReceipt } = result
  return {
    ...result,
    withReceipt(response?: unknown) {
      const wrapped = withReceipt(response)
      return wrapped instanceof Promise ? wrapped.then(record) : record(wrapped)
    },
  }
}

function hash(value: string): string {
  return Hash.sha256(Hex.fromString(value))
}

function problem(status: 400 | 409 | 422, detail: string) {
  const title = { 400: 'Bad Request', 409: 'Conflict', 422: 'Unprocessable Content' }[status]
  const response = new Response(JSON.stringify({ detail, status, title }), {
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'application/problem+json' },
    status,
  })
  return { challenge: response, status: 402 }
}
