import type * as Challenge from '../../Challenge.js'
import * as ChallengeOrigin from '../../internal/ChallengeOrigin.js'
import * as PaymentRequest from '../../PaymentRequest.js'
import * as Header from './Header.js'
import * as Types from './Types.js'

/** Spend-limit terms of an x402 challenge. */
function requirement(challenge: Challenge.Challenge) {
  const parsed = Types.PaymentRequirementsSchema.safeParse(challenge.request)
  if (!parsed.success) throw new Error('Cannot check spending limits: invalid x402 requirements.')
  const { amount, asset, network, payTo } = parsed.data
  return { amount, asset, network, recipient: payTo }
}

/** The x402 offers an x402 `PAYMENT-SIGNATURE` payload pays, or `undefined` when it is none. */
function offersPaidBy(credential: string, offered: readonly Challenge.Challenge[]) {
  let payload: Types.PaymentPayload
  try {
    payload = Header.decodePaymentSignature(credential)
  } catch {
    return undefined
  }
  return offered.filter((challenge) => is(challenge) && pays(payload, challenge))
}

/**
 * Whether an x402 payload pays an x402 offer: it accepts exactly the offer's requirements, and
 * its signed transfer moves the required amount of the required asset to the required payee.
 */
function pays(payload: Types.PaymentPayload, challenge: Challenge.Challenge): boolean {
  const parsed = Types.PaymentRequirementsSchema.safeParse(challenge.request)
  if (!parsed.success) return false
  const required = parsed.data
  try {
    if (PaymentRequest.serialize(required) !== PaymentRequest.serialize(payload.accepted))
      return false
    const amount = BigInt(required.amount)
    const signed = payload.payload
    if ('authorization' in signed)
      return (
        sameAddress(signed.authorization.to, required.payTo) &&
        BigInt(signed.authorization.value) === amount
      )
    const { permitted, witness } = signed.permit2Authorization
    return (
      sameAddress(permitted.token, required.asset) &&
      BigInt(permitted.amount) === amount &&
      sameAddress(witness.to, required.payTo)
    )
  } catch {
    return false
  }
}

function sameAddress(a: string, b: string) {
  return a.toLowerCase() === b.toLowerCase()
}

/** The origin x402 challenges carry. */
export const origin: ChallengeOrigin.ChallengeOrigin = {
  name: 'x402',
  offersPaidBy,
  requirement,
}

/** Marks a synthetic challenge as originating from an x402 `PAYMENT-REQUIRED` response. */
export function mark<const challenge extends object>(challenge: challenge): challenge {
  return ChallengeOrigin.mark(challenge, origin)
}

/** Returns whether a challenge originated from an x402 `PAYMENT-REQUIRED` response. */
export function is(challenge: unknown): boolean {
  return ChallengeOrigin.of(challenge)?.name === origin.name
}
