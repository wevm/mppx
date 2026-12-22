import * as path from 'node:path'

import { Miniflare } from 'miniflare'
import { rolldown } from 'rolldown'
import { afterAll, beforeAll, describe, expect, test } from 'vp/test'

// Runs Store.durableObject() and Store.d1() in workerd, the Cloudflare Workers
// runtime, through Miniflare: real Durable Objects with their input gates, a
// real D1 database, and concurrent requests, instead of in-process fakes.

let miniflare: Miniflare
let worker: string

beforeAll(async () => {
  const bundle = await rolldown({
    input: path.join(import.meta.dirname, '../test/workerd/store.worker.ts'),
    external: ['cloudflare:workers'],
    platform: 'neutral',
  })
  const { output } = await bundle.generate({ format: 'esm' })
  worker = output[0].code
  miniflare = new Miniflare(options())
  await miniflare.ready
})

/** The Worker's Miniflare options, with `compatibilityFlags`. */
function options(compatibilityFlags: string[] = []) {
  return {
    compatibilityDate: '2026-07-01',
    compatibilityFlags,
    d1Databases: ['DB'],
    // SQLite-backed, as production binds them: replay shards need SQL.
    durableObjects: {
      FAILING: { className: 'FailingStore', useSQLite: true },
      // Key-value-backed, as classes bound with `new_classes` are.
      KV_RECORDING: { className: 'KvRecordingStore', useSQLite: false },
      NATIVE_STORE: { className: 'NativeStore', useSQLite: true },
      RECORDING: { className: 'RecordingStore', useSQLite: true },
      RECORDING_RPC: { className: 'RecordingRpcStore', useSQLite: true },
      RPC_STORE: { className: 'RpcStore', useSQLite: true },
      STORE: { className: 'MppxStore', useSQLite: true },
    },
    modules: [{ type: 'ESModule' as const, path: 'worker.js', contents: worker }],
  }
}

afterAll(async () => {
  await miniflare?.dispose()
})

async function request<result>(command: Record<string, unknown>): Promise<result> {
  const response = await miniflare.dispatchFetch('http://store/', {
    body: JSON.stringify(command),
    method: 'POST',
  })
  if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`)
  return (await response.json()) as result
}

describe.each([
  { backend: 'durableObject', label: 'durableObject' },
  { backend: 'rpc', label: 'durableObject (rpc)' },
  { backend: 'native', label: 'durableObject (rpc, native)' },
  { backend: 'd1', label: 'd1' },
])('Store.$label in workerd', ({ backend }) => {
  const run = <result>(command: Record<string, unknown>) => request<result>({ ...command, backend })

  test('round-trips, overwrites and deletes values', async () => {
    const value = { name: 'alice', scores: [1, 2, 3], meta: { active: true } }
    expect(await run({ op: 'get', key: 'roundtrip' })).toBeNull()
    await run({ op: 'put', key: 'roundtrip', value })
    expect(await run({ op: 'get', key: 'roundtrip' })).toEqual(value)
    await run({ op: 'put', key: 'roundtrip', value: 'second' })
    expect(await run({ op: 'get', key: 'roundtrip' })).toBe('second')
    await run({ op: 'delete', key: 'roundtrip' })
    expect(await run({ op: 'get', key: 'roundtrip' })).toBeNull()
  })

  test('preserves bigints', async () => {
    expect(
      await run({ op: 'bigint', key: 'bigint', amount: '123456789012345678901234567890' }),
    ).toEqual({ type: 'bigint', amount: '123456789012345678901234567890' })
  })

  // Each conflict means another writer committed, so a writer conflicts at most
  // `writers - 1` times: 32 writers stay within the default 32 compare-and-swap
  // attempts, where more could fail an update that is behaving correctly.
  test('keeps update atomic across concurrent requests', { timeout: 30_000 }, async () => {
    const writers = 32
    const results = await Promise.all(
      Array.from({ length: writers }, () => run<number>({ op: 'increment', key: 'counter' })),
    )
    expect(results.toSorted((a, b) => a - b)).toEqual(
      Array.from({ length: writers }, (_, i) => i + 1),
    )
    expect(await run({ op: 'get', key: 'counter' })).toBe(writers)
  })

  test('records a replay claim exactly once across concurrent requests', async () => {
    const expires = Date.now() + 60_000
    const results = await Promise.all(
      Array.from({ length: 20 }, () => run<boolean>({ op: 'claim', key: 'nonce', expires })),
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await run({ op: 'claim', key: 'expired', expires: Date.now() - 1 })).toBe(false)
  })

  test('separates keys by prefix', async () => {
    await run({ op: 'put', key: 'k', value: 1, prefix: 'tenant:' })
    expect(await run({ op: 'get', key: 'tenant:k' })).toBe(1)
    expect(await run({ op: 'get', key: 'k' })).toBeNull()
  })
})

describe('Store.durableObject native encoding in workerd', () => {
  const run = <result>(command: Record<string, unknown>) =>
    request<result>({ ...command, backend: 'native' })

  test('reads and updates values a plain Durable Object wrote with bigints', async () => {
    expect(await run({ op: 'legacy', key: 'channel', amount: '41' })).toEqual({
      read: { deposit: '100000000000000000000', nonce: 'bigint' },
      // Still a bigint in storage, not JSON text.
      raw: { spent: '42' },
      spent: '42',
    })
  })

  test('updates values holding typed arrays, buffers, maps, sets, dates, regexps and holes', async () => {
    expect(await run({ op: 'rich', key: 'rich' })).toEqual({ n: 2, bytes: [1, 2], hole: false })
  })

  test(
    'compares nested values with bigints structurally across concurrent updates',
    { timeout: 30_000 },
    async () => {
      const results = await Promise.all(
        Array.from({ length: 30 }, () =>
          run<string>({ op: 'increment-bigint', key: 'native-counter' }),
        ),
      )
      expect(results.map(Number).toSorted((a, b) => a - b)).toEqual(
        Array.from({ length: 30 }, (_, i) => i + 1),
      )
    },
  )
})

describe.each([
  { backend: 'durableObject', label: 'fetch' },
  { backend: 'rpc', label: 'rpc' },
])('Store.durableObject replay shards over $label in workerd', ({ backend }) => {
  const run = <result>(command: Record<string, unknown>) =>
    request<result>({ ...command, backend, options: { replayShards: 4 } })

  test('records a claim exactly once across concurrent requests', async () => {
    const expires = Date.now() + 60_000
    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        run<boolean>({ op: 'claim', key: `${backend}:nonce`, expires }),
      ),
    )
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(await run({ op: 'claim', key: `${backend}:expired`, expires: Date.now() - 1 })).toBe(
      false,
    )
  })

  test('claims a key again once its claim expires', async () => {
    const key = `${backend}:expiring`
    expect(await run({ op: 'claim', key, expires: Date.now() + 300 })).toBe(true)
    expect(await run({ op: 'claim', key, expires: Date.now() + 60_000 })).toBe(false)
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(await run({ op: 'claim', key, expires: Date.now() + 60_000 })).toBe(true)
  })

  test('owned and unowned claims share a namespace and stale cleanup preserves the winner', async () => {
    const key = `${backend}:owned`
    const expires = Date.now() + 60_000
    expect(await run({ op: 'claim', key, expires, owner: 'first' })).toBe(true)
    expect(await run({ op: 'claim', key, expires })).toBe(false)
    await run({ op: 'releaseClaim', key, owner: 'other' })
    expect(await run({ op: 'claim', key, expires })).toBe(false)
    await run({ op: 'releaseClaim', key, owner: 'first' })
    expect(await run({ op: 'claim', key, expires, owner: 'second' })).toBe(true)
    await run({ op: 'releaseClaim', key, owner: 'first' })
    expect(await run({ op: 'claim', key, expires })).toBe(false)
    await run({ op: 'releaseClaim', key, owner: 'second' })
    expect(await run({ op: 'claim', key, expires })).toBe(true)
    await run({ op: 'releaseClaim', key, owner: 'second' })
    expect(await run({ op: 'claim', key, expires, owner: 'third' })).toBe(false)
  })

  test('claims a key again once delete releases it', async () => {
    const key = `${backend}:released`
    expect(await run({ op: 'claim', key, expires: Date.now() + 60_000 })).toBe(true)
    await run({ op: 'delete', key })
    expect(await run({ op: 'claim', key, expires: Date.now() + 60_000 })).toBe(true)
    expect(await run({ op: 'claim', key, expires: Date.now() + 60_000 })).toBe(false)
  })
})

describe('Store.durableObject replay shards in workerd', () => {
  const run = <result>(command: Record<string, unknown>) =>
    request<result>({ ...command, backend: 'rpc', options: { replayShards: 4 } })

  test('migrates old shard tables without forgetting live unowned claims', async () => {
    const key = 'legacy-owner-migration'
    const expires = Date.now() + 60_000
    await request({ backend: 'rpc', op: 'legacyReplay', key, expires })
    expect(
      await request({
        backend: 'rpc',
        op: 'raw',
        key,
        body: { op: 'claimReplay', key, expires, owner: 'new' },
      }),
    ).toBe(false)
    await request({
      backend: 'rpc',
      op: 'raw',
      key,
      body: { op: 'releaseReplay', key, owner: 'new' },
    })
    expect(
      await request({ backend: 'rpc', op: 'raw', key, body: { op: 'claimReplay', key, expires } }),
    ).toBe(false)
  })

  test('legacy shard cleanup cannot delete an owned claim', async () => {
    const key = 'legacy-release-owned'
    const expires = Date.now() + 60_000
    const raw = (body: Record<string, unknown>) => request({ backend: 'rpc', op: 'raw', key, body })
    expect(await raw({ op: 'claimReplayOwned', key, expires, owner: 'new' })).toBe(true)
    await raw({ op: 'releaseReplay', key })
    expect(await raw({ op: 'claimReplay', key, expires })).toBe(false)
    await raw({ op: 'releaseReplay', key, owner: 'new' })
    expect(await raw({ op: 'claimReplay', key, expires })).toBe(true)
    await raw({ op: 'releaseReplay', key })
    expect(await raw({ op: 'claimReplay', key, expires })).toBe(true)
  })

  test('rollback replacement cannot inherit the previous claim cleanup authority', async () => {
    const key = 'rollback-expiry-only'
    const expires = Date.now() + 60_000
    const raw = (body: Record<string, unknown>) => request({ backend: 'rpc', op: 'raw', key, body })
    expect(await raw({ op: 'claimReplayOwned', key, expires, owner: 'old' })).toBe(true)
    await request({ backend: 'rpc', op: 'legacyReplaceReplay', key, expires: expires + 60_000 })
    await raw({ op: 'releaseReplay', key, owner: 'old' })
    expect(await raw({ op: 'claimReplay', key, expires: expires + 120_000 })).toBe(false)
  })

  test.each([false, true])(
    'owner-only schema migration keeps ambiguous claims until expiry: expired=%s',
    async (expired) => {
      const key = `owner-only-migration-${expired}`
      const expires = Date.now() + (expired ? -60_000 : 60_000)
      await request({ backend: 'rpc', op: 'legacyReplay', key, expires, owner: 'old' })
      const raw = (body: Record<string, unknown>) =>
        request({ backend: 'rpc', op: 'raw', key, body })
      await raw({ op: 'releaseReplay', key, owner: 'old' })
      expect(
        await raw({ op: 'claimReplayOwned', key, expires: Date.now() + 120_000, owner: 'new' }),
      ).toBe(expired)
    },
  )

  test('spreads claims across the shards, outside the per-key objects', async () => {
    const keys = Array.from({ length: 40 }, (_, i) => `spread:${i}`)
    const expires = Date.now() + 60_000
    expect(await Promise.all(keys.map((key) => run({ op: 'claim', key, expires })))).toEqual(
      keys.map(() => true),
    )
    const shards = await run<string[][]>({ op: 'shards', shards: 4, version: 1 })
    const spread = shards.map((claims) => claims.filter((key) => key.startsWith('spread:')))
    for (const claims of spread) expect(claims.length).toBeGreaterThan(0)
    expect(spread.flat().toSorted()).toEqual(keys.toSorted())
    expect(await run({ op: 'get', key: 'spread:0' })).toBeNull()
  })

  test('clears expired claims with an alarm', { timeout: 20_000 }, async () => {
    const keys = Array.from({ length: 8 }, (_, i) => `alarm:${i}`)
    // Late enough that no claim expires, and its alarm clears it, before all 8 are counted.
    // Staggered, so a shard holding two claims must set a follow-up alarm for the later one.
    const start = Date.now() + 2_000
    for (const [i, key] of keys.entries()) await run({ op: 'claim', key, expires: start + i * 250 })
    const remaining = async () =>
      (await run<string[][]>({ op: 'shards', shards: 4, version: 1 }))
        .flat()
        .filter((key) => key.startsWith('alarm:')).length
    expect(await remaining()).toBe(8)
    await expect.poll(remaining, { timeout: 10_000, interval: 100 }).toBe(0)
  })

  test('starts from empty shards for a new replayShardVersion', async () => {
    const expires = Date.now() + 60_000
    expect(await run({ op: 'claim', key: 'versioned', expires })).toBe(true)
    expect(
      await request({
        backend: 'rpc',
        op: 'claim',
        key: 'versioned',
        expires,
        options: { replayShards: 4, replayShardVersion: 2 },
      }),
    ).toBe(true)
    expect((await run<string[][]>({ op: 'shards', shards: 4, version: 2 })).flat()).toEqual([
      'versioned',
    ])
  })
})

describe('Store.DurableObjectStore hooks in workerd', () => {
  const run = <result>(command: Record<string, unknown>) =>
    request<result>({ ...command, backend: 'recording' })
  type Log = { alarms: number; writes: { key: string; previous: unknown; next: unknown }[] }

  test('onWrite sees every applied write, and alarm fires', async () => {
    const key = 'hooked'
    await run({ op: 'put', key, value: { a: 1 } })
    await run({ op: 'put', key, value: { a: 2 } })
    expect(await run({ op: 'increment', key: 'hooked-counter' })).toBe(1)
    // A swap that conflicts writes nothing.
    expect(
      await run({ op: 'raw', key, body: { op: 'swap', key, expected: '"stale"', value: '1' } }),
    ).toEqual({ applied: false, current: '{"a":2}' })
    expect(
      await run({ op: 'raw', key, body: { op: 'swap', key, expected: '{"a":2}', value: '3' } }),
    ).toEqual({ applied: true })
    await run({ op: 'delete', key })
    const expires = Date.now() + 60_000
    expect(await run({ op: 'claim', key, expires })).toBe(true)
    // A claim that loses writes nothing.
    expect(await run({ op: 'claim', key, expires })).toBe(false)

    const log = await run<Log>({ op: 'log', key })
    expect(log.writes).toEqual([
      { key, previous: null, next: { a: 1 } },
      { key, previous: { a: 1 }, next: { a: 2 } },
      { key, previous: { a: 2 }, next: 3 },
      { key, previous: 3, next: null },
      { key, previous: null, next: { expires, type: 'mppx:replay' } },
    ])
    expect((await run<Log>({ op: 'log', key: 'hooked-counter' })).writes).toEqual([
      { key: 'hooked-counter', previous: null, next: 1 },
    ])

    await expect
      .poll(async () => (await run<Log>({ op: 'log', key })).alarms, { timeout: 5_000 })
      .toBeGreaterThan(0)
  })
})

describe('Store.DurableObjectStore replay shards of a subclass in workerd', () => {
  const run = <result>(command: Record<string, unknown>) =>
    request<result>({ ...command, backend: 'recording', options: { replayShards: 1 } })

  test('tells a replay shard apart, so the subclass skips its own alarm work there', async () => {
    // A shard that never held a claim, such as in its constructor, is told apart by its name.
    expect(await run({ op: 'shard', key: 'mppx:replay:v1:3' })).toBe(true)
    // An ordinary key that only starts like a shard's name is not one.
    expect(await run({ op: 'shard', key: 'mppx:replay:other' })).toBe(false)
    const shard = 'mppx:replay:v1:0'
    expect(await run({ op: 'claim', key: 'sharded', expires: Date.now() + 200 })).toBe(true)
    expect(await run({ op: 'shard', key: shard })).toBe(true)
    await run({ op: 'put', key: 'unsharded', value: 1 })
    expect(await run({ op: 'shard', key: 'unsharded' })).toBe(false)
    // The shard's alarm clears the expired claim without running the subclass's work.
    await expect
      .poll(async () => run({ op: 'claim', key: 'sharded', expires: Date.now() + 60_000 }), {
        timeout: 5_000,
        interval: 100,
      })
      .toBe(true)
    expect((await run<{ alarms: number }>({ op: 'log', key: shard })).alarms).toBe(0)
  })
})

describe('Store.DurableObjectStore on key-value storage in workerd', () => {
  const run = <result>(command: Record<string, unknown>) =>
    request<result>({ ...command, backend: 'kv-recording' })

  test("runs a subclass's alarm that calls super.alarm()", async () => {
    const key = 'kv-hooked'
    await run({ op: 'put', key, value: { a: 1 } })
    await expect
      .poll(async () => (await run<{ alarms: number }>({ op: 'log', key })).alarms, {
        timeout: 5_000,
      })
      .toBeGreaterThan(0)
  })
})

describe('Store.DurableObjectStore.rpc on a subclass in workerd', () => {
  const run = <result>(command: Record<string, unknown>) =>
    request<result>({ ...command, backend: 'recording-rpc' })
  type Log = { alarms: number; writes: { key: string; previous: unknown; next: unknown }[] }

  test("keeps the subclass's onWrite and alarm", async () => {
    const key = 'rpc-hooked'
    await run({ op: 'put', key, value: { a: 1 } })
    await run({ op: 'delete', key })
    const expires = Date.now() + 60_000
    expect(await run({ op: 'claim', key, expires })).toBe(true)
    expect((await run<Log>({ op: 'log', key })).writes).toEqual([
      { key, previous: null, next: { a: 1 } },
      { key, previous: { a: 1 }, next: null },
      { key, previous: null, next: { expires, type: 'mppx:replay' } },
    ])
    await expect
      .poll(async () => (await run<Log>({ op: 'log', key })).alarms, { timeout: 5_000 })
      .toBeGreaterThan(0)
  })
})

describe('Store.DurableObjectStore write hook failures in workerd', () => {
  const run = <result>(command: Record<string, unknown>) =>
    request<result>({ ...command, backend: 'failing' })

  test('rolls back a write and the hook writes when onWrite throws', async () => {
    const key = 'atomic'
    await run({ op: 'put', key, value: { v: 1 } })
    expect(await run({ op: 'hooked', key })).toBe(1)
    await run({ op: 'arm', key })
    await expect(run({ op: 'put', key, value: { v: 2 } })).rejects.toThrow()
    expect(await run({ op: 'get', key })).toEqual({ v: 1 })
    expect(await run({ op: 'hooked', key })).toBe(1)
    await run({ op: 'arm', key })
    await expect(run({ op: 'delete', key })).rejects.toThrow()
    expect(await run({ op: 'get', key })).toEqual({ v: 1 })
    expect(await run({ op: 'hooked', key })).toBe(1)
  })

  test('leaves a key claimable after a claim whose onWrite throws', async () => {
    const key = 'atomic-claim'
    const expires = Date.now() + 60_000
    await run({ op: 'arm', key })
    await expect(run({ op: 'claim', key, expires })).rejects.toThrow()
    expect(await run({ op: 'claim', key, expires })).toBe(true)
    expect(await run({ op: 'claim', key, expires })).toBe(false)
  })
})

describe('Store.durableObject over RPC with legacy stub get, put and delete in workerd', () => {
  // With this flag a stub keeps HTTP `get`, `put` and `delete` methods that shadow RPC methods.
  let legacy: Miniflare

  beforeAll(async () => {
    legacy = new Miniflare(options(['fetcher_has_get_put_delete']))
    await legacy.ready
  })

  afterAll(async () => {
    await legacy?.dispose()
  })

  test.each(['rpc', 'native'])('round-trips values (%s)', async (backend) => {
    const run = async (command: Record<string, unknown>) => {
      const response = await legacy.dispatchFetch('http://store/', {
        body: JSON.stringify({ ...command, backend }),
        method: 'POST',
      })
      if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`)
      return response.json()
    }
    await run({ op: 'put', key: 'legacy-stub', value: { n: 1 } })
    expect(await run({ op: 'get', key: 'legacy-stub' })).toEqual({ n: 1 })
    expect(await run({ op: 'increment', key: 'legacy-counter' })).toBe(1)
    await run({ op: 'delete', key: 'legacy-stub' })
    expect(await run({ op: 'get', key: 'legacy-stub' })).toBeNull()
  })
})
