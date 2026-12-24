import { describe, expect, test } from 'vp/test'

import { InvalidChallengeError, PaymentExpiredError } from '../../Errors.js'
import * as PaymentLifecycle from './PaymentLifecycle.js'

const invalidChallenge = 'https://paymentauth.org/problems/invalid-challenge'
const paymentExpired = 'https://paymentauth.org/problems/payment-expired'
const outcomeUnknown = 'https://paymentauth.org/problems/payment-outcome-unknown'
const now = Date.parse('2025-01-15T12:00:00Z')
const past = '2025-01-15T11:55:00Z'

type State = PaymentLifecycle.State
type Event = PaymentLifecycle.Event

const base = { maxRounds: 3, resendOnly: false, rounds: 0 }
/** A Credential mppx sent for Challenge `a`. */
const sentA = { attached: false, key: 'a' }

/** State fixtures, named by what they set up. */
const states = {
  waiting: { ...base, status: 'waiting' },
  waitingAttached: { ...base, sent: { attached: true }, status: 'waiting' },
  waitingSent: { ...base, rounds: 1, sent: sentA, status: 'waiting' },
  waitingLastRound: { ...base, rounds: 3, sent: sentA, status: 'waiting' },
  challenged: { ...base, status: 'challenged' },
  challengedResendOnly: { ...base, resendOnly: true, rounds: 1, sent: sentA, status: 'challenged' },
  selected: { ...base, key: 'a', status: 'selected' },
  selectedSent: { ...base, key: 'a', rounds: 1, sent: sentA, status: 'selected' },
  selectedResendOnly: {
    ...base,
    key: 'a',
    resendOnly: true,
    rounds: 1,
    sent: sentA,
    status: 'selected',
  },
  paying: { ...base, key: 'a', status: 'paying' },
  done: { ...base, reason: 'declined', status: 'done' },
} satisfies Record<string, State>

/** One event of each type. */
const events = {
  challenge: { type: 'challenge' },
  answer: { type: 'answer' },
  failed: { type: 'failed' },
  select: { type: 'select', key: 'a', now },
  create: { type: 'create' },
  send: { type: 'send', key: 'a' },
  decline: { type: 'decline' },
} satisfies { [type in Event['type']]: Extract<Event, { type: type }> }

/** One case per row of the table in `PaymentLifecycle.ts`. */
const rules: { name: string; from: State; event: Event; to: Partial<State> }[] = [
  {
    name: 'a 402 after the last round is final',
    from: states.waitingLastRound,
    event: events.challenge,
    to: { reason: 'exhausted', status: 'done' },
  },
  {
    name: 'invalid-challenge answering a Credential is final: it may have settled',
    from: states.waitingSent,
    event: { type: 'challenge', problem: invalidChallenge },
    to: { reason: 'invalid-challenge', status: 'done' },
  },
  {
    name: 'a 402 answering a push payment leaves its outcome unknown',
    from: states.waitingSent,
    event: { type: 'challenge', broadcast: true },
    to: { reason: 'broadcast', status: 'done' },
  },
  {
    name: 'payment-expired answering a Credential mppx sent allows only resending it',
    from: states.waitingSent,
    event: { type: 'challenge', problem: paymentExpired },
    to: { resendOnly: true, status: 'challenged' },
  },
  {
    name: 'payment-outcome-unknown answering the caller’s Credential is final: it may still settle',
    from: states.waitingAttached,
    event: { type: 'challenge', problem: outcomeUnknown },
    to: { reason: 'outcome-unknown', status: 'done', unknown: true },
  },
  {
    name: 'payment-outcome-unknown answering a Credential mppx sent allows only resending it',
    from: states.waitingSent,
    event: { type: 'challenge', problem: outcomeUnknown },
    to: { resendOnly: true, status: 'challenged', unknown: true },
  },
  {
    name: 'payment-outcome-unknown after the last round is final and remembered',
    from: states.waitingLastRound,
    event: { type: 'challenge', problem: outcomeUnknown },
    to: { reason: 'exhausted', status: 'done', unknown: true },
  },
  {
    name: 'a first 402 starts a round, whatever problem it carries',
    from: states.waiting,
    event: { type: 'challenge', broadcast: true, problem: invalidChallenge },
    to: { resendOnly: false, rounds: 0, status: 'challenged' },
  },
  {
    name: 'a Receipt on a 402 leaves the outcome unknown',
    from: states.waitingSent,
    event: { type: 'answer', receipt: true },
    to: { reason: 'receipt', status: 'done' },
  },
  {
    name: 'an answer without a 402 ends the request',
    from: states.waitingSent,
    event: events.answer,
    to: { reason: 'answered', status: 'done' },
  },
  {
    name: 'a paid request that fails without a response leaves the outcome unknown',
    from: states.waitingSent,
    event: events.failed,
    to: { reason: 'failed', status: 'done' },
  },
  {
    name: 'a round that fails before sending ends the request',
    from: states.selected,
    event: events.failed,
    to: { reason: 'failed', status: 'done' },
  },
  {
    name: 'a round that fails while creating its Credential ends the request',
    from: states.paying,
    event: events.failed,
    to: { reason: 'failed', status: 'done' },
  },
  {
    name: 'after payment-expired, another Challenge ends the request',
    from: states.challengedResendOnly,
    event: { type: 'select', key: 'b', now },
    to: { reason: 'resend-only', status: 'done' },
  },
  {
    name: 'selects a Challenge',
    from: states.challenged,
    event: { type: 'select', expires: '2025-01-15T12:05:00Z', id: 'a', key: 'a', now },
    to: { key: 'a', status: 'selected' },
  },
  {
    name: 'creates mppx’s own Credential',
    from: states.selected,
    event: events.create,
    to: { key: 'a', status: 'paying' },
  },
  {
    name: 'sends the Credential mppx sent last again, keeping its Challenge',
    from: states.selectedSent,
    event: { type: 'send', resent: true },
    to: { rounds: 2, sent: sentA, status: 'waiting' },
  },
  {
    name: 'sends a new Credential, mppx’s own or one a hook supplied',
    from: states.paying,
    event: { type: 'send', key: 'b' },
    to: { rounds: 1, sent: { attached: false, key: 'b' }, status: 'waiting' },
  },
  {
    name: 'declines to pay',
    from: states.selected,
    event: events.decline,
    to: { reason: 'declined', status: 'done' },
  },
  {
    name: 'declines to pay after mppx created its own Credential',
    from: states.paying,
    event: events.decline,
    to: { reason: 'declined', status: 'done' },
  },
]

/** Events a state allows only under a guard, sent where the guard fails. */
const guarded: { name: string; from: State; event: Event }[] = [
  { name: 'create after payment-expired', from: states.selectedResendOnly, event: events.create },
  { name: 'a second create for the same Challenge', from: states.paying, event: events.create },
  {
    name: 'a new Credential after payment-expired',
    from: states.selectedResendOnly,
    event: events.send,
  },
  {
    name: 'resending before mppx sent a Credential',
    from: states.selected,
    event: { type: 'send', resent: true },
  },
  {
    name: 'resending a caller-attached Credential',
    from: { ...states.selected, sent: { attached: true } },
    event: { type: 'send', resent: true },
  },
  {
    name: 'resending for another Challenge than the one it pays',
    from: { ...states.selectedSent, key: 'b' },
    event: { type: 'send', resent: true },
  },
  {
    name: 'resending for a Challenge without a key',
    from: { ...states.selectedSent, key: undefined, sent: { attached: false } },
    event: { type: 'send', resent: true },
  },
  {
    name: 'resending after creating a new Credential',
    from: { ...states.selectedSent, status: 'paying' },
    event: { type: 'send', resent: true },
  },
]

/** Event types each status allows under some guard; every other pair is undefined. */
const allows: Record<State['status'], readonly Event['type'][]> = {
  waiting: ['challenge', 'answer', 'failed'],
  challenged: ['select'],
  selected: ['create', 'send', 'decline', 'failed'],
  paying: ['send', 'decline', 'failed'],
  done: [],
}

/** One fixture per status. */
const byStatus: Record<State['status'], State> = {
  waiting: states.waitingSent,
  challenged: states.challenged,
  selected: states.selected,
  paying: states.paying,
  done: states.done,
}

describe('transition', () => {
  test.each(rules)('$name', ({ event, from, to }) => {
    expect(PaymentLifecycle.transition(from, event)).toMatchObject(to)
  })

  test('covers every allowed status and event pair', () => {
    for (const [status, types] of Object.entries(allows))
      for (const type of types)
        expect(
          rules.some(({ event, from }) => from.status === status && event.type === type),
          `${status} + ${type}`,
        ).toBe(true)
  })

  test('does not change the state it is given', () => {
    for (const { event, from } of rules) {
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
      .filter((event) => !allows[status as State['status']].includes(event.type))
      .map((event) => ({ event, state, status, type: event.type })),
  )

  test.each(undefinedPairs)('rejects $type in $status', ({ event, state }) => {
    expect(() => PaymentLifecycle.transition(state, event)).toThrowError(
      `Payment lifecycle: "${event.type}" is not allowed in state "${state.status}".`,
    )
  })

  describe('select checks expires', () => {
    const select = (expires: string) =>
      PaymentLifecycle.transition(states.challenged, { type: 'select', expires, id: 'a', now })

    test('an expired Challenge is not paid', () => {
      expect(() => select(past)).toThrowError(new PaymentExpiredError({ expires: past }))
    })

    test('a Challenge expiring now has expired', () => {
      const expires = new Date(now).toISOString()
      expect(() => select(expires)).toThrowError(new PaymentExpiredError({ expires }))
    })

    test('a Challenge whose expires can not be read is not paid', () => {
      expect(() => select('soon')).toThrowError(
        new InvalidChallengeError({ id: 'a', reason: 'malformed expires timestamp' }),
      )
    })

    test('a Credential sent again after payment-expired skips the check', () => {
      expect(
        PaymentLifecycle.transition(states.challengedResendOnly, {
          type: 'select',
          expires: past,
          key: 'a',
          now,
        }),
      ).toMatchObject({ key: 'a', status: 'selected' })
    })
  })
})

// Requests that paid twice, or could have, before the rule that stops them.
describe('double-pay regressions', () => {
  function paid() {
    const lifecycle = PaymentLifecycle.create({ maxRounds: 3 })
    lifecycle.dispatch({ type: 'challenge' })
    lifecycle.dispatch({ type: 'select', key: 'a', now })
    lifecycle.dispatch({ type: 'create' })
    lifecycle.dispatch({ type: 'send', key: 'a' })
    return lifecycle
  }

  test('after payment-expired only the same Credential goes again, for the rest of the request', () => {
    const lifecycle = paid()
    lifecycle.dispatch({ type: 'challenge', problem: paymentExpired })
    lifecycle.dispatch({ type: 'select', key: 'a', now })
    expect(() => lifecycle.dispatch({ type: 'create' })).toThrowError(
      PaymentLifecycle.TransitionError,
    )
    expect(() => lifecycle.dispatch({ type: 'send', key: 'a' })).toThrowError(
      PaymentLifecycle.TransitionError,
    )
    lifecycle.dispatch({ type: 'send', resent: true })
    // A later answer without the problem doesn't say the Credential failed either.
    lifecycle.dispatch({ type: 'challenge' })
    expect(lifecycle.dispatch({ type: 'select', key: 'b', now })).toMatchObject({
      reason: 'resend-only',
      status: 'done',
    })
  })

  test('after payment-outcome-unknown only the same Credential goes again, and the outcome stays unknown', () => {
    const lifecycle = paid()
    lifecycle.dispatch({ type: 'challenge', problem: outcomeUnknown })
    lifecycle.dispatch({ type: 'select', key: 'a', now })
    expect(() => lifecycle.dispatch({ type: 'create' })).toThrowError(
      PaymentLifecycle.TransitionError,
    )
    lifecycle.dispatch({ type: 'send', resent: true })
    // A later payment-expired, or a fresh Challenge, doesn't settle it.
    lifecycle.dispatch({ type: 'challenge', problem: paymentExpired })
    expect(lifecycle.dispatch({ type: 'select', key: 'b', now })).toMatchObject({
      reason: 'resend-only',
      status: 'done',
      unknown: true,
    })
  })

  test('a Credential sent again keeps the Challenge it pays', () => {
    const lifecycle = paid()
    lifecycle.dispatch({ type: 'challenge', problem: paymentExpired })
    lifecycle.dispatch({ type: 'select', key: 'a', now })
    expect(lifecycle.dispatch({ type: 'send', resent: true }).sent).toEqual(sentA)
    lifecycle.dispatch({ type: 'challenge' })
    expect(lifecycle.dispatch({ type: 'select', key: 'a', now })).toMatchObject({
      status: 'selected',
    })
  })

  test('invalid-challenge answering a caller-attached Credential is final', () => {
    const lifecycle = PaymentLifecycle.create({ attached: true, maxRounds: 3 })
    expect(lifecycle.dispatch({ type: 'challenge', problem: invalidChallenge })).toMatchObject({
      reason: 'invalid-challenge',
      status: 'done',
    })
  })

  test('payment-expired answering a caller-attached Credential lets mppx pay', () => {
    const lifecycle = PaymentLifecycle.create({ attached: true, maxRounds: 3 })
    lifecycle.dispatch({ type: 'challenge', problem: paymentExpired })
    lifecycle.dispatch({ type: 'select', key: 'a', now })
    expect(lifecycle.dispatch({ type: 'create' })).toMatchObject({ status: 'paying' })
  })

  test('a push payment a 402 answers is not paid again, even with payment-expired', () => {
    const lifecycle = paid()
    expect(
      lifecycle.dispatch({ type: 'challenge', broadcast: true, problem: paymentExpired }),
    ).toMatchObject({ reason: 'broadcast', status: 'done' })
  })

  test('stops after maxRounds Credentials, a round limit that is not a number included', () => {
    for (const maxRounds of [0, Number.NaN])
      expect(PaymentLifecycle.create({ maxRounds }).dispatch({ type: 'challenge' })).toMatchObject({
        reason: 'exhausted',
        status: 'done',
      })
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
    lifecycle.dispatch({ type: 'challenge' })
    return { lifecycle, state: lifecycle.dispatch({ type: 'select', key: 'a', now }) }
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
    const { lifecycle, state } = selected()
    await expect(
      PaymentLifecycle.createCredential(lifecycle, state, (create) =>
        create(method, { challenge }),
      ),
    ).resolves.toBe('credential')
    expect(calls).toEqual([{ challenge }])
    expect(lifecycle.state).toMatchObject({ status: 'paying' })
  })

  test('creates nothing a second time for the same Challenge', async () => {
    const { lifecycle, state } = selected()
    await PaymentLifecycle.createCredential(lifecycle, state, async () => 'credential')
    let ran = false
    await expect(
      PaymentLifecycle.createCredential(lifecycle, state, async () => {
        ran = true
        return 'second'
      }),
    ).rejects.toThrowError(PaymentLifecycle.TransitionError)
    expect(ran).toBe(false)
  })

  test('creates nothing from a helper kept from an earlier round', async () => {
    const { lifecycle, state } = selected()
    lifecycle.dispatch({ type: 'send', key: 'a' })
    lifecycle.dispatch({ type: 'challenge' })
    const next = lifecycle.dispatch({ type: 'select', key: 'b', now })
    await expect(
      PaymentLifecycle.createCredential(lifecycle, state, async () => 'stale'),
    ).rejects.toThrowError(PaymentLifecycle.TransitionError)
    await expect(
      PaymentLifecycle.createCredential(lifecycle, next, async () => 'credential'),
    ).resolves.toBe('credential')
  })

  test('creates nothing after payment-expired', async () => {
    const lifecycle = PaymentLifecycle.create({ maxRounds: 3 })
    lifecycle.dispatch({ type: 'challenge' })
    lifecycle.dispatch({ type: 'select', key: 'a', now })
    lifecycle.dispatch({ type: 'send', key: 'a' })
    lifecycle.dispatch({ type: 'challenge', problem: paymentExpired })
    const state = lifecycle.dispatch({ type: 'select', key: 'a', now })
    await expect(
      PaymentLifecycle.createCredential(lifecycle, state, async () => 'credential'),
    ).rejects.toThrowError(PaymentLifecycle.TransitionError)
  })
})
