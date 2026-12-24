import type * as Challenge from '../../Challenge.js'
import { InvalidChallengeError, PaymentExpiredError } from '../../Errors.js'
import type * as Method from '../../Method.js'
import * as MethodResponse from './MethodResponse.js'
import * as SpendHooks from './SpendHooks.js'

/*
 * The payment lifecycle of one request: a fetch call, a `Mppx.createCredential` call, an MCP tool
 * call or a CLI request. It keeps the money rules: mppx pays at most once per round, pays nothing
 * more once a payment's outcome is unknown, after payment-expired only sends the same Credential
 * again, and sends at most `maxRounds` Credentials. After payment-outcome-unknown, which offers no
 * Challenge, it also only sends the same Credential again, and remembers the unknown outcome so a
 * flow that stops without a settled payment reports the Credential it sent. {@link transition} is
 * pure (time arrives in events) and returns the next state or throws. {@link createCredential} is the one place in mppx
 * that calls a method's `createCredential`, once the `create` transition allows it.
 *
 * | From             | Event       | Guard                                          | To                       |
 * | ---------------- | ----------- | ---------------------------------------------- | ------------------------ |
 * | waiting          | `challenge` | rounds >= maxRounds                            | done (exhausted)         |
 * | waiting          | `challenge` | a Credential was sent; invalid-challenge       | done (invalid-challenge) |
 * | waiting          | `challenge` | a Credential was sent; `broadcast`             | done (broadcast)         |
 * | waiting          | `challenge` | the caller's Credential; outcome unknown       | done (outcome-unknown)   |
 * | waiting          | `challenge` | mppx sent the Credential; payment-expired      | challenged, resend-only  |
 * | waiting          | `challenge` | mppx sent the Credential; outcome unknown      | challenged, resend-only  |
 * | waiting          | `challenge` | otherwise                                      | challenged               |
 * | waiting          | `answer`    | `receipt`                                      | done (receipt)           |
 * | waiting          | `answer`    | otherwise                                      | done (answered)          |
 * | waiting          | `failed`    |                                                | done (failed)            |
 * | challenged       | `select`    | resend-only; not the Challenge sent last       | done (resend-only)       |
 * | challenged       | `select`    | not resend-only; `expires` passed or malformed | throws                   |
 * | challenged       | `select`    | otherwise                                      | selected                 |
 * | selected         | `create`    | not resend-only                                | paying                   |
 * | selected         | `send`      | `resent`; mppx sent it, for this Challenge     | waiting, rounds + 1      |
 * | selected, paying | `send`      | not `resent`; not resend-only                  | waiting, rounds + 1      |
 * | selected, paying | `decline`   |                                                | done (declined)          |
 *
 * payment-outcome-unknown answering a Credential sets `unknown` for the rest of the request, on the
 * last round too. Every other event throws {@link TransitionError}. done is terminal.
 */

const invalidChallengeType = 'https://paymentauth.org/problems/invalid-challenge'
const paymentExpiredType = 'https://paymentauth.org/problems/payment-expired'
const paymentOutcomeUnknownType = 'https://paymentauth.org/problems/payment-outcome-unknown'

/** Why a lifecycle is done, by the row of the table that ended it. */
export type Reason =
  | 'answered'
  | 'declined'
  | 'exhausted'
  | 'invalid-challenge'
  | 'outcome-unknown'
  | 'resend-only'
  | 'broadcast'
  | 'receipt'
  | 'failed'

/** A lifecycle state. */
export type State = {
  status: 'waiting' | 'challenged' | 'selected' | 'paying' | 'done'
  /** Most Credentials mppx sends for the request, and how many it sent (not the caller's). */
  maxRounds: number
  rounds: number
  /**
   * Set once payment-expired or payment-outcome-unknown, which don't say whether it settled,
   * answers a Credential mppx sent.
   */
  resendOnly: boolean
  /**
   * Set once payment-outcome-unknown answers a Credential: its payment may still settle, so a flow
   * that stops without a settled payment reports the Credential it sent.
   */
  unknown?: boolean | undefined
  /** The Credential sent last: `attached` by the caller to the first request, or sent by mppx. */
  sent?: { attached: boolean; key?: string | undefined } | undefined
  /** The flow's key for the Challenge `selected` (or `paying`). */
  key?: string | undefined
  /** Why the lifecycle is `done`. */
  reason?: Reason | undefined
}

/** An event a flow feeds the lifecycle. */
export type Event =
  /** A 402 asks for payment, with its `problem` type; `broadcast` when it answers a push payment. */
  | { type: 'challenge'; problem?: string | undefined; broadcast?: boolean | undefined }
  /** The server answered without a 402, or with one carrying a `receipt` for a charge. */
  | { type: 'answer'; receipt?: boolean | undefined }
  /**
   * The request carrying a Credential failed without a response, or the round failed before
   * sending one, so a helper kept from it creates nothing.
   */
  | { type: 'failed' }
  /** The flow selected a Challenge, by `key`; its `expires` is checked at `now` (epoch ms). */
  | ({ type: 'select'; key?: string | undefined; now: number } & Partial<
      Pick<Challenge.Challenge, 'expires' | 'id'>
    >)
  /** mppx starts creating its own Credential for the selected Challenge. */
  | { type: 'create' }
  /** A new Credential goes out for the Challenge `key` names, or, `resent`, the last one again. */
  | { type: 'send'; key?: string | undefined; resent?: boolean | undefined }
  /** `onChallenge` (or the CLI's prompt) declined to pay the selected Challenge. */
  | { type: 'decline' }

/** Thrown for an event the lifecycle doesn't define in the current state. */
export class TransitionError extends Error {
  override readonly name = 'PaymentLifecycleTransitionError'
  constructor(state: State, event: Event) {
    super(`Payment lifecycle: "${event.type}" is not allowed in state "${state.status}".`)
  }
}

/**
 * Returns the state `event` leads to from `state`. Throws {@link TransitionError} for an event
 * `state` doesn't allow, and the error `Expires.assert` throws for an expired Challenge.
 */
export function transition(state: State, event: Event): State {
  const { key: _key, reason: _reason, ...common } = state
  const { resendOnly, rounds, sent, status } = state
  const to = (status: State['status'], f?: Partial<State>): State => ({ ...common, status, ...f })
  const fail = (): never => {
    throw new TransitionError(state, event)
  }
  switch (event.type) {
    case 'challenge': {
      if (status !== 'waiting') return fail()
      const unknown = sent !== undefined && event.problem === paymentOutcomeUnknownType
      const remembered = unknown ? { unknown } : {}
      if (!(rounds < state.maxRounds)) return to('done', { reason: 'exhausted', ...remembered })
      if (sent && event.problem === invalidChallengeType)
        return to('done', { reason: 'invalid-challenge' })
      if (sent && event.broadcast) return to('done', { reason: 'broadcast' })
      // mppx doesn't send the caller's Credential again, and its payment may still settle.
      if (sent?.attached && unknown) return to('done', { reason: 'outcome-unknown', unknown })
      if (sent?.attached === false && (unknown || event.problem === paymentExpiredType))
        return to('challenged', { resendOnly: true, ...remembered })
      return to('challenged')
    }
    case 'answer':
      if (status !== 'waiting') return fail()
      return to('done', { reason: event.receipt ? 'receipt' : 'answered' })
    case 'failed':
      return status === 'waiting' || status === 'selected' || status === 'paying'
        ? to('done', { reason: 'failed' })
        : fail()
    case 'select': {
      if (status !== 'challenged') return fail()
      const { expires, id, key, now } = event
      if (resendOnly)
        return key !== undefined && key === sent?.key
          ? to('selected', { key })
          : to('done', { reason: 'resend-only' })
      // A Credential sent again (above) goes as it is: whether its Challenge has since expired is
      // the server's to answer, since it may already have settled.
      if (expires && Number.isNaN(new Date(expires).getTime()))
        throw new InvalidChallengeError({
          ...(id && { id }),
          reason: 'malformed expires timestamp',
        })
      if (expires && Date.parse(expires) <= now) throw new PaymentExpiredError({ expires })
      return to('selected', { key })
    }
    case 'create':
      return status === 'selected' && !resendOnly ? to('paying', { key: state.key }) : fail()
    case 'send': {
      if (status !== 'selected' && status !== 'paying') return fail()
      if (!event.resent)
        return resendOnly
          ? fail()
          : to('waiting', { rounds: rounds + 1, sent: { attached: false, key: event.key } })
      // Only the Credential mppx sent goes again, as it is, and only for the Challenge it pays.
      const bound = sent?.attached === false && state.key !== undefined && state.key === sent.key
      return status === 'selected' && bound ? to('waiting', { rounds: rounds + 1 }) : fail()
    }
    case 'decline':
      if (status !== 'selected' && status !== 'paying') return fail()
      return to('done', { reason: 'declined' })
  }
}

/** A lifecycle instance: the current state, and `dispatch` to apply an event to it. */
export type Lifecycle = { readonly state: State; dispatch(event: Event): State }

/** Starts the lifecycle of one request, with the caller's Credential when it `attached` one. */
export function create(options: { attached?: boolean | undefined; maxRounds: number }): Lifecycle {
  let state: State = {
    maxRounds: options.maxRounds,
    resendOnly: false,
    rounds: 0,
    sent: options.attached ? { attached: true } : undefined,
    status: 'waiting',
  }
  return {
    get state() {
      return state
    },
    dispatch: (event) => (state = transition(state, event)),
  }
}

/** What a method's `createCredential` gets for the selected Challenge. */
export type CreateParameters = {
  /** Fetch's attempt for a method with pre-credential work, settled with the paid response. */
  attempt?: MethodResponse.Attempt | undefined
  challenge: Challenge.Challenge
  /** What the client's spending options let the method do, when they checked this payment. */
  constraints?: SpendHooks.Constraints | undefined
  /** Credential context, parsed by the method's context schema. */
  context?: unknown
  /** Origin the Credential goes to, and the resource it pays for. */
  origin?: string | undefined
  resource?: string | undefined
}

/** Calls `method`'s `createCredential` for the selected Challenge. */
export type Create = (method: Method.AnyClient, parameters: CreateParameters) => Promise<string>

/**
 * Creates mppx's own Credential for the Challenge the `selected` state (as `select` returned it)
 * selected, by the `create` transition: none once the lifecycle has left that state, so a helper
 * kept from an earlier round creates nothing. `run` gets the one function in mppx that calls a
 * method's `createCredential`, to wrap in spending checks, and may call it again to resume a Zone
 * withdrawal still settling for the same Challenge.
 */
export async function createCredential(
  lifecycle: Lifecycle,
  selected: State,
  run: (create: Create) => Promise<string>,
): Promise<string> {
  if (lifecycle.state !== selected) throw new TransitionError(lifecycle.state, { type: 'create' })
  lifecycle.dispatch({ type: 'create' })
  return run(async (method, { attempt, challenge, constraints, context, origin, resource }) => {
    const parsed =
      method.context && context !== undefined ? method.context.parse(context) : undefined
    const parameters = parsed !== undefined ? { challenge, context: parsed } : { challenge }
    if (constraints) SpendHooks.constrain(parameters, constraints)
    if (origin) MethodResponse.attachOrigin(parameters, origin)
    if (resource) MethodResponse.attachResource(parameters, resource)
    if (attempt) MethodResponse.attachAttempt(method, parameters, attempt)
    return method.createCredential(parameters as never)
  })
}
