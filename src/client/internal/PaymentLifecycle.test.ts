import { describe, expect, test } from 'vp/test'

import { InvalidChallengeError, PaymentExpiredError } from '../../Errors.js'
import * as PaymentLifecycle from './PaymentLifecycle.js'

const invalidChallenge = 'https://paymentauth.org/problems/invalid-challenge'
const paymentExpired = 'https://paymentauth.org/problems/payment-expired'
const now = Date.parse('2025-01-15T12:00:00Z')
const future = '2025-01-15T12:05:00Z'
const past = '2025-01-15T11:55:00Z'

type State = PaymentLifecycle.State
type Event = PaymentLifecycle.Event

/** State fixtures, named by what they set up. */
const states = {
  idle: PaymentLifecycle.initial({ maxRounds: 3 }),
  idleNoRounds: PaymentLifecycle.initial({ maxRounds: 0 }),
  challenged: { maxRounds: 3, resendOnly: false, rounds: 0, status: 'challenged' },
  challengedAttached: {
    maxRounds: 3,
    resendOnly: false,
    rounds: 0,
    sent: { attached: true },
    status: 'challenged',
  },
  challengedSent: {
    maxRounds: 3,
    resendOnly: false,
    rounds: 1,
    sent: { attached: false, key: 'a' },
    status: 'challenged',
  },
  challengedResendOnly: {
    maxRounds: 3,
    resendOnly: true,
    rounds: 1,
    sent: { attached: false, key: 'a' },
    status: 'challenged',
  },
  selected: {
    challenge: { expires: future, id: 'a', key: 'a' },
    creating: false,
    matchesSent: false,
    maxRounds: 3,
    resendOnly: false,
    rounds: 0,
    status: 'selected',
  },
  selectedCreating: {
    challenge: { expires: future, id: 'a', key: 'a' },
    creating: true,
    matchesSent: false,
    maxRounds: 3,
    resendOnly: false,
    rounds: 0,
    status: 'selected',
  },
  selectedAfterSend: {
    challenge: { id: 'a', key: 'a' },
    creating: false,
    matchesSent: true,
    maxRounds: 3,
    resendOnly: false,
    rounds: 1,
    sent: { attached: false, key: 'a' },
    status: 'selected',
  },
  selectedAfterAttached: {
    challenge: { id: 'a', key: 'a' },
    creating: false,
    matchesSent: false,
    maxRounds: 3,
    resendOnly: false,
    rounds: 0,
    sent: { attached: true },
    status: 'selected',
  },
  selectedResendOnly: {
    challenge: { expires: past, id: 'a', key: 'a' },
    creating: false,
    matchesSent: true,
    maxRounds: 3,
    resendOnly: true,
    rounds: 1,
    sent: { attached: false, key: 'a' },
    status: 'selected',
  },
  selectedNoExpiry: {
    challenge: { id: 'a', key: 'a' },
    creating: false,
    matchesSent: false,
    maxRounds: 3,
    resendOnly: false,
    rounds: 0,
    status: 'selected',
  },
  selectedExpired: {
    challenge: { expires: past, id: 'a', key: 'a' },
    creating: false,
    matchesSent: false,
    maxRounds: 3,
    resendOnly: false,
    rounds: 0,
    status: 'selected',
  },
  selectedMalformed: {
    challenge: { expires: 'not a date', id: 'a', key: 'a' },
    creating: false,
    matchesSent: false,
    maxRounds: 3,
    resendOnly: false,
    rounds: 0,
    status: 'selected',
  },
  sentAttached: {
    maxRounds: 3,
    resendOnly: false,
    rounds: 0,
    sent: { attached: true },
    status: 'sent',
  },
  sent: {
    maxRounds: 3,
    resendOnly: false,
    rounds: 1,
    sent: { attached: false, key: 'a' },
    status: 'sent',
  },
  sentLastRound: {
    maxRounds: 3,
    resendOnly: false,
    rounds: 3,
    sent: { attached: false, key: 'a' },
    status: 'sent',
  },
  sentResendOnly: {
    maxRounds: 3,
    resendOnly: true,
    rounds: 1,
    sent: { attached: false, key: 'a' },
    status: 'sent',
  },
  settled: { maxRounds: 3, resendOnly: false, rounds: 1, status: 'settled' },
  refused: { maxRounds: 3, reason: 'declined', resendOnly: false, rounds: 0, status: 'refused' },
  outcomeUnknown: {
    maxRounds: 3,
    reason: 'send-failed',
    resendOnly: false,
    rounds: 1,
    status: 'outcome-unknown',
  },
  expired: { maxRounds: 3, reason: 'expired', resendOnly: false, rounds: 0, status: 'expired' },
} satisfies Record<string, State>

/** One event of each type. */
const events = {
  'payment-required': { type: 'payment-required' },
  problem: { type: 'problem', problem: undefined },
  broadcast: { type: 'broadcast' },
  select: { type: 'select', challenge: { id: 'a', key: 'a' } },
  validate: { type: 'validate', now },
  create: { type: 'create', round: 0 },
  decline: { type: 'decline' },
  send: { type: 'send', source: 'supplied', key: 'a' },
  'send-failed': { type: 'send-failed' },
  receipt: { type: 'receipt' },
  response: { type: 'response' },
} satisfies { [type in Event['type']]: Extract<Event, { type: type }> }

/** Every defined transition, by the row of the table in `PaymentLifecycle.ts` it covers. */
const defined: {
  name: string
  from: State
  event: Event
  to: Partial<State> & Record<string, unknown>
  effects?: readonly PaymentLifecycle.Effect[]
}[] = [
  {
    name: 'a first 402 starts a round',
    from: states.idle,
    event: events['payment-required'],
    to: { rounds: 0, status: 'challenged' },
  },
  {
    name: 'a first 402 with no rounds allowed is final',
    from: states.idleNoRounds,
    event: events['payment-required'],
    to: { reason: 'exhausted', status: 'refused' },
  },
  {
    name: 'a first 402 with a round limit that is not a number is final',
    from: PaymentLifecycle.initial({ maxRounds: Number.NaN }),
    event: events['payment-required'],
    to: { reason: 'exhausted', status: 'refused' },
  },
  {
    name: 'a caller-attached Credential goes out with the first request',
    from: states.idle,
    event: { type: 'send', source: 'attached' },
    to: { rounds: 0, sent: { attached: true }, status: 'sent' },
  },
  {
    name: 'a first answer without a 402 settles',
    from: states.idle,
    event: events.response,
    to: { status: 'settled' },
  },
  {
    name: 'invalid-challenge answering a Credential mppx sent is final',
    from: states.challengedSent,
    event: { type: 'problem', problem: invalidChallenge },
    to: { reason: 'invalid-challenge', status: 'refused' },
  },
  {
    name: 'invalid-challenge answering a caller-attached Credential is final',
    from: states.challengedAttached,
    event: { type: 'problem', problem: invalidChallenge },
    to: { reason: 'invalid-challenge', status: 'refused' },
  },
  {
    name: 'payment-expired answering a Credential mppx sent allows only resending it',
    from: states.challengedSent,
    event: { type: 'problem', problem: paymentExpired },
    to: { resendOnly: true, status: 'challenged' },
  },
  {
    name: 'payment-expired answering a caller-attached Credential changes nothing',
    from: states.challengedAttached,
    event: { type: 'problem', problem: paymentExpired },
    to: { resendOnly: false, status: 'challenged' },
  },
  {
    name: 'another problem answering a Credential changes nothing',
    from: states.challengedSent,
    event: { type: 'problem', problem: 'https://paymentauth.org/problems/verification-failed' },
    to: { resendOnly: false, status: 'challenged' },
  },
  {
    name: 'resend-only stays set whatever the next problem',
    from: states.challengedResendOnly,
    event: { type: 'problem', problem: undefined },
    to: { resendOnly: true, status: 'challenged' },
  },
  {
    name: 'a 402 answering a push payment leaves its outcome unknown',
    from: states.challengedSent,
    event: events.broadcast,
    to: { reason: 'broadcast', status: 'outcome-unknown' },
  },
  {
    name: 'a 402 answering a caller-attached push payment leaves its outcome unknown',
    from: states.challengedAttached,
    event: events.broadcast,
    to: { reason: 'broadcast', status: 'outcome-unknown' },
  },
  {
    name: 'selects a Challenge',
    from: states.challenged,
    event: { type: 'select', challenge: { expires: future, id: 'a', key: 'a' } },
    to: {
      challenge: { expires: future, id: 'a', key: 'a' },
      creating: false,
      matchesSent: false,
      status: 'selected',
    },
  },
  {
    name: 'selects the Challenge the Credential sent last pays',
    from: states.challengedSent,
    event: { type: 'select', challenge: { id: 'a', key: 'a' } },
    to: { matchesSent: true, status: 'selected' },
  },
  {
    name: 'selects another Challenge after a Credential was sent',
    from: states.challengedSent,
    event: { type: 'select', challenge: { id: 'b', key: 'b' } },
    to: { matchesSent: false, status: 'selected' },
  },
  {
    name: 'a Challenge without a key never matches the Credential sent last',
    from: states.challengedSent,
    event: { type: 'select', challenge: { id: 'a' } },
    to: { matchesSent: false, status: 'selected' },
  },
  {
    name: 'resend-only selects only the Challenge the Credential sent pays',
    from: states.challengedResendOnly,
    event: { type: 'select', challenge: { id: 'a', key: 'a' } },
    to: { matchesSent: true, resendOnly: true, status: 'selected' },
  },
  {
    name: 'resend-only refuses another Challenge',
    from: states.challengedResendOnly,
    event: { type: 'select', challenge: { id: 'b', key: 'b' } },
    to: { reason: 'resend-only', status: 'refused' },
  },
  {
    name: 'resend-only refuses a Challenge without a key',
    from: states.challengedResendOnly,
    event: { type: 'select', challenge: { id: 'a' } },
    to: { reason: 'resend-only', status: 'refused' },
  },
  {
    name: 'a Challenge that has not expired stays selected',
    from: states.selected,
    event: events.validate,
    to: states.selected,
  },
  {
    name: 'a Challenge without expires stays selected',
    from: states.selectedNoExpiry,
    event: events.validate,
    to: states.selectedNoExpiry,
  },
  {
    name: 'a Challenge expiring now has expired',
    from: { ...states.selected, challenge: { expires: new Date(now).toISOString(), id: 'a' } },
    event: events.validate,
    to: { reason: 'expired', status: 'expired' },
    effects: [
      {
        type: 'reject',
        challengeId: 'a',
        error: 'payment-expired',
        expires: new Date(now).toISOString(),
      },
    ],
  },
  {
    name: 'an expired Challenge is not paid',
    from: states.selectedExpired,
    event: events.validate,
    to: { reason: 'expired', status: 'expired' },
    effects: [{ type: 'reject', challengeId: 'a', error: 'payment-expired', expires: past }],
  },
  {
    name: 'a Challenge whose expires can not be read is not paid',
    from: states.selectedMalformed,
    event: events.validate,
    to: { reason: 'malformed', status: 'expired' },
    effects: [
      { type: 'reject', challengeId: 'a', error: 'invalid-challenge', expires: 'not a date' },
    ],
  },
  {
    name: 'a Challenge that expires while mppx creates its Credential fails only that creation',
    from: { ...states.selectedExpired, creating: true },
    event: events.validate,
    to: { ...states.selectedExpired, creating: true },
    effects: [{ type: 'reject', challengeId: 'a', error: 'payment-expired', expires: past }],
  },
  {
    name: 'a malformed expires found while mppx creates its Credential fails only that creation',
    from: { ...states.selectedMalformed, creating: true },
    event: events.validate,
    to: { ...states.selectedMalformed, creating: true },
    effects: [
      { type: 'reject', challengeId: 'a', error: 'invalid-challenge', expires: 'not a date' },
    ],
  },
  {
    name: 'a Credential sent again skips the expiry check',
    from: states.selectedResendOnly,
    event: events.validate,
    to: states.selectedResendOnly,
  },
  {
    name: 'creates mppx’s own Credential',
    from: states.selected,
    event: events.create,
    to: { creating: true, status: 'selected' },
    effects: [{ type: 'createCredential' }],
  },
  {
    name: 'creates a new Credential for the Challenge already paid when the server asks again',
    from: states.selectedAfterSend,
    event: { type: 'create', round: 1 },
    to: { creating: true, status: 'selected' },
    effects: [{ type: 'createCredential' }],
  },
  {
    name: 'declines before creating',
    from: states.selected,
    event: events.decline,
    to: { reason: 'declined', status: 'refused' },
  },
  {
    name: 'declines after creating',
    from: states.selectedCreating,
    event: events.decline,
    to: { reason: 'declined', status: 'refused' },
  },
  {
    name: 'sends mppx’s own Credential',
    from: states.selectedCreating,
    event: { type: 'send', source: 'own', key: 'a' },
    to: { rounds: 1, sent: { attached: false, key: 'a' }, status: 'sent' },
  },
  {
    name: 'sends a supplied Credential',
    from: states.selected,
    event: { type: 'send', source: 'supplied', key: 'a' },
    to: { rounds: 1, sent: { attached: false, key: 'a' }, status: 'sent' },
  },
  {
    name: 'sends a supplied Credential after creating its own',
    from: states.selectedCreating,
    event: { type: 'send', source: 'supplied' },
    to: { rounds: 1, sent: { attached: false }, status: 'sent' },
  },
  {
    name: 'sends a Credential again',
    from: states.selectedAfterSend,
    event: { type: 'send', source: 'resent', key: 'a' },
    to: { rounds: 2, sent: { attached: false, key: 'a' }, status: 'sent' },
  },
  {
    name: 'sends a Credential again in resend-only',
    from: states.selectedResendOnly,
    event: { type: 'send', source: 'resent', key: 'a' },
    to: { resendOnly: true, rounds: 2, sent: { attached: false, key: 'a' }, status: 'sent' },
  },
  {
    name: 'a 402 answering a Credential starts the next round',
    from: states.sent,
    event: events['payment-required'],
    to: { rounds: 1, status: 'challenged' },
  },
  {
    name: 'a 402 answering a caller-attached Credential starts the first round',
    from: states.sentAttached,
    event: events['payment-required'],
    to: { rounds: 0, sent: { attached: true }, status: 'challenged' },
  },
  {
    name: 'a 402 after the last round is final',
    from: states.sentLastRound,
    event: events['payment-required'],
    to: { reason: 'exhausted', status: 'refused' },
  },
  {
    name: 'resend-only carries into the next round',
    from: states.sentResendOnly,
    event: events['payment-required'],
    to: { resendOnly: true, status: 'challenged' },
  },
  {
    name: 'a Receipt on a 402 leaves the outcome unknown',
    from: states.sent,
    event: events.receipt,
    to: { reason: 'receipt', status: 'outcome-unknown' },
  },
  {
    name: 'a Receipt on a 402 answering a caller-attached Credential leaves the outcome unknown',
    from: states.sentAttached,
    event: events.receipt,
    to: { reason: 'receipt', status: 'outcome-unknown' },
  },
  {
    name: 'a paid request that fails without a response leaves the outcome unknown',
    from: states.sent,
    event: events['send-failed'],
    to: { reason: 'send-failed', status: 'outcome-unknown' },
  },
  {
    name: 'an answer without a 402 settles',
    from: states.sent,
    event: events.response,
    to: { status: 'settled' },
  },
]

/** Events a state accepts only under a guard, sent where the guard fails. */
const guarded: { name: string; from: State; event: Event }[] = [
  {
    name: 'a problem before any Credential was sent',
    from: states.challenged,
    event: { type: 'problem', problem: invalidChallenge },
  },
  {
    name: 'a broadcast before any Credential was sent',
    from: states.challenged,
    event: events.broadcast,
  },
  {
    name: 'a second create for the same Challenge',
    from: states.selectedCreating,
    event: events.create,
  },
  { name: 'create in resend-only', from: states.selectedResendOnly, event: events.create },
  {
    name: 'create for a round that already ended',
    from: states.selectedAfterSend,
    event: { type: 'create', round: 0 },
  },
  { name: 'decline in resend-only', from: states.selectedResendOnly, event: events.decline },
  {
    name: 'sending mppx’s own Credential before creating it',
    from: states.selected,
    event: { type: 'send', source: 'own' },
  },
  {
    name: 'sending a supplied Credential in resend-only',
    from: states.selectedResendOnly,
    event: { type: 'send', source: 'supplied' },
  },
  {
    name: 'sending mppx’s own Credential in resend-only',
    from: { ...states.selectedResendOnly, creating: true },
    event: { type: 'send', source: 'own' },
  },
  {
    name: 'resending before mppx sent any Credential',
    from: states.selected,
    event: { type: 'send', source: 'resent' },
  },
  {
    name: 'resending a caller-attached Credential',
    from: states.selectedAfterAttached,
    event: { type: 'send', source: 'resent' },
  },
  {
    name: 'attaching a Credential after the first request',
    from: states.selected,
    event: { type: 'send', source: 'attached' },
  },
]

/** Event types each status accepts under some guard; every other pair is undefined. */
const accepts: Record<State['status'], readonly Event['type'][]> = {
  idle: ['payment-required', 'send', 'response'],
  challenged: ['problem', 'broadcast', 'select'],
  selected: ['validate', 'create', 'decline', 'send'],
  sent: ['payment-required', 'receipt', 'send-failed', 'response'],
  settled: [],
  refused: [],
  'outcome-unknown': [],
  expired: [],
}

/** One fixture per status. */
const byStatus: Record<State['status'], State> = {
  idle: states.idle,
  challenged: states.challengedSent,
  selected: states.selectedCreating,
  sent: states.sent,
  settled: states.settled,
  refused: states.refused,
  'outcome-unknown': states.outcomeUnknown,
  expired: states.expired,
}

describe('transition', () => {
  test.each(defined)('$name', ({ effects = [], event, from, to }) => {
    const result = PaymentLifecycle.transition(from, event)
    expect(result.state).toMatchObject(to)
    expect(result.effects).toEqual(effects)
  })

  test('only create asks for a Credential', () => {
    for (const { event, effects = [] } of defined)
      expect(
        effects.some((effect) => effect.type === 'createCredential'),
        event.type,
      ).toBe(event.type === 'create')
  })

  test('does not change the state it is given', () => {
    for (const { event, from } of defined) {
      const snapshot = structuredClone(from)
      PaymentLifecycle.transition(from, event)
      expect(from).toEqual(snapshot)
    }
  })

  test.each(guarded)('rejects $name', ({ event, from }) => {
    expect(() => PaymentLifecycle.transition(from, event)).toThrowError(
      PaymentLifecycle.TransitionError,
    )
  })

  const undefinedPairs = Object.entries(byStatus).flatMap(([status, state]) =>
    Object.values(events)
      .filter((event) => !accepts[status as State['status']].includes(event.type))
      .map((event) => ({ event, state, status, type: event.type })),
  )

  test.each(undefinedPairs)('rejects $type in $status', ({ event, state }) => {
    expect(() => PaymentLifecycle.transition(state, event)).toThrowError(
      `Payment lifecycle: "${event.type}" is not allowed in state "${state.status}".`,
    )
  })

  test('covers every status and event type', () => {
    const statuses = new Set(defined.map(({ from }) => from.status))
    for (const status of ['idle', 'challenged', 'selected', 'sent'] as const)
      expect(statuses.has(status), status).toBe(true)
    const types = new Set(defined.map(({ event }) => event.type))
    for (const type of Object.keys(events))
      expect(types.has(type as Event['type']), type).toBe(true)
    for (const [status, types] of Object.entries(accepts))
      for (const type of types)
        expect(
          defined.some(({ event, from }) => from.status === status && event.type === type),
          `${status} + ${type}`,
        ).toBe(true)
  })
})

describe('create', () => {
  test('keeps the state between events', () => {
    const lifecycle = PaymentLifecycle.create({ maxRounds: 3 })
    lifecycle.dispatch({ type: 'payment-required' })
    lifecycle.dispatch({ type: 'select', challenge: { id: 'a', key: 'a' } })
    expect(lifecycle.state).toMatchObject({ status: 'selected' })
    expect(() => lifecycle.dispatch({ type: 'payment-required' })).toThrowError(
      PaymentLifecycle.TransitionError,
    )
    expect(lifecycle.state).toMatchObject({ status: 'selected' })
  })

  test('runs a paid round and a resend after payment-expired', () => {
    const lifecycle = PaymentLifecycle.create({ maxRounds: 3 })
    lifecycle.dispatch({ type: 'payment-required' })
    lifecycle.dispatch({ type: 'select', challenge: { id: 'a', key: 'a' } })
    lifecycle.dispatch({ type: 'create', round: 0 })
    lifecycle.dispatch({ type: 'send', source: 'own', key: 'a' })
    lifecycle.dispatch({ type: 'payment-required' })
    lifecycle.dispatch({ type: 'problem', problem: paymentExpired })
    lifecycle.dispatch({ type: 'select', challenge: { id: 'a', key: 'a' } })
    expect(() => lifecycle.dispatch({ type: 'create', round: 1 })).toThrowError(
      PaymentLifecycle.TransitionError,
    )
    lifecycle.dispatch({ type: 'send', source: 'resent', key: 'a' })
    lifecycle.dispatch({ type: 'response' })
    expect(lifecycle.state).toMatchObject({ rounds: 2, status: 'settled' })
  })
})

describe('validate', () => {
  function selected(expires: string | undefined) {
    const lifecycle = PaymentLifecycle.create({ maxRounds: 3 })
    lifecycle.dispatch({ type: 'payment-required' })
    lifecycle.dispatch({ type: 'select', challenge: { expires, id: 'a' } })
    return lifecycle
  }

  test('passes a Challenge that has not expired', () => {
    expect(() => PaymentLifecycle.validate(selected(future), now)).not.toThrow()
  })

  test('throws PaymentExpiredError for an expired Challenge', () => {
    expect(() => PaymentLifecycle.validate(selected(past), now)).toThrowError(
      new PaymentExpiredError({ expires: past }),
    )
  })

  test('throws InvalidChallengeError for a malformed expires', () => {
    expect(() => PaymentLifecycle.validate(selected('soon'), now)).toThrowError(
      new InvalidChallengeError({ id: 'a', reason: 'malformed expires timestamp' }),
    )
  })
})

describe('createCredential', () => {
  const challenge = {
    id: 'a',
    intent: 'charge',
    method: 'test',
    realm: 'example.com',
    request: {},
  } as never

  function selected() {
    const lifecycle = PaymentLifecycle.create({ maxRounds: 3 })
    lifecycle.dispatch({ type: 'payment-required' })
    lifecycle.dispatch({ type: 'select', challenge: { id: 'a', key: 'a' } })
    return lifecycle
  }

  test('calls the method once the lifecycle allows it', async () => {
    const calls: unknown[] = []
    const method = {
      name: 'test',
      intent: 'charge',
      async createCredential(parameters: unknown) {
        calls.push(parameters)
        return 'credential'
      },
    } as never
    const lifecycle = selected()
    await expect(
      PaymentLifecycle.createCredential(lifecycle, 0, (create) => create(method, { challenge })),
    ).resolves.toBe('credential')
    expect(calls).toEqual([{ challenge }])
    expect(lifecycle.state).toMatchObject({ creating: true, status: 'selected' })
  })

  test('rejects a second Credential for the same Challenge without calling the method', async () => {
    const lifecycle = selected()
    await PaymentLifecycle.createCredential(lifecycle, 0, async () => 'credential')
    let ran = false
    await expect(
      PaymentLifecycle.createCredential(lifecycle, 0, async () => {
        ran = true
        return 'second'
      }),
    ).rejects.toThrowError(PaymentLifecycle.TransitionError)
    expect(ran).toBe(false)
  })

  test('rejects before a Challenge is selected', async () => {
    const lifecycle = PaymentLifecycle.create({ maxRounds: 3 })
    await expect(
      PaymentLifecycle.createCredential(lifecycle, 0, async () => 'credential'),
    ).rejects.toThrowError('Payment lifecycle: "create" is not allowed in state "idle".')
  })

  test('rejects a helper from a round that already ended', async () => {
    const lifecycle = selected()
    lifecycle.dispatch({ type: 'send', source: 'supplied', key: 'a' })
    lifecycle.dispatch({ type: 'payment-required' })
    lifecycle.dispatch({ type: 'select', challenge: { id: 'a', key: 'a' } })
    await expect(
      PaymentLifecycle.createCredential(lifecycle, 0, async () => 'stale'),
    ).rejects.toThrowError(PaymentLifecycle.TransitionError)
    await expect(
      PaymentLifecycle.createCredential(lifecycle, 1, async () => 'credential'),
    ).resolves.toBe('credential')
  })
})
