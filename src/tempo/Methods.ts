import type { Account, Address as ViemAddress } from 'viem'

import * as Address from '../Address.js'
import * as Amount from '../Amount.js'
import * as Constants from '../Constants.js'
import * as Method from '../Method.js'
import * as z from '../zod.js'
import { getTransfers } from './internal/charge.js'
import * as Zone from './internal/zone.js'
import type { SessionSnapshot } from './session/client/Runtime.js'
import type * as PrecompileChannel from './session/precompile/Channel.js'
import type { SubscriptionPeriodUnit } from './subscription/Types.js'

export const chargeModes = ['push', 'pull'] as const
export type ChargeMode = (typeof chargeModes)[number]
export type SubscriptionPeriodCountInput = string | number | bigint

const split = z.object({
  amount: z.amount(),
  memo: z.optional(z.hash()),
  recipient: z.pipe(
    z.string(),
    z.transform((v) => v as ViemAddress),
  ),
})

const uint64Max = (1n << 64n) - 1n
const subscriptionPeriodUnitSeconds = {
  dev_second: 1n,
  day: 86_400n,
  week: 604_800n,
} satisfies Record<SubscriptionPeriodUnit, bigint>

const normalizedAddress = z.pipe(
  z.address(),
  z.transform((value) => Address.from(value) as ViemAddress),
)

const subscriptionAccessKey = z.object({
  accessKeyAddress: normalizedAddress,
  keyType: z.enum(['p256', 'secp256k1', 'webAuthn']),
  keyToken: z.optional(
    z.pipe(
      z.string().check(z.regex(/^0x[0-9a-fA-F]{120}$/)),
      z.transform((value) => value as `0x${string}`),
    ),
  ),
})

const subscriptionMethodDetails = z.object({
  accessKey: z.optional(subscriptionAccessKey),
  chainId: z.optional(z.number()),
})

const subscriptionExpires = z
  .datetimeInput('subscriptionExpires must be a valid date')
  .check(
    z.refine(
      (value) => value.getTime() % 1_000 === 0,
      'subscriptionExpires must be representable as whole seconds',
    ),
  )

const subscriptionPeriodUnits = [
  'dev_second',
  'day',
  'week',
] as const satisfies readonly SubscriptionPeriodUnit[]
const subscriptionPeriodUnit = z.enum(subscriptionPeriodUnits)

const uint64String = z
  .pipe(
    z.union([
      z.string(),
      z.bigint(),
      z.custom<number>((value) => typeof value === 'number' && Number.isSafeInteger(value)),
    ]),
    z.transform((value) => value.toString()),
  )
  .check(
    z.regex(/^[1-9]\d*$/, 'Invalid periodCount'),
    z.refine((value) => {
      try {
        return BigInt(value) <= uint64Max
      } catch {
        return false
      }
    }, 'periodCount exceeds uint64'),
  )

function positiveParsedAmount(message: string) {
  return z.refine((value) => {
    const { amount, decimals } = value as { amount: string; decimals: number }
    return Amount.fromDecimal(amount, decimals).atomic > 0n
  }, message)
}

function subscriptionPeriodFitsUint64(value: unknown) {
  const { periodCount, periodUnit } = value as {
    periodCount: string
    periodUnit: SubscriptionPeriodUnit
  }
  try {
    const unitSeconds = subscriptionPeriodUnitSeconds[periodUnit]
    if (unitSeconds === undefined) return false
    return BigInt(periodCount) * unitSeconds <= uint64Max
  } catch {
    return false
  }
}

/**
 * Tempo charge intent for one-time TIP-20 token transfers.
 *
 * @see https://github.com/tempoxyz/payment-auth-spec/blob/main/specs/methods/tempo/draft-tempo-charge-00.md
 */
export const charge = Method.from({
  name: 'tempo',
  intent: 'charge',
  schema: {
    credential: {
      payload: z.discriminatedUnion('type', [
        z.object({ hash: z.hash(), type: z.literal('hash') }),
        z.object({ signature: z.signature(), type: z.literal('transaction') }),
        z.object({ signature: z.signature(), type: z.literal('proof') }),
        z.object({
          hash: z.hash(),
          senderTag: z.hash(),
          type: z.literal('zone'),
          zoneId: z.number().check(z.refine(Zone.isId, 'Invalid Zone ID')),
        }),
      ]),
    },
    request: z.pipe(
      z
        .object({
          machineTokenEnabled: z.optional(z.boolean()),
          amount: z.amount(),
          chainId: z.optional(z.number()),
          currency: z.string(),
          decimals: z.number(),
          description: z.optional(z.string()),
          externalId: z.optional(z.string()),
          feePayer: z.optional(
            z.pipe(
              z.union([z.boolean(), z.custom<Account>()]),
              z.transform((v): boolean => (typeof v === 'object' ? true : v)),
            ),
          ),
          memo: z.optional(z.never()),
          recipient: z.optional(z.string()),
          splits: z.optional(z.array(split).check(z.minLength(1), z.maxLength(10))),
          supportedModes: z.optional(z.array(z.enum(chargeModes)).check(z.minLength(1))),
          // Zone IDs the payee accepts withdrawals from, or true for any Zone on the challenge's chain.
          zones: z.optional(
            z.union([
              z.literal(true),
              z
                .array(z.number().check(z.refine(Zone.isId, 'Invalid Zone ID')))
                .check(z.minLength(1)),
            ]),
          ),
        })
        .check(
          z.refine(({ amount, decimals, splits }) => {
            if (!splits) return true

            const totalAmount = Amount.fromDecimal(amount, decimals).atomic
            const splitTotal = splits.reduce(
              (sum, split) => sum + Amount.fromDecimal(split.amount, decimals).atomic,
              0n,
            )

            return (
              splits.every((split) => Amount.fromDecimal(split.amount, decimals).atomic > 0n) &&
              splitTotal < totalAmount
            )
          }, 'Invalid splits'),
        ),
      z.transform(
        ({
          machineTokenEnabled,
          amount,
          chainId,
          decimals,
          feePayer,
          memo: _memo,
          splits,
          supportedModes,
          zones,
          ...rest
        }) => ({
          ...rest,
          amount: Amount.toString(Amount.fromDecimal(amount, decimals)),
          ...(machineTokenEnabled !== undefined ||
          chainId !== undefined ||
          feePayer !== undefined ||
          splits !== undefined ||
          supportedModes !== undefined ||
          zones !== undefined
            ? {
                methodDetails: {
                  ...(machineTokenEnabled !== undefined && { machineTokenEnabled }),
                  ...(chainId !== undefined && { chainId }),
                  ...(feePayer !== undefined && { feePayer }),
                  ...(splits !== undefined && {
                    splits: splits.map((split) => ({
                      ...split,
                      amount: Amount.toString(Amount.fromDecimal(split.amount, decimals)),
                    })),
                  }),
                  ...(supportedModes !== undefined && { supportedModes }),
                  ...(zones !== undefined && { zones }),
                },
              }
            : {}),
        }),
      ),
    ),
  },
})

const atomicAmount = z.string().check(
  z.refine((value) => {
    // Leading zeros are valid on the wire; bound the significant digits before converting.
    const digits = /^\d+$/.test(value) ? value.replace(/^0+/, '') : ''
    return digits.length > 0 && digits.length <= 78 && BigInt(digits) < 1n << 256n
  }, 'Invalid amount'),
)
const transferAddress = z.pipe(
  z.address(),
  z.transform((value) => value as Address),
)
const chargeTransfer = z.looseObject({
  amount: atomicAmount,
  currency: transferAddress,
  recipient: transferAddress,
  methodDetails: z.optional(
    z.looseObject({
      chainId: z.optional(z.number().check(z.int(), z.positive())),
      feePayer: z.optional(z.boolean()),
      memo: z.optional(z.hash()),
      splits: z.optional(
        z
          .array(
            z.looseObject({
              amount: atomicAmount,
              memo: z.optional(z.hash()),
              recipient: transferAddress,
            }),
          )
          .check(z.minLength(1), z.maxLength(10)),
      ),
    }),
  ),
})

/** A Tempo charge request from a Challenge, as validated by {@link parseChargeTransfer}. */
export type ChargeTransfer = z.output<typeof chargeTransfer>

/**
 * Validates the transfer terms of a Tempo charge request taken from a Challenge
 * (`challenge.request`), in atomic units: a positive amount, currency and recipient
 * addresses, and splits that total less than the amount. Other fields pass through unchanged.
 *
 * Throws if the request is not a valid nonzero transfer. Chain, currency and recipient
 * policy is still the caller's to check.
 *
 * @example
 * ```ts
 * const transfer = Methods.parseChargeTransfer(challenge.request)
 * if (!allowedCurrencies.has(transfer.currency.toLowerCase())) return
 * ```
 */
export function parseChargeTransfer(request: unknown): ChargeTransfer {
  const result = chargeTransfer.safeParse(request)
  if (!result.success) throw invalidChargeTransfer(result.error)
  try {
    getTransfers({ ...result.data, methodDetails: result.data.methodDetails ?? {} })
  } catch (cause) {
    throw invalidChargeTransfer(cause)
  }
  return result.data
}

/** @internal */
function invalidChargeTransfer(cause: unknown): Error {
  const error = new Error('Invalid Tempo charge transfer.')
  // Defined manually (non-enumerable, like native `cause`) so consumers on pre-ES2022 libs still typecheck.
  Object.defineProperty(error, 'cause', { configurable: true, value: cause, writable: true })
  return error
}

/**
 * Tempo session intent for pay-as-you-go streaming payments.
 *
 * Uses cumulative vouchers over a payment channel. Credential payloads
 * are a discriminated union on `action`: open, topUp, voucher, close.
 */
export const session = Method.from({
  name: 'tempo',
  intent: 'session',
  schema: {
    credential: {
      payload: z.discriminatedUnion('action', [
        z.object({
          action: z.literal('open'),
          authorizedSigner: z.optional(z.string()),
          channelId: z.hash(),
          cumulativeAmount: z.amount(),
          descriptor: z.optional(z.custom<PrecompileChannel.ChannelDescriptor>()),
          signature: z.signature(),
          transaction: z.signature(),
          type: z.literal('transaction'),
        }),
        z.object({
          action: z.literal('topUp'),
          additionalDeposit: z.amount(),
          channelId: z.hash(),
          descriptor: z.optional(z.custom<PrecompileChannel.ChannelDescriptor>()),
          transaction: z.signature(),
          type: z.literal('transaction'),
        }),
        z.object({
          action: z.literal('voucher'),
          channelId: z.hash(),
          cumulativeAmount: z.amount(),
          descriptor: z.optional(z.custom<PrecompileChannel.ChannelDescriptor>()),
          signature: z.signature(),
        }),
        z.object({
          action: z.literal('close'),
          channelId: z.hash(),
          closeSignature: z.signature(),
          cumulativeAmount: z.amount(),
          descriptor: z.optional(z.custom<PrecompileChannel.ChannelDescriptor>()),
          signature: z.signature(),
        }),
      ]),
    },
    request: z.pipe(
      z
        .object({
          amount: z.amount(),
          chainId: z.optional(z.number()),
          channelId: z.optional(z.hash()),
          configurableVouchers: z.optional(z.boolean()),
          currency: z.string(),
          decimals: z.number(),
          escrowContract: z.optional(z.string()),
          feePayer: z.optional(
            z.pipe(
              z.union([z.boolean(), z.custom<Account>()]),
              z.transform((v): boolean => (typeof v === 'object' ? true : v)),
            ),
          ),
          feeToken: z.optional(z.address()),
          minVoucherDelta: z.optional(z.amount()),
          operator: z.optional(z.address()),
          recipient: z.optional(z.string()),
          sessionProtocol: z.optional(
            z.enum([Constants.SessionProtocols.v2, Constants.SessionProtocols.v1]),
          ),
          sessionSnapshot: z.optional(z.custom<SessionSnapshot>()),
          suggestedDeposit: z.optional(z.amount()),
          unitType: z.string(),
        })
        .check(
          z.refine(
            ({ amount, decimals }) => Amount.fromDecimal(amount, decimals).atomic > 0n,
            'Session amount must be greater than 0',
          ),
        ),
      z.transform(
        ({
          amount,
          chainId,
          channelId,
          configurableVouchers,
          decimals,
          escrowContract,
          feePayer,
          feeToken,
          minVoucherDelta,
          operator,
          sessionProtocol,
          sessionSnapshot,
          suggestedDeposit,
          ...rest
        }) => ({
          ...rest,
          amount: Amount.toString(Amount.fromDecimal(amount, decimals)),
          ...(suggestedDeposit
            ? {
                suggestedDeposit: Amount.toString(Amount.fromDecimal(suggestedDeposit, decimals)),
              }
            : {}),
          methodDetails: {
            escrowContract,
            ...(channelId !== undefined && { channelId }),
            ...(minVoucherDelta !== undefined && {
              minVoucherDelta: Amount.toString(Amount.fromDecimal(minVoucherDelta, decimals)),
            }),
            ...(chainId !== undefined && { chainId }),
            ...(feePayer !== undefined && { feePayer }),
            ...(feeToken !== undefined && { feeToken }),
            ...(operator !== undefined && { operator }),
            ...(configurableVouchers !== undefined && { configurableVouchers }),
            ...(sessionProtocol !== undefined && {
              [Constants.MethodDetailKeys.sessionProtocol]: sessionProtocol,
            }),
            ...(sessionSnapshot !== undefined && {
              [Constants.MethodDetailKeys.sessionSnapshot]: sessionSnapshot,
            }),
          },
        }),
      ),
    ),
  },
})

/**
 * Tempo subscription intent for recurring TIP-20 token transfers.
 *
 * Uses a signed key authorization that delegates one transfer per billing period.
 */
export const subscription = Method.from({
  name: 'tempo',
  intent: 'subscription',
  schema: {
    credential: {
      payload: z.object({
        signature: z.signature(),
        type: z.literal('keyAuthorization'),
      }),
    },
    request: z.pipe(
      z
        .object({
          amount: z.amount(),
          accessKey: z.optional(subscriptionAccessKey),
          chainId: z.optional(z.number()),
          currency: normalizedAddress,
          decimals: z.number(),
          description: z.optional(z.string()),
          externalId: z.optional(z.string()),
          methodDetails: z.optional(subscriptionMethodDetails),
          periodCount: uint64String,
          periodUnit: subscriptionPeriodUnit,
          recipient: normalizedAddress,
          subscriptionExpires,
        })
        .check(
          positiveParsedAmount('Subscription amount must be greater than 0'),
          z.refine(subscriptionPeriodFitsUint64, 'Subscription period exceeds uint64'),
        ),
      z.transform(
        ({ accessKey, amount, chainId, decimals, methodDetails, subscriptionExpires, ...rest }) => {
          // Accept top-level convenience input, but serialize Tempo-specific fields under methodDetails.
          const nextMethodDetails: {
            accessKey?: z.infer<typeof subscriptionAccessKey> | undefined
            chainId?: number | undefined
          } = {
            ...methodDetails,
            ...(accessKey !== undefined && { accessKey }),
            ...(chainId !== undefined && { chainId }),
          }

          return {
            ...rest,
            amount: Amount.toString(Amount.fromDecimal(amount, decimals)),
            subscriptionExpires: subscriptionExpires.toISOString(),
            ...(Object.keys(nextMethodDetails).length > 0
              ? {
                  methodDetails: nextMethodDetails,
                }
              : {}),
          }
        },
      ),
    ),
  },
})
