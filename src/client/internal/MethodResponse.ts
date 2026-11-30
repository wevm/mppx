import type * as Challenge from '../../Challenge.js'
import type { MaybePromise } from '../../internal/types.js'
import type * as Method from '../../Method.js'

const handlers = new WeakMap<Method.AnyClient, Handler>()
const attempts = new WeakMap<object, Attempt>()
const origins = new WeakMap<object, string>()
const transactionHashes = new WeakMap<Method.AnyClient, TransactionHash>()
const broadcastHashes = new WeakMap<Method.AnyClient, TransactionHash>()

export type AttemptOutcome = {
  challenges?: readonly Challenge.Challenge[] | undefined
  response?: Response | undefined
  status: 'accepted' | 'pending' | 'rejected'
}

export type Attempt = {
  /** Authorized HTTP origin, checked before any credential is signed. */
  origin?: string | undefined
  /** Re-runs method preparation when serialized state changed before signing. */
  prepare: () => Promise<void>
  /** Settles state created for one credential attempt. */
  settle?: ((outcome: AttemptOutcome) => MaybePromise<boolean>) | undefined
}

/** Inputs available when a client method handles a successful paid response. */
export type HandlerParameters = {
  /** Original request policy for automatic follow-up payments. */
  context?: unknown
  challenge: Challenge.Challenge
  credential: string
  fetch: typeof globalThis.fetch
  headers: Headers
  input: RequestInfo | URL
  refetch?: (() => Promise<Response>) | undefined
  response: Response
  signal?: AbortSignal | undefined
}

/** Derives the on-chain hash a credential's payment will have, when it is final before settlement. */
export type TransactionHash = (credential: string) => string | undefined

/** Internal client-method response adapter. */
export type Handler = (parameters: HandlerParameters) => MaybePromise<Response>

/** Registers an internal response adapter without changing the public method shape. */
export function register<const method extends Method.AnyClient>(
  method: method,
  handler: Handler,
): method {
  handlers.set(method, handler)
  return method
}

/** Removes response handling from a method whose caller owns the response lifecycle. */
export function unregister(method: Method.AnyClient): void {
  handlers.delete(method)
}

/** Adds response lifecycle state to internal credential parameters. */
export function attachAttempt(
  method: Method.AnyClient,
  parameters: object,
  attempt: Attempt,
): void {
  if (handlers.has(method)) attempts.set(parameters, attempt)
}

/** Reads response lifecycle state when Fetch owns this credential. */
export function getAttempt(parameters: object): Attempt | undefined {
  return attempts.get(parameters)
}

/** Lets the selected client method handle a successful paid response. */
export function handle(method: Method.AnyClient, parameters: HandlerParameters): Promise<Response> {
  return Promise.resolve(handlers.get(method)?.(parameters) ?? parameters.response)
}

/** Registers credential hash derivation without changing the public method shape. */
export function registerTransactionHash<const method extends Method.AnyClient>(
  method: method,
  derive: TransactionHash,
): method {
  transactionHashes.set(method, derive)
  return method
}

/** Returns the credential's on-chain hash when its method can derive it. */
export function getTransactionHash(
  method: Method.AnyClient,
  credential: string,
): string | undefined {
  try {
    return transactionHashes.get(method)?.(credential)
  } catch {
    // Reconciliation metadata must never mask the payment outcome itself.
    return undefined
  }
}

/**
 * Registers how to read the hash of a payment the client broadcast itself before sending the
 * credential (a push payment), without changing the public method shape.
 */
export function registerBroadcastHash<const method extends Method.AnyClient>(
  method: method,
  derive: TransactionHash,
): method {
  broadcastHashes.set(method, derive)
  return method
}

/**
 * Returns the hash of the payment the client already broadcast for `credential`, if any: its
 * funds moved whatever the server answers, so paying a new Challenge for it would pay twice.
 */
export function getBroadcastHash(method: Method.AnyClient, credential: string): string | undefined {
  try {
    return broadcastHashes.get(method)?.(credential)
  } catch {
    return undefined
  }
}

/** Associates an explicitly verified HTTP origin with credential creation. */
export function attachOrigin(parameters: object, origin: string): void {
  origins.set(parameters, origin)
}

/** Returns the authorized origin for direct or fetch-owned credential creation. */
export function getOrigin(parameters: object): string | undefined {
  return origins.get(parameters) ?? attempts.get(parameters)?.origin
}
