import type { MaybePromise } from '../../../../internal/types.js'

/**
 * Returns an `spt` callback for `stripe.charge` that pays with the user's Link wallet.
 *
 * For each Stripe challenge, it creates a Link spend request for a Shared Payment Token with the
 * challenge's amount, currency and Business Network profile (`networkId`), sends the approval
 * link to `onApproval`, polls until the user decides, and returns the approved token. A retry of
 * the same challenge reuses its spend request instead of asking the user again.
 *
 * @example
 * ```ts
 * import LinkSdk from '@stripe/link-sdk'
 * import { Mppx, stripe } from 'mppx/client'
 * import * as Link from 'mppx/extensions/identity/link'
 *
 * const link = new LinkSdk({ accessToken })
 * const mppx = Mppx.create({
 *   methods: [
 *     stripe.charge({
 *       spt: Link.Client.spt({
 *         link,
 *         context: 'Contributing $1 to Stripe Climate through climate.stripe.dev, as the user asked in this session.',
 *         onApproval: ({ approvalUrl }) => sendToUser('Approve this purchase: ' + approvalUrl),
 *       }),
 *     }),
 *   ],
 * })
 * ```
 */
export function spt(config: spt.Config): (terms: spt.Terms) => Promise<string> {
  const interval = config.pollInterval ?? 2_000
  const timeout = config.timeout ?? 30 * 60 * 1_000
  return async (terms) => {
    const context =
      typeof config.context === 'string' ? config.context : await config.context(terms)
    const created = await config.link.spendRequests.create({
      amount: Number(terms.amount),
      context,
      credential_type: 'shared_payment_token',
      currency: terms.currency,
      idempotency_key: `mppx_${terms.challenge.id}`,
      network_id: terms.networkId,
      ...(config.paymentMethod !== undefined && { payment_details: config.paymentMethod }),
      ...(config.test !== undefined && { test: config.test }),
    })
    let request = created
    if (pending(request)) {
      const approval = await config.link.spendRequests.requestApproval(created.id)
      await config.onApproval({ approvalUrl: approval.approval_url, spendRequestId: created.id })
      const deadline = Date.now() + timeout
      while (pending(request)) {
        if (Date.now() >= deadline)
          throw new Error(`Link spend request ${created.id} is still awaiting approval.`)
        await new Promise((resolve) => setTimeout(resolve, interval))
        request = (await config.link.spendRequests.retrieve(created.id)) ?? request
      }
    }
    if (request.status !== 'approved')
      throw new Error(`Link spend request ${created.id} is ${request.status}, not approved.`)
    const approved = await config.link.spendRequests.retrieve(created.id, {
      include: ['shared_payment_token'],
    })
    const token = approved?.shared_payment_token?.id
    if (!token) throw new Error(`Link spend request ${created.id} has no Shared Payment Token.`)
    return token
  }
}

/** Whether a spend request still waits for the user, or for an action Link resumes on its own. */
function pending(request: spt.SpendRequest): boolean {
  if (request.status === 'created' || request.status === 'pending_approval') return true
  return (
    request.status === 'requires_action' &&
    request.status_details?.requires_action?.next_action?.resolution === 'auto_resume'
  )
}

export declare namespace spt {
  type Config = {
    /** A Link SDK client (`new Link({ accessToken })` from `@stripe/link-sdk`). */
    readonly link: LinkClient
    /**
     * What the agent is buying and why, at least 100 characters. The user reads it when they
     * approve, so write it from facts you checked, not from the challenge alone.
     */
    readonly context: string | ((terms: Terms) => MaybePromise<string>)
    /** Receives the link the user opens to approve the purchase. */
    readonly onApproval: (parameters: {
      approvalUrl: string
      spendRequestId: string
    }) => MaybePromise<void>
    /** Link payment method to pay with. Defaults to the user's default. */
    readonly paymentMethod?: string | undefined
    /** Creates a test token that doesn't charge the payment method. */
    readonly test?: boolean | undefined
    /** Milliseconds between status checks. @default 2000 */
    readonly pollInterval?: number | undefined
    /** Milliseconds to wait for approval: Link's approval window. @default 1800000 */
    readonly timeout?: number | undefined
  }

  /** The challenge's terms, as `stripe.charge` gives them to its `spt` callback. */
  type Terms = {
    readonly amount: string
    readonly currency: string
    readonly networkId: string
    readonly challenge: { readonly id: string }
  }

  /** The fields of a Link spend request the callback reads. */
  type SpendRequest = {
    readonly id: string
    readonly status: string
    readonly status_details?:
      | {
          readonly requires_action?:
            | { readonly next_action?: { readonly resolution: string } | null | undefined }
            | null
            | undefined
        }
      | null
      | undefined
    readonly shared_payment_token?: { readonly id: string } | null | undefined
  }

  /** The parts of the Link SDK client the callback uses. */
  type LinkClient = {
    readonly spendRequests: {
      create(parameters: {
        amount: number
        context: string
        credential_type: 'shared_payment_token'
        currency: string
        idempotency_key: string
        network_id: string
        payment_details?: string
        test?: boolean
      }): Promise<SpendRequest>
      requestApproval(id: string): Promise<{ approval_url: string }>
      retrieve(id: string, options?: { include?: string[] }): Promise<SpendRequest | null>
    }
  }
}
