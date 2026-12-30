/**
 * Async key-value store interface.
 *
 * Modeled after Cloudflare KV's API (`get`/`put`/`delete`).
 * Implementations handle serialization internally.
 *
 * ## Type architecture
 *
 * Uses a two-slot generic pattern inspired by Viem's `Client` type:
 *
 * - `itemMap` — constrains keys and their value types
 * - `extended` — accumulates additional capabilities (e.g., atomic `update`)
 *
 * `AtomicStore` is a type alias that fills the `extended` slot with
 * `AtomicActions`, just like Viem's `PublicClient = Client<..., PublicActions>`.
 */
import { Json } from 'ox'

import {
  escape,
  type Expiring,
  isExpiring,
  never,
  type OwnExpiryOptions,
  ownExpiry,
  unwrap,
} from './internal/expiring.js'
import type { MaybePromise } from './internal/types.js'

export type StoreItemMap = Record<string, unknown>

/**
 * Describes the outcome of an atomic {@link Update} callback.
 *
 * - `noop` — leave the stored value unchanged.
 * - `set`  — write `value` for the key.
 * - `delete` — remove the key.
 *
 * Every variant carries a `result` that is forwarded to the caller.
 */
export type Change<value, result> =
  | { op: 'noop'; result: result }
  | { op: 'set'; value: value; result: result }
  | { op: 'delete'; result: result }

/**
 * Atomic read-modify-write for a single key.
 *
 * `fn` receives the current value (or `null`) and returns a {@link Change}
 * describing the write to perform. Implementations may retry `fn`, so it
 * must be synchronous and free of side effects.
 */
export type Update<itemMap extends StoreItemMap = StoreItemMap> = <
  key extends keyof itemMap & string,
  result,
>(
  key: key,
  fn: (current: itemMap[key] | null) => Change<itemMap[key], result>,
) => Promise<result>

/** Attempts to atomically record first use of a replay key. Must reject expires <= Date.now() inside the atomic operation. */
export type TryClaim<itemMap extends StoreItemMap = StoreItemMap> = <
  key extends keyof itemMap & string,
>(
  key: key,
  expires: number,
  owner?: string,
) => MaybePromise<boolean>

/** Persisted marker used by the {@link tryClaim} fallback. */
export type ReplayMarker = {
  expires: number
  type: 'mppx:replay'
  /** Identifies the attempt permitted to release this claim. */
  owner?: string | undefined
}

/**
 * Options for {@link StoreActions.put}.
 *
 * With `ttlMs`, reads return `null` once the value expires, as for a missing key, and
 * {@link AtomicStore.update} and {@link tryClaim} see it as absent. A later `put` or `update`
 * of the key replaces the value and its expiry.
 *
 * - {@link memory} drops the value at its expiry.
 * - The other stores keep the value with its expiry, in an `mppx:expiring` record that older
 *   mppx versions read as is. {@link cloudflare} also sets KV's `expirationTtl` (whole seconds,
 *   at least 60), {@link upstash} passes `px` to `set`, and {@link redis} calls the client's
 *   `psetex` when it has one, so the backend reclaims the value. {@link sql} writes the
 *   expiry to its `expires` column, so you can sweep expired rows with
 *   `DELETE FROM mppx_store WHERE expires <= <now in ms>`. {@link durableObject} keeps an expired
 *   value until the key is written again. They store a value of that record's own shape
 *   inside a record that never expires, so it reads back as written.
 */
export type PutOptions = {
  /** Milliseconds until the value expires: a positive, finite number. Without it, the value never expires. */
  ttlMs?: number | undefined
}

/** Base key-value actions available on every {@link Store}. */
export type StoreActions<itemMap extends StoreItemMap = StoreItemMap> = {
  get: <key extends keyof itemMap & string>(key: key) => Promise<itemMap[key] | null>
  /** Writes `value` at `key`; with `options.ttlMs`, until it expires (see {@link PutOptions}). */
  put: <key extends keyof itemMap & string>(
    key: key,
    value: itemMap[key],
    options?: PutOptions | undefined,
  ) => Promise<void>
  delete: <key extends keyof itemMap & string>(key: key) => Promise<void>
}

/** Atomic actions that can be provided via the `extended` slot. */
export type AtomicActions<itemMap extends StoreItemMap = StoreItemMap> = {
  update: Update<itemMap>
  /** Optional single-operation fast path for recording expiring replay keys. */
  tryClaim?: TryClaim<itemMap> | undefined
  /** Atomically releases only a matching owner; providing this also opts tryClaim into ownership support. */
  releaseClaim?:
    | (<key extends keyof itemMap & string>(key: key, owner: string) => Promise<void>)
    | undefined
}

/**
 * Async key-value store.
 *
 * The second generic `extended` accumulates additional capabilities
 * (like {@link AtomicActions}) without structural patching.
 */
export type Store<
  itemMap extends StoreItemMap = StoreItemMap,
  extended extends Record<string, unknown> | undefined = undefined,
> = StoreActions<itemMap> & (extended extends Record<string, unknown> ? extended : unknown)

/**
 * A {@link Store} whose atomic {@link Update} method is guaranteed to exist.
 *
 * Use this when atomicity is required (e.g., replay protection, channel
 * deductions). Factory functions return `AtomicStore` when the backing
 * adapter provides an `update` implementation.
 *
 * Equivalent to `Store<itemMap, AtomicActions<itemMap>>`.
 */
export type AtomicStore<itemMap extends StoreItemMap = StoreItemMap> = Store<
  itemMap,
  AtomicActions<itemMap>
>

/**
 * Attempts to atomically record first use of a replay key through its expiry.
 *
 * Returns `true` when this call recorded the key and `false` when it was already
 * recorded and unexpired, or the proposed expiry has passed. `expires` is a Unix timestamp in milliseconds.
 * An optional owner permits conditional release through {@link releaseClaim}.
 * Custom optimized stores must implement owner-aware `tryClaim` and atomic `releaseClaim`
 * before using owned claims. Unsupported stores are rejected before recording a claim. Deploy upgraded Durable Object classes
 * before clients that use owned claims. Drain owner-unaware verifier workers before enabling
 * owned claims; do not run them against stores with live owned claims. Before upgrading replay
 * shards from an owner-only schema, quiesce traffic and drain all in-flight owned attempts.
 * Existing owned rows cannot be safely backfilled and remain consumed until expiry.
 * Uses the adapter's optimized primitive when available and otherwise falls
 * back to {@link AtomicStore.update}.
 */
export function tryClaim<itemMap extends StoreItemMap, key extends keyof itemMap & string>(
  store: AtomicStore<itemMap>,
  key: key,
  expires: number,
  owner?: string,
): MaybePromise<boolean> {
  if (owner !== undefined && store.tryClaim && !store.releaseClaim)
    throw new Error(
      'Owned replay claims require a custom store with atomic releaseClaim support. Migrate the store before use.',
    )
  if (!Number.isFinite(expires) || expires <= Date.now()) return false
  if (store.tryClaim) {
    const result = store.tryClaim(key, expires, owner)
    return typeof result === 'boolean'
      ? result && expires > Date.now()
      : result.then((claimed) => claimed && expires > Date.now())
  }
  return store
    .update(key, (current) => {
      if (!Number.isFinite(expires) || expires <= Date.now()) return { op: 'noop', result: false }
      if (current !== null && (!isReplayMarker(current) || current.expires > Date.now()))
        return { op: 'noop', result: false }
      return {
        op: 'set',
        value: {
          expires,
          ...(owner === undefined ? {} : { owner }),
          type: 'mppx:replay',
        } as itemMap[key],
        result: true,
      }
    })
    .then((claimed) => claimed && expires > Date.now())
}

/**
 * Releases a replay claim only while it belongs to `owner`.
 * Custom optimized stores without ownership support are rejected.
 */
export async function releaseClaim<
  itemMap extends StoreItemMap,
  key extends keyof itemMap & string,
>(store: AtomicStore<itemMap>, key: key, owner: string): Promise<void> {
  if (store.releaseClaim) return store.releaseClaim(key, owner)
  if (store.tryClaim)
    throw new Error(
      'Owned replay claims require a custom store with atomic releaseClaim support. Migrate the store before use.',
    )
  await store.update(key, (current) => ({
    op: isReplayMarker(current) && current.owner === owner ? 'delete' : 'noop',
    result: undefined,
  }))
}

function isReplayMarker(value: unknown): value is ReplayMarker {
  return (
    typeof value === 'object' &&
    value !== null &&
    'expires' in value &&
    typeof value.expires === 'number' &&
    'type' in value &&
    value.type === 'mppx:replay'
  )
}

/**
 * The value to store for a put with `options`, and when it expires (`undefined` for never): an
 * {@link Expiring} record around it when it expires, unless the writer keeps its own expiry (see
 * {@link ownExpiry}); otherwise the value, escaped when it has that record's shape.
 */
function toStored(
  value: unknown,
  options: PutOptions | undefined,
): { expires: number | undefined; stored: unknown } {
  const expires = expiresAt(options)
  if (expires === undefined || (options as Partial<OwnExpiryOptions>)[ownExpiry] === true)
    return { expires, stored: escape(value) }
  return { expires, stored: { expires, type: 'mppx:expiring', value } satisfies Expiring }
}

/** When a value put with `options` expires, in Unix milliseconds, or `undefined` for never. */
function expiresAt(options: PutOptions | undefined): number | undefined {
  const ttlMs = options?.ttlMs
  if (ttlMs === undefined) return undefined
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs) || ttlMs <= 0)
    throw new Error(`Store.put: \`ttlMs\` must be a positive finite number, got ${ttlMs}.`)
  return Date.now() + ttlMs
}

/**
 * Runs `fn` on the stored value and commits its change with `swap`, a
 * compare-and-swap. When another writer won, retries from the value `swap`
 * returned (or a fresh read) after a jittered backoff. Values cross `read` and
 * `swap` as JSON text unless `decode` and `encode` say otherwise.
 */
async function compareAndSwap<result, raw = string>(parameters: {
  decode?: ((raw: raw) => unknown) | undefined
  encode?: ((value: unknown) => raw) | undefined
  fn: (current: unknown | null) => Change<unknown, result>
  key: string
  label: string
  maxAttempts: number
  read: () => Promise<raw | null>
  swap: (
    expected: raw | null,
    value: raw | null,
  ) => Promise<{ applied: boolean; current?: raw | null | undefined }>
}): Promise<result> {
  const { fn, key, label, maxAttempts, read, swap } = parameters
  const decode = parameters.decode ?? ((raw: raw) => Json.parse(raw as string))
  const encode = parameters.encode ?? ((value: unknown) => Json.stringify(value) as raw)
  let raw: raw | null = await read()
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const change = fn(raw == null ? null : (decode(raw) as never))
    if (change.op === 'noop') return change.result
    const swapped = await swap(raw, change.op === 'set' ? encode(change.value) : null)
    if (swapped.applied) return change.result
    if (attempt + 1 === maxAttempts) break
    await new Promise((resolve) =>
      setTimeout(resolve, Math.random() * Math.min(2 ** (attempt + 1), 200)),
    )
    raw = swapped.current !== undefined ? swapped.current : await read()
  }
  throw new Error(`${label} update of "${key}" conflicted ${maxAttempts} times.`)
}

/** Object types native compare-and-swap compares by value, besides arrays, plain objects, maps, sets and typed arrays. */
const comparableTags = new Set([
  '[object ArrayBuffer]',
  '[object BigInt]',
  '[object Boolean]',
  '[object Date]',
  '[object Number]',
  '[object RegExp]',
  '[object String]',
])

/** The error for a value native compare-and-swap cannot compare, which would otherwise conflict until `maxAttempts`. */
function incomparable(what: string): Error {
  return new Error(`Store.durableObject: native encoding cannot compare ${what}.`)
}

/** Throws unless map keys and set members are primitives, compared like `Map#has` (SameValueZero). */
function assertPrimitiveKey(key: unknown, tag: string): void {
  if ((typeof key === 'object' && key !== null) || typeof key === 'function')
    throw incomparable(`a ${tag.slice(8, -1)} with object keys`)
}

/**
 * Throws for a value that native compare-and-swap cannot compare, so a write
 * fails at once instead of making later updates conflict until `maxAttempts`.
 */
function assertComparable(value: unknown, seen = new Set<object>()): void {
  if (typeof value !== 'object' || value === null) return
  if (ArrayBuffer.isView(value)) return assertFixedBuffer(value)
  // Structured clone keeps cycles: check each object once.
  if (seen.has(value)) return
  seen.add(value)
  const tag = Object.prototype.toString.call(value)
  if (Array.isArray(value) || tag === '[object Object]')
    for (const key of Object.keys(value))
      assertComparable((value as Record<string, unknown>)[key], seen)
  else if (value instanceof Map)
    for (const [key, item] of value) {
      assertPrimitiveKey(key, tag)
      assertComparable(item, seen)
    }
  else if (value instanceof Set) for (const item of value) assertPrimitiveKey(item, tag)
  else if (!comparableTags.has(tag)) throw incomparable(`${tag.slice(8, -1)} values`)
}

/**
 * Throws for a view of a resizable `ArrayBuffer`: structured clone keeps whether it tracks the
 * buffer's length, and telling that apart costs a resize of the whole buffer.
 */
function assertFixedBuffer(view: ArrayBufferView): void {
  if ((view.buffer as ArrayBuffer & Resizable).resizable)
    throw incomparable('views of resizable ArrayBuffers')
}

/** An `ArrayBuffer`'s resizable state, which older TypeScript libs leave out. */
type Resizable = {
  maxByteLength?: number
  resizable?: boolean
}

/** `SameValueZero`, how maps and sets match keys. */
function sameValueZero(a: unknown, b: unknown): boolean {
  return a === b || (a !== a && b !== b)
}

/** A view's bytes. */
function bytesOf(view: ArrayBufferView | ArrayBuffer): Uint8Array {
  return ArrayBuffer.isView(view)
    ? new Uint8Array(view.buffer, view.byteOffset, view.byteLength)
    : new Uint8Array(view)
}

/**
 * Structural equality of stored values, as structured clone copies them:
 * primitives (bigints by value), arrays (holes included) and plain objects, maps
 * and sets, all in key or insertion order, typed arrays, `DataView`s and `ArrayBuffer`s (type, bytes and resizing; not views of resizable ones), dates,
 * regular expressions and boxed primitives. A native compare-and-swap
 * needs it, since a value read back from storage is a copy. Throws for values it
 * cannot compare, rather than reporting a conflict that never resolves.
 */
function deepEqual(
  a: unknown,
  b: unknown,
  pairs: [Map<object, object>, Map<object, object>] = [new Map(), new Map()],
): boolean {
  if (a === b || (a !== a && b !== b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  // Pair objects one-to-one, both ways: a pair already being compared is assumed equal, so
  // cyclic values terminate, and an object paired with another fails, so aliasing and cycle
  // shapes, which structured clone keeps, must match.
  const [left, right] = pairs
  if (left.has(a) || right.has(b)) return left.get(a) === b && right.get(b) === a
  left.set(a, b)
  right.set(b, a)
  const tag = Object.prototype.toString.call(a)
  if (tag !== Object.prototype.toString.call(b)) return false
  // Arrays and plain objects: own enumerable keys in order (array indexes first, so holes,
  // sparse lengths and named properties count, and inherited indexes don't), then values.
  // Structured clone keeps key order, so values that differ only in order are different values.
  if (Array.isArray(a) || tag === '[object Object]') {
    if (Array.isArray(a) && a.length !== (b as unknown[]).length) return false
    const keys = Object.keys(a)
    const other = Object.keys(b)
    return (
      keys.length === other.length &&
      keys.every(
        (key, i) =>
          key === other[i] &&
          deepEqual(
            (a as Record<string, unknown>)[key],
            (b as Record<string, unknown>)[key],
            pairs,
          ),
      )
    )
  }
  // Structured clone keeps a view's whole backing buffer and offset, not only its visible bytes.
  if (ArrayBuffer.isView(a)) {
    const other = b as ArrayBufferView
    assertFixedBuffer(a)
    assertFixedBuffer(other)
    return (
      a.byteOffset === other.byteOffset &&
      a.byteLength === other.byteLength &&
      deepEqual(a.buffer, other.buffer, pairs)
    )
  }
  if (tag === '[object ArrayBuffer]') {
    const x = a as ArrayBuffer & Resizable
    const y = b as ArrayBuffer & Resizable
    // Structured clone keeps whether a buffer is resizable, and up to what length.
    if (x.resizable !== y.resizable || x.maxByteLength !== y.maxByteLength) return false
    const xs = bytesOf(x)
    const ys = bytesOf(y)
    return xs.length === ys.length && xs.every((byte, i) => byte === ys[i])
  }
  if (a instanceof Map) {
    const other = b as Map<unknown, unknown>
    if (a.size !== other.size) return false
    // In insertion order, which structured clone keeps.
    const entries = other.entries()
    for (const [key, item] of a) {
      assertPrimitiveKey(key, tag)
      const [otherKey, otherItem] = entries.next().value!
      if (!sameValueZero(key, otherKey) || !deepEqual(item, otherItem, pairs)) return false
    }
    return true
  }
  if (a instanceof Set) {
    const other = b as Set<unknown>
    if (a.size !== other.size) return false
    const items = other.values()
    for (const item of a) {
      assertPrimitiveKey(item, tag)
      if (!sameValueZero(item, items.next().value)) return false
    }
    return true
  }
  if (a instanceof RegExp)
    return a.source === (b as RegExp).source && a.flags === (b as RegExp).flags
  if (comparableTags.has(tag)) return Object.is(a.valueOf(), (b as object).valueOf())
  throw incomparable(`${tag.slice(8, -1)} values`)
}

/** 32-bit FNV-1a hash of a string's UTF-16 code units: cheap and stable, to pick a replay shard. */
function fnv1a(value: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return hash >>> 0
}

/** Options shared by store constructors. */
export type Options = {
  /** Prefix prepended to every backing store key. */
  keyPrefix?: string | undefined
}

const keyPrefixCache = new WeakMap<Store, Map<string, Store | AtomicStore>>()

/** Creates a {@link Store} from an existing implementation. */
export function from<store extends AtomicStore<any>>(store: store, options?: Options): store
export function from<store extends Store<any>>(store: store, options?: Options): store
export function from(store: Store | AtomicStore, options?: Options) {
  return withKeyPrefix(store, options?.keyPrefix)
}

function withKeyPrefix(store: Store | AtomicStore, keyPrefix = ''): Store | AtomicStore {
  if (!keyPrefix) return store

  const cached = keyPrefixCache.get(store)?.get(keyPrefix)
  if (cached) return cached

  const backing = store as Store
  const prefixedKey = (key: string) => `${keyPrefix}${key}`
  const prefixed = from({
    async get(key: string) {
      return backing.get(prefixedKey(key)) as Promise<unknown>
    },
    async put(key: string, value: unknown, options?: PutOptions) {
      if (options === undefined) await backing.put(prefixedKey(key), value)
      else await backing.put(prefixedKey(key), value, options)
    },
    async delete(key: string) {
      await backing.delete(prefixedKey(key))
    },
    ...('update' in store
      ? {
          async update<result>(
            key: string,
            fn: (current: unknown | null) => Change<unknown, result>,
          ) {
            return (store as AtomicStore).update(prefixedKey(key), fn as never)
          },
        }
      : {}),
    ...('tryClaim' in store && typeof store.tryClaim === 'function'
      ? {
          tryClaim(key: string, expires: number, owner?: string) {
            return store.tryClaim!(prefixedKey(key), expires, owner)
          },
        }
      : {}),
    ...('releaseClaim' in store && typeof store.releaseClaim === 'function'
      ? {
          releaseClaim: (key: string, owner: string) =>
            store.releaseClaim!(prefixedKey(key), owner),
        }
      : {}),
  } satisfies Store | AtomicStore)

  const cachedByPrefix = keyPrefixCache.get(store) ?? new Map<string, Store | AtomicStore>()
  cachedByPrefix.set(keyPrefix, prefixed)
  keyPrefixCache.set(store, cachedByPrefix)
  // A prefixed view of an in-memory store still lives only in this process.
  if (memoryStores.has(store)) memoryStores.add(prefixed)
  return prefixed
}

function wrapJsonUpdate(
  update:
    | (<result>(
        key: string,
        fn: (current: string | null) => Change<string, result>,
      ) => Promise<result>)
    | undefined,
): AtomicActions | {} {
  if (!update) return {}
  return {
    async update(key, fn) {
      return update(key, (current) => {
        const parsed = current == null ? null : (unwrap(Json.parse(current)) as never)
        const change = fn(parsed)
        if (change.op !== 'set') return change
        return { ...change, value: Json.stringify(escape(change.value)) }
      })
    },
  } satisfies AtomicActions
}

/** Wraps a Cloudflare KV namespace. */
export function cloudflare(
  kv: cloudflare.AtomicParameters,
  options?: cloudflare.Options,
): AtomicStore
export function cloudflare(kv: cloudflare.Parameters, options?: cloudflare.Options): Store
export function cloudflare(kv: cloudflare.Parameters, options?: cloudflare.Options): Store {
  return from(
    {
      async get(key: string) {
        const raw = await kv.get(key)
        if (raw == null) return null as any
        return unwrap(Json.parse(raw as string))
      },
      async put(key: string, value: unknown, options?: PutOptions) {
        const { expires, stored } = toStored(value, options)
        if (expires === undefined) return kv.put(key, Json.stringify(stored))
        // KV's own expiry is in whole seconds and at least 60: the record's expiry is exact.
        await kv.put(key, Json.stringify(stored), {
          expirationTtl: Math.max(60, Math.ceil(options!.ttlMs! / 1000)),
        })
      },
      async delete(key: string) {
        await kv.delete(key)
      },
      ...wrapJsonUpdate(kv.update),
    },
    options,
  )
}

export declare namespace cloudflare {
  export type Options = {
    /** Prefix prepended to every backing store key. */
    keyPrefix?: string | undefined
  }

  export type Parameters = {
    get: (key: string) => Promise<unknown>
    /** Writes `value`; `options.expirationTtl` (seconds), for values put with {@link PutOptions.ttlMs}, lets KV reclaim them. */
    put: (key: string, value: string, options?: { expirationTtl: number }) => Promise<void>
    delete: (key: string) => Promise<void>
    update?: <result>(
      key: string,
      fn: (current: string | null) => Change<string, result>,
    ) => Promise<result>
  }

  export type AtomicParameters = Omit<Parameters, 'update'> & {
    update: NonNullable<Parameters['update']>
  }
}

/** Name prefix of {@link durableObject}'s replay shard objects. */
const replayShardPrefix = 'mppx:replay:'

/** Object name prefix of {@link durableObject}'s keys named like a replay shard or with this prefix. */
const keyObjectPrefix = 'mppx:key:'

/** A replay shard object's whole name: `mppx:replay:v<version>:<shard>`. */
const replayShardName = /^mppx:replay:v\d+:\d+$/

/**
 * Atomic store backed by Cloudflare Durable Objects.
 *
 * Each key lives in its own Durable Object instance (`idFromName(key)`; a key named
 * like a replay shard, `mppx:replay:v<version>:<shard>`, or starting with `mppx:key:`
 * uses `mppx:key:<key>`), so
 * reads and writes of one key are linearizable across every Worker isolate and
 * location, while different keys (such as different payment channels) scale
 * out across instances. {@link AtomicStore.update} runs `fn` in the Worker and
 * commits with a compare-and-swap in the object. When another writer changed
 * the key in between, the swap returns the stored value and the update retries
 * from it after a jittered backoff; {@link AtomicStore.tryClaim} runs in a single
 * object call.
 *
 * Bind {@link DurableObjectStore} as a SQLite-backed Durable Object and pass
 * its namespace. With `transport: 'rpc'`, the store calls the object's methods
 * over Workers RPC instead of `fetch`, and `encoding: 'native'` then stores
 * values as structured-clone values instead of JSON text.
 *
 * @example
 * ```ts
 * import { Store } from 'mppx/server'
 *
 * export class MppxStore extends Store.DurableObjectStore {}
 *
 * export default {
 *   fetch(request: Request, env: Env) {
 *     const store = Store.durableObject(env.MPPX_STORE)
 *     // ...
 *   },
 * }
 * ```
 *
 * @example
 * ```ts
 * import { DurableObject } from 'cloudflare:workers'
 * import { Store } from 'mppx/server'
 *
 * // Workers RPC needs a class that extends `DurableObject`.
 * export class MppxStore extends Store.DurableObjectStore.rpc(DurableObject) {}
 *
 * const store = Store.durableObject(env.MPPX_STORE, { transport: 'rpc', encoding: 'native' })
 * ```
 */
export function durableObject(
  namespace: durableObject.Namespace,
  options?: durableObject.Options,
): AtomicStore {
  const maxAttempts = options?.maxAttempts ?? 32
  const transport = options?.transport ?? 'fetch'
  const encoding = options?.encoding ?? 'json'
  if (encoding === 'native' && transport !== 'rpc')
    throw new Error(
      'Store.durableObject: `encoding: "native"` requires `transport: "rpc"`, since `fetch` carries values as JSON.',
    )
  const native = encoding === 'native'
  const { replayShards, replayShardVersion = 1 } = options ?? {}
  if (replayShards !== undefined && !(Number.isSafeInteger(replayShards) && replayShards > 0))
    throw new Error(
      `Store.durableObject: \`replayShards\` must be a positive integer, got ${replayShards}.`,
    )
  if (!(Number.isSafeInteger(replayShardVersion) && replayShardVersion > 0))
    throw new Error(
      `Store.durableObject: \`replayShardVersion\` must be a positive integer, got ${replayShardVersion}.`,
    )

  const object = (name: string) => namespace.get(namespace.idFromName(name))
  // A key named like a replay shard gets its own object name, so its object never passes for a
  // shard. Keys already in that escape namespace are escaped too, so no two keys share an object.
  const keyObject = (key: string) =>
    replayShardName.test(key) || key.startsWith(keyObjectPrefix) ? `${keyObjectPrefix}${key}` : key

  async function call<result>(name: string, body: DurableObjectStore.Request): Promise<result> {
    const response = await object(name).fetch('https://mppx-store/', {
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    })
    if (!response.ok)
      throw new Error(
        `Durable Object store request failed (${response.status}): ${await response.text()}`,
      )
    return (await response.json()) as result
  }

  // The object's operations on stored values: JSON text, or native values over RPC.
  const remote: Remote =
    transport === 'rpc'
      ? {
          get: (key) => stub(key).storeGet(key, encoding),
          put: (key, value) => stub(key).storePut(key, value, encoding),
          delete: (key) => stub(key).storeDelete(key, encoding),
          swap: (key, expected, value) => stub(key).storeSwap(key, expected, value, encoding),
          claim: (key, expires, owner) =>
            owner === undefined
              ? stub(key).storeClaim(key, expires, encoding)
              : stub(key).storeClaimOwned(key, expires, owner, encoding),
          release: (key, owner) => stub(key).storeReleaseClaim(key, owner, encoding),
        }
      : {
          get: (key) => call(keyObject(key), { op: 'get', key }),
          put: (key, value) => call(keyObject(key), { op: 'put', key, value: value as string }),
          delete: (key) => call(keyObject(key), { op: 'delete', key }),
          swap: (key, expected, value) =>
            call(keyObject(key), {
              op: 'swap',
              key,
              expected: expected as string | null,
              value: value as string | null,
            }),
          claim: (key, expires, owner) =>
            call(keyObject(key), {
              op: owner === undefined ? 'claim' : 'claimOwned',
              key,
              expires,
              owner,
            }),
          release: (key, owner) => call(keyObject(key), { op: 'releaseClaim', key, owner }),
        }
  type Remote = {
    get: (key: string) => Promise<unknown>
    put: (key: string, value: unknown) => Promise<unknown>
    delete: (key: string) => Promise<unknown>
    swap: (
      key: string,
      expected: unknown,
      value: unknown,
    ) => Promise<DurableObjectStore.SwapResult<unknown>>
    claim: (key: string, expires: number, owner?: string) => Promise<boolean>
    release: (key: string, owner: string) => Promise<unknown>
  }
  function stub(key: string) {
    return object(keyObject(key)) as unknown as DurableObjectStore.Stub
  }

  // Replay claims in `replayShards` SQLite-backed shard objects instead of one object per key.
  const replay =
    replayShards === undefined
      ? undefined
      : (() => {
          const shardOf = (key: string) =>
            `${replayShardPrefix}v${replayShardVersion}:${fnv1a(key) % replayShards}`
          const shard = (key: string) =>
            object(shardOf(key)) as unknown as DurableObjectStore.ReplayShard
          return transport === 'rpc'
            ? {
                claim: (key: string, expires: number, owner?: string) =>
                  owner === undefined
                    ? shard(key).claimReplay(key, expires)
                    : shard(key).claimReplayOwned(key, expires, owner),
                release: (key: string, owner?: string) => shard(key).releaseReplay(key, owner),
              }
            : {
                claim: (key: string, expires: number, owner?: string) =>
                  call<boolean>(shardOf(key), {
                    op: owner === undefined ? 'claimReplay' : 'claimReplayOwned',
                    key,
                    expires,
                    owner,
                  }),
                release: (key: string, owner?: string) =>
                  call(shardOf(key), { op: 'releaseReplay', key, owner }),
              }
        })()

  return from(
    {
      async get(key: string) {
        const raw = await remote.get(key)
        if (raw == null) return null as any
        return unwrap(native ? raw : Json.parse(raw as string))
      },
      async put(key: string, value: unknown, options?: PutOptions) {
        const { stored } = toStored(value, options)
        if (native) assertComparable(stored)
        await remote.put(key, native ? stored : Json.stringify(stored))
      },
      async delete(key: string) {
        // Callers release a claim by deleting its key (tempo charge does when a payment
        // fails), and claims take any caller-chosen key and prefix, so every delete also
        // releases the key's shard claim: one idempotent `DELETE`.
        await Promise.all([remote.delete(key), replay?.release(key)])
      },
      update<result>(key: string, fn: (current: unknown | null) => Change<unknown, result>) {
        return compareAndSwap<result, unknown>({
          // A native value is the compare-and-swap's expected value, so `fn` gets a copy.
          decode: native
            ? (raw) => unwrap(structuredClone(raw))
            : (raw) => unwrap(Json.parse(raw as string)),
          encode: native
            ? (value) => {
                const stored = escape(value)
                assertComparable(stored)
                return stored
              }
            : (value) => Json.stringify(escape(value)),
          fn,
          key,
          label: 'Durable Object store',
          maxAttempts,
          read: async () => (await remote.get(key)) ?? null,
          swap: (expected, value) => remote.swap(key, expected, value),
        })
      },
      async tryClaim(key: string, expires: number, owner?: string) {
        if (!Number.isFinite(expires) || expires <= Date.now()) return false
        return replay ? replay.claim(key, expires, owner) : remote.claim(key, expires, owner)
      },
      async releaseClaim(key: string, owner: string) {
        if (replay) await replay.release(key, owner)
        else await remote.release(key, owner)
      },
    },
    options,
  )
}

export declare namespace durableObject {
  export type Options = {
    /**
     * How values are stored. `json` stores JSON text (bigints as ox encodes them);
     * `native` stores structured-clone values, so bigints and nested objects stay
     * intact and values written directly with `storage.put` read back. `native`
     * requires `transport: 'rpc'`. Stored values don't record their encoding, so keep
     * one encoding per namespace (or `keyPrefix`): a `native` store reads `json` values
     * as their JSON text, and `json` clients cannot read what it writes. @default 'json'
     */
    encoding?: Encoding | undefined
    /** Prefix prepended to every backing store key. */
    keyPrefix?: string | undefined
    /** Compare-and-swap attempts before {@link AtomicStore.update} gives up. @default 32 */
    maxAttempts?: number | undefined
    /**
     * Spreads replay claims ({@link AtomicStore.tryClaim}) over this many shard
     * objects, named `mppx:replay:v<version>:<shard>` by an FNV-1a hash of the
     * key, instead of one object per key: each shard holds its claims in a SQLite
     * table (`mppx_replay_claims`) and clears expired ones with an alarm, so short-lived claims leave no
     * objects behind. The class must be SQLite-backed. Claims then live only in
     * the shards: `get` and `update` of a claimed key don't see them, a value
     * stored at the key doesn't block a claim (mppx stores only expiring claims
     * at its replay keys), and `delete` releases them. Changing the count moves keys between shards, so
     * bump `replayShardVersion` with it to start from empty shards. A claim lives
     * only where it was made: enabling sharding, changing the count or version, or
     * running two settings side by side lets a key claimed under the old setting
     * be claimed again until that claim expires. Change it when no unexpired
     * claim matters, such as together with the secret that signs Challenges.
     * Shards are objects of the bound class, so a subclass's `alarm`, handlers and
     * constructor run in them too: skip the subclass's own work there with
     * {@link DurableObjectStore.isReplayShard}, and never clear a shard's storage.
     */
    replayShards?: number | undefined
    /** Version in the shard objects' names, to start a fresh set of shards. @default 1 */
    replayShardVersion?: number | undefined
    /**
     * How the store calls the object: `fetch` requests, or Workers RPC method
     * calls, which need the class from {@link DurableObjectStore.rpc}. @default 'fetch'
     */
    transport?: 'fetch' | 'rpc' | undefined
  }

  /** How {@link durableObject} stores values: JSON text or structured-clone values. */
  export type Encoding = 'json' | 'native'

  /** The Durable Object namespace binding of a {@link DurableObjectStore} class. */
  export type Namespace = {
    idFromName: (name: string) => unknown
    get: (id: any) => {
      fetch: (input: string, init: RequestInit) => Promise<Response>
    }
  }
}

/**
 * Durable Object class that holds the values of {@link durableObject}.
 *
 * Export a subclass of it from your Worker and bind it in
 * `wrangler.jsonc` with a `new_sqlite_classes` migration. It needs no
 * `cloudflare:workers` import, so it bundles anywhere; for Workers RPC, extend
 * {@link DurableObjectStore.rpc} instead.
 *
 * @example
 * ```jsonc
 * {
 *   "durable_objects": { "bindings": [{ "name": "MPPX_STORE", "class_name": "MppxStore" }] },
 *   "migrations": [{ "tag": "v1", "new_sqlite_classes": ["MppxStore"] }]
 * }
 * ```
 */
export class DurableObjectStore {
  /** The object's state (`ctx`), for subclasses that use its storage or alarms. */
  protected state: DurableObjectStore.State
  /** The Worker's bindings, for subclasses. */
  protected env: unknown
  /**
   * The object's storage: a subclass schedules alarms with it from {@link DurableObjectStore.onWrite}.
   * A plain field, like `state` and `env`, so subclasses that assign `this.storage = state.storage` keep working.
   */
  protected storage: DurableObjectStore.Storage

  constructor(state: DurableObjectStore.State, env?: unknown) {
    this.state = state
    this.env = env
    this.storage = state.storage
  }

  /**
   * Returns this class rebuilt on `base`, the `DurableObject` class from
   * `cloudflare:workers`: Workers RPC calls only reach classes that extend it,
   * and taking it as an argument keeps this module free of that import. Called
   * on a subclass, it keeps the subclass's methods (such as `onWrite` and
   * `alarm`) and static members, but not its constructor, field initializers or `#private` members,
   * which the copied methods cannot reach: subclass the returned class, or set
   * state up lazily in ordinary members.
   *
   * @example
   * ```ts
   * import { DurableObject } from 'cloudflare:workers'
   *
   * export class MppxStore extends Store.DurableObjectStore.rpc(DurableObject) {}
   * ```
   */
  static rpc<store extends typeof DurableObjectStore>(
    this: store,
    base: abstract new (state: any, env: any) => object,
  ): store {
    class RpcStore extends (base as new (state: unknown, env: unknown) => object) {
      constructor(state: DurableObjectStore.State, env?: unknown) {
        super(state, env)
        Object.assign(this, { env, state, storage: state.storage })
      }
    }
    // Copy the receiver's prototype chain down to DurableObjectStore, most-derived last so it wins.
    const chain: object[] = []
    for (let proto: object = this.prototype; ; proto = Object.getPrototypeOf(proto)) {
      chain.unshift(proto)
      if (proto === DurableObjectStore.prototype) break
    }
    // Collect each name's most-derived descriptor first, then define it once: redefining a
    // name an ancestor made non-configurable would throw, though a subclass may shadow it.
    const methods = new Map<string, PropertyDescriptor>()
    for (const proto of chain)
      for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(proto)))
        if (name !== 'constructor') methods.set(name, descriptor)
    for (const [name, descriptor] of methods)
      Object.defineProperty(RpcStore.prototype, name, descriptor)
    // And the subclasses' static members, without DurableObjectStore's own (such as `rpc`).
    const statics = new Map<PropertyKey, PropertyDescriptor>()
    for (const proto of chain.slice(1)) {
      const ctor = (proto as { constructor: object }).constructor
      for (const name of Reflect.ownKeys(ctor))
        if (name !== 'length' && name !== 'name' && name !== 'prototype')
          statics.set(name, Object.getOwnPropertyDescriptor(ctor, name)!)
    }
    for (const [name, descriptor] of statics) Object.defineProperty(RpcStore, name, descriptor)
    return RpcStore as unknown as store
  }

  /**
   * Called for every applied put, delete, swap and claim (except claims in replay shards,
   * which live in the shard's own table), after the storage write and before the
   * response, with the decoded values (`null` when the key is absent; a value put with
   * {@link PutOptions.ttlMs} as the value itself, or `null` once it expired). When the
   * storage has `transaction()`, the write and this hook run in one transaction,
   * passed as `storage`: make the hook's writes and alarms
   * through it so they commit with the store's write, and throw to roll the
   * write back. Make only storage calls and alarms here: awaiting other I/O
   * (`fetch`, a queue send) opens the object's input gate before the write
   * commits, so a concurrent swap or claim could act on the old value. Do that
   * work from {@link DurableObjectStore.alarm} instead. Does nothing by default.
   */
  protected onWrite(
    _key: string,
    _previous: unknown | null,
    _next: unknown | null,
    _storage: DurableObjectStore.Storage,
  ): void | Promise<void> {}

  /**
   * Handles the object's alarm, which a subclass sets through
   * {@link DurableObjectStore.storage}. In a replay shard it clears expired claims, so
   * a subclass that overrides it must call `super.alarm()`, or expired claims stay stored.
   * Elsewhere, including on key-value-backed objects, it does nothing. The subclass's own
   * alarm work runs in shards too: skip it there with {@link DurableObjectStore.isReplayShard}.
   *
   * @example
   * ```ts
   * override async alarm() {
   *   await super.alarm()
   *   if (this.isReplayShard()) return
   *   // The subclass's own work.
   * }
   * ```
   */
  async alarm(): Promise<void> {
    // Only an object that holds claims has any to clear, whatever its name.
    if (!this.hasReplayClaims()) return
    const { sql } = this.state.storage
    if (!sql) return
    const now = Date.now()
    sql.exec('DELETE FROM mppx_replay_claims WHERE expires <= ?', now)
    // Claims that never expire need no alarm.
    const [{ expires } = {}] = sql
      .exec('SELECT MIN(expires) AS expires FROM mppx_replay_claims WHERE expires < ?', never)
      .toArray()
    if (typeof expires === 'number') await this.state.storage.setAlarm?.(Math.max(expires, now + 1))
  }

  /**
   * Whether this object is a replay shard of {@link durableObject}'s `replayShards`: an
   * object of the same class that holds only replay claims, in its own SQL table. A
   * subclass skips its own work there, and must not clear its storage. It tells by the
   * object's whole name (`mppx:replay:v<version>:<shard>`) where the runtime gives it (`ctx.id.name`, so it
   * works in the constructor of a fresh shard), and otherwise by the claims table, which a
   * shard creates on its first claim.
   */
  protected isReplayShard(): boolean {
    const name = this.state.id?.name
    return typeof name === 'string' ? replayShardName.test(name) : this.hasReplayClaims()
  }

  /** Whether this object holds the replay claims table, which a shard creates on its first claim. */
  private hasReplayClaims(): boolean {
    const { sql } = this.state.storage
    if (!sql) return false
    try {
      return (
        sql
          .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mppx_replay_claims'")
          .toArray().length > 0
      )
    } catch {
      // A key-value-backed object has `sql` but cannot run it, so it holds no replay shard.
      return false
    }
  }

  /**
   * Claims `key` until `expires` in this replay shard, unless it holds an
   * unexpired claim: one `INSERT … ON CONFLICT DO UPDATE … WHERE` statement, so
   * concurrent claims have exactly one winner. Schedules the alarm that clears it, unless it never expires.
   */
  async claimReplay(key: string, expires: number, owner?: string): Promise<boolean> {
    const sql = this.replayClaims()
    const now = Date.now()
    if (!Number.isFinite(expires) || expires <= now) return false
    const claimed =
      sql
        .exec(
          'INSERT INTO mppx_replay_claims (key, expires, owner, owner_expires) VALUES (?, ?, ?, ?) ON CONFLICT (key) DO UPDATE SET expires = excluded.expires, owner = excluded.owner, owner_expires = excluded.owner_expires WHERE mppx_replay_claims.expires <= ? RETURNING key',
          key,
          expires,
          owner ?? null,
          owner === undefined ? null : expires,
          now,
        )
        .toArray().length === 1
    // A claim that never expires has nothing for an alarm to clear.
    if (claimed && expires < never) {
      const { storage } = this.state
      try {
        const alarm = (await storage.getAlarm?.()) ?? null
        if (alarm === null || expires < alarm)
          await storage.setAlarm?.(Math.max(expires, Date.now() + 1))
      } catch (error) {
        // Without the alarm that clears it the claim must not stay: release it so a retry can claim.
        sql.exec(
          'DELETE FROM mppx_replay_claims WHERE key = ? AND expires = ? AND owner IS ?',
          key,
          expires,
          owner ?? null,
        )
        throw error
      }
    }
    return claimed
  }

  /** Ownership-capable entrypoint: older shard deployments reject it before recording a claim. */
  async claimReplayOwned(key: string, expires: number, owner: string): Promise<boolean> {
    return this.claimReplay(key, expires, owner)
  }

  /** Releases `key`'s claim in this replay shard, if it has one. */
  async releaseReplay(key: string, owner?: string): Promise<void> {
    const sql = this.replayClaims()
    if (owner === undefined)
      sql.exec('DELETE FROM mppx_replay_claims WHERE key = ? AND owner IS NULL', key)
    else
      sql.exec(
        'DELETE FROM mppx_replay_claims WHERE key = ? AND owner = ? AND owner_expires = expires',
        key,
        owner,
      )
  }

  // The store's operations are named `store*`, not `get`, `put` and `delete`: on a Worker
  // with the `fetcher_has_get_put_delete` flag (or the `rpc` flag before 2024-03-26), a stub's
  // own HTTP methods of those names shadow RPC methods, and the prefix keeps them apart
  // from methods a subclass already has.

  /** Reads a key: its JSON text, or its stored value with `native` encoding. */
  async storeGet(key: string, _encoding: durableObject.Encoding = 'json'): Promise<unknown> {
    return (await this.state.storage.get(key)) ?? null
  }

  /** Writes a key: JSON text, or any structured-clone value with `native` encoding. */
  async storePut(
    key: string,
    value: unknown,
    encoding: durableObject.Encoding = 'json',
  ): Promise<void> {
    await this.commit(key, value, encoding)
  }

  /** Deletes a key. */
  async storeDelete(key: string, encoding: durableObject.Encoding = 'json'): Promise<void> {
    await this.commit(key, null, encoding)
  }

  /**
   * Writes `value` (or deletes, for `null`) only if the key holds `expected`:
   * the same JSON text, or with `native` encoding a structurally equal value.
   * It reads and writes without awaiting other I/O in between, so the object's
   * input gate makes it atomic.
   */
  async storeSwap(
    key: string,
    expected: unknown,
    value: unknown,
    encoding: durableObject.Encoding = 'json',
  ): Promise<DurableObjectStore.SwapResult<unknown>> {
    const current = await this.storeGet(key)
    if (encoding === 'native' ? !deepEqual(current, expected ?? null) : current !== expected)
      return { applied: false, current }
    await this.commit(key, value, encoding, current)
    return { applied: true }
  }

  /** Records a replay marker until `expires` unless the key holds a value or an unexpired marker. */
  async storeClaim(
    key: string,
    expires: number,
    encoding: durableObject.Encoding = 'json',
    owner?: string,
  ): Promise<boolean> {
    if (!Number.isFinite(expires) || expires <= Date.now()) return false
    const raw = await this.storeGet(key)
    const current = unwrap(decode(raw, encoding))
    if (current !== null && (!isReplayMarker(current) || current.expires > Date.now())) return false
    const marker = {
      expires,
      ...(owner === undefined ? {} : { owner }),
      type: 'mppx:replay',
    } satisfies ReplayMarker
    await this.commit(key, encoding === 'native' ? marker : Json.stringify(marker), encoding, raw)
    return true
  }

  /** Ownership-capable entrypoint: older object deployments reject it before recording a claim. */
  async storeClaimOwned(
    key: string,
    expires: number,
    owner: string,
    encoding: durableObject.Encoding = 'json',
  ): Promise<boolean> {
    return this.storeClaim(key, expires, encoding, owner)
  }

  /** Releases a matching owned claim atomically through the object's input gate. */
  async storeReleaseClaim(
    key: string,
    owner: string,
    encoding: durableObject.Encoding = 'json',
  ): Promise<void> {
    const raw = await this.storeGet(key)
    const current = decode(raw, encoding)
    if (isReplayMarker(current) && current.owner === owner)
      await this.commit(key, null, encoding, raw)
  }

  /** Handles one store operation sent by `fetch`, as JSON text. */
  async fetch(request: Request): Promise<Response> {
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 })
    const body = (await request.json()) as DurableObjectStore.Request
    switch (body.op) {
      case 'get':
        return Response.json(await this.storeGet(body.key))
      case 'put':
        await this.storePut(body.key, body.value)
        return Response.json(true)
      case 'delete':
        await this.storeDelete(body.key)
        return Response.json(true)
      case 'swap':
        return Response.json(await this.storeSwap(body.key, body.expected, body.value))
      case 'claimOwned':
        return Response.json(await this.storeClaimOwned(body.key, body.expires, body.owner!))
      case 'claim':
        return Response.json(await this.storeClaim(body.key, body.expires, 'json', body.owner))
      case 'releaseClaim':
        await this.storeReleaseClaim(body.key, body.owner)
        return Response.json(true)
      case 'claimReplayOwned':
        return Response.json(await this.claimReplayOwned(body.key, body.expires, body.owner!))
      case 'claimReplay':
        return Response.json(await this.claimReplay(body.key, body.expires, body.owner))
      case 'releaseReplay':
        await this.releaseReplay(body.key, body.owner)
        return Response.json(true)
      default:
        return new Response('Unknown operation', { status: 400 })
    }
  }

  /** The replay shard's claims table, created on first use. */
  private replayClaims(): DurableObjectStore.Sql {
    const { sql } = this.state.storage
    if (!sql)
      throw new Error(
        'Store.durableObject: `replayShards` needs a SQLite-backed Durable Object (a `new_sqlite_classes` migration).',
      )
    sql.exec(
      'CREATE TABLE IF NOT EXISTS mppx_replay_claims (key TEXT PRIMARY KEY, expires INTEGER NOT NULL)',
    )
    if (
      !sql
        .exec('PRAGMA table_info(mppx_replay_claims)')
        .toArray()
        .some((column) => column.name === 'owner')
    )
      sql.exec('ALTER TABLE mppx_replay_claims ADD COLUMN owner TEXT')
    if (
      !sql
        .exec('PRAGMA table_info(mppx_replay_claims)')
        .toArray()
        .some((column) => column.name === 'owner_expires')
    )
      sql.exec('ALTER TABLE mppx_replay_claims ADD COLUMN owner_expires INTEGER')
    sql.exec(
      'CREATE INDEX IF NOT EXISTS mppx_replay_claims_by_expiry ON mppx_replay_claims (expires)',
    )
    return sql
  }

  /** Writes or deletes (`null`) a key and runs {@link DurableObjectStore.onWrite}. `previous` is the value the caller already read, if any. */
  private async commit(
    key: string,
    value: unknown,
    encoding: durableObject.Encoding,
    previous?: unknown,
  ): Promise<void> {
    const storage = this.state.storage
    if (this.onWrite === DurableObjectStore.prototype.onWrite) {
      if (value === null) await storage.delete(key)
      else await storage.put(key, value)
      return
    }
    // One transaction: the hook's writes commit with this one, and its failure rolls it back.
    const write = async (target: DurableObjectStore.Storage) => {
      const before = previous === undefined ? ((await target.get(key)) ?? null) : previous
      if (value === null) await target.delete(key)
      else await target.put(key, value)
      await this.onWrite(
        key,
        unwrap(decode(before, encoding)),
        unwrap(decode(value, encoding)),
        target,
      )
    }
    if (storage.transaction) await storage.transaction(write)
    else await write(storage)
  }
}

/** A stored value as the store sees it: JSON text parsed, a native value as is. */
function decode(raw: unknown, encoding: durableObject.Encoding): unknown {
  if (raw == null) return null
  return encoding === 'native' ? raw : Json.parse(raw as string)
}

export declare namespace DurableObjectStore {
  /** The subset of `DurableObjectState` the store uses. */
  export type State = {
    /** The object's ID; `name` is set for objects addressed with `idFromName`. */
    id?: { readonly name?: string | undefined } | undefined
    storage: Storage
  }

  /** The subset of `DurableObjectStorage` the store uses. */
  export type Storage = {
    get: (key: string) => Promise<unknown>
    put(key: string, value: unknown): Promise<void>
    delete: (key: string) => Promise<unknown>
    /** The scheduled alarm time in milliseconds, or `null`. */
    getAlarm?: (() => Promise<number | null>) | undefined
    /** Schedules the object's alarm, replacing any earlier one. */
    setAlarm?: ((scheduledTime: number | Date) => Promise<void>) | undefined
    /** Cancels the object's alarm. */
    deleteAlarm?: (() => Promise<void>) | undefined
    /** Runs `closure` in a transaction that rolls back when it throws. */
    transaction?<result>(closure: (txn: Storage) => Promise<result>): Promise<result>
    /** The object's SQLite database, on SQLite-backed objects: replay shards need it. */
    sql?: Sql | undefined
  }

  /** The subset of `SqlStorage` replay shards use. */
  export type Sql = {
    exec: (query: string, ...bindings: unknown[]) => { toArray: () => Record<string, unknown>[] }
  }

  /** A replay shard's methods that {@link durableObject} calls over Workers RPC. */
  export type ReplayShard = {
    claimReplayOwned: (key: string, expires: number, owner: string) => Promise<boolean>
    claimReplay: (key: string, expires: number, owner?: string) => Promise<boolean>
    releaseReplay: (key: string, owner?: string) => Promise<unknown>
  }

  /** Result of a compare-and-swap: on a conflict, the stored value, so a retry needs no read. */
  export type SwapResult<value = string | null> =
    | { applied: true }
    | { applied: false; current: value }

  /** The object's methods that {@link durableObject} calls, positionally, over Workers RPC. */
  export type Stub = {
    storeGet: (key: string, encoding?: durableObject.Encoding) => Promise<unknown>
    storePut: (key: string, value: unknown, encoding?: durableObject.Encoding) => Promise<unknown>
    storeDelete: (key: string, encoding?: durableObject.Encoding) => Promise<unknown>
    storeSwap: (
      key: string,
      expected: unknown,
      value: unknown,
      encoding?: durableObject.Encoding,
    ) => Promise<SwapResult<unknown>>
    storeClaimOwned: (
      key: string,
      expires: number,
      owner: string,
      encoding?: durableObject.Encoding,
    ) => Promise<boolean>
    storeClaim: (
      key: string,
      expires: number,
      encoding?: durableObject.Encoding,
      owner?: string,
    ) => Promise<boolean>
    storeReleaseClaim: (
      key: string,
      owner: string,
      encoding?: durableObject.Encoding,
    ) => Promise<void>
  }

  /** An operation sent from {@link durableObject} to the object. */
  export type Request =
    | { op: 'get'; key: string }
    | { op: 'put'; key: string; value: string }
    | { op: 'delete'; key: string }
    | { op: 'swap'; key: string; expected: string | null; value: string | null }
    | { op: 'claim' | 'claimOwned'; key: string; expires: number; owner?: string | undefined }
    | {
        op: 'claimReplay' | 'claimReplayOwned'
        key: string
        expires: number
        owner?: string | undefined
      }
    | { op: 'releaseReplay'; key: string; owner?: string | undefined }
    | { op: 'releaseClaim'; key: string; owner: string }
}

/**
 * Atomic store backed by a SQL database: Postgres, SQLite or Cloudflare D1.
 *
 * Values live as JSON text in one table (`mppx_store` by default, created on
 * first use). Every write is a single statement, and {@link AtomicStore.update}
 * commits with a compare-and-swap on the stored value
 * (`UPDATE … WHERE key = ? AND value = ? RETURNING`, or
 * `INSERT … ON CONFLICT DO NOTHING RETURNING` for a new key), retrying from the
 * current value after a jittered backoff when another writer won. It needs no
 * interactive transactions, so it works over HTTP drivers and D1, and only
 * `ON CONFLICT` and `RETURNING` (Postgres, SQLite 3.35+, D1, libSQL).
 *
 * Use {@link postgres}, {@link sqlite} or {@link d1} for common drivers, or pass
 * any driver as a `query` function.
 *
 * @example
 * ```ts
 * import postgres from 'postgres'
 * import { Store } from 'mppx/server'
 *
 * const db = postgres(process.env.DATABASE_URL!)
 * const store = Store.sql({ dialect: 'postgres', query: (text, params) => db.unsafe(text, params) })
 * ```
 */
export function sql(driver: sql.Driver, options?: sql.Options): AtomicStore {
  const table = options?.table ?? 'mppx_store'
  if (!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(table))
    throw new Error(`Invalid SQL store table name: "${table}".`)
  const maxAttempts = options?.maxAttempts ?? 32

  // Statements are written with `?`; Postgres numbers its placeholders.
  const prepare = (text: string) => {
    if (driver.dialect !== 'postgres') return text
    let index = 0
    return text.replace(/\?/g, () => `$${++index}`)
  }

  let ready: Promise<void> | undefined
  const ensureTable = () => {
    if (options?.createTable === false) return
    ready ??= Promise.resolve(
      driver.query(
        // `expires` mirrors a replay marker's expiry, so a claim needs no JSON in SQL.
        `CREATE TABLE IF NOT EXISTS ${table} (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires DOUBLE PRECISION)`,
        [],
      ),
    ).then(
      () => {},
      async (error) => {
        // Concurrent `CREATE TABLE IF NOT EXISTS` from other processes can fail on
        // Postgres (duplicate catalog row) although the table now exists: probe it.
        const exists = await Promise.resolve(
          driver.query(`SELECT 1 FROM ${table} WHERE 1 = 0`, []),
        ).then(
          () => true,
          () => false,
        )
        if (exists) return
        ready = undefined
        throw error
      },
    )
    return ready
  }

  async function query(text: string, params: unknown[]): Promise<sql.Row[]> {
    await ensureTable()
    return driver.query(prepare(text), params)
  }

  async function read(key: string): Promise<string | null> {
    const [row] = await query(`SELECT value FROM ${table} WHERE key = ?`, [key])
    return row ? (row.value as string) : null
  }

  /** The `expires` column for a serialized value: the expiry of a replay marker or an expiring value, else null. */
  const expiresOf = (raw: string) => {
    const value = Json.parse(raw)
    if (isReplayMarker(value)) return value.expires
    return isExpiring(value) && value.expires !== never ? value.expires : null
  }

  /** Writes `value` (or deletes, for `null`) only if the key still holds `expected`. */
  async function swap(key: string, expected: string | null, value: string | null) {
    let rows: sql.Row[]
    if (expected === null) {
      if (value === null) return { applied: true }
      rows = await query(
        `INSERT INTO ${table} (key, value, expires) VALUES (?, ?, ?) ON CONFLICT (key) DO NOTHING RETURNING key`,
        [key, value, expiresOf(value)],
      )
    } else if (value === null)
      rows = await query(`DELETE FROM ${table} WHERE key = ? AND value = ? RETURNING key`, [
        key,
        expected,
      ])
    else
      rows = await query(
        `UPDATE ${table} SET value = ?, expires = ? WHERE key = ? AND value = ? RETURNING key`,
        [value, expiresOf(value), key, expected],
      )
    return { applied: rows.length > 0 }
  }

  return from(
    {
      async get(key: string) {
        const raw = await read(key)
        if (raw == null) return null as any
        return unwrap(Json.parse(raw))
      },
      async put(key: string, value: unknown, options?: PutOptions) {
        const { expires, stored } = toStored(value, options)
        const raw = Json.stringify(stored)
        await query(
          `INSERT INTO ${table} (key, value, expires) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires = excluded.expires`,
          [key, raw, expires ?? expiresOf(raw)],
        )
      },
      async delete(key: string) {
        await query(`DELETE FROM ${table} WHERE key = ?`, [key])
      },
      update<result>(key: string, fn: (current: unknown | null) => Change<unknown, result>) {
        return compareAndSwap({
          decode: (raw) => unwrap(Json.parse(raw)),
          encode: (value) => Json.stringify(escape(value)),
          fn,
          key,
          label: 'SQL store',
          maxAttempts,
          read: () => read(key),
          swap: (expected, value) => swap(key, expected, value),
        })
      },
      // One statement: insert the marker, or replace one whose expiry has passed.
      async tryClaim(key: string, expires: number, owner?: string) {
        if (!Number.isFinite(expires) || expires <= Date.now()) return false
        const rows = await query(
          `INSERT INTO ${table} AS existing (key, value, expires) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, expires = excluded.expires WHERE existing.expires IS NOT NULL AND existing.expires <= ? RETURNING key`,
          [
            key,
            Json.stringify({
              expires,
              ...(owner === undefined ? {} : { owner }),
              type: 'mppx:replay',
            } satisfies ReplayMarker),
            expires,
            Date.now(),
          ],
        )
        // The claim's own expiry may have passed while the statement ran.
        return rows.length > 0 && expires > Date.now()
      },
      async releaseClaim(key: string, owner: string) {
        const raw = await read(key)
        if (raw === null) return
        const current = Json.parse(raw)
        if (isReplayMarker(current) && current.owner === owner)
          await query(`DELETE FROM ${table} WHERE key = ? AND value = ?`, [key, raw])
      },
    },
    options,
  )
}

export declare namespace sql {
  export type Options = {
    /** Prefix prepended to every backing store key. */
    keyPrefix?: string | undefined
    /** Compare-and-swap attempts before {@link AtomicStore.update} gives up. @default 32 */
    maxAttempts?: number | undefined
    /** Table holding the values, optionally schema-qualified. @default 'mppx_store' */
    table?: string | undefined
    /** Create the table on first use (`CREATE TABLE IF NOT EXISTS`). Set `false` when migrations create it. @default true */
    createTable?: boolean | undefined
  }

  /** A result row. */
  export type Row = Record<string, unknown>

  /** Runs one statement with positional parameters and returns its rows. */
  export type Driver = {
    /** Placeholder style: Postgres numbers them (`$1`), SQLite and D1 use `?`. */
    dialect: 'postgres' | 'sqlite'
    query: (sql: string, params: unknown[]) => Promise<Row[]>
  }
}

/**
 * Atomic SQL store on a Postgres client: `pg` (`Pool` or `Client`),
 * `@neondatabase/serverless` (`Pool` or `neon()`), `@vercel/postgres`,
 * Supabase's Postgres connection or PGlite. See {@link sql}.
 *
 * @example
 * ```ts
 * import { Pool } from 'pg'
 * import { Store } from 'mppx/server'
 *
 * const store = Store.postgres(new Pool({ connectionString: process.env.DATABASE_URL }))
 * ```
 */
export function postgres(client: postgres.Client, options?: sql.Options): AtomicStore {
  return sql(
    {
      dialect: 'postgres',
      async query(text, params) {
        const result = await client.query(text, params)
        return Array.isArray(result) ? result : result.rows
      },
    },
    options,
  )
}

export declare namespace postgres {
  /** Any client with `query(text, values)` that resolves to `{ rows }` or to the rows. */
  export type Client = {
    query: (text: string, values: unknown[]) => Promise<{ rows: sql.Row[] } | sql.Row[]>
  }
}

/**
 * Atomic SQL store on a SQLite database: `node:sqlite` (`DatabaseSync`),
 * `better-sqlite3` or `bun:sqlite`. See {@link sql}. For libSQL or Turso, use
 * {@link sql} with dialect `sqlite` and return the result set's rows:
 * `Store.sql({ dialect: 'sqlite', query: async (sql, args) => (await client.execute({ sql, args: args as InArgs })).rows })`.
 *
 * @example
 * ```ts
 * import { DatabaseSync } from 'node:sqlite'
 * import { Store } from 'mppx/server'
 *
 * const store = Store.sqlite(new DatabaseSync('mppx.db'))
 * ```
 */
export function sqlite(database: sqlite.Database, options?: sql.Options): AtomicStore {
  return sql(
    {
      dialect: 'sqlite',
      async query(text, params) {
        const statement = database.prepare(text)
        // better-sqlite3 allows all() only on statements that return rows.
        if (statement.reader === false && statement.run) {
          await statement.run(...params)
          return []
        }
        return (await statement.all(...params)) as sql.Row[]
      },
    },
    options,
  )
}

export declare namespace sqlite {
  /** A database whose prepared statements run with `all(...params)`, or `run(...params)` when better-sqlite3 marks them as returning no rows. */
  export type Database = {
    prepare: (sql: string) => {
      all: (...params: any[]) => unknown
      run?: ((...params: any[]) => unknown) | undefined
      /** better-sqlite3: whether the statement returns rows. */
      reader?: boolean | undefined
    }
  }
}

/**
 * Atomic SQL store on a Cloudflare D1 database binding. See {@link sql}.
 *
 * @example
 * ```ts
 * import { Store } from 'mppx/server'
 *
 * export default {
 *   fetch(request: Request, env: { DB: D1Database }) {
 *     const store = Store.d1(env.DB)
 *     // ...
 *   },
 * }
 * ```
 */
export function d1(database: d1.Database, options?: sql.Options): AtomicStore {
  return sql(
    {
      dialect: 'sqlite',
      async query(text, params) {
        const { results } = await database
          .prepare(text)
          .bind(...params)
          .all()
        return results as sql.Row[]
      },
    },
    options,
  )
}

export declare namespace d1 {
  /** The subset of `D1Database` the store uses. */
  export type Database = {
    prepare: (sql: string) => {
      bind: (...values: any[]) => { all: () => Promise<{ results: unknown[] }> }
    }
  }
}

/**
 * In-memory store backed by a `Map`. JSON-roundtrips values to match production behavior.
 *
 * Replay claims are removed once they expire, so memory stays bounded by unexpired claims.
 * Claims that never expire stay stored and add no work to later writes.
 */
export function memory(options?: memory.Options): AtomicStore {
  const store = new Map<string, string>()
  // Expiry of every stored replay marker and value put with `ttlMs`, in the order the sweep visits them.
  const claims = new Map<string, number>()

  function set(key: string, value: unknown, expires?: number | undefined) {
    store.set(key, Json.stringify(value))
    claims.delete(key)
    const marker = isReplayMarker(value) ? value.expires : undefined
    const until =
      expires === undefined || marker === undefined
        ? (expires ?? marker)
        : Math.min(expires, marker)
    // A claim that never expires has nothing to sweep, so it stays out of the sweep's queue.
    if (until !== undefined && until < never) claims.set(key, until)
    sweep()
  }

  function remove(key: string) {
    store.delete(key)
    claims.delete(key)
  }

  function read(key: string): unknown {
    const expires = claims.get(key)
    if (expires !== undefined && expires <= Date.now()) remove(key)
    const raw = store.get(key)
    return raw === undefined ? null : Json.parse(raw)
  }

  // Each write visits more claims than it can add, so the sweep reaches every expired claim.
  function sweep() {
    const now = Date.now()
    const batch: [string, number][] = []
    for (const entry of claims) {
      batch.push(entry)
      if (batch.length === memorySweepSize) break
    }
    for (const [key, expires] of batch) {
      claims.delete(key)
      if (expires <= now) store.delete(key)
      else claims.set(key, expires)
    }
  }

  const created = from(
    {
      async get(key: string) {
        return read(key) as any
      },
      async put(key: string, value: unknown, options?: PutOptions) {
        set(key, value, expiresAt(options))
      },
      async delete(key: string) {
        remove(key)
      },
      async update<result>(key: string, fn: (current: unknown | null) => Change<unknown, result>) {
        const change = fn(read(key) as never)
        if (change.op === 'set') set(key, change.value)
        if (change.op === 'delete') remove(key)
        return change.result
      },
      tryClaim(key: string, expires: number, owner?: string) {
        if (!Number.isFinite(expires) || expires <= Date.now()) return false
        const current = read(key)
        if (current !== null && (!isReplayMarker(current) || current.expires > Date.now()))
          return false
        set(key, {
          expires,
          ...(owner === undefined ? {} : { owner }),
          type: 'mppx:replay',
        })
        return true
      },
      async releaseClaim(key: string, owner: string) {
        const current = read(key)
        if (isReplayMarker(current) && current.owner === owner) remove(key)
      },
    },
    options,
  )
  memoryStores.add(created)
  return created
}

/** Stores {@link memory} created, for {@link isMemory}. */
const memoryStores = new WeakSet<object>()

/**
 * Whether `store` came from {@link memory}, directly or through a key-prefixed {@link from} view:
 * state that lives only in this process.
 */
export function isMemory(store: Store): boolean {
  return memoryStores.has(store)
}

/** Replay claims {@link memory} checks for expiry on each write. */
const memorySweepSize = 8

export declare namespace memory {
  export type Options = {
    /** Prefix prepended to every backing store key. */
    keyPrefix?: string | undefined
  }
}

/** Wraps a standard Redis client (ioredis, node-redis, Valkey). */
export function redis(client: redis.AtomicParameters, options?: redis.Options): AtomicStore
export function redis(client: redis.Parameters, options?: redis.Options): Store
export function redis(client: redis.Parameters, options?: redis.Options): Store {
  return from(
    {
      async get(key: string) {
        const raw = await client.get(key)
        if (raw == null) return null as any
        return unwrap(Json.parse(raw))
      },
      async put(key: string, value: unknown, options?: PutOptions) {
        const { expires, stored } = toStored(value, options)
        const raw = Json.stringify(stored)
        // One command sets the value and its expiry, so a concurrent write never takes on this
        // expiry; a plain `SET` clears any expiry an earlier write left.
        if (expires !== undefined && client.psetex)
          await client.psetex(key, Math.ceil(options!.ttlMs!), raw)
        else await client.set(key, raw)
      },
      async delete(key: string) {
        await client.del(key)
      },
      ...wrapJsonUpdate(client.update),
    },
    options,
  )
}

export declare namespace redis {
  export type Options = {
    /** Prefix prepended to every backing store key. */
    keyPrefix?: string | undefined
  }

  export type Parameters = {
    get: (key: string) => Promise<string | null>
    set: (key: string, value: string) => Promise<unknown>
    del: (key: string) => Promise<unknown>
    /**
     * Sets a key's value with its expiry in milliseconds in one command (`PSETEX`), so Redis
     * reclaims values put with {@link PutOptions.ttlMs}; ioredis has it as is, and node-redis as
     * `pSetEx`. Without it, an expired value reads as missing but stays stored.
     */
    psetex?: ((key: string, milliseconds: number, value: string) => Promise<unknown>) | undefined
    update?: <result>(
      key: string,
      fn: (current: string | null) => Change<string, result>,
    ) => Promise<result>
  }

  export type AtomicParameters = Omit<Parameters, 'update'> & {
    update: NonNullable<Parameters['update']>
  }
}

/** Wraps an Upstash Redis instance (e.g. Vercel KV). */
export function upstash(redis: upstash.AtomicParameters, options?: upstash.Options): AtomicStore
export function upstash(redis: upstash.Parameters, options?: upstash.Options): Store
export function upstash(redis: upstash.Parameters, options?: upstash.Options): Store {
  return from(
    {
      async get(key: string) {
        return unwrap(await redis.get(key)) as any
      },
      async put(key: string, value: unknown, options?: PutOptions) {
        const { expires, stored } = toStored(value, options)
        if (expires === undefined) await redis.set(key, stored)
        else await redis.set(key, stored, { px: Math.ceil(options!.ttlMs!) })
      },
      async delete(key: string) {
        await redis.del(key)
      },
      ...(redis.update
        ? {
            update: ((key: string, fn: (current: unknown) => Change<unknown, unknown>) =>
              redis.update!(key, (current) => {
                const change = fn(unwrap(current))
                return change.op === 'set' ? { ...change, value: escape(change.value) } : change
              })) as Update,
          }
        : {}),
    },
    options,
  )
}

export declare namespace upstash {
  export type Options = {
    /** Prefix prepended to every backing store key. */
    keyPrefix?: string | undefined
  }

  export type Parameters = {
    get: (key: string) => Promise<unknown>
    /** Writes `value`; `options.px` (milliseconds), for values put with {@link PutOptions.ttlMs}, lets Redis reclaim them. */
    set: (key: string, value: unknown, options?: { px: number }) => Promise<unknown>
    del: (key: string) => Promise<unknown>
    update?: <result>(
      key: string,
      fn: (current: unknown | null) => Change<unknown, result>,
    ) => Promise<result>
  }

  export type AtomicParameters = Omit<Parameters, 'update'> & {
    update: NonNullable<Parameters['update']>
  }
}
