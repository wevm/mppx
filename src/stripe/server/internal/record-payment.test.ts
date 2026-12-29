import { describe, expect, test, vi } from 'vp/test'

import { sdkIdentifier } from '../../../internal/version.js'
import type { StripeClient } from '../../internal/types.js'
import { recordCryptoPayment, recordPayment } from './record-payment.js'

function createClient(create: (...args: any[]) => Promise<any>): StripeClient {
  return { paymentIntents: { create } }
}

describe('recordCryptoPayment', () => {
  test.each([
    ['14999', 1],
    ['15000', 1],
    ['19999', 1],
    ['20000', 2],
  ])('records %s raw units as %i cents', async (amount, amountCents) => {
    const create = vi.fn().mockResolvedValue({ id: 'pi_123', status: 'processing' })

    await recordCryptoPayment(createClient(create), {
      amount,
      network: 'tempo',
      analyticsMetadata: {},
      reference: '0xtx123',
    })

    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ amount: amountCents }),
      expect.anything(),
    )
  })

  test.each(['0x2710', '1.5', ''])(
    'reports the unparsable amount %j to onRecordError without throwing',
    async (amount) => {
      const create = vi.fn()
      const onRecordError = vi.fn()
      const error = vi.spyOn(console, 'error').mockImplementation(() => {})

      await expect(
        recordCryptoPayment(createClient(create), {
          amount,
          network: 'tempo',
          analyticsMetadata: {},
          onRecordError,
          reference: '0xtx123',
        }),
      ).resolves.toBeUndefined()

      expect(create).not.toHaveBeenCalled()
      expect(onRecordError).toHaveBeenCalledExactlyOnceWith(
        expect.any(TypeError),
        expect.objectContaining({ amount, network: 'tempo', reference: '0xtx123' }),
      )
      error.mockRestore()
    },
  )

  test('retries without optional fields after a definitive invalid request', async () => {
    const invalidRequest = Object.assign(new Error('Invalid customer'), {
      type: 'StripeInvalidRequestError',
    })
    const create = vi
      .fn()
      .mockRejectedValueOnce(invalidRequest)
      .mockResolvedValueOnce({ id: 'pi_123', status: 'succeeded' })
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await recordCryptoPayment(createClient(create), {
      amount: '500000',
      network: 'tempo',
      analyticsMetadata: {
        machine_payment: 'true',
        mpp_challenge_id: 'challenge_123',
        mpp_intent: 'charge',
        mpp_sdk: sdkIdentifier,
      },
      paymentIntentOptions: {
        amount: 999,
        confirm: false,
        customer: 'cus_123',
        currency: 'eur',
        hooks: { inputs: { tax: { calculation: 'taxcalc_123' } } },
        metadata: { machine_payment: 'custom', request_id: 'req_123' },
        receipt_email: 'customer@example.com',
      } as any,
      reference: '0xtx123',
    })

    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        amount: 50,
        confirm: true,
        customer: 'cus_123',
        currency: 'usd',
        hooks: { inputs: { tax: { calculation: 'taxcalc_123' } } },
        metadata: {
          machine_payment: 'custom',
          mpp_challenge_id: 'challenge_123',
          mpp_intent: 'charge',
          mpp_sdk: sdkIdentifier,
          request_id: 'req_123',
        },
        receipt_email: 'customer@example.com',
      }),
    )
    expect(create.mock.calls[1]?.[0]).not.toHaveProperty('customer')
    expect(create.mock.calls[1]?.[0]).not.toHaveProperty('hooks')
    expect(create.mock.calls[1]?.[0]).not.toHaveProperty('receipt_email')
    expect(create.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        metadata: {
          machine_payment: 'true',
          mpp_challenge_id: 'challenge_123',
          mpp_intent: 'charge',
          mpp_sdk: sdkIdentifier,
        },
      }),
    )
    expect(create.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({ idempotencyKey: '0xtx123' }),
    )
    expect(create.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ idempotencyKey: '0xtx123_fallback' }),
    )
    expect(warning).toHaveBeenCalledWith(
      expect.stringContaining('retrying without them'),
      invalidRequest,
    )
  })

  test('does not retry after an ambiguous failure', async () => {
    const create = vi.fn().mockRejectedValue(new Error('Connection reset'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    await recordCryptoPayment(createClient(create), {
      amount: '500000',
      network: 'tempo',
      analyticsMetadata: { machine_payment: 'true', mpp_sdk: sdkIdentifier },
      paymentIntentOptions: { customer: 'cus_123' },
      reference: '0xtx123',
    })

    expect(create).toHaveBeenCalledOnce()
    expect(error).toHaveBeenCalledWith(
      '[stripe] failed to record crypto payment:',
      expect.any(Error),
    )
  })

  test('passes a failed recording to onRecordError with what recordPayment needs', async () => {
    const failure = new Error('No such deposit address')
    const create = vi.fn().mockRejectedValue(failure)
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const onRecordError = vi.fn()

    await recordCryptoPayment(createClient(create), {
      amount: '500000',
      network: 'base',
      analyticsMetadata: { machine_payment: 'true' },
      paymentIntentOptions: { metadata: { order: 'o_1' } },
      reference: '0xtx123',
      onRecordError,
    })

    expect(onRecordError).toHaveBeenCalledExactlyOnceWith(failure, {
      amount: '500000',
      metadata: { machine_payment: 'true', order: 'o_1' },
      network: 'base',
      reference: '0xtx123',
    })
  })

  test('logs an onRecordError that throws instead of rejecting', async () => {
    const create = vi.fn().mockRejectedValue(new Error('Connection reset'))
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const hookError = new Error('queue down')

    await expect(
      recordCryptoPayment(createClient(create), {
        amount: '500000',
        network: 'tempo',
        analyticsMetadata: {},
        reference: '0xtx123',
        onRecordError: () => {
          throw hookError
        },
      }),
    ).resolves.toBeUndefined()
    expect(error).toHaveBeenCalledWith('[stripe] onRecordError threw:', 'Error')
    expect(error).not.toHaveBeenCalledWith(expect.anything(), hookError)
  })
})

describe('recordPayment', () => {
  const parameters = { amount: '500000', network: 'tempo', reference: '0xtx123' } as const

  test('creates a PaymentIntent keyed by the transaction hash', async () => {
    const create = vi.fn().mockResolvedValue({ id: 'pi_123', status: 'succeeded' })

    await expect(
      recordPayment(createClient(create), { ...parameters, metadata: { order: 'o_1' } }),
    ).resolves.toEqual({
      paymentIntentId: 'pi_123',
      paymentIntentStatus: 'succeeded',
      status: 'created',
    })
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        amount: 50,
        metadata: { order: 'o_1' },
        payment_method_options: {
          crypto: {
            mode: 'transaction_verification',
            transaction_verification_options: { network: 'tempo', transaction_hash: '0xtx123' },
          },
        },
      }),
      expect.objectContaining({ idempotencyKey: '0xtx123' }),
    )
  })

  test.each([
    ['14999', 1],
    ['19999', 1],
    ['20000', 2],
  ])('floors %s raw units to %i cents and never rounds up', async (amount, amountCents) => {
    const create = vi.fn().mockResolvedValue({ id: 'pi_123', status: 'succeeded' })

    await expect(recordPayment(createClient(create), { ...parameters, amount })).resolves.toEqual(
      expect.objectContaining({ status: 'created' }),
    )
    expect(create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ amount: amountCents }),
      expect.anything(),
    )
  })

  test.each(['', '0x2710', '1.5', '-1'])('rejects the malformed amount %j', async (amount) => {
    const create = vi.fn()
    await expect(recordPayment(createClient(create), { ...parameters, amount })).rejects.toThrow(
      TypeError,
    )
    expect(create).not.toHaveBeenCalled()
  })

  test('reports a replayed PaymentIntent', async () => {
    const create = vi.fn().mockResolvedValue({
      id: 'pi_123',
      status: 'succeeded',
      lastResponse: { headers: { 'idempotent-replayed': 'true' } },
    })
    await expect(recordPayment(createClient(create), parameters)).resolves.toEqual({
      paymentIntentId: 'pi_123',
      paymentIntentStatus: 'succeeded',
      status: 'replayed',
    })
  })

  test('reports a reused key with different parameters as a conflict', async () => {
    const create = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error('Keys reused'), { type: 'StripeIdempotencyError' }),
      )
    await expect(recordPayment(createClient(create), parameters)).resolves.toEqual({
      status: 'key_conflict',
    })
  })

  test('skips amounts below one cent', async () => {
    const create = vi.fn()
    await expect(
      recordPayment(createClient(create), { ...parameters, amount: '9999' }),
    ).resolves.toEqual({ status: 'below_minimum' })
    expect(create).not.toHaveBeenCalled()
  })

  test('throws other Stripe failures', async () => {
    const create = vi.fn().mockRejectedValue(new Error('Connection reset'))
    await expect(recordPayment(createClient(create), parameters)).rejects.toThrow(
      'Connection reset',
    )
  })
})

test('recordPayment reports a PaymentIntent that is still processing', async () => {
  const create = vi.fn().mockResolvedValue({ id: 'pi_123', status: 'processing' })
  await expect(
    recordPayment(createClient(create), { amount: '500000', network: 'tempo', reference: '0xtx' }),
  ).resolves.toMatchObject({ paymentIntentStatus: 'processing', status: 'created' })
})
