import { describe, expect, test } from 'vp/test'

import * as Errors from '../../Errors.js'
import * as FundsMoved from './FundsMoved.js'
import * as PendingSettlement from './PendingSettlement.js'

const pending = () => new Errors.ZoneSettlementPendingError({ challengeId: 'abc', zoneId: 3 })

describe('PendingSettlement.resume', () => {
  test('creates the credential again for the same challenge while it settles', async () => {
    let calls = 0
    const credential = await PendingSettlement.resume(
      async () => {
        calls++
        if (calls < 3) throw pending()
        return 'credential'
      },
      { attempts: 3 },
    )
    expect(credential).toBe('credential')
    expect(calls).toBe(3)
  })

  test('throws the settlement-pending error after the last attempt', async () => {
    let calls = 0
    const error = await PendingSettlement.resume(
      async () => {
        calls++
        throw pending()
      },
      { attempts: 2 },
    ).catch((error: Error) => error)
    expect(error).toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(calls).toBe(2)
  })

  test('does not retry other errors', async () => {
    let calls = 0
    await expect(
      PendingSettlement.resume(
        async () => {
          calls++
          throw new Error('declined')
        },
        { attempts: 3 },
      ),
    ).rejects.toThrow('declined')
    expect(calls).toBe(1)
  })

  test('stops when the request is aborted', async () => {
    const controller = new AbortController()
    let calls = 0
    let pendingNotified = 0
    const error = await PendingSettlement.resume(
      async () => {
        calls++
        controller.abort()
        throw pending()
      },
      {
        attempts: 3,
        onPending: () => pendingNotified++,
        signal: controller.signal,
      },
    ).catch((e: unknown) => e)
    expect(error).toBe(controller.signal.reason)
    expect(FundsMoved.has(controller.signal.reason)).toBe(false)
    expect(pendingNotified).toBe(1)
    expect(calls).toBe(1)
  })

  test('does not mutate a shared AbortSignal reason across independent resume calls', async () => {
    const controller = new AbortController()
    const reason = new Error('shared abort')
    let firstPending = 0
    let secondPending = 0

    const firstError = await PendingSettlement.resume(
      async () => {
        controller.abort(reason)
        throw pending()
      },
      {
        attempts: 3,
        onPending: () => firstPending++,
        signal: controller.signal,
      },
    ).catch((e: unknown) => e)

    const secondError = await PendingSettlement.resume(async () => 'credential', {
      attempts: 3,
      onPending: () => secondPending++,
      signal: controller.signal,
    }).catch((e: unknown) => e)

    expect(FundsMoved.has(reason)).toBe(false)
    expect(FundsMoved.has(controller.signal.reason)).toBe(false)
    expect(firstError).toBe(reason)
    expect(secondError).toBe(reason)
    expect(firstPending).toBe(1)
    expect(secondPending).toBe(0)
  })

  test('notifies onPending even for non-Error abort reasons', async () => {
    const controller = new AbortController()
    let pendingNotified = 0
    const error = await PendingSettlement.resume(
      async () => {
        controller.abort('canceled')
        throw pending()
      },
      {
        attempts: 3,
        onPending: () => pendingNotified++,
        signal: controller.signal,
      },
    ).catch((e: unknown) => e)
    expect(error).toBe('canceled')
    expect(pendingNotified).toBe(1)
  })

  test('does not notify onPending or mark error when aborted before the first attempt', async () => {
    const controller = new AbortController()
    controller.abort()
    let pendingNotified = 0
    const error = await PendingSettlement.resume(async () => 'credential', {
      attempts: 3,
      onPending: () => pendingNotified++,
      signal: controller.signal,
    }).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Error)
    expect(FundsMoved.has(error)).toBe(false)
    expect(pendingNotified).toBe(0)
  })

  test('does not notify onPending when a ZoneSettlementPendingError is marked not moved', async () => {
    let calls = 0
    let pendingNotified = 0
    const error = await PendingSettlement.resume(
      async () => {
        calls++
        throw FundsMoved.markNotMoved(pending())
      },
      {
        attempts: 2,
        onPending: () => pendingNotified++,
      },
    ).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(Errors.ZoneSettlementPendingError)
    expect(FundsMoved.isNotMoved(error)).toBe(true)
    expect(calls).toBe(2)
    expect(pendingNotified).toBe(0)
  })
})
