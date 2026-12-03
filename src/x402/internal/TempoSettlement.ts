import { encodeAbiParameters, getAddress, isAddress, keccak256 } from 'viem'

import type * as Types from '../../internal/x402/Types.js'

/**
 * Tempo x402 facilitator recipient binding (`nonce-v1`).
 *
 * The facilitator settles USDC on Base and pays the seller's `extra.tempoSettlement` address on
 * Tempo. That address sits outside the EIP-3009 signature, so the buyer commits to it in the
 * authorization nonce, and the facilitator refuses any payment whose nonce doesn't commit to the
 * recipient it pays (`unbound_tempo_settlement`).
 */

/** Value of `extra.tempoSettlementBinding` that asks buyers to sign the recipient commitment. */
export const binding = 'nonce-v1'

/** Key in `extra` naming the Tempo payout address. */
export const recipientKey = 'tempoSettlement'

/** Key in `extra` asking for the binding. */
export const bindingKey = 'tempoSettlementBinding'

/** Key in `paymentPayload.payload` carrying the buyer's salt. */
export const saltKey = 'tempoSettlementSalt'

/** Returns the Tempo payout address the requirements ask the buyer to bind, or `undefined`. */
export function recipientOf(
  accepted: Pick<Types.PaymentRequirements, 'extra'>,
): `0x${string}` | undefined {
  if (accepted.extra?.[bindingKey] !== binding) return undefined
  const recipient = accepted.extra?.[recipientKey]
  if (typeof recipient !== 'string' || !isAddress(recipient, { strict: false }))
    throw new Error(`x402 ${binding} binding requires a Tempo address in extra.${recipientKey}.`)
  return getAddress(recipient)
}

/** Computes the EIP-3009 nonce that commits to the Tempo recipient, Base chain and salt. */
export function nonce(parameters: {
  chainId: number
  recipient: `0x${string}`
  salt: `0x${string}`
}): `0x${string}` {
  return keccak256(
    encodeAbiParameters(
      [{ type: 'string' }, { type: 'uint256' }, { type: 'address' }, { type: 'bytes32' }],
      [
        'tempo:x402:settlement:v1',
        BigInt(parameters.chainId),
        parameters.recipient,
        parameters.salt,
      ],
    ),
  )
}
