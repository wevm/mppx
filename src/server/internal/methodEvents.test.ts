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

  test('attaches an emitter that survives a spread of the method', () => {
    const method = {}
    const emitter = MethodEvents.create()
    expect(MethodEvents.get(method)).toBeUndefined()
    MethodEvents.attach(method, emitter)
    expect(MethodEvents.get(method)).toBe(emitter)
    expect(MethodEvents.get({ ...method })).toBe(emitter)
    expect(Object.keys(method)).toEqual([])
  })
})
