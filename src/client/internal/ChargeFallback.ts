import { Json } from 'ox'

import type * as Challenge from '../../Challenge.js'
import type { ChallengeCandidate } from '../../internal/AcceptPayment.js'
import * as FundsMoved from './FundsMoved.js'

// An error class alone cannot establish safety: the same revert can surface from a send.
const failures = new WeakMap<
  Error,
  { challenge: Challenge.Challenge; currencies: readonly string[] }
>()

/** Records an unfunded offer before signing, without wrapping the caller's typed error. */
export function unfunded(
  error: Error,
  challenge: Challenge.Challenge,
  currencies: readonly string[],
) {
  failures.set(error, { challenge, currencies })
  return FundsMoved.markNotMoved(error)
}

/** Keeps only equivalent offers from the caller's ordered list, at most once per currency. */
export function alternatives<candidate extends ChallengeCandidate>(
  error: unknown,
  ordered: readonly candidate[],
): candidate[] {
  const first = ordered[0]
  const failure = error instanceof Error && failures.get(error)
  if (!first || !failure || failure.challenge !== first.challenge || FundsMoved.has(error))
    return []
  const { challenge } = first
  const { currency, ...terms } = challenge.request
  const allowed = new Set(failure.currencies.map((token) => token.toLowerCase()))
  if (typeof currency !== 'string' || !allowed.delete(currency.toLowerCase())) return []
  const expected = Json.canonicalize(terms)
  const ids = new Set([challenge.id])
  const result: candidate[] = []
  for (const item of ordered.slice(1)) {
    const next = item.challenge
    const { currency: token, ...request } = next.request
    if (
      item.method !== first.method ||
      next.realm !== challenge.realm ||
      next.digest !== challenge.digest ||
      ids.has(next.id) ||
      typeof token !== 'string' ||
      !allowed.has(token.toLowerCase()) ||
      Json.canonicalize(request) !== expected
    )
      continue
    ids.add(next.id)
    allowed.delete(token.toLowerCase())
    result.push(item)
    if (!allowed.size) break
  }
  return result
}
