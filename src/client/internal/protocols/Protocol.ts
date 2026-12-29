import type * as Challenge from '../../../Challenge.js'
import type { MaybePromise } from '../../../internal/types.js'

/** One payment protocol over the `http` transport. */
export type Protocol = {
  /** This protocol's challenges from a response; `[]` when the response isn't its concern. */
  getChallenges: (response: Response, request?: RequestInit) => MaybePromise<Challenge.Challenge[]>
  /** Attaches this protocol's credential to a retry request. */
  setCredential: (
    request: RequestInit,
    credential: string,
    options?: { challenge?: Challenge.Challenge | undefined },
  ) => RequestInit
  /**
   * Request headers that carry this protocol's credential. A request that already carries one
   * counts as a paid attempt.
   */
  credentialHeaders?: readonly string[] | undefined
  /**
   * Headers purged from a request before another protocol's credential is attached, so a retry
   * never carries a stale credential of this protocol.
   */
  staleHeaders?: readonly string[] | undefined
  /** Reads this protocol's receipt from a paid response; `undefined` when it carries none. */
  readReceipt?:
    | ((
        response: Response,
      ) => { protocol: string; raw: Record<string, unknown>; reference: string } | undefined)
    | undefined
}
