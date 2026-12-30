import type * as Challenge from '../Challenge.js'
import * as Constants from '../Constants.js'
import * as AcceptPayment from '../internal/AcceptPayment.js'

/**
 * Negotiates the Challenges a server built itself against a request's `Accept-Payment` header, by
 * the rules `Mppx.compose` uses for its offers.
 *
 * Returns the Challenges the client accepts, highest `q` first, keeping the given order between
 * equal ones. A Challenge the header doesn't name, or names with `q=0`, is left out. Returns all
 * the Challenges in the given order when the header is absent, malformed or accepts none of them.
 *
 * @param challenges - The Challenges the server offers, in its own order of preference.
 * @param input - The request, or its headers.
 * @returns A new array with the Challenges to send, in order.
 *
 * @example
 * ```ts
 * import { Challenge } from 'mppx'
 * import { AcceptPayment } from 'mppx/server'
 *
 * const headers = new Headers({ 'Cache-Control': 'no-store' })
 * for (const challenge of AcceptPayment.negotiate([alpha, beta], request))
 *   headers.append('WWW-Authenticate', Challenge.serialize(challenge))
 * return new Response(null, { headers, status: 402 })
 * ```
 */
export function negotiate<const challenge extends Challenge.Challenge>(
  challenges: readonly challenge[],
  input: Request | Headers,
): challenge[] {
  const headers = 'headers' in input ? input.headers : input
  return AcceptPayment.negotiate(challenges, headers.get(Constants.Headers.acceptPayment))
}
