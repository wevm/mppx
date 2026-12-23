/** Events a server method emits outside a payment request, such as a session settlement. */
export type Name = 'settlement.failed' | 'settlement.success'

/** @internal The `Mppx` event dispatcher a method's events are forwarded to. */
export type Dispatcher = {
  emit(name: Name, context: never): Promise<void>
}

/** @internal Forwards a method's events to every `Mppx` instance it is configured on. */
export type Emitter = {
  emit(name: Name, payload: object): Promise<void>
  /**
   * Calls `listener` with each event before it is forwarded, for as long as the method lives,
   * whether or not an `Mppx` instance is configured with it. Listener errors are ignored.
   */
  listen(listener: (name: Name, payload: object) => unknown): void
  /** Number of live subscriptions. */
  size(): number
  subscribe(
    dispatcher: Dispatcher,
    method: Readonly<{ alias?: string | undefined; intent: string; name: string }>,
  ): void
}

// A symbol property, not a WeakMap, so it survives the object spreads that wrap methods.
const key = Symbol.for('mppx.server.methodEvents')

/** @internal Creates an emitter for one server method. */
export function create(): Emitter {
  type Subscriber = {
    dispatcher: WeakRef<Dispatcher>
    method: Readonly<{ alias?: string | undefined; intent: string; name: string }>
  }
  const describe = (
    method: Readonly<{ alias?: string | undefined; intent: string; name: string }>,
  ) =>
    Object.freeze({
      ...(typeof method.alias === 'string' && { alias: method.alias }),
      intent: method.intent,
      name: method.name,
    })
  // Held weakly so a method shared by short-lived `Mppx` instances does not keep them alive. A
  // collected instance's entry is removed when it is collected, so the set tracks live instances.
  const subscribers = new Set<Subscriber>()
  const listeners = new Set<(name: Name, payload: object) => unknown>()
  const subscribed = new WeakMap<Dispatcher, Subscriber>()
  const registry = new FinalizationRegistry<Subscriber>((subscriber) => {
    subscribers.delete(subscriber)
  })
  return {
    async emit(name, payload) {
      for (const listener of listeners) {
        try {
          await listener(name, payload)
        } catch {
          // Errors are isolated: listeners cannot break the flow that emitted the event.
        }
      }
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
    listen(listener) {
      listeners.add(listener)
    },
    size() {
      return subscribers.size
    },
    subscribe(dispatcher, method) {
      const existing = subscribed.get(dispatcher)
      if (existing) {
        // Offers that share this emitter (a method and its aliased copies) are indistinguishable
        // when it emits, so an alias that differs between them is left out rather than guessed.
        if (existing.method.alias !== (typeof method.alias === 'string' ? method.alias : undefined))
          existing.method = describe({ intent: existing.method.intent, name: existing.method.name })
        return
      }
      const subscriber: Subscriber = {
        dispatcher: new WeakRef(dispatcher),
        method: describe(method),
      }
      subscribed.set(dispatcher, subscriber)
      subscribers.add(subscriber)
      registry.register(dispatcher, subscriber)
    },
  }
}

/** @internal Attaches an emitter to the method object `Mppx.create` receives. */
export function attach(method: object, emitter: Emitter): void {
  // Enumerable so object spreads of the method copy it.
  Object.defineProperty(method, key, { enumerable: true, value: emitter })
}

/** @internal Returns the emitter attached to a method, if any. */
export function get(method: object): Emitter | undefined {
  return (method as { [key]?: Emitter })[key]
}
