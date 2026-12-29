import type * as Challenge from '../Challenge.js'

/**
 * A payment protocol other than native MPP that synthesizes challenges, such as x402. Its
 * challenges carry their origin, so client code that handles every protocol alike (spending
 * limits, offer matching) reaches the protocol's logic without importing it.
 */
export type ChallengeOrigin = {
  /** Protocol name, such as `x402`. */
  readonly name: string
  /**
   * Normalizes a challenge of this origin for spending limits. Throws when its terms cannot be
   * read.
   */
  readonly requirement: (challenge: Challenge.Challenge) => {
    amount: string
    asset: string
    network: string
    recipient: string
  }
  /**
   * The offered challenges a credential in this protocol's wire format pays; `undefined` when the
   * credential is not in this protocol's format.
   */
  readonly offersPaidBy: (
    credential: string,
    offered: readonly Challenge.Challenge[],
  ) => readonly Challenge.Challenge[] | undefined
}

const origin = Symbol.for('mppx.challenge.origin')

/** Marks a synthesized challenge as originating from `challengeOrigin`. */
export function mark<const challenge extends object>(
  challenge: challenge,
  challengeOrigin: ChallengeOrigin,
): challenge {
  Object.defineProperty(challenge, origin, { value: challengeOrigin })
  return challenge
}

/** Returns the protocol a challenge was synthesized from; `undefined` for a native MPP challenge. */
export function of(challenge: unknown): ChallengeOrigin | undefined {
  return (challenge as { [origin]?: ChallengeOrigin } | undefined)?.[origin]
}
