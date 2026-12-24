import { DatabaseSync } from 'node:sqlite'

import { PGlite } from '@electric-sql/pglite'
import { afterEach, describe, expect, test, vi } from 'vp/test'

import { never, type OwnExpiryOptions, ownExpiry } from './internal/expiring.js'
import * as Store from './Store.js'

const nested = {
  name: 'alice',
  scores: [1, 2, 3],
  meta: { active: true, tags: ['a', 'b'] },
}

function applyChange<value, result>(
  map: Map<string, value>,
  key: string,
  change: Store.Change<value, result>,
) {
  if (change.op === 'set') map.set(key, change.value)
  if (change.op === 'delete') map.delete(key)
  return change.result
}

function fakeStringKv() {
  const map = new Map<string, string>()
  return {
    async get(key: string) {
      return map.get(key) ?? null
    },
    async put(key: string, value: string) {
      map.set(key, value)
    },
    async delete(key: string) {
      map.delete(key)
    },
    async update<result>(
      key: string,
      fn: (current: string | null) => Store.Change<string, result>,
    ) {
      return applyChange(map, key, fn(map.get(key) ?? null))
    },
  }
}

function fakeUnknownKv() {
  const map = new Map<string, unknown>()
  return {
    async get(key: string) {
      return map.get(key) ?? null
    },
    async set(key: string, value: unknown) {
      map.set(key, value)
    },
    async del(key: string) {
      map.delete(key)
    },
    async update<result>(
      key: string,
      fn: (current: unknown | null) => Store.Change<unknown, result>,
    ) {
      return applyChange(map, key, fn(map.get(key) ?? null))
    },
  }
}

function fakeTryClaim(seen?: string[]) {
  const claimed = new Set<string>()
  return async (key: string, _expires: number) => {
    seen?.push(key)
    if (claimed.has(key)) return false
    claimed.add(key)
    return true
  }
}

function fakeDurableObjectNamespace() {
  const objects = new Map<string, Store.DurableObjectStore>()
  const queues = new Map<string, Promise<unknown>>()
  return {
    idFromName: (name: string) => name,
    get(id: string) {
      let object = objects.get(id)
      if (!object) {
        const map = new Map<string, unknown>()
        object = new Store.DurableObjectStore({
          storage: {
            async get(key: string) {
              return structuredClone(map.get(key))
            },
            async put(key: string, value: unknown) {
              map.set(key, structuredClone(value))
            },
            async delete(key: string) {
              return map.delete(key)
            },
          },
        })
        objects.set(id, object)
      }
      const target = object
      // Serialize calls per object, as a Durable Object's input gate does.
      const queue = <result>(run: () => Promise<result>) => {
        const response = (queues.get(id) ?? Promise.resolve()).then(run)
        queues.set(
          id,
          response.catch(() => {}),
        )
        return response
      }
      // RPC arguments and results are structured clones.
      const rpc =
        (
          method:
            | 'storeGet'
            | 'storePut'
            | 'storeDelete'
            | 'storeSwap'
            | 'storeClaim'
            | 'storeReleaseClaim'
            | 'storeClaimOwned',
        ) =>
        (...args: unknown[]) =>
          queue(async () =>
            structuredClone(
              await (target[method] as Function).apply(target, structuredClone(args)),
            ),
          )
      return {
        fetch(input: string, init: RequestInit) {
          return queue(() => target.fetch(new Request(input, init)))
        },
        storeGet: rpc('storeGet'),
        storePut: rpc('storePut'),
        storeDelete: rpc('storeDelete'),
        storeSwap: rpc('storeSwap'),
        storeClaim: rpc('storeClaim'),
        storeClaimOwned: rpc('storeClaimOwned'),
        storeReleaseClaim: rpc('storeReleaseClaim'),
      }
    },
  }
}

describe.each([
  { label: 'memory', create: () => Store.memory() },
  { label: 'cloudflare', create: () => Store.cloudflare(fakeStringKv()) },
  { label: 'durableObject', create: () => Store.durableObject(fakeDurableObjectNamespace()) },
  {
    label: 'durableObject (rpc)',
    create: () => Store.durableObject(fakeDurableObjectNamespace(), { transport: 'rpc' }),
  },
  {
    label: 'durableObject (rpc, native)',
    create: () =>
      Store.durableObject(fakeDurableObjectNamespace(), { encoding: 'native', transport: 'rpc' }),
  },
  { label: 'postgres', create: () => pgliteStore() },
  { label: 'sqlite', create: () => Store.sqlite(new DatabaseSync(':memory:')) },
  {
    label: 'redis',
    create: () => {
      const kv = fakeStringKv()
      return Store.redis({
        get: kv.get,
        set: kv.put,
        del: (key) => kv.delete(key),
      })
    },
  },
  {
    label: 'upstash',
    create: () => {
      const kv = fakeUnknownKv()
      return Store.upstash({
        get: kv.get,
        set: kv.set,
        del: kv.del,
      })
    },
  },
])('$label', ({ create }) => {
  test('roundtrip', async () => {
    const store = create()
    await store.put('k', nested)
    expect(await store.get('k')).toEqual(nested)
  })

  test('get missing key returns null', async () => {
    const store = create()
    expect(await store.get('missing')).toBeNull()
  })

  test('delete removes key', async () => {
    const store = create()
    await store.put('k', 'value')
    await store.delete('k')
    expect(await store.get('k')).toBeNull()
  })

  test('put overwrites existing value', async () => {
    const store = create()
    await store.put('k', 'first')
    await store.put('k', 'second')
    expect(await store.get('k')).toBe('second')
  })

  describe('put with ttlMs', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    test('reads as missing once the value expires', async () => {
      vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
      const store = create()
      await store.put('k', nested, { ttlMs: 1_000 })
      expect(await store.get('k')).toEqual(nested)
      vi.setSystemTime(Date.now() + 999)
      expect(await store.get('k')).toEqual(nested)
      vi.setSystemTime(Date.now() + 1)
      expect(await store.get('k')).toBeNull()
    })

    test('a later put without ttlMs replaces the expiry', async () => {
      vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
      const store = create()
      await store.put('k', 'first', { ttlMs: 1_000 })
      await store.put('k', 'second')
      vi.setSystemTime(Date.now() + 60_000)
      expect(await store.get('k')).toBe('second')
    })

    test('update sees an expired value as missing and a live one as its value', async () => {
      vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
      const created = create()
      if (!('update' in created)) return
      const store = created as Store.AtomicStore
      await store.put('k', { count: 1 }, { ttlMs: 1_000 })
      expect(await store.update('k', (current) => ({ op: 'noop', result: current }))).toEqual({
        count: 1,
      })
      vi.setSystemTime(Date.now() + 1_000)
      const result = await store.update('k', (current) => ({
        op: 'set',
        value: { count: 2 },
        result: current,
      }))
      expect(result).toBeNull()
      vi.setSystemTime(Date.now() + 60_000)
      expect(await store.get('k')).toEqual({ count: 2 })
    })

    test('rejects a ttlMs that is not a positive finite number', async () => {
      const store = create()
      for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY])
        await expect(store.put('k', 'value', { ttlMs })).rejects.toThrow('`ttlMs` must be')
      expect(await store.get('k')).toBeNull()
    })

    test('a value shaped like an expiring record reads back as written', async () => {
      vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
      const store = create()
      const expired = { expires: 0, type: 'mppx:expiring', value: 'inner' }
      const live = { expires: Date.now() + 60_000, type: 'mppx:expiring', value: 'inner' }
      await store.put('expired', expired)
      await store.put('live', live)
      await store.put('ttl', expired, { ttlMs: 1_000 })
      expect(await store.get('expired')).toEqual(expired)
      expect(await store.get('live')).toEqual(live)
      expect(await store.get('ttl')).toEqual(expired)
      vi.setSystemTime(Date.now() + 1_000)
      expect(await store.get('ttl')).toBeNull()
      expect(await store.get('expired')).toEqual(expired)
    })
  })
})

describe.each([
  { label: 'memory', create: () => Store.memory() },
  { label: 'cloudflare (update)', create: () => Store.cloudflare(fakeStringKv()) },
  { label: 'durableObject', create: () => Store.durableObject(fakeDurableObjectNamespace()) },
  {
    label: 'durableObject (rpc, native)',
    create: () =>
      Store.durableObject(fakeDurableObjectNamespace(), { encoding: 'native', transport: 'rpc' }),
  },
  { label: 'postgres', create: () => pgliteStore() },
  { label: 'sqlite', create: () => Store.sqlite(new DatabaseSync(':memory:')) },
  {
    label: 'upstash (update)',
    create: () => Store.upstash(fakeUnknownKv()),
  },
])('$label update of a value shaped like an expiring record', ({ create }) => {
  test('reads and writes it as written', async () => {
    const store = create()
    const value = { expires: 0, type: 'mppx:expiring', value: 'inner' }
    await store.update('k', () => ({ op: 'set', result: undefined, value }))
    expect(await store.get('k')).toEqual(value)
    expect(await store.update('k', (current) => ({ op: 'noop', result: current }))).toEqual(value)
    await store.put('p', value)
    expect(await store.update('p', (current) => ({ op: 'noop', result: current }))).toEqual(value)
  })
})

describe.each([
  { label: 'memory', create: () => Store.memory() },
  { label: 'cloudflare (update)', create: () => Store.cloudflare(fakeStringKv()) },
  { label: 'durableObject', create: () => Store.durableObject(fakeDurableObjectNamespace()) },
  {
    label: 'durableObject (rpc, native)',
    create: () =>
      Store.durableObject(fakeDurableObjectNamespace(), { encoding: 'native', transport: 'rpc' }),
  },
  { label: 'postgres', create: () => pgliteStore() },
  { label: 'sqlite', create: () => Store.sqlite(new DatabaseSync(':memory:')) },
  {
    label: 'upstash (update)',
    create: () => Store.upstash(fakeUnknownKv()),
  },
])('$label tryClaim after put with ttlMs', ({ create }) => {
  afterEach(() => {
    vi.useRealTimers()
  })

  test('claims a key only once its value expired', async () => {
    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] })
    const store = create()
    await store.put('k', 'value', { ttlMs: 1_000 })
    expect(await Store.tryClaim(store, 'k', Date.now() + 60_000)).toBe(false)
    vi.setSystemTime(Date.now() + 1_000)
    const expires = Date.now() + 60_000
    expect(await Store.tryClaim(store, 'k', expires)).toBe(true)
    expect(await store.get('k')).toEqual({ expires, type: 'mppx:replay' })
  })
})

describe('put with ttlMs sets the backend expiry', () => {
  test('cloudflare passes expirationTtl in whole seconds, at least 60', async () => {
    const kv = fakeStringKv()
    const put = vi.spyOn(kv, 'put')
    const store = Store.cloudflare(kv)
    await store.put('a', 'value')
    await store.put('b', 'value', { ttlMs: 1_500 })
    await store.put('c', 'value', { ttlMs: 90_001 })
    expect(put.mock.calls.map((call) => call.slice(2))).toEqual([
      [],
      [{ expirationTtl: 60 }],
      [{ expirationTtl: 91 }],
    ])
  })

  test('redis sets a value with its expiry in one psetex, and clears it with a plain set', async () => {
    const kv = fakeStringKv()
    const expiries = new Map<string, number>()
    const set = vi.fn(async (key: string, value: string) => {
      expiries.delete(key)
      await kv.put(key, value)
    })
    const psetex = vi.fn(async (key: string, milliseconds: number, value: string) => {
      expiries.set(key, milliseconds)
      await kv.put(key, value)
    })
    const store = Store.redis({ get: kv.get, set, del: kv.delete, psetex })
    await store.put('a', 'value')
    expect(psetex).not.toHaveBeenCalled()
    await store.put('b', 'value', { ttlMs: 1_499.5 })
    // One command: no separate expiry a concurrent write of the key could take on.
    expect(set).toHaveBeenCalledTimes(1)
    expect(psetex).toHaveBeenCalledWith('b', 1_500, expect.any(String))
    expect(await store.get('b')).toBe('value')
    // A later put without ttlMs drops the earlier expiry.
    await store.put('b', 'newer')
    expect(expiries.has('b')).toBe(false)
    expect(await store.get('b')).toBe('newer')
  })

  test('upstash passes px to set', async () => {
    const kv = fakeUnknownKv()
    const set = vi.spyOn(kv, 'set')
    const store = Store.upstash(kv)
    await store.put('a', 'value')
    await store.put('b', 'value', { ttlMs: 1_500 })
    expect(set.mock.calls.map((call) => call.slice(2))).toEqual([[], [{ px: 1_500 }]])
    expect(await store.get('b')).toBe('value')
  })

  test('sql writes the expiry to the expires column, so expired rows can be swept', async () => {
    const database = new DatabaseSync(':memory:')
    const store = Store.sqlite(database)
    const now = Date.now()
    await store.put('a', 'value')
    await store.put('b', 'value', { ttlMs: 1_000 })
    const rows = database.prepare('SELECT key, expires FROM mppx_store ORDER BY key').all() as {
      key: string
      expires: number | null
    }[]
    expect(rows[0]).toEqual({ key: 'a', expires: null })
    expect(rows[1]!.expires).toBeGreaterThanOrEqual(now + 1_000)
    database.prepare('DELETE FROM mppx_store WHERE expires <= ?').run(rows[1]!.expires)
    expect(await store.get('a')).toBe('value')
    expect(database.prepare('SELECT key FROM mppx_store').all()).toEqual([{ key: 'a' }])
  })

  test('sql leaves the expires column empty for a value shaped like an expiring record', async () => {
    const database = new DatabaseSync(':memory:')
    const store = Store.sqlite(database)
    await store.put('a', { expires: 0, type: 'mppx:expiring', value: 'inner' })
    expect(database.prepare('SELECT expires FROM mppx_store').all()).toEqual([{ expires: null }])
  })

  test('keyPrefix passes the options on', async () => {
    const backing = Store.memory()
    const put = vi.spyOn(backing, 'put')
    const store = Store.from(backing, { keyPrefix: 'tenant:' })
    await store.put('a', 'value')
    await store.put('b', 'value', { ttlMs: 1_000 })
    expect(put.mock.calls).toEqual([
      ['tenant:a', 'value'],
      ['tenant:b', 'value', { ttlMs: 1_000 }],
    ])
  })
})

describe('keyPrefix', () => {
  test('scopes get, put, and delete to prefixed backing keys', async () => {
    const backing = Store.memory()
    const store = Store.from(backing, { keyPrefix: 'tenant:' })

    await store.put('k', nested)
    expect(await backing.get('tenant:k')).toEqual(nested)
    expect(await backing.get('k')).toBeNull()
    expect(await store.get('k')).toEqual(nested)

    await store.delete('k')
    expect(await backing.get('tenant:k')).toBeNull()
  })

  test('scopes atomic update to prefixed backing keys', async () => {
    const backing = Store.memory()
    const store = Store.from(backing, { keyPrefix: 'tenant:' })

    const result = await store.update('k', (current) => {
      expect(current).toBeNull()
      return { op: 'set', value: { count: 1 }, result: 'created' as const }
    })

    expect(result).toBe('created')
    expect(await backing.get('tenant:k')).toEqual({ count: 1 })
    expect(await backing.get('k')).toBeNull()
  })

  test('scopes optimized tryClaim to prefixed backing keys', async () => {
    const backing = Store.memory()
    const store = Store.from(backing, { keyPrefix: 'tenant:' })
    const expires = Date.now() + 60_000

    expect(await Store.tryClaim(store, 'k', expires)).toBe(true)
    expect(await Store.tryClaim(store, 'k', expires)).toBe(false)
    expect(await backing.get('tenant:k')).toEqual({ expires, type: 'mppx:replay' })
    expect(await backing.get('k')).toBeNull()
  })

  test('returns the original store when keyPrefix is empty', () => {
    const backing = Store.memory()
    expect(Store.from(backing, { keyPrefix: '' })).toBe(backing)
  })

  test('reuses wrappers for the same backing store and prefix', () => {
    const backing = Store.memory()
    expect(Store.from(backing, { keyPrefix: 'tenant:' })).toBe(
      Store.from(backing, { keyPrefix: 'tenant:' }),
    )
    expect(Store.from(backing, { keyPrefix: 'other:' })).not.toBe(
      Store.from(backing, { keyPrefix: 'tenant:' }),
    )
  })

  test('constructs memory stores with a keyPrefix', async () => {
    const store = Store.memory({ keyPrefix: 'tenant:' })
    await store.put('k', 'value')
    expect(await store.get('k')).toBe('value')
  })

  test('constructs adapter stores with a keyPrefix', async () => {
    const cloudflareKv = fakeStringKv()
    const cloudflare = Store.cloudflare(cloudflareKv, { keyPrefix: 'tenant:' })
    await cloudflare.put('k', 'value')
    expect(await cloudflareKv.get('tenant:k')).not.toBeNull()
    expect(await cloudflareKv.get('k')).toBeNull()

    const redisKv = fakeStringKv()
    const redis = Store.redis(
      {
        get: redisKv.get,
        set: redisKv.put,
        del: redisKv.delete,
      },
      { keyPrefix: 'tenant:' },
    )
    await redis.put('k', 'value')
    expect(await redisKv.get('tenant:k')).not.toBeNull()
    expect(await redisKv.get('k')).toBeNull()

    const upstashKv = fakeUnknownKv()
    const upstash = Store.upstash(upstashKv, { keyPrefix: 'tenant:' })
    await upstash.put('k', 'value')
    expect(await upstashKv.get('tenant:k')).toBe('value')
    expect(await upstashKv.get('k')).toBeNull()
  })
})

describe('tryClaim', () => {
  test('rejects owned claims before using an unmigrated custom store', async () => {
    const backing = Store.memory()
    const { releaseClaim: _, ...store } = backing
    const expires = Date.now() + 60_000
    expect(() => Store.tryClaim(store, 'k', expires, 'attempt')).toThrow(
      'Migrate the store before use',
    )
    expect(await store.get('k')).toBeNull()
    await expect(Store.releaseClaim(store, 'k', 'attempt')).rejects.toThrow(
      'Migrate the store before use',
    )
    expect(await Store.tryClaim(store, 'k', expires)).toBe(true)
  })

  test('fallback releases only matching owners', async () => {
    const store = Store.cloudflare(fakeStringKv())
    const expires = Date.now() + 60_000
    expect(await Store.tryClaim(store, 'k', expires, 'first')).toBe(true)
    await Store.releaseClaim(store, 'k', 'other')
    expect(await Store.tryClaim(store, 'k', expires)).toBe(false)
    await Store.releaseClaim(store, 'k', 'first')
    expect(await Store.tryClaim(store, 'k', expires, 'second')).toBe(true)
  })

  test('old Durable Object endpoints fail before recording an owned claim', async () => {
    const backing = fakeDurableObjectNamespace()
    const store = Store.durableObject({
      ...backing,
      get(id) {
        const target = backing.get(id)
        return {
          async fetch(input, init) {
            const body = JSON.parse(init.body as string)
            if (body.op === 'claimOwned') return new Response('Unknown operation', { status: 400 })
            return target.fetch(input, init)
          },
        }
      },
    })
    await expect(Store.tryClaim(store, 'k', Date.now() + 60_000, 'attempt')).rejects.toThrow('400')
    expect(await store.get('k')).toBeNull()
    expect(await Store.tryClaim(store, 'k', Date.now() + 60_000)).toBe(true)
  })

  test('uses an adapter fast path when available', async () => {
    const backing = Store.memory()
    const optimized = backing.tryClaim!
    let calls = 0
    const store = {
      ...backing,
      tryClaim(key: string, expires: number) {
        calls++
        return optimized(key, expires)
      },
    }
    const expires = Date.now() + 60_000

    expect(await Store.tryClaim(store, 'k', expires)).toBe(true)
    expect(await Store.tryClaim(store, 'k', expires)).toBe(false)
    expect(await store.get('k')).toEqual({ expires, type: 'mppx:replay' })
    expect(calls).toBe(2)
  })

  test('falls back to atomic update and replaces expired claims', async () => {
    const store = Store.cloudflare(fakeStringKv())
    expect(store.tryClaim).toBeUndefined()
    const expires = Date.now() + 60_000

    await store.put('k', { expires: Date.now() - 1, type: 'mppx:replay' })
    expect(await Store.tryClaim(store, 'k', expires)).toBe(true)
    expect(await Store.tryClaim(store, 'k', expires)).toBe(false)
    expect(await store.get('k')).toEqual({ expires, type: 'mppx:replay' })
  })

  test('preserves legacy replay markers as consumed', async () => {
    const store = Store.memory()
    await store.put('k', Date.now() - 60_000)

    expect(await Store.tryClaim(store, 'k', Date.now() + 60_000)).toBe(false)
  })

  test('composes a Redis-native claim with the adapter', async () => {
    const kv = fakeStringKv()
    let updateCalls = 0
    const store = Store.from({
      ...Store.redis({
        get: kv.get,
        set: kv.put,
        del: kv.delete,
        update: (key, fn) => {
          updateCalls++
          return kv.update(key, fn)
        },
      }),
      tryClaim: fakeTryClaim(),
    })
    const expires = Date.now() + 60_000

    expect(await Store.tryClaim(store, 'k', expires)).toBe(true)
    expect(await Store.tryClaim(store, 'k', expires)).toBe(false)
    expect(updateCalls).toBe(0)
  })

  test('composes an Upstash-native claim with the adapter', async () => {
    const store = Store.from({
      ...Store.upstash(fakeUnknownKv()),
      tryClaim: fakeTryClaim(),
    })
    const expires = Date.now() + 60_000

    expect(await Store.tryClaim(store, 'k', expires)).toBe(true)
    expect(await Store.tryClaim(store, 'k', expires)).toBe(false)
  })

  test('prefixes a composed native claim', async () => {
    const kv = fakeStringKv()
    const seen: string[] = []
    const store = Store.from(
      {
        ...Store.redis({
          get: kv.get,
          set: kv.put,
          del: kv.delete,
          update: kv.update,
        }),
        tryClaim: fakeTryClaim(seen),
      },
      { keyPrefix: 'p:' },
    )

    expect(await Store.tryClaim(store, 'k', Date.now() + 60_000)).toBe(true)
    expect(seen).toEqual(['p:k'])
  })
})

describe('json roundtrip behavior', () => {
  test('cloudflare json-roundtrips nested objects', async () => {
    const store = Store.cloudflare(fakeStringKv())
    const value = { a: [1, { b: 'c' }], d: null }
    await store.put('k', value)
    expect(await store.get('k')).toEqual(value)
  })

  test('cloudflare roundtrips BigInt values', async () => {
    const store = Store.cloudflare(fakeStringKv())
    const value = { amount: 1000000000000000000n, nested: { big: 42n } }
    await store.put('k', value)
    expect(await store.get('k')).toEqual(value)
  })

  test('memory json-roundtrips nested objects', async () => {
    const store = Store.memory()
    const value = { a: [1, { b: 'c' }], d: null }
    await store.put('k', value)
    expect(await store.get('k')).toEqual(value)
  })

  test('memory roundtrips BigInt values', async () => {
    const store = Store.memory()
    const value = { amount: 1000000000000000000n, nested: { big: 42n } }
    await store.put('k', value)
    expect(await store.get('k')).toEqual(value)
  })

  test('redis json-roundtrips nested objects', async () => {
    const kv = fakeStringKv()
    const store = Store.redis({
      get: kv.get,
      set: kv.put,
      del: (key) => kv.delete(key),
    })
    const value = { a: [1, { b: 'c' }], d: null }
    await store.put('k', value)
    expect(await store.get('k')).toEqual(value)
  })

  test('redis roundtrips BigInt values', async () => {
    const kv = fakeStringKv()
    const store = Store.redis({
      get: kv.get,
      set: kv.put,
      del: (key) => kv.delete(key),
    })
    const value = { amount: 1000000000000000000n, nested: { big: 42n } }
    await store.put('k', value)
    expect(await store.get('k')).toEqual(value)
  })

  test('upstash passes values through without json serialization', async () => {
    const kv = fakeUnknownKv()
    const store = Store.upstash({
      get: kv.get,
      set: kv.set,
      del: kv.del,
    })
    const value = { a: 1 }
    await store.put('k', value)
    // upstash store does not JSON-serialize; the fake map holds the original reference
    expect(await kv.get('k')).toBe(value)
  })

  test('memory update can noop, set, and delete with typed results', async () => {
    const store = Store.memory()

    const inserted = await store.update('k', (current) => {
      expect(current).toBeNull()
      return { op: 'set', value: { count: 1 }, result: 'inserted' as const }
    })
    const preserved = await store.update('k', (current) => {
      expect(current).toEqual({ count: 1 })
      return { op: 'noop', result: 'unchanged' as const }
    })
    const deleted = await store.update('k', (current) => {
      expect(current).toEqual({ count: 1 })
      return { op: 'delete', result: 'removed' as const }
    })

    expect(inserted).toBe('inserted')
    expect(preserved).toBe('unchanged')
    expect(deleted).toBe('removed')
    expect(await store.get('k')).toBeNull()
  })

  test('cloudflare update adapts JSON values through the wrapper', async () => {
    const kv = fakeStringKv()
    const store = Store.cloudflare(kv)

    await store.put('k', { count: 1 })
    const result = await store.update('k', (current) => {
      expect(current).toEqual({ count: 1 })
      return {
        op: 'set',
        value: { count: (current as { count: number }).count + 1 },
        result: 'updated' as const,
      }
    })

    expect(result).toBe('updated')
    expect(await store.get('k')).toEqual({ count: 2 })
  })

  test('redis update adapts JSON values through the wrapper', async () => {
    const kv = fakeStringKv()
    const store = Store.redis({
      get: kv.get,
      set: kv.put,
      del: (key) => kv.delete(key),
      update: kv.update,
    })

    await store.put('k', { count: 1 })
    const result = await store.update('k', (current) => {
      expect(current).toEqual({ count: 1 })
      return {
        op: 'set',
        value: { count: (current as { count: number }).count + 1 },
        result: 'updated' as const,
      }
    })

    expect(result).toBe('updated')
    expect(await store.get('k')).toEqual({ count: 2 })
  })

  test('upstash update passes values through the wrapper', async () => {
    const kv = fakeUnknownKv()
    const store = Store.upstash({
      get: kv.get,
      set: kv.set,
      del: kv.del,
      update: kv.update,
    })

    await store.put('k', { count: 1 })
    const result = await store.update('k', (current) => {
      expect(current).toEqual({ count: 1 })
      return {
        op: 'set',
        value: { count: (current as { count: number }).count + 1 },
        result: 'updated' as const,
      }
    })

    expect(result).toBe('updated')
    expect(await store.get('k')).toEqual({ count: 2 })
  })

  test('upstash update passes through unencoded values', async () => {
    const kv = fakeUnknownKv()
    const store = Store.upstash(kv)

    await store.put('k', { count: 1 })
    const result = await store.update!('k', (current) => {
      expect(current).toEqual({ count: 1 })
      return { op: 'set', value: { count: (current as { count: number }).count + 1 }, result: 2 }
    })

    expect(result).toBe(2)
    expect(await kv.get('k')).toEqual({ count: 2 })
  })
})

/** node:sqlite behind better-sqlite3's API: all() throws on statements that return no rows. */
function betterSqlite3Like() {
  const db = new DatabaseSync(':memory:')
  return {
    prepare(text: string) {
      const statement = db.prepare(text)
      const reader = statement.columns().length > 0
      return {
        reader,
        all(...params: never[]) {
          if (!reader) throw new TypeError('This statement does not return data. Use run() instead')
          return statement.all(...params)
        },
        run: (...params: never[]) => statement.run(...params),
      }
    },
  }
}

let pglite: PGlite | undefined
let tables = 0

/** A Postgres store on a fresh table of one shared in-process PGlite database. */
function pgliteStore(options?: Store.sql.Options) {
  pglite ??= new PGlite()
  return Store.postgres(pglite, { table: `mppx_store_${++tables}`, ...options })
}

describe.each([
  { label: 'memory', create: (options?: Store.Options) => Store.memory(options) },
  {
    label: 'durableObject',
    create: (options?: Store.Options) => Store.durableObject(fakeDurableObjectNamespace(), options),
  },
  {
    label: 'durableObject (rpc, native)',
    create: (options?: Store.Options) =>
      Store.durableObject(fakeDurableObjectNamespace(), {
        ...options,
        encoding: 'native',
        transport: 'rpc',
      }),
  },
  { label: 'postgres (PGlite)', create: (options?: Store.Options) => pgliteStore(options) },
  {
    label: 'sqlite (node:sqlite)',
    create: (options?: Store.Options) => Store.sqlite(new DatabaseSync(':memory:'), options),
  },
  {
    label: 'sqlite (better-sqlite3 API)',
    create: (options?: Store.Options) => Store.sqlite(betterSqlite3Like(), options),
  },
])('atomic: $label', ({ create }) => {
  test('round-trips values with bigints', async () => {
    const store = create()
    await store.put('k', { amount: 123456789012345678901234567890n, nested })
    expect(await store.get('k')).toEqual({ amount: 123456789012345678901234567890n, nested })
  })

  test('update stays atomic under concurrent writers', async () => {
    const store = create()
    const results = await Promise.all(
      Array.from({ length: 50 }, () =>
        store.update('counter', (current) => {
          const value = ((current as number | null) ?? 0) + 1
          return { op: 'set', value, result: value }
        }),
      ),
    )
    expect(results.toSorted((a, b) => a - b)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1))
    expect(await store.get('counter')).toBe(50)
  })

  test('update supports noop and delete', async () => {
    const store = create()
    expect(await store.update('k', () => ({ op: 'noop', result: 'none' }))).toBe('none')
    expect(await store.get('k')).toBeNull()
    await store.put('k', 1)
    expect(await store.update('k', () => ({ op: 'noop', result: 'kept' }))).toBe('kept')
    expect(await store.get('k')).toBe(1)
    expect(await store.update('k', () => ({ op: 'delete', result: 'gone' }))).toBe('gone')
    expect(await store.get('k')).toBeNull()
    expect(await store.update('k', () => ({ op: 'delete', result: 'absent' }))).toBe('absent')
  })

  test('releases only the owned claim through a key prefix', async () => {
    const store = create({ keyPrefix: 'owned:' })
    const expires = Date.now() + 60_000
    expect(await Store.tryClaim(store, 'key', expires, 'first')).toBe(true)
    await Store.releaseClaim(store, 'key', 'second')
    expect(await Store.tryClaim(store, 'key', expires)).toBe(false)
    await Store.releaseClaim(store, 'key', 'first')
    expect(await Store.tryClaim(store, 'key', expires, 'second')).toBe(true)
    await Store.releaseClaim(store, 'key', 'first')
    expect(await Store.tryClaim(store, 'key', expires)).toBe(false)
    await Store.releaseClaim(store, 'key', 'second')
    expect(await Store.tryClaim(store, 'key', expires)).toBe(true)
    await Store.releaseClaim(store, 'key', 'second')
    expect(await Store.tryClaim(store, 'key', expires, 'third')).toBe(false)
  })

  test('tryClaim records a key once across concurrent claims', async () => {
    const store = create()
    const expires = Date.now() + 60_000
    const results = await Promise.all(
      Array.from({ length: 20 }, () => Store.tryClaim(store, 'nonce', expires)),
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await store.get('nonce')).toEqual({ expires, type: 'mppx:replay' })
    expect(await Store.tryClaim(store, 'past', Date.now() - 1)).toBe(false)
  })

  test('tryClaim replaces expired markers, from put or from update', async () => {
    const store = create()
    const expires = Date.now() + 60_000
    await store.put('put', { expires: Date.now() - 1, type: 'mppx:replay' })
    await store.update('updated', () => ({
      op: 'set',
      value: { expires: Date.now() - 1, type: 'mppx:replay' },
      result: undefined,
    }))
    expect(await Store.tryClaim(store, 'put', expires)).toBe(true)
    expect(await Store.tryClaim(store, 'updated', expires)).toBe(true)
    expect(await Store.tryClaim(store, 'put', expires)).toBe(false)
  })

  test('tryClaim keeps live markers and other values', async () => {
    const store = create()
    const expires = Date.now() + 60_000
    await store.put('live', { expires: Date.now() + 30_000, type: 'mppx:replay' })
    await store.put('legacy', Date.now() - 60_000)
    await store.put('other', { expires: Date.now() - 1, type: 'something-else' })
    expect(await Store.tryClaim(store, 'live', expires)).toBe(false)
    expect(await Store.tryClaim(store, 'legacy', expires)).toBe(false)
    expect(await Store.tryClaim(store, 'other', expires)).toBe(false)
    expect(await store.get('other')).toEqual({
      expires: expect.any(Number),
      type: 'something-else',
    })
  })

  test('applies keyPrefix', async () => {
    const store = create({ keyPrefix: 'tenant:' })
    await store.put('k', 'value')
    expect(await store.get('k')).toBe('value')
    expect(await Store.tryClaim(store, 'n', Date.now() + 60_000)).toBe(true)
    expect(await Store.tryClaim(store, 'n', Date.now() + 60_000)).toBe(false)
  })
})

describe('memory', () => {
  /** A memory store and the entry count of the largest `Map` it holds. */
  function memory() {
    const maps: Map<unknown, unknown>[] = []
    vi.stubGlobal(
      'Map',
      class extends Map<unknown, unknown> {
        constructor(entries?: Iterable<readonly [unknown, unknown]> | null) {
          super(entries)
          maps.push(this)
        }
      },
    )
    try {
      const store = Store.memory()
      return { size: () => Math.max(0, ...maps.map((map) => map.size)), store }
    } finally {
      vi.unstubAllGlobals()
    }
  }

  /** Freezes `Date.now()` until the test ends and returns a function that moves it forward. */
  function clock() {
    let now = Date.now()
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    return (ms: number) => (now += ms)
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  test('drops an expired claim when its key is read', async () => {
    const advance = clock()
    const { size, store } = memory()
    expect(await Store.tryClaim(store, 'k', Date.now() + 1_000, 'owner')).toBe(true)
    advance(1_000)
    expect(await store.get('k')).toBeNull()
    expect(size()).toBe(0)
    expect(await Store.tryClaim(store, 'k', Date.now() + 1_000)).toBe(true)
  })

  test('sweeps expired claims as later writes land', async () => {
    const advance = clock()
    const { size, store } = memory()
    for (let index = 0; index < 100; index++)
      expect(await Store.tryClaim(store, `old:${index}`, Date.now() + 1_000)).toBe(true)
    advance(1_000)
    for (let index = 0; index < 100; index++)
      expect(await Store.tryClaim(store, `new:${index}`, Date.now() + 60_000)).toBe(true)
    expect(size()).toBe(100)
    for (let index = 0; index < 100; index++)
      expect(await Store.tryClaim(store, `new:${index}`, Date.now() + 60_000)).toBe(false)
  })

  test('claims that never expire do not hold back the sweep of ones that do', async () => {
    const advance = clock()
    const { size, store } = memory()
    for (let index = 0; index < 1_000; index++)
      expect(await Store.tryClaim(store, `kept:${index}`, never)).toBe(true)
    for (let index = 0; index < 10; index++)
      expect(await Store.tryClaim(store, `old:${index}`, Date.now() + 1_000)).toBe(true)
    advance(1_000)
    for (let index = 0; index < 100; index++)
      expect(await Store.tryClaim(store, `new:${index}`, Date.now() + 60_000)).toBe(true)
    // The expired claims are gone, and the ones that never expire are all still held.
    expect(size()).toBe(1_100)
    expect(await Store.tryClaim(store, 'kept:0', Date.now() + 60_000)).toBe(false)
    expect(await Store.tryClaim(store, 'kept:999', Date.now() + 60_000)).toBe(false)
  })

  test('keeps values that are not claims through the sweep', async () => {
    const advance = clock()
    const { store } = memory()
    await store.put('value', { expires: Date.now() + 1_000 })
    expect(await Store.tryClaim(store, 'replaced', Date.now() + 1_000)).toBe(true)
    await store.put('replaced', 'value')
    advance(1_000)
    for (let index = 0; index < 20; index++)
      await Store.tryClaim(store, `new:${index}`, Date.now() + 60_000)
    expect(await store.get('value')).toEqual({ expires: expect.any(Number) })
    expect(await store.get('replaced')).toBe('value')
  })
})

/** A value with every type native compare-and-swap compares, nested. */
function richValue() {
  const holes: number[] = new Array(3)
  holes[0] = 1
  holes[2] = 3
  return {
    n: 0,
    bytes: new Uint8Array([1, 2]),
    floats: new Float64Array([1.5]),
    view: new DataView(new Uint8Array([7]).buffer),
    buffer: new Uint8Array([3]).buffer,
    map: new Map<unknown, unknown>([
      ['a', { b: 1n }],
      [1, [2]],
    ]),
    set: new Set<unknown>([1, 'x', 2n]),
    date: new Date(0),
    re: /a/gi,
    holes,
    nested: [{ m: new Map([['k', new Uint8Array([9])]]) }],
  }
}

/** A DurableObjectStore on an in-memory storage that copies values as Durable Object storage does. */
function objectStore<store extends Store.DurableObjectStore = Store.DurableObjectStore>(
  Class: new (state: Store.DurableObjectStore.State) => store = Store.DurableObjectStore as never,
) {
  const map = new Map<string, unknown>()
  return new Class({
    storage: {
      async get(key: string) {
        return structuredClone(map.get(key))
      },
      async put(key: string, value: unknown) {
        map.set(key, structuredClone(value))
      },
      async delete(key: string) {
        return map.delete(key)
      },
    },
  })
}

describe('durableObject', () => {
  test('native update compares typed arrays, buffers, maps, sets, dates, regexps and holes', async () => {
    const store = Store.durableObject(fakeDurableObjectNamespace(), {
      encoding: 'native',
      maxAttempts: 1,
      transport: 'rpc',
    })
    await store.put('rich', richValue())
    const increment = () =>
      store.update('rich', (current) => {
        const value = current as ReturnType<typeof richValue>
        return { op: 'set', value: { ...value, n: value.n + 1 }, result: value.n + 1 }
      })
    expect(await increment()).toBe(1)
    expect(await increment()).toBe(2)
  })

  test('native compare-and-swap tells holes, types and contents apart', async () => {
    const holes: number[] = new Array(3)
    holes[0] = 1
    holes[2] = 3
    const shared = { x: 1 }
    const pairs: [unknown, unknown][] = [
      [holes, [1, undefined, 3]],
      [Object.assign([1], { tag: 'a' }), Object.assign([1], { tag: 'b' })],
      [Object.assign([1], { tag: 'a' }), [1]],
      [
        { a: shared, b: shared },
        { a: { x: 1 }, b: { x: 1 } },
      ],
      [new Uint8Array([1]), new Int8Array([1])],
      [new Uint8Array([1]), new Uint8Array([2])],
      [new Uint8Array([1, 2, 3]).subarray(0, 1), new Uint8Array([1, 2, 99]).subarray(0, 1)],
      [new Uint8Array([1, 1]).subarray(0, 1), new Uint8Array([1, 1]).subarray(1, 2)],
      [new Uint8Array([1]).buffer, new Uint8Array([2]).buffer],
      [new Map([[1, 'a']]), new Map([[1, 'b']])],
      [new Set([1]), new Set([2])],
      [/a/g, /a/i],
      [new Date(0), new Date(1)],
      [{ a: 1n }, { a: 1 }],
      [
        { a: 1, b: 2 },
        { b: 2, a: 1 },
      ],
      [
        new Map([
          [1, 'a'],
          [2, 'b'],
        ]),
        new Map([
          [2, 'b'],
          [1, 'a'],
        ]),
      ],
      [new Set([1, 2]), new Set([2, 1])],
      [new ArrayBuffer(1, { maxByteLength: 2 }), new ArrayBuffer(1)],
      [new ArrayBuffer(1, { maxByteLength: 2 }), new ArrayBuffer(1, { maxByteLength: 4 })],
    ]
    for (const [stored, other] of pairs) {
      const object = objectStore()
      await object.storePut('k', stored, 'native')
      expect((await object.storeSwap('k', other, 'next', 'native')).applied).toBe(false)
      expect((await object.storeSwap('k', structuredClone(stored), 'next', 'native')).applied).toBe(
        true,
      )
    }
  })

  test('native compare-and-swap compares sparse arrays by their elements, not their length', async () => {
    const sparse: number[] = []
    sparse.length = 2 ** 32 - 1
    sparse[5] = 1
    const object = objectStore()
    await object.storePut('k', sparse, 'native')
    const other = structuredClone(sparse)
    other[6] = 1
    expect((await object.storeSwap('k', other, 'next', 'native')).applied).toBe(false)
    expect((await object.storeSwap('k', structuredClone(sparse), 'next', 'native')).applied).toBe(
      true,
    )
  })

  test('native update handles cyclic values', async () => {
    const store = Store.durableObject(fakeDurableObjectNamespace(), {
      encoding: 'native',
      maxAttempts: 1,
      transport: 'rpc',
    })
    const value: { n: number; self?: unknown; list: unknown[] } = { n: 0, list: [] }
    value.self = value
    value.list.push(value, value.list)
    await store.put('cycle', value)
    const result = await store.update('cycle', (current) => {
      const next = current as typeof value
      next.n += 1
      return { op: 'set', value: next, result: next.n }
    })
    expect(result).toBe(1)
    const stored = (await store.get('cycle')) as typeof value
    expect(stored.n).toBe(1)
    expect(stored.self).toBe(stored)
  })

  test('native encoding rejects views of resizable buffers, whose length tracking it would have to probe', async () => {
    const view = new Uint8Array(new ArrayBuffer(4, { maxByteLength: 8 }))
    const store = Store.durableObject(fakeDurableObjectNamespace(), {
      encoding: 'native',
      transport: 'rpc',
    })
    await expect(store.put('k', { view })).rejects.toThrow(
      'cannot compare views of resizable ArrayBuffers',
    )
    const object = objectStore()
    await object.storePut('k', new Uint8Array(4), 'native')
    await expect(object.storeSwap('k', view, null, 'native')).rejects.toThrow(
      'cannot compare views of resizable ArrayBuffers',
    )
  })

  test('native encoding rejects errors, whose cause and stack it cannot compare', async () => {
    const store = Store.durableObject(fakeDurableObjectNamespace(), {
      encoding: 'native',
      transport: 'rpc',
    })
    await expect(
      store.put('k', { error: new Error('x', { cause: { count: 0 } }) }),
    ).rejects.toThrow('cannot compare Error values')
  })

  test('native encoding rejects values it cannot compare instead of conflicting', async () => {
    const store = Store.durableObject(fakeDurableObjectNamespace(), {
      encoding: 'native',
      transport: 'rpc',
    })
    await expect(store.put('k', { m: new Map([[{}, 1]]) })).rejects.toThrow(
      'cannot compare a Map with object keys',
    )
    await expect(
      store.update('k', () => ({ op: 'set', value: new Set([{}]), result: undefined })),
    ).rejects.toThrow('cannot compare a Set with object keys')
    // A value written directly to storage fails the swap instead of conflicting.
    const object = objectStore()
    await object.storePut('k', new Map([[{}, 1]]), 'native')
    await expect(object.storeSwap('k', new Map([[{}, 1]]), null, 'native')).rejects.toThrow(
      'cannot compare',
    )
  })

  test('rejects replayShards and replayShardVersion that are not positive integers', () => {
    for (const replayShards of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(() => Store.durableObject(fakeDurableObjectNamespace(), { replayShards })).toThrow(
        '`replayShards` must be a positive integer',
      )
    expect(() =>
      Store.durableObject(fakeDurableObjectNamespace(), { replayShards: 2, replayShardVersion: 0 }),
    ).toThrow('`replayShardVersion` must be a positive integer')
  })

  test('replay shards need a SQLite-backed object', async () => {
    const store = Store.durableObject(fakeDurableObjectNamespace(), { replayShards: 2 })
    await expect(store.tryClaim!('nonce', Date.now() + 60_000)).rejects.toThrow('SQLite-backed')
  })

  test('a replay shard releases a claim whose cleanup alarm it could not schedule', async () => {
    const db = new DatabaseSync(':memory:')
    let alarm: number | null = null
    let failAlarm = true
    const object = new Store.DurableObjectStore({
      storage: {
        get: async () => undefined,
        put: async () => {},
        delete: async () => false,
        getAlarm: async () => alarm,
        async setAlarm(time) {
          if (failAlarm) throw new Error('alarm unavailable')
          alarm = Number(time)
        },
        sql: {
          exec(query, ...bindings) {
            const rows = db.prepare(query).all(...(bindings as never[]))
            return { toArray: () => rows as Record<string, unknown>[] }
          },
        },
      },
    })
    const expires = Date.now() + 60_000
    await expect(object.claimReplay('nonce', expires)).rejects.toThrow('alarm unavailable')
    // The failed claim left nothing behind, so a retry claims the key.
    failAlarm = false
    expect(await object.claimReplay('nonce', expires)).toBe(true)
    expect(alarm).toBe(expires)
    expect(await object.claimReplay('nonce', expires)).toBe(false)
  })

  test('a replay shard schedules no alarm for a claim that never expires', async () => {
    const db = new DatabaseSync(':memory:')
    const alarms: number[] = []
    let alarm: number | null = null
    const object = new Store.DurableObjectStore({
      storage: {
        get: async () => undefined,
        put: async () => {},
        delete: async () => false,
        getAlarm: async () => alarm,
        async setAlarm(time) {
          alarm = Number(time)
          alarms.push(alarm)
        },
        sql: {
          exec(query, ...bindings) {
            const rows = db.prepare(query).all(...(bindings as never[]))
            return { toArray: () => rows as Record<string, unknown>[] }
          },
        },
      },
    })
    expect(await object.claimReplay('kept', never)).toBe(true)
    expect(alarms).toEqual([])
    expect(await object.claimReplay('kept', Date.now() + 60_000)).toBe(false)

    const expires = Date.now() + 60_000
    expect(await object.claimReplay('short', expires)).toBe(true)
    expect(alarms).toEqual([expires])
    // Once the expiring claim is cleared, the alarm is not moved to the one that never expires.
    vi.spyOn(Date, 'now').mockReturnValue(expires)
    try {
      alarm = null
      await object.alarm()
    } finally {
      vi.restoreAllMocks()
    }
    expect(alarms).toEqual([expires])
    expect(await object.claimReplay('short', Date.now() + 60_000)).toBe(true)
    expect(await object.claimReplay('kept', Date.now() + 60_000)).toBe(false)
  })

  test('fetch keeps to the store operations when a subclass has its own get, put and delete', async () => {
    class Legacy extends Store.DurableObjectStore {
      // A subclass's own methods, which the store must not call.
      async get() {
        throw new Error('subclass get')
      }
      async put() {
        throw new Error('subclass put')
      }
      async delete() {
        throw new Error('subclass delete')
      }
    }
    const object = objectStore(Legacy)
    const store = Store.durableObject({
      idFromName: (name: string) => name,
      get: () => ({ fetch: async (input, init) => object.fetch(new Request(input, init)) }),
    })
    await store.put('k', { n: 1 })
    expect(await store.get('k')).toEqual({ n: 1 })
    expect(await store.update('k', () => ({ op: 'set', value: 2, result: 'ok' }))).toBe('ok')
    await store.delete('k')
    expect(await store.get('k')).toBeNull()
  })

  test('rpc keeps a subclass static members', () => {
    class Base {
      base = true
    }
    class Parent extends Store.DurableObjectStore {
      static label = 'parent'
      static describe() {
        return this.label
      }
    }
    class Child extends Parent {
      static override label = 'child'
    }
    const Rpc = Child.rpc(Base)
    expect(Rpc.label).toBe('child')
    expect(Rpc.describe()).toBe('child')
    expect(Object.hasOwn(Rpc, 'rpc')).toBe(false)
  })

  test('rpc keeps the most-derived static and method when an ancestor made them non-configurable', () => {
    class Base {}
    class Parent extends Store.DurableObjectStore {
      static label = 'parent'
      describe() {
        return 'parent'
      }
    }
    Object.defineProperty(Parent, 'label', { configurable: false })
    Object.defineProperty(Parent.prototype, 'describe', { configurable: false })
    class Child extends Parent {
      static override label = 'child'
      override describe() {
        return 'child'
      }
    }
    const Rpc = Child.rpc(Base) as unknown as { label: string; prototype: { describe(): string } }
    expect(Rpc.label).toBe('child')
    expect(Rpc.prototype.describe()).toBe('child')
  })

  test('keeps keys named like replay shards out of shard objects', async () => {
    for (const transport of ['fetch', 'rpc'] as const) {
      const names: string[] = []
      const namespace = fakeDurableObjectNamespace()
      const store = Store.durableObject(
        {
          ...namespace,
          idFromName: (name: string) => {
            names.push(name)
            return namespace.idFromName(name)
          },
        },
        { transport },
      )
      await store.put('mppx:replay:v1:0', 1)
      expect(await store.get('mppx:replay:v1:0')).toBe(1)
      await store.put('mppx:replay:v1:x', 2)
      await store.put('mppx:key:mppx:replay:v1:0', 3)
      expect(names).toEqual([
        'mppx:key:mppx:replay:v1:0',
        'mppx:key:mppx:replay:v1:0',
        'mppx:replay:v1:x',
        'mppx:key:mppx:key:mppx:replay:v1:0',
      ])
    }
  })

  test('rejects native encoding over fetch', () => {
    expect(() => Store.durableObject(fakeDurableObjectNamespace(), { encoding: 'native' })).toThrow(
      'requires `transport: "rpc"`',
    )
  })

  test('update throws after maxAttempts conflicts without a final backoff', async () => {
    // Every swap reports a conflict.
    const namespace = {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (_input: string, init: RequestInit) =>
          Response.json(
            JSON.parse(init.body as string).op === 'swap' ? { applied: false, current: '1' } : '1',
          ),
      }),
    }
    const store = Store.durableObject(namespace, { maxAttempts: 3 })
    const setTimeout = vi.spyOn(globalThis, 'setTimeout')
    await expect(
      store.update('k', () => ({ op: 'set', value: 2, result: undefined })),
    ).rejects.toThrow('conflicted 3 times')
    // Backoffs only between attempts.
    expect(setTimeout).toHaveBeenCalledTimes(2)
    setTimeout.mockRestore()
  })
})

describe('sql', () => {
  test('cleanup cannot delete a claim replaced after its read', async () => {
    const db = new DatabaseSync(':memory:')
    let replaceOnRead = false
    const replacement = JSON.stringify({
      expires: Date.now() + 60_000,
      owner: 'second',
      type: 'mppx:replay',
    })
    const store = Store.sql({
      dialect: 'sqlite',
      async query(text, params) {
        const rows = db.prepare(text).all(...(params as never[])) as Store.sql.Row[]
        if (replaceOnRead && text.startsWith('SELECT')) {
          replaceOnRead = false
          db.prepare('UPDATE mppx_store SET value = ? WHERE key = ?').run(replacement, 'k')
        }
        return rows
      },
    })
    try {
      expect(await Store.tryClaim(store, 'k', Date.now() + 60_000, 'first')).toBe(true)
      replaceOnRead = true
      await Store.releaseClaim(store, 'k', 'first')
      expect(await store.get('k')).toEqual(JSON.parse(replacement))
      expect(await Store.tryClaim(store, 'k', Date.now() + 60_000)).toBe(false)
    } finally {
      db.close()
    }
  })

  test('direct tryClaim rejects a claim whose expiry passed while the statement ran', async () => {
    const db = new DatabaseSync(':memory:')
    let now = 1_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    const store = Store.sql({
      dialect: 'sqlite',
      async query(text, params) {
        // The clock passes the claim's expiry while the statement is in flight.
        if (text.startsWith('INSERT')) now = 2_000
        return db.prepare(text).all(...(params as never[])) as Store.sql.Row[]
      },
    })
    try {
      expect(await store.tryClaim!('nonce', 1_500)).toBe(false)
    } finally {
      nowSpy.mockRestore()
    }
  })

  test('leaves the table to migrations with createTable: false', async () => {
    await expect(pgliteStore({ createTable: false }).get('k')).rejects.toThrow()
    await expect(
      Store.sqlite(new DatabaseSync(':memory:'), { createTable: false }).get('k'),
    ).rejects.toThrow()
  })

  test('rejects table names that are not identifiers', () => {
    expect(() =>
      Store.sql({ dialect: 'sqlite', query: async () => [] }, { table: 'store; DROP TABLE x' }),
    ).toThrow('Invalid SQL store table name')
  })

  test('numbers placeholders for Postgres and keeps them for SQLite', async () => {
    const seen: Record<string, string[]> = { postgres: [], sqlite: [] }
    for (const dialect of ['postgres', 'sqlite'] as const)
      await Store.sql(
        {
          dialect,
          async query(text) {
            seen[dialect]!.push(text)
            return []
          },
        },
        { createTable: false },
      ).put('k', 1)
    expect(seen.postgres![0]).toContain('VALUES ($1, $2, $3)')
    expect(seen.sqlite![0]).toContain('VALUES (?, ?, ?)')
  })

  test('accepts Postgres clients that resolve to rows', async () => {
    const rows = [{ value: '"v"' }]
    const store = Store.postgres({ query: async () => rows }, { createTable: false })
    expect(await store.get('k')).toBe('v')
  })

  test('gives up after maxAttempts conflicts', async () => {
    const store = Store.sql(
      {
        dialect: 'sqlite',
        // Every read sees a value and every swap misses it.
        query: async (text) => (text.startsWith('SELECT') ? [{ value: '1' }] : []),
      },
      { createTable: false, maxAttempts: 2 },
    )
    const setTimeout = vi.spyOn(globalThis, 'setTimeout')
    await expect(
      store.update('k', () => ({ op: 'set', value: 2, result: undefined })),
    ).rejects.toThrow('conflicted 2 times')
    // One backoff between the two attempts, none after the last.
    expect(setTimeout).toHaveBeenCalledTimes(1)
    setTimeout.mockRestore()
  })

  test('treats a failed CREATE TABLE as ready when the table exists', async () => {
    const store = Store.sql({
      dialect: 'sqlite',
      async query(text) {
        if (text.startsWith('CREATE'))
          throw new Error('duplicate key value violates unique constraint')
        return []
      },
    })
    expect(await store.get('k')).toBeNull()
  })

  test('retries table creation after a failure', async () => {
    let fail = true
    const store = Store.sql({
      dialect: 'sqlite',
      async query(text) {
        // Offline: the CREATE and the probe that follows it both fail.
        if (fail && text.startsWith('SELECT 1')) {
          fail = false
          throw new Error('offline')
        }
        if (fail) throw new Error('offline')
        return []
      },
    })
    await expect(store.get('k')).rejects.toThrow('offline')
    expect(await store.get('k')).toBeNull()
  })
})

describe('sql compare-and-swap', () => {
  // Another writer changes the value between update's read and its write: the
  // write must miss, and update must retry from the new value.
  async function raceOnce(
    dialect: 'postgres' | 'sqlite',
    run: (text: string, params: unknown[]) => Promise<Store.sql.Row[]>,
  ) {
    let raced = false
    const store = Store.sql({
      dialect,
      async query(text, params) {
        const rows = await run(text, params)
        if (text.startsWith('SELECT') && rows.length > 0 && !raced) {
          raced = true
          await run(
            dialect === 'postgres'
              ? `UPDATE mppx_store SET value = '10' WHERE key = $1`
              : `UPDATE mppx_store SET value = '10' WHERE key = ?`,
            [params[0]],
          )
        }
        return rows
      },
    })
    await store.put('k', 1)
    const result = await store.update('k', (current) => {
      const value = (current as number) + 1
      return { op: 'set', value, result: value }
    })
    expect(raced).toBe(true)
    expect(result).toBe(11)
    expect(await store.get('k')).toBe(11)
  }

  test('postgres (PGlite) retries a write that lost a race', async () => {
    const db = new PGlite()
    await raceOnce(
      'postgres',
      async (text, params) => (await db.query(text, params)).rows as Store.sql.Row[],
    )
  })

  test('sqlite (node:sqlite) retries a write that lost a race', async () => {
    const db = new DatabaseSync(':memory:')
    await raceOnce(
      'sqlite',
      async (text, params) => db.prepare(text).all(...(params as never[])) as Store.sql.Row[],
    )
  })
})

describe('put with ttlMs from a writer that keeps its own expiry', () => {
  const record = { expires: 1, type: 'mppx:settled' }
  const options: OwnExpiryOptions = { [ownExpiry]: true, ttlMs: 90_000 }

  test('the flag is a registered symbol, so stores from another loaded copy recognise it', async () => {
    expect(ownExpiry).toBe(Symbol.for('mppx.ownExpiry'))
    const database = new DatabaseSync(':memory:')
    await Store.sqlite(database).put('k', record, {
      [Symbol.for('mppx.ownExpiry')]: true,
      ttlMs: 90_000,
    } as never)
    const row = database.prepare('SELECT value FROM mppx_store WHERE key = ?').get('k') as {
      value: string
    }
    expect(JSON.parse(row.value)).toEqual(record)
  })

  test('cloudflare stores the value as written, with expirationTtl', async () => {
    const kv = fakeStringKv()
    const put = vi.spyOn(kv, 'put')
    await Store.cloudflare(kv).put('k', record, options)
    expect(put.mock.calls).toEqual([['k', JSON.stringify(record), { expirationTtl: 90 }]])
  })

  test('redis stores the value as written, with psetex', async () => {
    const kv = fakeStringKv()
    const psetex = vi.fn(async (key: string, _milliseconds: number, value: string) => {
      await kv.put(key, value)
    })
    await Store.redis({ get: kv.get, set: kv.put, del: kv.delete, psetex }).put(
      'k',
      record,
      options,
    )
    expect(psetex.mock.calls).toEqual([['k', 90_000, JSON.stringify(record)]])
  })

  test('upstash stores the value as written, with px', async () => {
    const kv = fakeUnknownKv()
    const set = vi.spyOn(kv, 'set')
    await Store.upstash(kv).put('k', record, options)
    expect(set.mock.calls).toEqual([['k', record, { px: 90_000 }]])
  })

  test('sql stores the value as written, with its expiry in the expires column', async () => {
    const database = new DatabaseSync(':memory:')
    const before = Date.now()
    await Store.sqlite(database).put('k', record, options)
    const [row] = database.prepare('SELECT value, expires FROM mppx_store').all() as {
      expires: number
      value: string
    }[]
    expect(JSON.parse(row!.value)).toEqual(record)
    expect(row!.expires).toBeGreaterThanOrEqual(before + 90_000)
  })

  test('durableObject stores the value as written', async () => {
    const namespace = fakeDurableObjectNamespace()
    const store = Store.durableObject(namespace, { encoding: 'native', transport: 'rpc' })
    await store.put('k', record, options)
    // A reader that predates ttlMs reads the stored value itself.
    expect(await namespace.get(namespace.idFromName('k')).storeGet('k')).toEqual(record)
  })
})
