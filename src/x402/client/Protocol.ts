import * as Challenge from '../../Challenge.js'
import type { Protocol } from '../../client/internal/protocols/Protocol.js'
import {
  paymentRequiredStatus,
  setCredentialHeader,
} from '../../client/internal/protocols/Shared.js'
import * as x402_ChallengeBrand from '../internal/ChallengeBrand.js'
import * as x402_Header from '../internal/Header.js'
import * as x402_Types from '../internal/Types.js'

/**
 * x402 client protocol: a 402 carrying a `PAYMENT-REQUIRED` header, paid back in
 * `PAYMENT-SIGNATURE`. Pass it to the `http` transport to let a client pay x402 offers.
 * Synthesized challenges are branded for `evm/client/Charge.ts`, keeping them distinct from
 * native `evm` charges with the same method/intent.
 *
 * @example
 * ```ts
 * import { Mppx, Transport } from 'mppx/client'
 * import { x402 } from 'mppx/x402'
 *
 * const mppx = Mppx.create({
 *   methods: [...],
 *   transport: Transport.http({ protocols: [x402.protocol()] }),
 * })
 * ```
 */
export function protocol(): Protocol {
  return {
    credentialHeaders: [x402_Types.paymentSignatureHeader, x402_Types.legacyPaymentSignatureHeader],
    staleHeaders: [
      x402_Types.paymentRequiredHeader,
      x402_Types.paymentResponseHeader,
      x402_Types.paymentSignatureHeader,
    ],
    readReceipt,
    getChallenges(response) {
      if (response.status !== paymentRequiredStatus) return []
      const header = response.headers.get(x402_Types.paymentRequiredHeader)
      if (!header) return []
      const paymentRequired = x402_Header.decodePaymentRequiredEnvelope(header)
      return paymentRequired.accepts.flatMap((rawAccepted, index) => {
        const parsed = x402_Types.PaymentRequirementsSchema.safeParse(rawAccepted)
        if (!parsed.success) return []

        const accepted = parsed.data
        return x402_ChallengeBrand.mark(
          Challenge.from({
            id: `${x402_Types.syntheticChallengeIdPrefix}${index}`,
            intent: x402_Types.exactIntent,
            method: x402_Types.paymentMethod,
            realm: new URL(paymentRequired.resource.url).host,
            request: {
              ...accepted,
              ...(paymentRequired.extensions ? { extensions: paymentRequired.extensions } : {}),
              resource: paymentRequired.resource,
            },
          }),
        )
      })
    },
    setCredential(request, credential) {
      return setCredentialHeader(request, x402_Types.paymentSignatureHeader, credential)
    },
  }
}

/** Longest receipt header decoded; a receipt is a small JSON object. */
const maxReceiptHeaderLength = 8_192

/** Reads a `PAYMENT-RESPONSE` header that reports success. */
function readReceipt(response: Response) {
  const value = response.headers.get(x402_Types.paymentResponseHeader)
  if (value === null || value.length > maxReceiptHeaderLength) return undefined
  try {
    const binary = atob(value.trim().replace(/-/g, '+').replace(/_/g, '/'))
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0))
    const json: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    const parsed = x402_Types.SettleResponseSchema.safeParse(json)
    if (!parsed.success || !parsed.data.success) return undefined
    return {
      protocol: 'x402',
      raw: json as Record<string, unknown>,
      reference: parsed.data.transaction,
    }
  } catch {
    return undefined
  }
}
