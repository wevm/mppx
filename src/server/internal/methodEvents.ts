/** Events a server method emits outside a payment request, such as a session settlement. */
export type Name = 'settlement.failed' | 'settlement.success'

/** @internal The `Mppx` event dispatcher a method's events are forwarded to. */
export type Dispatcher = {
  emit(name: Name, context: never): Promise<void>
}

/** @internal Forwards a method's events to every `Mppx` instance it is configured on. */
export type Emitter = {
  emit(name: Name, payload: object): Promise<void>
  subscribe(dispatcher: Dispatcher, method: Readonly<{ intent: string; name: string }>): void
}

// A symbol property, not a WeakMap, so it survives the object spreads that wrap methods.
const key = Symbol.for('mppx.server.methodEvents')

/** @internal Creates an emitter for one server method. */
export function create(): Emitter {
  // Held weakly so a method shared by short-lived `Mppx` instances does not keep them alive.
  const subscribers = new Set<{
    dispatcher: WeakRef<Dispatcher>
    method: Readonly<{ intent: string; name: string }>
  }>()
  return {
    async emit(name, payload) {
      for (const subscriber of [...subscribers]) {
        const dispatcher = subscriber.dispatcher.deref()
        if (!dispatcher) {
          subscribers.delete(subscriber)
          continue
        }
        // The dispatcher isolates handler errors.
        await dispatcher.emit(
          name,
          Object.freeze({ ...payload, method: subscriber.method }) as never,
        )
      }
    },
    subscribe(dispatcher, method) {
      for (const subscriber of subscribers) if (subscriber.dispatcher.deref() === dispatcher) return
      subscribers.add({
        dispatcher: new WeakRef(dispatcher),
        method: Object.freeze({ intent: method.intent, name: method.name }),
      })
    },
  }
}

/** @internal Attaches an emitter to the method object `Mppx.create` receives. */
export function attach(method: object, emitter: Emitter): void {
  Object.defineProperty(method, key, { enumerable: true, value: emitter })
}

/** @internal Returns the emitter attached to a method, if any. */
export function get(method: object): Emitter | undefined {
  return (method as { [key]?: Emitter })[key]
}
