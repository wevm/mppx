import type * as Challenge from '../../Challenge.js'
import { InvalidChallengeError, PaymentExpiredError } from '../../Errors.js'
import type * as Method from '../../Method.js'
import * as MethodResponse from './MethodResponse.js'
import * as SpendHooks from './SpendHooks.js'

/*
 * The client payment lifecycle of one request: a fetch call, a `Mppx.createCredential` call, an
 * MCP tool call or a CLI request. It decides which Challenge may be paid, when mppx may create a
 * Credential, when it may only send again the Credential it sent, and when it stops.
 *
 * {@link transition} is pure: it reads no clock and does no I/O, so time arrives in events. Each
 * flow feeds it events in the order it checks them and acts on the state and effects it returns.
 * {@link createCredential} carries out the `createCredential` effect: it is the one place in mppx
 * that calls a method's `createCredential`.
 *
 * | From       | Event              | Guard                                              | To                            | Effects            |
 * | ---------- | ------------------ | -------------------------------------------------- | ----------------------------- | ------------------ |
 * | idle       | `payment-required` | rounds < maxRounds                                 | challenged                    |                    |
 * | idle       | `payment-required` | otherwise                                          | refused (exhausted)           |                    |
 * | idle       | `send` attached    |                                                    | sent                          |                    |
 * | idle       | `response`         |                                                    | settled                       |                    |
 * | challenged | `problem`          | a Credential was sent; invalid-challenge           | refused (invalid-challenge)   |                    |
 * | challenged | `problem`          | mppx sent it; payment-expired                      | challenged, resend-only       |                    |
 * | challenged | `problem`          | a Credential was sent; other                       | challenged                    |                    |
 * | challenged | `broadcast`        | a Credential was sent                              | outcome-unknown (broadcast)   |                    |
 * | challenged | `select`           | resend-only; another Challenge                     | refused (resend-only)         |                    |
 * | challenged | `select`           | otherwise                                          | selected                      |                    |
 * | selected   | `validate`         | not resend-only, not creating; `expires` malformed | expired (malformed)           | `reject`           |
 * | selected   | `validate`         | not resend-only, not creating; `expires` <= now    | expired (expired)             | `reject`           |
 * | selected   | `validate`         | not resend-only, creating; malformed or expired    | selected                      | `reject`           |
 * | selected   | `validate`         | otherwise                                          | selected                      |                    |
 * | selected   | `create`           | not resend-only; not yet created; same round       | selected, creating            | `createCredential` |
 * | selected   | `decline`          | not resend-only                                    | refused (declined)            |                    |
 * | selected   | `send` own         | not resend-only; creating                          | sent, rounds + 1              |                    |
 * | selected   | `send` supplied    | not resend-only                                    | sent, rounds + 1              |                    |
 * | selected   | `send` resent      | mppx sent a Credential before                      | sent, rounds + 1              |                    |
 * | sent       | `payment-required` | rounds < maxRounds                                 | challenged                    |                    |
 * | sent       | `payment-required` | otherwise                                          | refused (exhausted)           |                    |
 * | sent       | `receipt`          |                                                    | outcome-unknown (receipt)     |                    |
 * | sent       | `send-failed`      |                                                    | outcome-unknown (send-failed) |                    |
 * | sent       | `response`         |                                                    | settled                       |                    |
 *
 * Every other event is undefined in that state: {@link transition} throws. settled, refused,
 * outcome-unknown and expired are terminal.
 */

const invalidChallengeType = 'https://paymentauth.org/problems/invalid-challenge'
const paymentExpiredType = 'https://paymentauth.org/problems/payment-expired'

/** The Credential sent last with the request. */
export type Sent = {
  /** Whether the caller attached it to the first request, rather than mppx sending it. */
  attached: boolean
  /** The flow's key for the Challenge it pays; unset when it can't be matched to an offer. */
  key?: string | undefined
}

/** The selected Challenge, as the lifecycle needs it. */
export type Selection = {
  /** The Challenge's `expires`, checked by `validate`. */
  expires?: string | undefined
  /** The Challenge's `id`, reported when its `expires` can't be read. */
  id?: string | undefined
  /** The flow's key for the Challenge, matched against the Credential sent last. */
  key?: string | undefined
}

/** Where the Credential a `send` event sends comes from. */
export type Source =
  /** The caller attached it to the first request. */
  | 'attached'
  /** mppx created it for the selected Challenge in this round. */
  | 'own'
  /** An event handler, `onChallenge` or a plugin returned it instead of mppx's own. */
  | 'supplied'
  /** mppx sent it before and sends it again as it is. */
  | 'resent'

/** Fields every state keeps. */
type Common = {
  /** Most Credentials mppx sends for the request. */
  maxRounds: number
  /** Credentials mppx sent so far, a caller's attached one excluded. */
  rounds: number
  /**
   * Set once payment-expired answers a Credential mppx sent. That answer doesn't say whether it
   * settled, so for the rest of the request only that Credential may go again, for its Challenge.
   */
  resendOnly: boolean
  /** The Credential sent last, if any. */
  sent?: Sent | undefined
}

/** A lifecycle state. settled, refused, outcome-unknown and expired are terminal. */
export type State = Common &
  (
    | {
        /** No 402 yet. */
        status: 'idle'
      }
    | {
        /** A 402 asks for payment and no Challenge is selected yet. */
        status: 'challenged'
      }
    | {
        /** A Challenge is selected; a Credential for it may be created, supplied or sent again. */
        status: 'selected'
        challenge: Selection
        /** Whether mppx started creating its own Credential for the selected Challenge. */
        creating: boolean
        /** Whether the selected Challenge is the one the Credential sent last pays. */
        matchesSent: boolean
      }
    | {
        /** A Credential went out with the request; its answer is pending. */
        status: 'sent'
        sent: Sent
      }
    | {
        /** The server answered without asking for payment. */
        status: 'settled'
      }
    | {
        /** No Credential may be sent: the 402 is the server's final answer. */
        status: 'refused'
        reason: 'declined' | 'exhausted' | 'invalid-challenge' | 'resend-only'
      }
    | {
        /** A Credential went out and whether it paid is unknown: nothing may be paid again. */
        status: 'outcome-unknown'
        reason: 'broadcast' | 'receipt' | 'send-failed'
      }
    | {
        /** The selected Challenge expired, or its expiry can't be read, before it was paid. */
        status: 'expired'
        reason: 'expired' | 'malformed'
      }
  )

/** An event a flow feeds the lifecycle. */
export type Event =
  | {
      /** A 402 asks for payment: the first one, or the answer to a Credential sent. */
      type: 'payment-required'
    }
  | {
      /** The problem type of a 402 that answers a Credential sent. */
      type: 'problem'
      problem: string | undefined
    }
  | {
      /** A Credential sent moved funds before the server answered with a 402 (a push payment). */
      type: 'broadcast'
    }
  | {
      /** The flow selected a Challenge to pay. */
      type: 'select'
      challenge: Selection
    }
  | {
      /** Checks the selected Challenge's `expires` at `now`, in milliseconds since the epoch. */
      type: 'validate'
      now: number
    }
  | {
      /** Creates mppx's own Credential for the Challenge selected in `round`. */
      type: 'create'
      /** The `rounds` count when the Challenge was selected: a call after that round creates nothing. */
      round: number
    }
  | {
      /** `onChallenge` (or the CLI's prompt) declined to pay the selected Challenge. */
      type: 'decline'
    }
  | {
      /** A Credential goes out with the request. */
      type: 'send'
      source: Source
      /** The flow's key for the Challenge it pays; unset when it can't be matched to an offer. */
      key?: string | undefined
    }
  | {
      /** The request carrying the Credential failed without a response. */
      type: 'send-failed'
    }
  | {
      /** A 402 that answers a `charge` Credential carries a Receipt. */
      type: 'receipt'
    }
  | {
      /** The server answered without asking for payment. */
      type: 'response'
    }

/** A side effect a transition asks for. */
export type Effect =
  | {
      /** Create mppx's own Credential for the selected Challenge, by {@link createCredential}. */
      type: 'createCredential'
    }
  | {
      /** Fail with the error `Expires.assert` throws for the selected Challenge. */
      type: 'reject'
      error: 'invalid-challenge' | 'payment-expired'
      challengeId?: string | undefined
      expires: string
    }

/** The state a transition leads to, and the effects it asks for. */
export type Result = { state: State; effects: readonly Effect[] }

/** Thrown for an event the lifecycle doesn't define in the current state. */
export class TransitionError extends Error {
  override readonly name = 'PaymentLifecycleTransitionError'
  /** The rejected event's type. */
  readonly event: Event['type']
  /** The state the event was rejected in. */
  readonly status: State['status']

  constructor(state: State, event: Event) {
    super(`Payment lifecycle: "${event.type}" is not allowed in state "${state.status}".`)
    this.event = event.type
    this.status = state.status
  }
}

/** Returns the state before the first 402. */
export function initial(options: { maxRounds: number }): State {
  return { maxRounds: options.maxRounds, resendOnly: false, rounds: 0, status: 'idle' }
}

/**
 * Applies `event` to `state`, returning the next state and the effects to carry out. Pure: it
 * reads no clock and does no I/O. Throws {@link TransitionError} for an event the lifecycle
 * doesn't define in `state`.
 */
export function transition(state: State, event: Event): Result {
  const result = step(state, event)
  if (!result) throw new TransitionError(state, event)
  return result
}

function step(state: State, event: Event): Result | undefined {
  const { maxRounds, resendOnly, rounds, sent } = state
  const common: Common = { maxRounds, resendOnly, rounds, ...(sent && { sent }) }
  switch (event.type) {
    case 'payment-required': {
      if (state.status !== 'idle' && state.status !== 'sent') return undefined
      if (!(rounds < maxRounds)) return to({ ...common, status: 'refused', reason: 'exhausted' })
      return to({ ...common, status: 'challenged' })
    }
    case 'problem': {
      if (state.status !== 'challenged' || !sent) return undefined
      // invalid-challenge answering a Credential sent can mean it already settled (a replay):
      // paying a fresh Challenge would pay twice.
      if (event.problem === invalidChallengeType)
        return to({ ...common, status: 'refused', reason: 'invalid-challenge' })
      // payment-expired doesn't say whether the Credential mppx sent settled.
      if (event.problem === paymentExpiredType && !sent.attached)
        return to({ ...common, resendOnly: true, status: 'challenged' })
      return to(state)
    }
    case 'broadcast': {
      if (state.status !== 'challenged' || !sent) return undefined
      return to({ ...common, status: 'outcome-unknown', reason: 'broadcast' })
    }
    case 'select': {
      if (state.status !== 'challenged') return undefined
      const { key } = event.challenge
      const matchesSent = key !== undefined && sent?.key === key
      if (resendOnly && !matchesSent)
        return to({ ...common, status: 'refused', reason: 'resend-only' })
      return to({
        ...common,
        challenge: event.challenge,
        creating: false,
        matchesSent,
        status: 'selected',
      })
    }
    case 'validate': {
      if (state.status !== 'selected') return undefined
      const { expires, id } = state.challenge
      // A Credential sent again goes as it is: whether its Challenge has since expired is the
      // server's to answer, since it may already have settled.
      if (resendOnly || !expires) return to(state)
      const error = Number.isNaN(new Date(expires).getTime())
        ? 'invalid-challenge'
        : Date.parse(expires) <= event.now
          ? 'payment-expired'
          : undefined
      if (!error) return to(state)
      const effects: Effect[] = [{ type: 'reject', error, expires, ...(id && { challengeId: id }) }]
      // While mppx creates its own Credential, an expired Challenge fails only that creation: a
      // Credential a hook supplies instead may still go, and the server answers for it.
      if (state.creating) return to(state, effects)
      const reason = error === 'payment-expired' ? 'expired' : 'malformed'
      return to({ ...common, status: 'expired', reason }, effects)
    }
    case 'create': {
      // At most one Credential of mppx's own per selected Challenge, none in resend-only, and none
      // for a round that already ended.
      if (state.status !== 'selected' || resendOnly || state.creating || event.round !== rounds)
        return undefined
      return to({ ...state, creating: true }, [{ type: 'createCredential' }])
    }
    case 'decline': {
      if (state.status !== 'selected' || resendOnly) return undefined
      return to({ ...common, status: 'refused', reason: 'declined' })
    }
    case 'send': {
      if (event.source === 'attached') {
        if (state.status !== 'idle') return undefined
        return to({ ...common, sent: { attached: true }, status: 'sent' })
      }
      if (state.status !== 'selected') return undefined
      if (event.source === 'resent') {
        if (!sent || sent.attached) return undefined
      } else if (resendOnly || (event.source === 'own' && !state.creating)) return undefined
      const next: Sent = { attached: false, ...(event.key !== undefined && { key: event.key }) }
      return to({ ...common, rounds: rounds + 1, sent: next, status: 'sent' })
    }
    case 'send-failed': {
      if (state.status !== 'sent') return undefined
      return to({ ...common, status: 'outcome-unknown', reason: 'send-failed' })
    }
    case 'receipt': {
      if (state.status !== 'sent') return undefined
      return to({ ...common, status: 'outcome-unknown', reason: 'receipt' })
    }
    case 'response': {
      if (state.status !== 'idle' && state.status !== 'sent') return undefined
      return to({ ...common, status: 'settled' })
    }
  }
}

function to(state: State, effects: readonly Effect[] = []): Result {
  return { effects, state }
}

/** A lifecycle instance: the current state and a way to apply events to it. */
export type Lifecycle = {
  /** The current state. */
  readonly state: State
  /** Applies `event` with {@link transition}, keeping the state it leads to. */
  dispatch(event: Event): Result
}

/** Starts the lifecycle of one request. */
export function create(options: { maxRounds: number }): Lifecycle {
  let state = initial(options)
  return {
    get state() {
      return state
    },
    dispatch(event) {
      const result = transition(state, event)
      state = result.state
      return result
    },
  }
}

/**
 * Checks that the selected Challenge has not expired at `now`, throwing the error
 * `Expires.assert` throws when it has or its `expires` can't be read.
 */
export function validate(lifecycle: Lifecycle, now: number = Date.now()): void {
  for (const effect of lifecycle.dispatch({ type: 'validate', now }).effects)
    if (effect.type === 'reject')
      throw effect.error === 'payment-expired'
        ? new PaymentExpiredError({ expires: effect.expires })
        : new InvalidChallengeError({
            ...(effect.challengeId && { id: effect.challengeId }),
            reason: 'malformed expires timestamp',
          })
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
  /** Origin the Credential goes to. */
  origin?: string | undefined
  /** Resource the Credential pays for. */
  resource?: string | undefined
}

/** Calls `method`'s `createCredential` for the selected Challenge. */
export type Create = (method: Method.AnyClient, parameters: CreateParameters) => Promise<string>

/**
 * Creates mppx's own Credential for the selected Challenge. It applies the `create` event, which
 * allows this once per selected Challenge and never after payment-expired, then carries out its
 * `createCredential` effect: `run` gets the one function in mppx that calls a method's
 * `createCredential`, to wrap in the flow's spending checks. `run` may call it again to resume a
 * Zone withdrawal still settling for the same Challenge. `round` is `lifecycle.state.rounds` when
 * the flow selected the Challenge, so a `createCredential` helper called after that round ended
 * creates nothing.
 */
export function createCredential(
  lifecycle: Lifecycle,
  round: number,
  run: (create: Create) => Promise<string>,
): Promise<string> {
  let effects: readonly Effect[]
  try {
    ;({ effects } = lifecycle.dispatch({ type: 'create', round }))
  } catch (error) {
    return Promise.reject(error)
  }
  if (!effects.some((effect) => effect.type === 'createCredential'))
    return Promise.reject(new Error('Payment lifecycle did not allow creating a Credential.'))
  return run(createMethodCredential)
}

async function createMethodCredential(
  method: Method.AnyClient,
  options: CreateParameters,
): Promise<string> {
  const { attempt, challenge, constraints, context, origin, resource } = options
  const parsedContext =
    method.context && context !== undefined ? method.context.parse(context) : undefined
  const parameters =
    parsedContext !== undefined ? { challenge, context: parsedContext } : { challenge }
  if (constraints) SpendHooks.constrain(parameters, constraints)
  if (origin) MethodResponse.attachOrigin(parameters, origin)
  if (resource) MethodResponse.attachResource(parameters, resource)
  if (attempt) MethodResponse.attachAttempt(method, parameters, attempt)
  return method.createCredential(parameters as never)
}
