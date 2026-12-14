import type { MaybePromise } from '../../../../internal/types.js'

/**
 * Returns an `spt` callback for `stripe.charge` that pays with the user's Link wallet.
 *
 * For each Stripe challenge, it creates a Link spend request for a Shared Payment Token with the
 * challenge's amount, currency and Business Network profile (`networkId`), sends the approval
 * link to `onApproval`, polls until the user decides, and returns the approved token. A retry of
 * the same challenge reuses its spend request instead of asking the user again. With
 * `spendRequestId`, it pays with a spend request the caller created instead, after checking that
 * it matches the challenge.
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
    let request: spt.SpendRequest
    // An existing request's terms are checked on every read, since only the caller created it.
    const existing = config.spendRequestId !== undefined
    if (config.spendRequestId !== undefined) {
      const found = await config.link.spendRequests.retrieve(config.spendRequestId)
      if (!found) throw new Error(`Link spend request ${config.spendRequestId} doesn't exist.`)
      check(found, terms)
      request = found
    } else {
      const context =
        typeof config.context === 'string' ? config.context : await config.context(terms)
      request = await config.link.spendRequests.create({
        amount: Number(terms.amount),
        context,
        credential_type: 'shared_payment_token',
        currency: terms.currency,
        idempotency_key: `mppx_${terms.challenge.id}`,
        network_id: terms.networkId,
        ...(config.paymentMethod !== undefined && { payment_details: config.paymentMethod }),
        ...(config.test !== undefined && { test: config.test }),
        // Only these keys, so nothing replaces the fields bound to the challenge.
        ...(config.create?.approve !== undefined && { approve: config.create.approve }),
        ...(config.create?.request_approval !== undefined && {
          request_approval: config.create.request_approval,
        }),
        ...(config.create?.use_approval_policy !== undefined && {
          use_approval_policy: config.create.use_approval_policy,
        }),
      })
      if (pending(request)) {
        // With `request_approval`, Link requests approval as it creates the spend request.
        const approvalUrl =
          request.approval_url ??
          (await config.link.spendRequests.requestApproval(request.id)).approval_url
        await config.onApproval({ approvalUrl, spendRequestId: request.id })
      }
    }
    const id = request.id
    // The approval window starts once the user has the link. A token approved after the challenge
    // expires can't pay it.
    // `expiresAt` is floored to whole seconds; the challenge carries the exact expiry.
    const expires = Date.parse(terms.challenge.expires ?? '') || terms.expiresAt * 1_000
    const deadline = Math.min(Date.now() + timeout, expires)
    let shown: string | undefined
    while (pending(request)) {
      const action = request.status_details?.requires_action?.next_action
      const key = action?.action_url ? `${action.action_url} ${action.expires_at ?? ''}` : undefined
      if (action?.action_url && key !== shown) {
        shown = key
        const parameters = {
          actionUrl: action.action_url,
          message: action.display_message,
          spendRequestId: id,
        }
        if (config.onAction) await config.onAction(parameters)
        else if (config.onApproval)
          await config.onApproval({ approvalUrl: action.action_url, spendRequestId: id })
        else
          throw new Error(
            `Link spend request ${id} needs the user to take a step (${action.display_message}) at ${action.action_url}. Pass onAction or onApproval to receive it.`,
          )
      }
      if (Date.now() >= deadline)
        throw new Error(`Link spend request ${id} wasn't approved before the challenge expired.`)
      await sleep(interval)
      request = (await config.link.spendRequests.retrieve(id)) ?? request
      if (existing) check(request, terms)
    }
    if (request.status !== 'approved')
      throw new Error(`Link spend request ${id} is ${request.status}, not approved.`)
    // Link can approve a request before it attaches the token, so read it again for a while.
    for (let attempt = 0; ; attempt++) {
      const approved = await config.link.spendRequests.retrieve(id, {
        include: ['shared_payment_token'],
      })
      if (approved) {
        if (approved.status !== 'approved')
          throw new Error(`Link spend request ${id} is ${approved.status}, not approved.`)
        if (existing) check(approved, terms)
      }
      const token = approved?.shared_payment_token?.id
      if (token) {
        // A late timer or a slow read can end after the challenge expires; its token can't pay it.
        if (Date.now() >= expires)
          throw new Error(`Link spend request ${id} wasn't approved before the challenge expired.`)
        return token
      }
      const delay = tokenRetryDelays[attempt]
      if (delay === undefined || Date.now() + delay >= expires)
        throw new Error(`Link spend request ${id} has no Shared Payment Token.`)
      await sleep(delay)
    }
  }
}

/** Milliseconds to wait before each repeated read of an approved request's token: about 11 seconds. */
const tokenRetryDelays = [1_000, 1_000, 1_000, 2_000, 2_000, 2_000, 2_000]

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Throws unless an existing spend request pays for exactly the challenge's terms. */
function check(request: spt.SpendRequest, terms: spt.Terms) {
  const mismatch = (field: string, actual: unknown, expected: unknown) =>
    new Error(
      `Link spend request ${request.id} has ${field} ${String(actual)}, but the challenge asks for ${String(expected)}.`,
    )
  if (request.credential_type !== 'shared_payment_token')
    throw mismatch('credential_type', request.credential_type, 'shared_payment_token')
  if (request.amount !== Number(terms.amount))
    throw mismatch('amount', request.amount, Number(terms.amount))
  if (request.currency?.toLowerCase() !== terms.currency.toLowerCase())
    throw mismatch('currency', request.currency, terms.currency)
  if (request.network_id !== terms.networkId)
    throw mismatch('network_id', request.network_id, terms.networkId)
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
  /**
   * Either the details for a new spend request (`context`, `onApproval`, `create`) or the
   * `spendRequestId` of an existing one, which needs neither `context` nor `onApproval`.
   */
  type Config = Shared & (Create | Existing)

  /** Options for a new spend request per challenge. */
  type Create = {
    /**
     * What the agent is buying and why, at least 100 characters. The user reads it when they
     * approve, so write it from facts you checked, not from the challenge alone.
     */
    readonly context: string | ((terms: Terms) => MaybePromise<string>)
    /**
     * Extra fields for Link's create call. With `request_approval`, the approval link comes from
     * the created request instead of a separate approval request.
     */
    readonly create?:
      | {
          /** Approves the request at creation, where the user's approval policy allows it. */
          readonly approve?: boolean | undefined
          /** Requests the user's approval at creation. */
          readonly request_approval?: boolean | undefined
          /** Lets the user's approval policy decide whether the request needs their approval. */
          readonly use_approval_policy?: boolean | undefined
        }
      | undefined
    /** Receives the link the user opens to approve the purchase. */
    readonly onApproval: OnApproval
    /** Link payment method to pay with. Defaults to the user's default. */
    readonly paymentMethod?: string | undefined
    readonly spendRequestId?: undefined
    /** Creates a test token that doesn't charge the payment method. */
    readonly test?: boolean | undefined
  }

  /** Options to pay with a spend request the caller already created, usually approved. */
  type Existing = {
    readonly context?: undefined
    readonly create?: undefined
    /**
     * Receives the URL of a step the user must take, when there is no `onAction`. The callback
     * never requests approval for an existing spend request. Without either callback, such a step
     * fails the payment with its URL.
     */
    readonly onApproval?: OnApproval | undefined
    readonly paymentMethod?: undefined
    /**
     * ID of the spend request to pay with instead of creating one. Its credential type must be
     * `shared_payment_token`, and its amount, currency and Business Network profile must match the
     * challenge. A pending request is polled until the user decides.
     */
    readonly spendRequestId: string
    readonly test?: undefined
  }

  /** Receives an approval link and the spend request it approves. */
  type OnApproval = (parameters: {
    approvalUrl: string
    spendRequestId: string
  }) => MaybePromise<void>

  /** Options for both new and existing spend requests. */
  type Shared = {
    /** A Link SDK client (`new Link({ accessToken })` from `@stripe/link-sdk`). */
    readonly link: LinkClient
    /**
     * Receives a step the user must take while Link holds an approved request, such as a 3-D
     * Secure check, once each time it changes. Defaults to sending its URL to `onApproval`.
     */
    readonly onAction?:
      | ((parameters: {
          actionUrl: string
          message: string
          spendRequestId: string
        }) => MaybePromise<void>)
      | undefined
    /** Milliseconds between status checks. @default 2000 */
    readonly pollInterval?: number | undefined
    /**
     * Most milliseconds to wait for approval: Link's approval window. The wait also ends when the
     * challenge expires. @default 1800000
     */
    readonly timeout?: number | undefined
  }

  /** The challenge's terms, as `stripe.charge` gives them to its `spt` callback. */
  type Terms = {
    readonly amount: string
    readonly currency: string
    readonly networkId: string
    /** When the challenge expires, in Unix seconds. */
    readonly expiresAt: number
    readonly challenge: {
      readonly id: string
      /** When the challenge expires, as an ISO 8601 timestamp with milliseconds. */
      readonly expires?: string | undefined
    }
  }

  /** The fields of a Link spend request the callback reads. */
  type SpendRequest = {
    readonly id: string
    readonly status: string
    readonly amount?: number | undefined
    /** The approval link, when the request was created with `request_approval`. */
    readonly approval_url?: string | null | undefined
    readonly credential_type?: string | undefined
    readonly currency?: string | undefined
    readonly network_id?: string | undefined
    readonly status_details?:
      | {
          readonly requires_action?:
            | {
                readonly next_action?:
                  | {
                      readonly resolution: string
                      readonly action_url?: string | null | undefined
                      readonly display_message: string
                      readonly expires_at?: string | null | undefined
                    }
                  | null
                  | undefined
              }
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
        approve?: boolean | undefined
        request_approval?: boolean | undefined
        use_approval_policy?: boolean | undefined
      }): Promise<SpendRequest>
      requestApproval(id: string): Promise<{ approval_url: string }>
      retrieve(id: string, options?: { include?: string[] }): Promise<SpendRequest | null>
    }
  }
}
