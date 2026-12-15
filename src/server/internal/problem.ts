import { Value } from 'ox'
import { ousd, pathusd, usdce } from 'viem/tokens'

import * as Challenge from '../../Challenge.js'
import * as Constants from '../../Constants.js'
import * as Errors from '../../Errors.js'

const required = 'https://paymentauth.org/problems/payment-required'
const malformed = 'https://paymentauth.org/problems/malformed-credential'

/** Adds HTTP guidance without changing custom hints, other transports or the error itself. */
export function details(error: Errors.PaymentError, challenge: Challenge.Challenge) {
  const problem = error.toProblemDetails(challenge.id)
  if (problem.status !== 402) return problem
  if (
    (problem.type === required && problem.hint === Errors.Hints.paymentRequired) ||
    (problem.type === malformed && problem.hint === Errors.Hints.malformedCredential)
  )
    return { ...problem, hint: paymentHint(problem.type, [challenge]) }
  if (problem.hint) return problem

  // Method-specific errors can share a problem type without sharing a constructor.
  switch (problem.type) {
    case 'https://paymentauth.org/problems/payment-expired':
    case 'https://paymentauth.org/problems/invalid-challenge':
      return {
        ...problem,
        hint: 'Do not reuse this Credential. Check whether the payment settled before using a fresh Challenge from WWW-Authenticate.',
      }
    case 'https://paymentauth.org/problems/invalid-payload':
      return {
        ...problem,
        hint: 'Match the Credential payload to the method and intent in WWW-Authenticate. Check whether the payment settled before retrying.',
      }
    case 'https://paymentauth.org/problems/verification-failed':
    case 'https://paymentauth.org/problems/payment-insufficient':
      return {
        ...problem,
        hint:
          error.retryAfter === undefined
            ? 'Check the payment status, amount and recipient with your wallet before paying again.'
            : `Check the payment status with your wallet. Wait at least ${error.retryAfter} ${error.retryAfter === 1 ? 'second' : 'seconds'} before retrying. Do not pay twice.`,
      }
    case 'https://paymentauth.org/problems/payment-action-required':
      return {
        ...problem,
        hint: 'Complete the requested action with your payment provider. Check the payment status before retrying.',
      }
    default:
      return problem
  }
}

/** A composed response keeps the first problem, but its hint must reflect all negotiated offers. */
export function withOffers(body: string, first: Headers, merged: Headers) {
  try {
    const problem = JSON.parse(body)
    if (
      (problem?.type !== required && problem?.type !== malformed) ||
      problem.hint !== paymentHint(problem.type, Challenge.fromHeadersList(first))
    )
      return body
    return JSON.stringify({
      ...problem,
      hint: paymentHint(problem.type, Challenge.fromHeadersList(merged)),
    })
  } catch {
    // A custom transport's body or headers may not follow the built-in format.
    return body
  }
}

function paymentHint(type: string, challenges: readonly Challenge.Challenge[]) {
  const headers = new Set(
    challenges.map(({ header }) =>
      header ? Constants.Headers.paymentAuthorization : Constants.Headers.authorization,
    ),
  )
  const retry =
    headers.size === 1
      ? `${[...headers][0]}: Payment <credential>`
      : 'Payment <credential> in the header selected by that Challenge (default: Authorization)'
  if (type === malformed)
    return `If you already paid, check the payment status first. Otherwise, use your wallet to rebuild the Credential from WWW-Authenticate and retry with ${retry}.`
  const offers = challenges.map(offer).join(' or ')
  return `${offers}. Use your wallet to review one WWW-Authenticate Challenge and create a Credential. Retry the same request with ${retry}. See https://mpp.dev/tools/wallet.md`
}

// Only quote canonical payment terms. Never interpolate arbitrary request data, metadata or URLs.
function offer({ method, intent, request }: Challenge.Challenge) {
  if (!/^[a-z]{1,32}$/.test(method) || !/^[a-z][a-z0-9-]{0,31}$/.test(intent)) return 'Payment'
  const name = `${method}/${intent}`
  const { amount, currency, methodDetails, periodCount, periodUnit, unitType } = request
  if (
    typeof amount !== 'string' ||
    !/^\d{1,78}$/.test(amount) ||
    typeof currency !== 'string' ||
    !/^(?:[a-zA-Z]{3}|0x[\da-fA-F]{40})$/.test(currency)
  )
    return name

  let price = `${amount} base units of ${currency}`
  if (method === 'stripe' && currency.toLowerCase() === 'usd')
    price = `${Value.format(BigInt(amount), 2)} USD`
  if (method === 'tempo') {
    const chainId = (methodDetails as { chainId?: unknown } | undefined)?.chainId
    if (chainId === 4217 || chainId === 42431) {
      const token = [ousd(chainId), pathusd(chainId), usdce(chainId)].find(
        (token) => token.address.toLowerCase() === currency.toLowerCase(),
      )
      if (token)
        price = `${Value.format(BigInt(amount), token.decimals)} ${token.symbol}${chainId === 42431 ? ' (testnet)' : ''}`
    }
  }

  if (intent === 'charge') return `${name}: ${price}`
  if (intent === 'session')
    return `${name}: ${price} per ${typeof unitType === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(unitType) ? unitType : 'unit'}`
  if (
    intent === 'subscription' &&
    typeof periodCount === 'string' &&
    /^[1-9]\d{0,19}$/.test(periodCount) &&
    (periodUnit === 'day' || periodUnit === 'week' || periodUnit === 'month')
  )
    return `${name}: ${price} every ${periodCount === '1' ? periodUnit : `${periodCount} ${periodUnit}s`}`
  return name
}
