import { expectTypeOf, test } from 'vp/test'

import * as Store from './Store.js'

test('default Store accepts any string key', () => {
  const store = {} as Store.Store
  expectTypeOf(store.get).parameter(0).toBeString()
  expectTypeOf(store.put).parameter(0).toBeString()
  expectTypeOf(store.delete).parameter(0).toBeString()
})

test('put takes optional PutOptions', () => {
  const store = {} as Store.Store
  expectTypeOf(store.put).parameter(2).toEqualTypeOf<Store.PutOptions | undefined>()
  expectTypeOf<Store.PutOptions>().toEqualTypeOf<{ ttlMs?: number | undefined }>()
})

test('default Store get returns unknown', async () => {
  const store = {} as Store.Store
  const value = await store.get('anything')
  expectTypeOf(value).toEqualTypeOf<unknown>()
})

test('default AtomicStore accepts any string key on update', () => {
  const store = {} as Store.AtomicStore
  expectTypeOf(store.update).parameter(0).toBeString()
})

test('default AtomicStore accepts any string key on tryClaim', () => {
  const store = {} as Store.AtomicStore
  expectTypeOf<NonNullable<typeof store.tryClaim>>().parameter(0).toBeString()
})

test('memory returns AtomicStore', () => {
  const store = Store.memory()
  expectTypeOf(store).toEqualTypeOf<Store.AtomicStore>()
})

test('from with keyPrefix preserves AtomicStore', () => {
  const store = Store.from(Store.memory(), { keyPrefix: 'tenant:' })
  expectTypeOf(store).toEqualTypeOf<Store.AtomicStore>()
})

test('from preserves a composed tryClaim implementation', () => {
  const adapter = Store.redis({
    get: async () => null,
    set: async () => null,
    del: async () => null,
    update: async (_key, fn) => fn(null).result,
  })
  const store = Store.from({
    ...adapter,
    tryClaim: async (_key: string, _expires: number) => true,
  })

  expectTypeOf(store.tryClaim).toEqualTypeOf<(key: string, expires: number) => Promise<boolean>>()
  expectTypeOf(Store.tryClaim(store, 'k', 1)).toEqualTypeOf<boolean | Promise<boolean>>()
})

test('from with keyPrefix preserves typed Store', () => {
  type ItemMap = { [key: `mppx:charge:${string}`]: number }
  const store = {} as Store.Store<ItemMap>
  const prefixed = Store.from(store, { keyPrefix: 'tenant:' })

  expectTypeOf(prefixed.get).parameter(0).toEqualTypeOf<`mppx:charge:${string}`>()
  expectTypeOf(prefixed.put).parameter(1).toEqualTypeOf<number>()
})

test('from with keyPrefix preserves typed AtomicStore', () => {
  type ItemMap = { [key: `mppx:charge:${string}`]: number }
  const store = {} as Store.AtomicStore<ItemMap>
  const prefixed = Store.from(store, { keyPrefix: 'tenant:' })

  expectTypeOf(prefixed.update).parameter(0).toEqualTypeOf<`mppx:charge:${string}`>()
})

test('memory accepts keyPrefix option', () => {
  const store = Store.memory({ keyPrefix: 'tenant:' })
  expectTypeOf(store).toEqualTypeOf<Store.AtomicStore>()
})

test('adapter constructors accept keyPrefix option', () => {
  const cloudflare = Store.cloudflare(
    {
      get: async () => null,
      put: async () => {},
      delete: async () => {},
    },
    { keyPrefix: 'tenant:' },
  )
  const redis = Store.redis(
    {
      get: async () => null,
      set: async () => null,
      del: async () => null,
    },
    { keyPrefix: 'tenant:' },
  )
  const upstash = Store.upstash(
    {
      get: async () => null,
      set: async () => null,
      del: async () => null,
    },
    { keyPrefix: 'tenant:' },
  )

  expectTypeOf(cloudflare).toEqualTypeOf<Store.Store>()
  expectTypeOf(redis).toEqualTypeOf<Store.Store>()
  expectTypeOf(upstash).toEqualTypeOf<Store.Store>()
})

test('AtomicStore is assignable to Store', () => {
  const atomic = {} as Store.AtomicStore
  expectTypeOf(atomic).toMatchTypeOf<Store.Store>()
})

test('Store is not assignable to AtomicStore', () => {
  const store = {} as Store.Store
  // @ts-expect-error — Store has no update method
  const _atomic: Store.AtomicStore = store
})

test('typed Store constrains keys', () => {
  type ItemMap = { [key: `mppx:charge:${string}`]: number }
  const store = {} as Store.Store<ItemMap>

  expectTypeOf(store.get).parameter(0).toEqualTypeOf<`mppx:charge:${string}`>()
  expectTypeOf(store.put).parameter(0).toEqualTypeOf<`mppx:charge:${string}`>()
  expectTypeOf(store.delete).parameter(0).toEqualTypeOf<`mppx:charge:${string}`>()
})

test('typed AtomicStore constrains keys on update', () => {
  type ItemMap = { [key: `mppx:charge:${string}`]: number }
  const store = {} as Store.AtomicStore<ItemMap>

  expectTypeOf(store.update).parameter(0).toEqualTypeOf<`mppx:charge:${string}`>()
})

test('typed tryClaim constrains keys', () => {
  type ItemMap = { [key: `mppx:charge:${string}`]: number }
  const store = {} as Store.AtomicStore<ItemMap>

  expectTypeOf(Store.tryClaim(store, 'mppx:charge:0x123', 1)).toEqualTypeOf<
    boolean | Promise<boolean>
  >()
  // @ts-expect-error — key must match the item map
  Store.tryClaim(store, 'other:0x123', 1)
})

test('typed Store infers value from key', async () => {
  type ItemMap = { [key: `mppx:charge:${string}`]: number }
  const store = {} as Store.Store<ItemMap>

  const value = await store.get('mppx:charge:0x123')
  expectTypeOf(value).toEqualTypeOf<number | null>()
})

test('typed Store enforces value type on put', () => {
  type ItemMap = { [key: `mppx:charge:${string}`]: number }
  const store = {} as Store.Store<ItemMap>

  // @ts-expect-error — value must be number, not string
  store.put('mppx:charge:0x123', 'wrong')
})

test('typed AtomicStore update infers value and result types', () => {
  type ItemMap = { [key: `mppx:charge:${string}`]: number }
  const store = {} as Store.AtomicStore<ItemMap>

  const result = store.update('mppx:charge:0x123', (current) => {
    if (current === null) return { op: 'set', value: 1, result: 'inserted' as const }
    return { op: 'noop', result: 'existing' as const }
  })

  expectTypeOf(result).toEqualTypeOf<Promise<'inserted' | 'existing'>>()
})

test('typed AtomicStore update enforces set value type', () => {
  type ItemMap = { [key: `mppx:charge:${string}`]: number }
  const store = {} as Store.AtomicStore<ItemMap>

  // @ts-expect-error — update set value must be number, not string
  store.update('mppx:charge:0x123', (_current) => ({ op: 'set', value: 'wrong', result: true }))
})

test('cloudflare returns generic Store', () => {
  const store = Store.cloudflare({
    get: async () => null,
    put: async () => {},
    delete: async () => {},
  })
  expectTypeOf(store).toEqualTypeOf<Store.Store>()
})

test('upstash returns generic Store', () => {
  const store = Store.upstash({
    get: async () => null,
    set: async () => null,
    del: async () => null,
  })
  expectTypeOf(store).toEqualTypeOf<Store.Store>()
})

test('cloudflare with update returns AtomicStore', () => {
  const store = Store.cloudflare({
    get: async () => null,
    put: async () => {},
    delete: async () => {},
    update: async (_key, fn) => fn(null).result,
  })
  expectTypeOf(store).toEqualTypeOf<Store.AtomicStore>()
})

test('redis with update returns AtomicStore', () => {
  const store = Store.redis({
    get: async () => null,
    set: async () => null,
    del: async () => null,
    update: async (_key, fn) => fn(null).result,
  })
  expectTypeOf(store).toEqualTypeOf<Store.AtomicStore>()
})

test('upstash with update returns AtomicStore', () => {
  const store = Store.upstash({
    get: async () => null,
    set: async () => null,
    del: async () => null,
    update: async (_key, fn) => fn(null).result,
  })
  expectTypeOf(store).toEqualTypeOf<Store.AtomicStore>()
})
