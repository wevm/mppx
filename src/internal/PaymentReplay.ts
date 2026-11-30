import type * as Credential from '../Credential.js'
import type * as Method from '../Method.js'
import type * as Receipt from '../Receipt.js'

/**
 * Returns the original Receipt when `credential` already settled a payment for the same request,
 * or `undefined`. With `take`, it consumes the one replay the payment allows; without, it only
 * reads it. With `wait`, waits a bounded time for a settlement of the same Credential that is
 * still in flight.
 */
export type RecoverFn = (parameters: {
  capturedRequest: Method.CapturedRequest
  credential: Credential.Credential
  take: boolean
  wait: boolean
}) => Promise<Receipt.Receipt | undefined>

// A symbol-keyed property survives the spreads that copy and configure methods.
const recoverKey = Symbol.for('mppx.paymentReplay')
const routeKey = Symbol.for('mppx.paymentReplay.route')

/**
 * Marks `envelope` as built by a route's payment handler. Only a payment settled with such an
 * envelope keeps a record that a Credential sent again to that route recovers; standalone
 * settlement, even with a captured request, keeps none.
 */
export function fromRoute<const envelope extends object>(envelope: envelope): envelope {
  return Object.assign(envelope, { [routeKey]: true })
}

/** Whether `envelope` was built by a route's payment handler (see {@link fromRoute}). */
export function isFromRoute(envelope: object | undefined): boolean {
  return (envelope as { [routeKey]?: boolean } | undefined)?.[routeKey] === true
}

/**
 * Registers `recover` on a server method without changing its public shape, so the handler can
 * answer a Credential sent again after its payment settled (such as after a lost response) with
 * the original Receipt instead of settling again.
 */
export function register<const method extends object>(method: method, recover: RecoverFn): method {
  return Object.assign(method, { [recoverKey]: recover })
}

/** The Receipt `method` recovers for an already settled Credential, if any. Store errors recover nothing. */
export async function recover(
  method: object | undefined,
  parameters: Parameters<RecoverFn>[0],
): Promise<Receipt.Receipt | undefined> {
  const fn = (method as { [recoverKey]?: RecoverFn } | undefined)?.[recoverKey]
  return fn?.(parameters).catch(() => undefined)
}
