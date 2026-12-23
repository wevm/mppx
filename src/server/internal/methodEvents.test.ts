import * as v8 from 'node:v8'
import * as vm from 'node:vm'

import { describe, expect, test } from 'vp/test'

import * as MethodEvents from './methodEvents.js'

describe('MethodEvents', () => {
  test('forwards to every subscribed dispatcher once, with its method', async () => {
    const emitter = MethodEvents.create()
    const received: unknown[] = []
    const dispatcher = (id: string): MethodEvents.Dispatcher => ({
      async emit(name, context) {
        received.push({ context, id, name })
      },
    })
    const a = dispatcher('a')
    const b = dispatcher('b')
    emitter.subscribe(a, { intent: 'session', name: 'tempo' })
    emitter.subscribe(a, { intent: 'session', name: 'tempo' })
    emitter.subscribe(b, { intent: 'session', name: 'stripe' })

    await emitter.emit('settlement.success', { delta: 1n })

    expect(received).toEqual([
      {
        context: { delta: 1n, method: { intent: 'session', name: 'tempo' } },
        id: 'a',
        name: 'settlement.success',
      },
      {
        context: { delta: 1n, method: { intent: 'session', name: 'stripe' } },
        id: 'b',
        name: 'settlement.success',
      },
    ])
    expect(Object.isFrozen((received[0] as { context: object }).context)).toBe(true)
  })

  test('includes the offer alias in the forwarded method', async () => {
    const emitter = MethodEvents.create()
    const received: unknown[] = []
    emitter.subscribe(
      {
        async emit(_name, context) {
          received.push(context)
        },
      },
      { alias: 'pro', intent: 'session', name: 'tempo' },
    )

    await emitter.emit('settlement.success', { delta: 1n })

    expect(received).toEqual([
      { delta: 1n, method: { alias: 'pro', intent: 'session', name: 'tempo' } },
    ])
  })

  test('leaves out an alias that differs between offers sharing the emitter', async () => {
    const emitter = MethodEvents.create()
    const received: unknown[] = []
    const dispatcher: MethodEvents.Dispatcher = {
      async emit(_name, context) {
        received.push(context)
      },
    }
    emitter.subscribe(dispatcher, { intent: 'session', name: 'tempo' })
    emitter.subscribe(dispatcher, { alias: 'pro', intent: 'session', name: 'tempo' })

    await emitter.emit('settlement.success', { delta: 1n })

    expect(received).toEqual([{ delta: 1n, method: { intent: 'session', name: 'tempo' } }])
  })

  test('attaches an emitter that survives a spread of the method', () => {
    const method = {}
    const emitter = MethodEvents.create()
    expect(MethodEvents.get(method)).toBeUndefined()
    MethodEvents.attach(method, emitter)
    expect(MethodEvents.get(method)).toBe(emitter)
    expect(MethodEvents.get({ ...method })).toBe(emitter)
    expect(Object.keys(method)).toEqual([])
  })

  test('drops a collected dispatcher without waiting for an emit', async () => {
    v8.setFlagsFromString('--expose_gc')
    const gc = vm.runInNewContext('gc') as () => void
    const emitter = MethodEvents.create()
    const subscribe = () =>
      emitter.subscribe({ async emit() {} }, { intent: 'session', name: 'tempo' })
    subscribe()
    expect(emitter.size()).toBe(1)
    for (let i = 0; i < 50 && emitter.size() > 0; i++) {
      gc()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(emitter.size()).toBe(0)
  })

  test('keeps forwarding to an Mppx while only its on() is reachable', async () => {
    v8.setFlagsFromString('--expose_gc')
    const gc = vm.runInNewContext('gc') as () => void
    const Mppx = await import('../Mppx.js')
    const emitter = MethodEvents.create()
    const method = { intent: 'session', name: 'tempo' }
    const received: unknown[] = []
    const on = (() => {
      const handlerMethod = { ...method, broadcast: async () => ({}), schema: {} }
      MethodEvents.attach(handlerMethod, emitter)
      const mppx = Mppx.create({
        methods: [handlerMethod as never],
        realm: 'api.example.com',
        secretKey: 'test-secret-key-test-secret-key-32',
      })
      return mppx.on
    })()
    on('settlement.success', (context) => {
      received.push(context.delta)
    })
    for (let i = 0; i < 10; i++) {
      gc()
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(emitter.size()).toBe(1)
    await emitter.emit('settlement.success', { delta: 1n })
    expect(received).toEqual([1n])
  })
})
