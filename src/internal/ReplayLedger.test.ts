import { afterEach, beforeEach, describe, expect, test, vi } from 'vp/test'

import * as Store from '../Store.js'
import * as ReplayLedger from './ReplayLedger.js'

const markers = ReplayLedger.marker('test:marker:')
const leases = ReplayLedger.leased({
  leaseMs: 1_000,
  prefix: 'test:lease:',
  types: { claimed: 'test:reserved', committed: 'test:served', unknown: 'test:pending' },
})

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('marker namespace', () => {
  test('claim is held by one owner at a time', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)
    const expiresAt = Date.now() + 60_000

    const first = await ledger.claim({ expiresAt, key: 'a', namespace: markers, owner: 'one' })
    const second = await ledger.claim({ expiresAt, key: 'a', namespace: markers, owner: 'two' })
    const other = await ledger.claim({ expiresAt, key: 'b', namespace: markers, owner: 'two' })

    expect(first.status).toBe('claimed')
    expect(second).toEqual({ status: 'already' })
    expect(other.status).toBe('claimed')
    // The stored key and record keep the format earlier versions read.
    expect(await store.get('test:marker:a')).toEqual({
      expires: expiresAt,
      owner: 'one',
      type: 'mppx:replay',
    })
  })

  test('only the owner releases a claim', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    const expiresAt = Date.now() + 60_000
    await ledger.claim({ expiresAt, key: 'a', namespace: markers, owner: 'one' })

    await ledger.release('two')
    expect(
      (await ledger.claim({ expiresAt, key: 'a', namespace: markers, owner: 'two' })).status,
    ).toBe('already')

    await ledger.release('one')
    expect(
      (await ledger.claim({ expiresAt, key: 'a', namespace: markers, owner: 'two' })).status,
    ).toBe('claimed')
  })

  test('a claim without an owner stays through its expiry', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    const expiresAt = Date.now() + 60_000
    await ledger.claim({ expiresAt, key: 'a', namespace: markers })

    await ledger.release('anyone')

    expect((await ledger.claim({ expiresAt, key: 'a', namespace: markers })).status).toBe('already')
  })

  test('a claim expires', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    await ledger.claim({ expiresAt: Date.now() + 1_000, key: 'a', namespace: markers })

    vi.setSystemTime(Date.now() + 1_001)

    expect(
      (await ledger.claim({ expiresAt: Date.now() + 1_000, key: 'a', namespace: markers })).status,
    ).toBe('claimed')
  })

  test('a claim that already expired is refused', async () => {
    const ledger = ReplayLedger.from(Store.memory())

    expect(
      (await ledger.claim({ expiresAt: Date.now() - 1, key: 'a', namespace: markers })).status,
    ).toBe('already')
  })

  test('release after failure frees every claim of the attempt', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    const expiresAt = Date.now() + 60_000
    await ledger.claim({ expiresAt, key: 'a', namespace: markers, owner: 'one' })
    await ledger.claim({ expiresAt, key: 'b', namespace: markers, owner: 'one' })

    await ledger.release('one')

    for (const key of ['a', 'b'])
      expect(
        (await ledger.claim({ expiresAt, key, namespace: markers, owner: 'two' })).status,
      ).toBe('claimed')
  })

  test('a committed claim is not released', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    const expiresAt = Date.now() + 60_000
    await ledger.claim({ expiresAt, key: 'a', namespace: markers, owner: 'one' })

    expect(await ledger.commit('one')).toBe(true)
    await ledger.release('one')

    expect(
      (await ledger.claim({ expiresAt, key: 'a', namespace: markers, owner: 'two' })).status,
    ).toBe('already')
  })

  test('an unknown outcome keeps the claim', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    const expiresAt = Date.now() + 60_000
    const result = await ledger.claim({ expiresAt, key: 'a', namespace: markers, owner: 'one' })
    if (result.status !== 'claimed') throw new Error('expected a claim')

    expect(await ledger.unknown(result.claim)).toBe(expiresAt)
    await ledger.release('one')

    expect(result.claim.state).toBe('unknown')
    expect(
      (await ledger.claim({ expiresAt, key: 'a', namespace: markers, owner: 'two' })).status,
    ).toBe('already')
  })

  test('release attempts every claim and reports the ones that failed', async () => {
    const store = Store.memory()
    const failing = Store.from({
      ...store,
      releaseClaim: async (key: string, owner: string) => {
        if (key === 'test:marker:a') throw new Error('store down')
        await store.releaseClaim!(key, owner)
      },
    })
    const ledger = ReplayLedger.from(failing as Store.AtomicStore)
    const expiresAt = Date.now() + 60_000
    await ledger.claim({ expiresAt, key: 'a', namespace: markers, owner: 'one' })
    await ledger.claim({ expiresAt, key: 'b', namespace: markers, owner: 'one' })

    await expect(ledger.release('one')).rejects.toThrow('could not be released')

    expect(await store.get('test:marker:a')).not.toBeNull()
    expect(await store.get('test:marker:b')).toBeNull()
  })
})

/** A custom store whose methods return their results directly, not as promises. */
function synchronousStore() {
  const records = new Map<string, unknown>()
  const store = {
    delete(key: string) {
      records.delete(key)
    },
    get(key: string) {
      return records.get(key) ?? null
    },
    put(key: string, value: unknown) {
      records.set(key, value)
    },
    update(key: string, fn: (current: unknown) => Store.Change<unknown, unknown>) {
      const change = fn(records.get(key) ?? null)
      if (change.op === 'set') records.set(key, change.value)
      if (change.op === 'delete') records.delete(key)
      return change.result
    },
  } as unknown as Store.AtomicStore
  return { records, store }
}

describe('leased namespace', () => {
  const claim = (
    ledger: ReplayLedger.Ledger,
    owner: string,
    data?: ReplayLedger.Data,
    expiresAt = Date.now() + 60_000,
  ) => ledger.claim({ data, expiresAt, key: 'k', namespace: leases, owner })

  test('claim stores a lease record and refuses a second owner', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)

    const first = await claim(ledger, 'one', { sdk: 'v1' })
    const second = await claim(ledger, 'two')

    expect(first.status).toBe('claimed')
    expect(second).toEqual({ status: 'already', state: 'claimed' })
    expect(await store.get('test:lease:k')).toEqual({
      expires: Date.now() + 60_000,
      lease: Date.now() + 1_000,
      owner: 'one',
      sdk: 'v1',
      type: 'test:reserved',
    })
  })

  test('needs an owner', async () => {
    const ledger = ReplayLedger.from(Store.memory())

    await expect(
      ledger.claim({ expiresAt: Date.now() + 1_000, key: 'k', namespace: leases }),
    ).rejects.toThrow('needs an owner')
  })

  test('release after failure frees the key for the next attempt', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)
    await claim(ledger, 'one')

    await ledger.release('one')

    expect(await store.get('test:lease:k')).toBeNull()
    expect((await claim(ledger, 'two')).status).toBe('claimed')
  })

  test('release does not remove another attempt’s claim', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)
    const first = await claim(ledger, 'one')
    if (first.status !== 'claimed') throw new Error('expected a claim')
    // The first attempt's lease ran out and a second one took over the key.
    vi.setSystemTime(Date.now() + 1_001)
    await expect(claim(ledger, 'two')).resolves.toMatchObject({ status: 'unknown' })
    await ledger.clearUnknown(first.claim)
    await claim(ledger, 'two')

    await ledger.release('one')

    expect(await store.get('test:lease:k')).toMatchObject({ owner: 'two' })
  })

  test('commit is final and a second commit reports the replay', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)
    const first = await claim(ledger, 'one')
    if (first.status !== 'claimed') throw new Error('expected a claim')

    expect(await ledger.commit(first.claim)).toBe(true)
    await ledger.release('one')

    expect(await ledger.commit(first.claim)).toBe(false)
    expect(await claim(ledger, 'two')).toEqual({ status: 'already', state: 'committed' })
    expect(await store.get('test:lease:k')).toEqual({
      expires: Date.now() + 60_000,
      type: 'test:served',
    })
  })

  test('commit by owner reports a key another attempt already committed', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    await claim(ledger, 'one')
    // The first attempt's lease ran out, and a second one took over the key and committed it.
    vi.setSystemTime(Date.now() + 1_001)
    const retry = await claim(ledger, 'two')
    if (retry.status !== 'unknown') throw new Error('expected an unknown outcome')
    await ledger.clearUnknown({ key: 'k', namespace: leases })
    const second = await claim(ledger, 'two')
    if (second.status !== 'claimed') throw new Error('expected a claim')
    expect(await ledger.commit(second.claim)).toBe(true)

    expect(await ledger.commit('one')).toBe(false)
  })

  test('commit by owner attempts every claim and reports the ones that failed', async () => {
    const store = Store.memory()
    let down = false
    const failing = Store.from({
      ...store,
      update: (async (key: string, change: never) => {
        if (down && key === 'test:lease:a') throw new Error('store down')
        return store.update(key, change)
      }) as typeof store.update,
    })
    const ledger = ReplayLedger.from(failing as Store.AtomicStore)
    const expiresAt = Date.now() + 60_000
    for (const key of ['a', 'b'])
      await ledger.claim({ expiresAt, key, namespace: leases, owner: 'one' })
    down = true

    await expect(ledger.commit('one')).rejects.toThrow('could not be committed')

    expect(await store.get('test:lease:b')).toMatchObject({ type: 'test:served' })
  })

  test('a committed record expires', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    const first = await claim(ledger, 'one', undefined, Date.now() + 5_000)
    if (first.status !== 'claimed') throw new Error('expected a claim')
    await ledger.commit(first.claim)

    vi.setSystemTime(Date.now() + 5_001)

    expect((await claim(ledger, 'two')).status).toBe('claimed')
  })

  test('an unknown outcome keeps the claim with what the attempt recorded', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)
    const first = await claim(ledger, 'one', { stripeAccount: 'acct_1' })
    if (first.status !== 'claimed') throw new Error('expected a claim')

    const expires = await ledger.unknown(first.claim, (live) => ({
      paymentIntent: 'pi_1',
      stripeAccount: live?.data.stripeAccount,
    }))
    await ledger.release('one')

    expect(expires).toBe(Date.now() + 60_000)
    expect(await store.get('test:lease:k')).toEqual({
      expires,
      paymentIntent: 'pi_1',
      stripeAccount: 'acct_1',
      type: 'test:pending',
    })
    // A retry recovers it instead of claiming again.
    expect(await claim(ledger, 'two')).toEqual({
      data: { paymentIntent: 'pi_1', stripeAccount: 'acct_1' },
      expires,
      status: 'unknown',
    })
  })

  test('an unknown outcome stays until the caller clears it', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    const first = await claim(ledger, 'one')
    if (first.status !== 'claimed') throw new Error('expected a claim')
    await ledger.unknown(first.claim, { paymentIntent: 'pi_1' })

    expect((await claim(ledger, 'two')).status).toBe('unknown')
    expect((await claim(ledger, 'three')).status).toBe('unknown')

    await ledger.clearUnknown(first.claim)

    expect((await claim(ledger, 'four')).status).toBe('claimed')
  })

  test('rewriting an unknown outcome keeps one cleanup timer per key', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)
    const first = await claim(ledger, 'one')
    if (first.status !== 'claimed') throw new Error('expected a claim')
    const before = vi.getTimerCount()

    for (let i = 0; i < 5; i++) await ledger.unknown(first.claim, { paymentIntent: `pi_${i}` })

    expect(vi.getTimerCount()).toBe(before + 1)
    expect(await store.get('test:lease:k')).toMatchObject({ paymentIntent: 'pi_4' })

    await vi.advanceTimersByTimeAsync(first.claim.expiresAt - Date.now() + 1)

    expect(await store.get('test:lease:k')).toBeNull()
    expect(vi.getTimerCount()).toBe(before)
  })

  test('ledgers over one in-memory store share the cleanup timer of a key', async () => {
    const store = Store.memory()
    const first = await claim(ReplayLedger.from(store), 'one')
    if (first.status !== 'claimed') throw new Error('expected a claim')
    const before = vi.getTimerCount()

    // A method rebuilt per request builds a new ledger over the same store each time.
    for (let i = 0; i < 5; i++)
      await ReplayLedger.from(store).unknown(first.claim, { paymentIntent: `pi_${i}` })

    expect(vi.getTimerCount()).toBe(before + 1)
  })

  test('a record with a NaN expiry counts as expired', async () => {
    // Kept as is: `Store.memory()` would turn `NaN` into `null` through JSON.
    const records = new Map<string, unknown>([
      ['test:lease:k', { expires: Number.NaN, type: 'test:served' }],
    ])
    const store = Store.from({
      async delete(key: string) {
        records.delete(key)
      },
      async get(key: string) {
        return records.get(key) ?? null
      },
      async put(key: string, value: unknown) {
        records.set(key, value)
      },
      async update(key: string, fn: (current: unknown) => Store.Change<unknown, unknown>) {
        const change = fn(records.get(key) ?? null)
        if (change.op === 'set') records.set(key, change.value)
        if (change.op === 'delete') records.delete(key)
        return change.result
      },
    } as Store.AtomicStore)

    expect((await claim(ReplayLedger.from(store), 'one')).status).toBe('claimed')
  })

  test('a key-prefixed in-memory store still clears an unknown outcome once it expires', async () => {
    const backing = Store.memory()
    const store = Store.from(backing, { keyPrefix: 'tenant:' })
    expect(Store.isMemory(store)).toBe(true)
    expect(
      Store.isMemory(
        Store.from({ delete: async () => {}, get: async () => null, put: async () => {} }),
      ),
    ).toBe(false)

    const ledger = ReplayLedger.from(store)
    const first = await claim(ledger, 'one')
    if (first.status !== 'claimed') throw new Error('expected a claim')
    await ledger.unknown(first.claim, { paymentIntent: 'pi_1' })
    expect(await backing.get('tenant:test:lease:k')).toMatchObject({ paymentIntent: 'pi_1' })

    await vi.advanceTimersByTimeAsync(first.claim.expiresAt - Date.now() + 1)

    expect(await backing.get('tenant:test:lease:k')).toBeNull()
  })

  test('a claim whose lease ran out becomes unknown', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)
    await claim(ledger, 'one', { sdk: 'v1' })

    vi.setSystemTime(Date.now() + 1_001)
    const retry = await claim(ledger, 'two')

    expect(retry).toEqual({ data: { sdk: 'v1' }, expires: Date.now() + 58_999, status: 'unknown' })
    expect(await store.get('test:lease:k')).toMatchObject({ sdk: 'v1', type: 'test:pending' })
  })

  test('a claim turned unknown when its lease ran out is cleared once it expires', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)
    await claim(ledger, 'one')
    vi.setSystemTime(Date.now() + 1_001)
    const retry = await claim(ledger, 'two')
    if (retry.status !== 'unknown') throw new Error('expected an unknown outcome')

    await vi.advanceTimersByTimeAsync(retry.expires - Date.now() + 1)

    expect(await store.get('test:lease:k')).toBeNull()
  })

  test('a commit stands when writing its expiry throws', async () => {
    const records = new Map<string, unknown>()
    const store = Store.from({
      async delete(key: string) {
        records.delete(key)
      },
      async get(key: string) {
        return records.get(key) ?? null
      },
      put() {
        throw new Error('put failed')
      },
      async update(key: string, fn: (current: unknown) => Store.Change<unknown, unknown>) {
        const change = fn(records.get(key) ?? null)
        if (change.op === 'set') records.set(key, change.value)
        if (change.op === 'delete') records.delete(key)
        return change.result
      },
    } as unknown as Store.AtomicStore)
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ledger = ReplayLedger.from(store)
    const first = await claim(ledger, 'one')
    if (first.status !== 'claimed') throw new Error('expected a claim')

    expect(await ledger.commit(first.claim)).toBe(true)
    expect(records.get('test:lease:k')).toMatchObject({ type: 'test:served' })
    expect(error).toHaveBeenCalledOnce()
    error.mockRestore()
  })

  test('a commit stands on a store that answers synchronously', async () => {
    const { records, store } = synchronousStore()
    const ledger = ReplayLedger.from(store)
    const first = await claim(ledger, 'one')
    if (first.status !== 'claimed') throw new Error('expected a claim')

    expect(await ledger.commit(first.claim)).toBe(true)
    expect(records.get('test:lease:k')).toMatchObject({ type: 'test:served' })
    expect((await claim(ledger, 'two')).status).toBe('already')
  })

  test('clearing an expired unknown outcome survives a store that throws synchronously', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)
    await claim(ledger, 'one')
    vi.setSystemTime(Date.now() + 1_001)
    const retry = await claim(ledger, 'two')
    if (retry.status !== 'unknown') throw new Error('expected an unknown outcome')
    const update = vi.spyOn(store, 'update').mockImplementation(() => {
      throw new Error('store down')
    })

    await vi.advanceTimersByTimeAsync(retry.expires - Date.now() + 1)

    expect(update).toHaveBeenCalled()
    update.mockRestore()
    expect(await store.get('test:lease:k')).toMatchObject({ type: 'test:pending' })
  })

  test('a claim whose lease is still running is already being processed', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    await claim(ledger, 'one')

    vi.setSystemTime(Date.now() + 999)

    expect(await claim(ledger, 'two')).toEqual({ status: 'already', state: 'claimed' })
  })

  test('unknown does not undo a commit', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    const first = await claim(ledger, 'one')
    if (first.status !== 'claimed') throw new Error('expected a claim')
    await ledger.commit(first.claim)

    expect(await ledger.unknown(first.claim)).toBeUndefined()
    expect((await claim(ledger, 'two')).status).toBe('already')
  })

  test('a claim expires', async () => {
    const ledger = ReplayLedger.from(Store.memory())
    await claim(ledger, 'one', undefined, Date.now() + 500)

    vi.setSystemTime(Date.now() + 501)

    expect((await claim(ledger, 'two')).status).toBe('claimed')
  })

  test('amend replaces fields on the owner’s own claim only', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)
    const first = await claim(ledger, 'one', { sdk: 'v1', stripeAccount: 'acct_1' })
    if (first.status !== 'claimed') throw new Error('expected a claim')

    expect(await ledger.amend(first.claim, { sdk: 'v2', stripeAccount: undefined })).toBe(true)
    expect(await store.get('test:lease:k')).toMatchObject({ owner: 'one', sdk: 'v2' })
    expect(await store.get('test:lease:k')).not.toHaveProperty('stripeAccount')

    expect(await ledger.amend({ ...first.claim, owner: 'two' }, { sdk: 'v3' })).toBe(false)
    await ledger.release('one')
    expect(await ledger.amend(first.claim, { sdk: 'v4' })).toBe(false)
  })

  test('a deadline that passes before the write grants nothing', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from(store)
    const deadline = Date.now() + 100
    const update = store.update.bind(store)
    vi.spyOn(store, 'update').mockImplementation(((key: string, fn: never) => {
      vi.setSystemTime(deadline + 1)
      return update(key, fn)
    }) as never)

    expect((await claim(ledger, 'one', undefined, deadline)).status).toBe('already')
    expect(await store.get('test:lease:k')).toBeNull()
  })

  test('a store that cannot be written rejects the claim', async () => {
    const store = Store.memory()
    const ledger = ReplayLedger.from({
      ...store,
      update: async () => {
        throw new Error('store down')
      },
    } as Store.AtomicStore)

    await expect(claim(ledger, 'one')).rejects.toThrow('store down')
  })
})
