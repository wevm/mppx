import { describe, expect, test } from 'vp/test'

import * as Challenge from './Challenge.js'
import {
  AmountExceedsDepositError,
  BadRequestError,
  BroadcastOutcomeUnknownError,
  ChannelClosedError,
  ConfigurableVouchersUnsupportedError,
  FacilitatorResponseError,
  LegacyUnicodeEscapedChallengeError,
  OfferUnavailableError,
  PaymentLimitExceededError,
  PaymentSimulationError,
  SignerConfigChangedError,
  SpendingLimitExceededError,
  ZoneSettlementPendingError,
  ChannelNotFoundError,
  CredentialReplayedError,
  DeltaTooSmallError,
  InsufficientBalanceError,
  InternalPaymentError,
  InvalidChallengeError,
  InvalidPayloadError,
  InvalidSignatureError,
  MalformedCredentialError,
  MppxError,
  MultipleCredentialsError,
  PaymentActionRequiredError,
  PaymentExpiredError,
  PaymentInsufficientError,
  PaymentMethodUnsupportedError,
  PaymentError,
  PaymentOutcomeUnknownError,
  PaymentRequiredError,
  SignerMismatchError,
  VerificationFailedError,
  code,
  find,
} from './Errors.js'

function errorSnapshot(error: Error & { code: string; type: string; status: number }) {
  return {
    name: error.name,
    code: error.code,
    message: error.message,
    type: error.type,
    status: error.status,
  }
}

describe('MalformedCredentialError', () => {
  test('default', () => {
    expect(errorSnapshot(new MalformedCredentialError())).toMatchInlineSnapshot(`
      {
        "code": "malformed_credential",
        "message": "Credential is malformed.",
        "name": "MalformedCredentialError",
        "status": 402,
        "type": "https://paymentauth.org/problems/malformed-credential",
      }
    `)
  })

  test('with reason', () => {
    expect(errorSnapshot(new MalformedCredentialError({ reason: 'invalid base64url' })))
      .toMatchInlineSnapshot(`
        {
          "code": "malformed_credential",
          "message": "Credential is malformed: invalid base64url.",
          "name": "MalformedCredentialError",
          "status": 402,
          "type": "https://paymentauth.org/problems/malformed-credential",
        }
      `)
  })
})

describe('InvalidChallengeError', () => {
  test('default', () => {
    expect(errorSnapshot(new InvalidChallengeError())).toMatchInlineSnapshot(`
      {
        "code": "invalid_challenge",
        "message": "Challenge is invalid.",
        "name": "InvalidChallengeError",
        "status": 402,
        "type": "https://paymentauth.org/problems/invalid-challenge",
      }
    `)
  })

  test('with id', () => {
    expect(errorSnapshot(new InvalidChallengeError({ id: 'abc123' }))).toMatchInlineSnapshot(`
      {
        "code": "invalid_challenge",
        "message": "Challenge "abc123" is invalid.",
        "name": "InvalidChallengeError",
        "status": 402,
        "type": "https://paymentauth.org/problems/invalid-challenge",
      }
    `)
  })

  test('with reason', () => {
    expect(errorSnapshot(new InvalidChallengeError({ reason: 'expired' }))).toMatchInlineSnapshot(`
      {
        "code": "invalid_challenge",
        "message": "Challenge is invalid: expired.",
        "name": "InvalidChallengeError",
        "status": 402,
        "type": "https://paymentauth.org/problems/invalid-challenge",
      }
    `)
  })

  test('with id and reason', () => {
    expect(errorSnapshot(new InvalidChallengeError({ id: 'abc123', reason: 'already used' })))
      .toMatchInlineSnapshot(`
        {
          "code": "invalid_challenge",
          "message": "Challenge "abc123" is invalid: already used.",
          "name": "InvalidChallengeError",
          "status": 402,
          "type": "https://paymentauth.org/problems/invalid-challenge",
        }
      `)
  })
})

describe('VerificationFailedError', () => {
  test('with funding URL', () => {
    const fundingUrl = 'https://wallet.tempo.xyz/agent?action=fund&intent=mach&chainId=4217'
    const error = new VerificationFailedError({ fundingUrl, reason: 'insufficient MACH balance' })
    expect(error.message).toBe(
      `Payment verification failed: insufficient MACH balance. Add funds at ${fundingUrl}`,
    )
    expect(error.toProblemDetails().fundingUrl).toBe(fundingUrl)
  })

  test('default', () => {
    expect(errorSnapshot(new VerificationFailedError())).toMatchInlineSnapshot(`
      {
        "code": "verification_failed",
        "message": "Payment verification failed.",
        "name": "VerificationFailedError",
        "status": 402,
        "type": "https://paymentauth.org/problems/verification-failed",
      }
    `)
  })

  test('with reason', () => {
    expect(errorSnapshot(new VerificationFailedError({ reason: 'invalid signature' })))
      .toMatchInlineSnapshot(`
        {
          "code": "verification_failed",
          "message": "Payment verification failed: invalid signature.",
          "name": "VerificationFailedError",
          "status": 402,
          "type": "https://paymentauth.org/problems/verification-failed",
        }
      `)
  })

  test('with relay metadata', () => {
    const error = new VerificationFailedError({
      details: { party: 'originator' },
      reason: 'Originator matched a sanctions list',
    })

    expect(error.details).toEqual({ party: 'originator' })
    expect(error.toProblemDetails('challenge-id')).toEqual({
      challengeId: 'challenge-id',
      code: 'verification_failed',
      detail: 'Payment verification failed: Originator matched a sanctions list.',
      details: { party: 'originator' },
      status: 402,
      title: 'Verification Failed',
      type: 'https://paymentauth.org/problems/verification-failed',
    })
  })

  test('omits empty details', () => {
    const error = new VerificationFailedError({ details: {} })

    expect(error.toProblemDetails()).not.toHaveProperty('details')
  })

  test('with retryAfter', () => {
    expect(new VerificationFailedError().retryAfter).toBeUndefined()
    expect(new VerificationFailedError({ retryAfter: 5 }).retryAfter).toBe(5)
    // Retry-After carries whole, non-negative seconds.
    expect(new VerificationFailedError({ retryAfter: 1.2 }).retryAfter).toBe(2)
    expect(new VerificationFailedError({ retryAfter: -3 }).retryAfter).toBe(0)
    expect(new VerificationFailedError({ retryAfter: Number.NaN }).retryAfter).toBeUndefined()
    expect(new InternalPaymentError({ retryAfter: 30 }).retryAfter).toBe(30)
    // Retry-After is a header, never a Problem Details member.
    expect(new VerificationFailedError({ retryAfter: 5 }).toProblemDetails()).toEqual(
      new VerificationFailedError().toProblemDetails(),
    )
  })
})

describe('CredentialReplayedError', () => {
  test('default', () => {
    expect(errorSnapshot(new CredentialReplayedError())).toMatchInlineSnapshot(`
      {
        "code": "credential_replayed",
        "message": "Challenge is invalid: Credential has already been used.",
        "name": "CredentialReplayedError",
        "status": 402,
        "type": "https://paymentauth.org/problems/invalid-challenge",
      }
    `)
  })

  test.each(['Transaction hash has already been used', 'Proof credential has already been used'])(
    'matches InvalidChallengeError problem details: %s',
    (reason) => {
      const error = new CredentialReplayedError({ reason })

      expect(error).toBeInstanceOf(InvalidChallengeError)
      // The same problem, with a code that tells a replay from another invalid Challenge.
      expect(error.toProblemDetails('challenge-id')).toEqual({
        ...new InvalidChallengeError({ reason }).toProblemDetails('challenge-id'),
        code: 'credential_replayed',
      })
    },
  )
})

describe('MultipleCredentialsError', () => {
  test('default', () => {
    const error = new MultipleCredentialsError()
    expect(error).toBeInstanceOf(BadRequestError)
    expect(errorSnapshot(error)).toMatchInlineSnapshot(`
      {
        "code": "multiple_credentials",
        "message": "Bad request: request carries more than one Payment credential.",
        "name": "MultipleCredentialsError",
        "status": 400,
        "type": "https://paymentauth.org/problems/bad-request",
      }
    `)
  })
})

describe('InternalPaymentError', () => {
  test('default', () => {
    expect(errorSnapshot(new InternalPaymentError())).toMatchInlineSnapshot(`
      {
        "code": "internal_payment_error",
        "message": "An internal payment error occurred.",
        "name": "InternalPaymentError",
        "status": 500,
        "type": "https://paymentauth.org/problems/internal-payment-error",
      }
    `)
    expect('cause' in new InternalPaymentError()).toBe(false)
  })

  test('keeps cause out of problem details', () => {
    const cause = new Error('request to https://rpc.example.com/?key=secret-key failed')
    const error = new InternalPaymentError({ cause })

    expect(error.cause).toBe(cause)
    expect(error.toProblemDetails('challenge-id')).toEqual(
      new InternalPaymentError().toProblemDetails('challenge-id'),
    )
    expect(JSON.stringify(error.toProblemDetails('challenge-id'))).not.toContain('secret-key')
  })
})

describe('PaymentExpiredError', () => {
  test('default', () => {
    expect(errorSnapshot(new PaymentExpiredError())).toMatchInlineSnapshot(`
      {
        "code": "payment_expired",
        "message": "Payment has expired.",
        "name": "PaymentExpiredError",
        "status": 402,
        "type": "https://paymentauth.org/problems/payment-expired",
      }
    `)
  })

  test('with expires', () => {
    expect(errorSnapshot(new PaymentExpiredError({ expires: '2025-01-26T12:00:00Z' })))
      .toMatchInlineSnapshot(`
        {
          "code": "payment_expired",
          "message": "Payment expired at 2025-01-26T12:00:00Z.",
          "name": "PaymentExpiredError",
          "status": 402,
          "type": "https://paymentauth.org/problems/payment-expired",
        }
      `)
  })
})

describe('PaymentOutcomeUnknownError', () => {
  test('default', () => {
    const challenge = Challenge.from({
      id: 'abc',
      intent: 'charge',
      method: 'tempo',
      realm: 'api.example.com',
      request: { amount: '1' },
    })
    const cause = new TypeError('fetch failed')
    const error = new PaymentOutcomeUnknownError({
      cause,
      challenge,
      credential: 'Payment abc',
      transactionHash: '0x01',
    })
    expect(errorSnapshot(error)).toMatchInlineSnapshot(`
      {
        "code": "payment_outcome_unknown",
        "message": "Payment outcome is unknown after sending a credential for challenge "abc". Do not blindly retry.",
        "name": "PaymentOutcomeUnknownError",
        "status": 402,
        "type": "https://paymentauth.org/problems/payment-outcome-unknown",
      }
    `)
    expect(error).toMatchObject({
      cause,
      challenge,
      credential: 'Payment abc',
      transactionHash: '0x01',
    })
  })
})

describe('PaymentRequiredError', () => {
  test('default', () => {
    expect(errorSnapshot(new PaymentRequiredError())).toMatchInlineSnapshot(`
      {
        "code": "payment_required",
        "message": "Payment is required.",
        "name": "PaymentRequiredError",
        "status": 402,
        "type": "https://paymentauth.org/problems/payment-required",
      }
    `)
  })

  test('with description', () => {
    expect(errorSnapshot(new PaymentRequiredError({ description: 'API access fee' })))
      .toMatchInlineSnapshot(`
        {
          "code": "payment_required",
          "message": "Payment is required (API access fee).",
          "name": "PaymentRequiredError",
          "status": 402,
          "type": "https://paymentauth.org/problems/payment-required",
        }
      `)
  })

  test('toProblemDetails includes hint', () => {
    const error = new PaymentRequiredError({ description: 'API access fee' })
    expect(error.toProblemDetails('ch_abc')).toMatchInlineSnapshot(`
      {
        "challengeId": "ch_abc",
        "code": "payment_required",
        "detail": "Payment is required (API access fee).",
        "hint": "Use a supported wallet to pay for this resource using one of the supported payment methods returned in the WWW-Authenticate header. See https://mpp.dev/tools/wallet.md",
        "status": 402,
        "title": "Payment Required",
        "type": "https://paymentauth.org/problems/payment-required",
      }
    `)
  })
})

describe('InvalidPayloadError', () => {
  test('default', () => {
    expect(errorSnapshot(new InvalidPayloadError())).toMatchInlineSnapshot(`
      {
        "code": "invalid_payload",
        "message": "Credential payload is invalid.",
        "name": "InvalidPayloadError",
        "status": 402,
        "type": "https://paymentauth.org/problems/invalid-payload",
      }
    `)
  })

  test('with reason', () => {
    expect(errorSnapshot(new InvalidPayloadError({ reason: 'missing signature field' })))
      .toMatchInlineSnapshot(`
        {
          "code": "invalid_payload",
          "message": "Credential payload is invalid: missing signature field.",
          "name": "InvalidPayloadError",
          "status": 402,
          "type": "https://paymentauth.org/problems/invalid-payload",
        }
      `)
  })
})

describe('BadRequestError', () => {
  test('default', () => {
    expect(errorSnapshot(new BadRequestError())).toMatchInlineSnapshot(`
      {
        "code": "bad_request",
        "message": "Bad request.",
        "name": "BadRequestError",
        "status": 400,
        "type": "https://paymentauth.org/problems/bad-request",
      }
    `)
  })

  test('with reason', () => {
    expect(errorSnapshot(new BadRequestError({ reason: 'cannot combine hash type with feePayer' })))
      .toMatchInlineSnapshot(`
        {
          "code": "bad_request",
          "message": "Bad request: cannot combine hash type with feePayer.",
          "name": "BadRequestError",
          "status": 400,
          "type": "https://paymentauth.org/problems/bad-request",
        }
      `)
  })
})

describe('PaymentInsufficientError', () => {
  test('default', () => {
    expect(errorSnapshot(new PaymentInsufficientError())).toMatchInlineSnapshot(`
      {
        "code": "payment_insufficient",
        "message": "Payment amount is insufficient.",
        "name": "PaymentInsufficientError",
        "status": 402,
        "type": "https://paymentauth.org/problems/payment-insufficient",
      }
    `)
  })

  test('with reason', () => {
    expect(errorSnapshot(new PaymentInsufficientError({ reason: 'expected 1000, received 500' })))
      .toMatchInlineSnapshot(`
        {
          "code": "payment_insufficient",
          "message": "Payment insufficient: expected 1000, received 500.",
          "name": "PaymentInsufficientError",
          "status": 402,
          "type": "https://paymentauth.org/problems/payment-insufficient",
        }
      `)
  })
})

describe('PaymentMethodUnsupportedError', () => {
  test('default', () => {
    expect(errorSnapshot(new PaymentMethodUnsupportedError())).toMatchInlineSnapshot(`
      {
        "code": "method_unsupported",
        "message": "Payment method is not supported.",
        "name": "PaymentMethodUnsupportedError",
        "status": 400,
        "type": "https://paymentauth.org/problems/method-unsupported",
      }
    `)
  })

  test('with method', () => {
    expect(errorSnapshot(new PaymentMethodUnsupportedError({ method: 'bitcoin' })))
      .toMatchInlineSnapshot(`
        {
          "code": "method_unsupported",
          "message": "Payment method "bitcoin" is not supported.",
          "name": "PaymentMethodUnsupportedError",
          "status": 400,
          "type": "https://paymentauth.org/problems/method-unsupported",
        }
      `)
  })

  test('toProblemDetails includes hint', () => {
    const error = new PaymentMethodUnsupportedError({ method: 'bitcoin' })
    expect(error.toProblemDetails()).toMatchInlineSnapshot(`
      {
        "code": "method_unsupported",
        "detail": "Payment method "bitcoin" is not supported.",
        "hint": "Use a supported wallet to pay for this resource using one of the supported payment methods returned in the WWW-Authenticate header. See https://mpp.dev/tools/wallet.md",
        "status": 400,
        "title": "Method Unsupported",
        "type": "https://paymentauth.org/problems/method-unsupported",
      }
    `)
  })
})

describe('InsufficientBalanceError', () => {
  test('with balance details', () => {
    const token = '0x20c0000000000000000000000000000000000001'
    const error = new InsufficientBalanceError({ available: 1n, required: 2n, token })
    expect([error.available, error.required, error.token]).toEqual([1n, 2n, token])
    expect(() => JSON.stringify(error)).not.toThrow()
    expect(error.toProblemDetails()).not.toHaveProperty('available')
    expect(error.toProblemDetails()).not.toHaveProperty('required')
    expect(error.toProblemDetails()).not.toHaveProperty('token')
  })

  test('with funding URL', () => {
    const fundingUrl = 'https://wallet.tempo.xyz/agent?action=fund&intent=mach&chainId=4217'
    const error = new InsufficientBalanceError({ fundingUrl, reason: 'requested 2, available 1' })
    expect(error.fundingUrl).toBe(fundingUrl)
    expect(error.message).toBe(
      `Insufficient balance: requested 2, available 1. Add funds at ${fundingUrl}`,
    )
    expect(error.toProblemDetails('challenge')).toEqual({
      challengeId: 'challenge',
      code: 'session.insufficient_balance',
      detail: error.message,
      fundingUrl,
      status: 402,
      title: 'Insufficient Balance',
      type: 'https://paymentauth.org/problems/session/insufficient-balance',
    })
    expect(new InsufficientBalanceError().toProblemDetails()).not.toHaveProperty('fundingUrl')
  })

  test('default', () => {
    expect(errorSnapshot(new InsufficientBalanceError())).toMatchInlineSnapshot(`
      {
        "code": "session.insufficient_balance",
        "message": "Insufficient balance.",
        "name": "InsufficientBalanceError",
        "status": 402,
        "type": "https://paymentauth.org/problems/session/insufficient-balance",
      }
    `)
  })

  test('with reason', () => {
    expect(errorSnapshot(new InsufficientBalanceError({ reason: 'requested 500, available 100' })))
      .toMatchInlineSnapshot(`
        {
          "code": "session.insufficient_balance",
          "message": "Insufficient balance: requested 500, available 100.",
          "name": "InsufficientBalanceError",
          "status": 402,
          "type": "https://paymentauth.org/problems/session/insufficient-balance",
        }
      `)
  })
})

describe('InvalidSignatureError', () => {
  test('default', () => {
    expect(errorSnapshot(new InvalidSignatureError())).toMatchInlineSnapshot(`
      {
        "code": "session.invalid_signature",
        "message": "Invalid signature.",
        "name": "InvalidSignatureError",
        "status": 402,
        "type": "https://paymentauth.org/problems/session/invalid-signature",
      }
    `)
  })

  test('with reason', () => {
    expect(errorSnapshot(new InvalidSignatureError({ reason: 'ECDSA recovery failed' })))
      .toMatchInlineSnapshot(`
        {
          "code": "session.invalid_signature",
          "message": "Invalid signature: ECDSA recovery failed.",
          "name": "InvalidSignatureError",
          "status": 402,
          "type": "https://paymentauth.org/problems/session/invalid-signature",
        }
      `)
  })
})

describe('SignerMismatchError', () => {
  test('default', () => {
    expect(errorSnapshot(new SignerMismatchError())).toMatchInlineSnapshot(`
      {
        "code": "session.signer_mismatch",
        "message": "Signer is not authorized for this channel.",
        "name": "SignerMismatchError",
        "status": 402,
        "type": "https://paymentauth.org/problems/session/signer-mismatch",
      }
    `)
  })
})

describe('AmountExceedsDepositError', () => {
  test('default', () => {
    expect(errorSnapshot(new AmountExceedsDepositError())).toMatchInlineSnapshot(`
      {
        "code": "session.amount_exceeds_deposit",
        "message": "Voucher amount exceeds channel deposit.",
        "name": "AmountExceedsDepositError",
        "status": 402,
        "type": "https://paymentauth.org/problems/session/amount-exceeds-deposit",
      }
    `)
  })
})

describe('DeltaTooSmallError', () => {
  test('default', () => {
    expect(errorSnapshot(new DeltaTooSmallError())).toMatchInlineSnapshot(`
      {
        "code": "session.delta_too_small",
        "message": "Amount increase below minimum voucher delta.",
        "name": "DeltaTooSmallError",
        "status": 402,
        "type": "https://paymentauth.org/problems/session/delta-too-small",
      }
    `)
  })
})

describe('ChannelNotFoundError', () => {
  test('default', () => {
    expect(errorSnapshot(new ChannelNotFoundError())).toMatchInlineSnapshot(`
      {
        "code": "session.channel_not_found",
        "message": "No channel with this ID exists.",
        "name": "ChannelNotFoundError",
        "status": 410,
        "type": "https://paymentauth.org/problems/session/channel-not-found",
      }
    `)
  })
})

describe('ChannelClosedError', () => {
  test('default', () => {
    expect(errorSnapshot(new ChannelClosedError())).toMatchInlineSnapshot(`
      {
        "code": "session.channel_finalized",
        "message": "Channel is closed.",
        "name": "ChannelClosedError",
        "status": 410,
        "type": "https://paymentauth.org/problems/session/channel-finalized",
      }
    `)
  })

  test('with reason', () => {
    expect(errorSnapshot(new ChannelClosedError({ reason: 'channel is finalized on-chain' })))
      .toMatchInlineSnapshot(`
        {
          "code": "session.channel_finalized",
          "message": "Channel closed: channel is finalized on-chain.",
          "name": "ChannelClosedError",
          "status": 410,
          "type": "https://paymentauth.org/problems/session/channel-finalized",
        }
      `)
  })
})

describe('PaymentActionRequiredError', () => {
  test('default', () => {
    expect(errorSnapshot(new PaymentActionRequiredError())).toMatchInlineSnapshot(`
      {
        "code": "payment_action_required",
        "message": "Payment requires action.",
        "name": "PaymentActionRequiredError",
        "status": 402,
        "type": "https://paymentauth.org/problems/payment-action-required",
      }
    `)
  })

  test('with reason', () => {
    expect(errorSnapshot(new PaymentActionRequiredError({ reason: 'requires_action' })))
      .toMatchInlineSnapshot(`
        {
          "code": "payment_action_required",
          "message": "Payment requires action: requires_action.",
          "name": "PaymentActionRequiredError",
          "status": 402,
          "type": "https://paymentauth.org/problems/payment-action-required",
        }
      `)
  })

  test('toProblemDetails', () => {
    const error = new PaymentActionRequiredError({ reason: 'Stripe PaymentIntent requires action' })
    expect(error.toProblemDetails('ch_123')).toMatchInlineSnapshot(`
      {
        "challengeId": "ch_123",
        "code": "payment_action_required",
        "detail": "Payment requires action: Stripe PaymentIntent requires action.",
        "status": 402,
        "title": "Payment Action Required",
        "type": "https://paymentauth.org/problems/payment-action-required",
      }
    `)
  })
})

describe('toProblemDetails', () => {
  test('without challengeId', () => {
    const error = new MalformedCredentialError({ reason: 'invalid JSON' })
    expect(error.toProblemDetails()).toMatchInlineSnapshot(`
      {
        "code": "malformed_credential",
        "detail": "Credential is malformed: invalid JSON.",
        "hint": "Use a supported wallet to construct valid credentials for one of the supported payment methods returned in the WWW-Authenticate header. See https://mpp.dev/tools/wallet.md",
        "status": 402,
        "title": "Malformed Credential",
        "type": "https://paymentauth.org/problems/malformed-credential",
      }
    `)
  })

  test('with challengeId', () => {
    const error = new InvalidChallengeError({ id: 'abc123', reason: 'expired' })
    expect(error.toProblemDetails('abc123')).toMatchInlineSnapshot(`
      {
        "challengeId": "abc123",
        "code": "invalid_challenge",
        "detail": "Challenge "abc123" is invalid: expired.",
        "status": 402,
        "title": "Invalid Challenge",
        "type": "https://paymentauth.org/problems/invalid-challenge",
      }
    `)
  })
})

describe('code', () => {
  test.each([
    [new MalformedCredentialError(), 'malformed_credential'],
    [new InvalidChallengeError(), 'invalid_challenge'],
    [new VerificationFailedError(), 'verification_failed'],
    [new CredentialReplayedError(), 'credential_replayed'],
    [new InternalPaymentError(), 'internal_payment_error'],
    [new PaymentActionRequiredError(), 'payment_action_required'],
    [new PaymentExpiredError(), 'payment_expired'],
    [new PaymentRequiredError(), 'payment_required'],
    [new InvalidPayloadError(), 'invalid_payload'],
    [new BadRequestError(), 'bad_request'],
    [new MultipleCredentialsError(), 'multiple_credentials'],
    [new PaymentInsufficientError(), 'payment_insufficient'],
    [new PaymentMethodUnsupportedError(), 'method_unsupported'],
    [new InsufficientBalanceError(), 'session.insufficient_balance'],
    [new InvalidSignatureError(), 'session.invalid_signature'],
    [new SignerMismatchError(), 'session.signer_mismatch'],
    [new AmountExceedsDepositError(), 'session.amount_exceeds_deposit'],
    [new DeltaTooSmallError(), 'session.delta_too_small'],
    [new ChannelNotFoundError(), 'session.channel_not_found'],
    [new ChannelClosedError(), 'session.channel_finalized'],
  ] as const)('%o has code %s', (error, expected) => {
    expect(error).toBeInstanceOf(MppxError)
    expect(error.code).toBe(expected)
    expect(error.toProblemDetails().code).toBe(expected)
  })

  test('derives a custom problem type from its last path segment', () => {
    class QuotaExceededError extends PaymentError {
      readonly title = 'Quota Exceeded'
      readonly type = 'https://example.com/problems/quota-exceeded'

      constructor() {
        super('Quota exceeded.')
      }
    }

    expect(new QuotaExceededError().code).toBe('quota_exceeded')
  })

  test('lets a subclass field, an assignment or a prototype-preserving copy set its own code', () => {
    class LegacyCodeError extends VerificationFailedError {
      // A subclass written before `code` existed may declare its own.
      readonly code = 'legacy_code'
    }
    const legacy = new LegacyCodeError()
    expect(legacy.code).toBe('legacy_code')
    expect(legacy.toProblemDetails().code).toBe('legacy_code')

    // What the server's error snapshot does: copy own fields onto an object with the same prototype.
    const copy = Object.assign(Object.create(Object.getPrototypeOf(legacy)), legacy)
    expect(copy.code).toBe('legacy_code')

    const assigned = new VerificationFailedError() as VerificationFailedError & { code: string }
    assigned.code = 'custom_code'
    expect(assigned.code).toBe('custom_code')
    expect(new VerificationFailedError().code).toBe('verification_failed')
  })

  test('finds the first mppx error in the cause chain', () => {
    const replayed = new CredentialReplayedError()
    const wrapped = new Error('request failed', { cause: new Error('verify', { cause: replayed }) })

    expect(code(wrapped)).toBe('credential_replayed')
    expect(code(replayed)).toBe('credential_replayed')
  })

  test('returns undefined without an mppx error', () => {
    const system = Object.assign(new Error('reset'), { code: 'ECONNRESET' })

    expect(code(system)).toBeUndefined()
    expect(code(new Error('outer', { cause: system }))).toBeUndefined()
    expect(code(undefined)).toBeUndefined()
    expect(code('verification_failed')).toBeUndefined()
  })
})

describe('find', () => {
  test('returns the first instance of a class in the cause chain', () => {
    const replayed = new CredentialReplayedError()
    const wrapped = new InternalPaymentError({ cause: replayed })

    expect(find(wrapped, CredentialReplayedError)).toBe(replayed)
    expect(find(wrapped, InvalidChallengeError)).toBe(replayed)
    expect(find(wrapped, InternalPaymentError)).toBe(wrapped)
    expect(find(wrapped, VerificationFailedError)).toBeUndefined()
  })

  test('stops on a cyclic cause chain', () => {
    const error = new Error('loop') as Error & { cause?: unknown }
    error.cause = error

    expect(find(error, VerificationFailedError)).toBeUndefined()
  })
})

describe('operator error codes', () => {
  const address = '0x0000000000000000000000000000000000000001'
  const hash = `0x${'11'.repeat(32)}` as const

  test.each([
    [new BroadcastOutcomeUnknownError({ transactionHash: hash }), 'broadcast_outcome_unknown'],
    [
      new FacilitatorResponseError({ body: '', path: 'verify', status: 500 }),
      'x402.facilitator_response_invalid',
    ],
    [new PaymentSimulationError({ phase: 'sponsored' }), 'tempo.simulation_failed'],
    [new LegacyUnicodeEscapedChallengeError(), 'legacy_unicode_escaped_challenge'],
    [
      new ConfigurableVouchersUnsupportedError({ signer: address }),
      'tempo.configurable_vouchers_unsupported',
    ],
    [
      new SignerConfigChangedError({ channelId: hash, reason: 'RootKeyRetired', signer: address }),
      'tempo.signer_config_changed',
    ],
    [new SpendingLimitExceededError({ account: address }), 'tempo.spending_limit_exceeded'],
    [
      new ZoneSettlementPendingError({ challengeId: 'id', zoneId: 3 }),
      'tempo.zone_settlement_pending',
    ],
    [
      new PaymentLimitExceededError({ limit: 'budget', reason: 'amount' }),
      'payment_limit_exceeded',
    ],
    [new OfferUnavailableError('amount under 0.01'), 'offer_unavailable'],
  ] as const)('%o has code %s', (error, expected) => {
    expect(error).toBeInstanceOf(MppxError)
    expect(error).not.toBeInstanceOf(PaymentError)
    expect(error.code).toBe(expected)
  })

  test('code() reads an operator error behind an InternalPaymentError', () => {
    const simulation = new PaymentSimulationError({ phase: 'sender' })
    const error = new InternalPaymentError({ cause: simulation })

    expect(error.code).toBe('internal_payment_error')
    expect(code(error)).toBe('internal_payment_error')
    expect(code(error.cause)).toBe('tempo.simulation_failed')
    expect(find(error, PaymentSimulationError)?.phase).toBe('sender')
  })
})

describe('VerificationFailedError.reason', () => {
  test('keeps the reason without the message prefix', () => {
    expect(new VerificationFailedError({ reason: 'transaction reverted' }).reason).toBe(
      'transaction reverted',
    )
    expect(
      new VerificationFailedError({ fundingUrl: 'https://wallet.example', reason: 'low balance' })
        .reason,
    ).toBe('low balance')
    expect(new VerificationFailedError().reason).toBeUndefined()
  })
})
