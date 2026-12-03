import * as Method from '../Method.js'
import * as z from '../zod.js'
import { parseUnits } from './internal/parse-units.js'
import * as PaymentIntent from './internal/payment-intent.js'

/**
 * Stripe charge intent for one-time payments via Shared Payment Tokens (SPTs).
 *
 * @see https://github.com/tempoxyz/payment-auth-spec/blob/main/specs/methods/stripe/draft-stripe-charge-00.md
 */
export const charge = Method.from({
  name: 'stripe',
  intent: 'charge',
  schema: {
    credential: {
      payload: z.object({
        externalId: z.optional(z.string()),
        spt: z.string(),
      }),
    },
    request: z.pipe(
      z.object({
        amount: z.amount(),
        currency: z.string(),
        decimals: z.number(),
        description: z.optional(z.string()),
        externalId: z.optional(z.string()),
        livemode: z.optional(z.boolean()),
        metadata: z.optional(z.record(z.string(), z.string())),
        networkId: z.string(),
        paymentIntentOptions: z.optional(PaymentIntent.InputSchema),
        paymentMethodTypes: z.array(z.string()).check(z.minLength(1)),
        recipient: z.optional(z.string()),
      }),
      z.transform(
        ({
          amount,
          decimals,
          livemode,
          metadata,
          networkId,
          paymentIntentOptions,
          paymentMethodTypes,
          ...rest
        }) => {
          void paymentIntentOptions
          return {
            ...rest,
            amount: parseUnits(amount, decimals).toString(),
            methodDetails: {
              networkId,
              paymentMethodTypes,
              ...(livemode !== undefined && { livemode }),
              ...(metadata !== undefined && { metadata }),
            },
          }
        },
      ),
    ),
  },
})
