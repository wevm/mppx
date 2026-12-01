import { describe, expect, test } from 'vp/test'

import * as Challenge from './Challenge.js'
import {
  AmountExceedsDepositError,
  BadRequestError,
  ChannelClosedError,
  ChannelNotFoundError,
  CredentialReplayedError,
  DeltaTooSmallError,
  InsufficientBalanceError,
  InternalPaymentError,
  InvalidChallengeError,
  InvalidPayloadError,
  InvalidSignatureError,
  MalformedCredentialError,
  MultipleCredentialsError,
  PaymentActionRequiredError,
  PaymentExpiredError,
  PaymentInsufficientError,
  PaymentMethodUnsupportedError,
  PaymentOutcomeUnknownError,
  PaymentRequiredError,
  SignerMismatchError,
  VerificationFailedError,
} from './Errors.js'

function errorSnapshot(error: Error & { type: string; status: number }) {
  return {
    name: error.name,
    message: error.message,
    type: error.type,
    status: error.status,
  }
}

describe('MalformedCredentialError', () => {
  test('default', () => {
    expect(errorSnapshot(new MalformedCredentialError())).toMatchInlineSnapshot(`
      {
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
      expect(error.toProblemDetails('challenge-id')).toEqual(
        new InvalidChallengeError({ reason }).toProblemDetails('challenge-id'),
      )
    },
  )
})

describe('MultipleCredentialsError', () => {
  test('default', () => {
    const error = new MultipleCredentialsError()
    expect(error).toBeInstanceOf(BadRequestError)
    expect(errorSnapshot(error)).toMatchInlineSnapshot(`
      {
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
  test('with funding URL', () => {
    const fundingUrl = 'https://wallet.tempo.xyz/agent?action=fund&intent=mach&chainId=4217'
    const error = new InsufficientBalanceError({ fundingUrl, reason: 'requested 2, available 1' })
    expect(error.fundingUrl).toBe(fundingUrl)
    expect(error.message).toBe(
      `Insufficient balance: requested 2, available 1. Add funds at ${fundingUrl}`,
    )
    expect(error.toProblemDetails('challenge')).toEqual({
      challengeId: 'challenge',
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
        "detail": "Challenge "abc123" is invalid: expired.",
        "status": 402,
        "title": "Invalid Challenge",
        "type": "https://paymentauth.org/problems/invalid-challenge",
      }
    `)
  })
})
