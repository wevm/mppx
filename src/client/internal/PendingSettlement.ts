import { ZoneSettlementPendingError } from '../../Errors.js'
import * as FundsMoved from './FundsMoved.js'

/**
 * Creates a credential and, while the Zone withdrawal that pays its challenge is still
 * settling, creates it again for the same challenge, up to `attempts` times in all. Each
 * attempt resumes waiting for that withdrawal; requesting a new challenge instead would not
 * settle it sooner.
 *
 * Once any attempt throws {@link ZoneSettlementPendingError}, funds may have moved: `onPending`
 * runs immediately so spending limits keep counting the payment even if an abort or later
 * error ends recovery, and any subsequent `Error` is marked with {@link FundsMoved}.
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
  let pending = false
  for (let attempt = 1; ; attempt++) {
    try {
      signal?.throwIfAborted()
      return await create()
    } catch (error) {
      if (error instanceof ZoneSettlementPendingError) {
        pending = true
        onPending?.()
        if (attempt >= attempts) throw error
        continue
      }
      if (pending && error instanceof Error)
        try {
          FundsMoved.mark(error)
        } catch {}
      throw error
    }
  }
}
