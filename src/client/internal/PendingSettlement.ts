import { ZoneSettlementPendingError } from '../../Errors.js'
import * as FundsMoved from './FundsMoved.js'

/**
 * Creates a credential and, while the Zone withdrawal that pays its challenge is still
 * settling, creates it again for the same challenge, up to `attempts` times in all. Each
 * attempt resumes waiting for that withdrawal; requesting a new challenge instead would not
 * settle it sooner.
 *
 * A withdrawal reported `settled` is not retried: it is reported once, and creating the
 * credential again would pay anew.
 *
 * Once any attempt throws {@link ZoneSettlementPendingError}, funds may have moved: `onPending`
 * runs immediately so spending limits keep counting the payment even if an abort or later
 * error ends recovery, without mutating caller-supplied or shared error objects such as
 * `signal.reason`.
 */
export async function resume(
  create: () => Promise<string>,
  options: {
    attempts: number
    onPending?: (() => void) | undefined
    signal?: AbortSignal | undefined
  },
): Promise<string> {
  const { attempts, onPending, signal } = options
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await create()
    } catch (error) {
      if (!(error instanceof ZoneSettlementPendingError)) throw error
      if (!FundsMoved.isNotMoved(error)) onPending?.()
      // A withdrawal found settled is reported once: creating the credential again would pay anew.
      if (error.settled || attempt >= attempts) throw error
    }
  }
}
