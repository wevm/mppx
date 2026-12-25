import type * as Credential from '../Credential.js'
import { VerificationFailedError } from '../Errors.js'
import type * as Method from '../Method.js'
import type * as Receipt from '../Receipt.js'
import * as ChallengeMeta from './challengeMeta.js'

/** A transfer conflict that may still have a saved Receipt for this exact request. */
export class TransferConflictError extends VerificationFailedError {}

/**
 * Returns the original Receipt when `credential` already settled a payment for the same request,
 * or `undefined`. With `take`, it consumes the one replay the payment allows; without, it only
 * reads it.
 */
export type RecoverFn = (parameters: {
  capturedRequest: Method.CapturedRequest
  credential: Credential.Credential
  take: boolean
}) => Promise<Receipt.Receipt | undefined>

// A symbol-keyed property survives the spreads that copy and configure methods.
const recoverKey = Symbol.for('mppx.paymentReplay')
const recoverableKey = Symbol.for('mppx.paymentReplay.recoverable')

const skipped = new WeakSet<Request>()

/**
 * Turns off payment recovery for `request`, whose caller replays its own paid deliveries (the
 * proxy's replay): a duplicate that recovered the payment would run the delivery a second time.
 */
export function skip(request: Request): Request {
  skipped.add(request)
  return request
}

/**
 * Whether the payment of a request may be recovered by sending its Credential again: only for an
 * HTTP `GET` or `HEAD`, or a request whose Challenge binds its body digest, so the Credential sent
 * again can only repeat the request it paid for. The Challenge must also carry a per-issuance
 * nonce: without one, every requester of the route gets the same Challenge, and a copy of the
 * Credential could be presented by someone other than the payer.
 */
export function applies(
  input: unknown,
  challenge: {
    digest?: string | undefined
    meta?: Record<string, string> | undefined
    opaque?: string | undefined
  },
): boolean {
  if (!(input instanceof globalThis.Request) || skipped.has(input)) return false
  if (!ChallengeMeta.hasNonce(challenge)) return false
  return input.method === 'GET' || input.method === 'HEAD' || challenge.digest !== undefined
}

/**
 * Marks `envelope` as built by a route's payment handler for a request whose payment may be
 * recovered (see {@link applies}). Only a payment settled with such an envelope keeps a record
 * that a Credential sent again recovers.
 */
export function recoverable<const envelope extends object>(envelope: envelope): envelope {
  return Object.assign(envelope, { [recoverableKey]: true })
}

/** Whether `envelope` was marked with {@link recoverable}. */
export function isRecoverable(envelope: object | undefined): boolean {
  return (envelope as { [recoverableKey]?: boolean } | undefined)?.[recoverableKey] === true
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
