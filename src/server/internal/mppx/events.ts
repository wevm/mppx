import * as Challenge from '../../../Challenge.js'
import * as Credential from '../../../Credential.js'
import * as Errors from '../../../Errors.js'
import * as PaymentStage from '../../../internal/PaymentStage.js'
import type { MaybePromise } from '../../../internal/types.js'
import { warnOnce } from '../../../internal/warnOnce.js'
import * as Method from '../../../Method.js'
import type * as Receipt from '../../../Receipt.js'
import * as Transport from '../../Transport.js'
import { Warnings } from './challenge.js'
import type {
  ChallengeContext,
  PaymentFailedContext,
  PaymentSuccessContext,
  ServerEventHandler,
  ServerEventMap,
  ServerEventName,
  ServerEventPayload,
  ServerMethodDescriptor,
  Unsubscribe,
} from './types.js'

export type ServerEventDispatcher<
  methods extends readonly Method.Method[],
  transport extends Transport.AnyTransport,
> = {
  emit<name extends keyof ServerEventMap<methods, transport>>(
    name: name,
    context: ServerEventMap<methods, transport>[name],
    method?: Method.AnyServer,
  ): Promise<void>
  on<name extends ServerEventName<methods, transport>>(
    name: name,
    handler: ServerEventHandler<methods, transport, name>,
  ): Unsubscribe
}

const dispatcherKey = Symbol('dispatcher')

/** Dispatches instance events and scopes success hooks to the supplied configured method. */
export function createServerEventDispatcher<
  methods extends readonly Method.Method[],
  transport extends Transport.AnyTransport,
>(): ServerEventDispatcher<methods, transport> {
  const handlers = {
    '*': new Set<ServerEventHandler<methods, transport, '*'>>(),
    'challenge.created': new Set<ServerEventHandler<methods, transport, 'challenge.created'>>(),
    'payment.failed': new Set<ServerEventHandler<methods, transport, 'payment.failed'>>(),
    'payment.success': new Set<ServerEventHandler<methods, transport, 'payment.success'>>(),
    'settlement.failed': new Set<ServerEventHandler<methods, transport, 'settlement.failed'>>(),
    'settlement.success': new Set<ServerEventHandler<methods, transport, 'settlement.success'>>(),
  }

  const on: ServerEventDispatcher<methods, transport>['on'] = (name, handler) => {
    switch (name) {
      case '*':
      case 'challenge.created':
      case 'payment.failed':
      case 'payment.success':
      case 'settlement.failed':
      case 'settlement.success':
        handlers[name].add(handler as never)
        return () => handlers[name].delete(handler as never)
      default:
        throw new Error(`Unknown server event "${String(name)}".`)
    }
  }

  const dispatcher: ServerEventDispatcher<methods, transport> = {
    async emit(name, context, method) {
      if (name === 'payment.success' && method?.onPaymentSuccess) {
        const success = context as PaymentSuccessContext
        try {
          await method.onPaymentSuccess({
            challenge: success.challenge,
            input: success.input,
            ...(success.payer !== undefined && { payer: success.payer }),
            receipt: success.receipt,
            request: success.request,
            ...(success.requestInput !== undefined && { requestInput: success.requestInput }),
          })
        } catch {
          // Per-method hooks are isolated just like instance event handlers.
        }
      }
      await emitServerEventHandlers(handlers[name], context)
      await emitServerEventHandlers(handlers['*'], toServerEventEnvelope(name, context))
    },
    on,
  }
  // Methods hold this dispatcher weakly to forward settlement events. `on` and every unsubscribe
  // it returns reach `handlers`, so this keeps the dispatcher alive while anyone can still listen.
  Object.defineProperty(handlers, dispatcherKey, { value: dispatcher })
  return dispatcher
}

function toServerEventEnvelope<
  methods extends readonly Method.Method[],
  transport extends Transport.AnyTransport,
  name extends keyof ServerEventMap<methods, transport>,
>(
  name: name,
  payload: ServerEventMap<methods, transport>[name],
): ServerEventPayload<methods, transport, '*'> {
  return Object.freeze({ name, payload }) as ServerEventPayload<methods, transport, '*'>
}

async function emitServerEventHandlers(
  handlers: ReadonlySet<(context: never) => MaybePromise<void>>,
  context: unknown,
): Promise<void> {
  for (const handler of handlers) {
    try {
      await handler(context as never)
    } catch {
      // Errors are isolated, but handlers are still awaited inline.
    }
  }
}

export function createChallengeContext(parameters: {
  capturedRequest?: Method.CapturedRequest | undefined
  challenge: Challenge.Challenge
  credential?: Credential.Credential | null | undefined
  error?: Errors.PaymentError | undefined
  input?: unknown
  method: Method.Method | ServerMethodDescriptor
  request: Record<string, unknown>
}): ChallengeContext {
  return Object.freeze({
    ...(parameters.capturedRequest
      ? { capturedRequest: snapshotCapturedRequest(parameters.capturedRequest) }
      : {}),
    challenge: snapshotValue(parameters.challenge),
    credential:
      parameters.credential === undefined
        ? undefined
        : snapshotNullableValue(parameters.credential),
    error: snapshotError(parameters.error),
    ...snapshotInputProperty(parameters.input),
    method: snapshotMethod(parameters.method),
    request: snapshotValue(parameters.request),
  }) as never
}

export function createPaymentFailedContext(parameters: {
  capturedRequest?: Method.CapturedRequest | undefined
  challenge: Challenge.Challenge
  credential: Credential.Credential | null
  error: Errors.PaymentError
  input?: unknown
  method: Method.Method | ServerMethodDescriptor
  request: Record<string, unknown>
  retryChallenge?: Challenge.Challenge | undefined
  submittedChallenge?: Challenge.Challenge | undefined
}): PaymentFailedContext {
  const stage = PaymentStage.of(parameters.error)
  return Object.freeze({
    ...(parameters.capturedRequest
      ? { capturedRequest: snapshotCapturedRequest(parameters.capturedRequest) }
      : {}),
    challenge: snapshotValue(parameters.challenge),
    credential: snapshotNullableValue(parameters.credential),
    error: snapshotError(parameters.error),
    ...snapshotInputProperty(parameters.input),
    method: snapshotMethod(parameters.method),
    request: snapshotValue(parameters.request),
    ...(parameters.retryChallenge
      ? { retryChallenge: snapshotValue(parameters.retryChallenge) }
      : {}),
    ...(stage ? { stage } : {}),
    ...(parameters.submittedChallenge
      ? { submittedChallenge: snapshotValue(parameters.submittedChallenge) }
      : {}),
  }) as never
}

export function createPaymentSuccessContext(parameters: {
  capturedRequest?: Method.CapturedRequest | undefined
  challenge: Challenge.Challenge
  credential?: Credential.Credential | undefined
  envelope?: Method.VerifiedChallengeEnvelope | undefined
  input?: unknown
  method: Method.Method | ServerMethodDescriptor
  payer?: string | undefined
  receipt: Receipt.Receipt
  request: Record<string, unknown>
  requestInput?: Record<string, unknown> | undefined
}): PaymentSuccessContext {
  return Object.freeze({
    ...(parameters.capturedRequest
      ? { capturedRequest: snapshotCapturedRequest(parameters.capturedRequest) }
      : {}),
    challenge: snapshotValue(parameters.challenge),
    ...(parameters.credential ? { credential: snapshotValue(parameters.credential) } : {}),
    ...(parameters.envelope ? { envelope: snapshotVerifiedEnvelope(parameters.envelope) } : {}),
    ...snapshotInputProperty(parameters.input),
    method: snapshotMethod(parameters.method),
    ...(parameters.payer !== undefined && { payer: parameters.payer }),
    receipt: snapshotValue(parameters.receipt),
    request: snapshotValue(parameters.request),
    ...(parameters.requestInput !== undefined && {
      requestInput: snapshotValue(parameters.requestInput),
    }),
  }) as never
}

function snapshotMethod<method extends Pick<Method.Method, 'intent' | 'name'>>(
  method: method,
): ServerMethodDescriptor<method> {
  const alias = (method as { alias?: unknown }).alias
  return Object.freeze({
    ...(typeof alias === 'string' && { alias }),
    intent: method.intent,
    name: method.name,
  }) as ServerMethodDescriptor<method>
}

function snapshotError<error extends Errors.PaymentError | undefined>(error: error): error {
  if (!error) return error
  const snapshot = Object.assign(Object.create(Object.getPrototypeOf(error)), error)
  Object.defineProperties(snapshot, {
    ...('cause' in error && { cause: { value: error.cause, enumerable: false } }),
    message: { value: error.message, enumerable: false },
    name: { value: error.name, enumerable: false },
  })
  return Object.freeze(snapshot) as error
}

function snapshotVerifiedEnvelope(
  envelope: Method.VerifiedChallengeEnvelope,
): Method.VerifiedChallengeEnvelope {
  return Object.freeze({
    capturedRequest: snapshotCapturedRequest(envelope.capturedRequest),
    challenge: snapshotValue(envelope.challenge),
    credential: snapshotValue(envelope.credential),
    request: snapshotValue(envelope.request),
  }) as Method.VerifiedChallengeEnvelope
}

function snapshotCapturedRequest(capturedRequest: Method.CapturedRequest): Method.CapturedRequest {
  return Object.freeze({
    headers: new Headers(capturedRequest.headers),
    hasBody: capturedRequest.hasBody,
    method: capturedRequest.method,
    url: new URL(capturedRequest.url),
  })
}

function snapshotNullableValue<value>(value: value | null): value | null {
  if (value === null) return null
  return snapshotValue(value)
}

function snapshotValue<value>(value: value): value {
  try {
    return freezeSnapshot(structuredClone(value))
  } catch {
    return freezeSnapshot(cloneSnapshotFallback(value))
  }
}

/**
 * Copies object containers when `structuredClone` rejects callable values.
 * Functions remain callable references, while their containing request data is
 * detached so snapshot freezing and nested writes cannot affect hook-owned
 * objects.
 */
function cloneSnapshotFallback<value>(value: value, seen = new WeakMap<object, unknown>()): value {
  if (!value || typeof value !== 'object') return value

  const existing = seen.get(value)
  if (existing) return existing as value

  if (value instanceof Date) return new Date(value) as value
  if (value instanceof RegExp) return new RegExp(value.source, value.flags) as value
  if (value instanceof URL) return new URL(value) as value
  if (value instanceof Headers) return new Headers(value) as value
  if (value instanceof ArrayBuffer) return value.slice(0) as value
  if (ArrayBuffer.isView(value)) {
    const buffer = new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer
    if (value instanceof DataView) return new DataView(buffer) as value
    const Constructor = value.constructor as new (buffer: ArrayBuffer) => value
    return new Constructor(buffer)
  }

  if (value instanceof Map) {
    const snapshot = new Map()
    seen.set(value, snapshot)
    for (const [key, entry] of value)
      snapshot.set(cloneSnapshotFallback(key, seen), cloneSnapshotFallback(entry, seen))
    return snapshot as value
  }

  if (value instanceof Set) {
    const snapshot = new Set()
    seen.set(value, snapshot)
    for (const entry of value) snapshot.add(cloneSnapshotFallback(entry, seen))
    return snapshot as value
  }

  const snapshot = Array.isArray(value) ? [] : Object.create(Object.getPrototypeOf(value))
  seen.set(value, snapshot)
  for (const key of Reflect.ownKeys(value)) {
    if (Array.isArray(value) && key === 'length') continue
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor) continue
    if ('value' in descriptor) descriptor.value = cloneSnapshotFallback(descriptor.value, seen)
    Object.defineProperty(snapshot, key, descriptor)
  }
  return snapshot as value
}

function snapshotInputProperty(input: unknown): { input: unknown } | {} {
  if (input === undefined) return {}
  const snapshot = snapshotTransportInput(input)
  return snapshot === undefined ? {} : { input: snapshot }
}

function snapshotTransportInput<input>(input: input): input | undefined {
  if (input instanceof globalThis.Request) {
    try {
      return new globalThis.Request(input.url, {
        headers: new Headers(input.headers),
        method: input.method,
      }) as input
    } catch {
      return undefined
    }
  }
  try {
    return freezeSnapshot(structuredClone(input))
  } catch {
    warnOnce(
      Warnings.transportInputSnapshot,
      'Could not clone server event input; omitting `context.input`. Use `capturedRequest` for request correlation.',
    )
    return undefined
  }
}

// Event payloads are cloned before listeners see them; shallow freezing keeps
// the guard simple while preventing top-level mutation of receipts/challenges.
function freezeSnapshot<value>(value: value): value {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  return value
}
