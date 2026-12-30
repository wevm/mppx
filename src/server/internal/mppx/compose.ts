import * as Challenge from '../../../Challenge.js'
import * as Constants from '../../../Constants.js'
import * as Credential from '../../../Credential.js'
import * as Errors from '../../../Errors.js'
import * as IdentityRequirements from '../../../identity/internal/Requirements.js'
import * as IdentityServer from '../../../identity/Server.js'
import * as AcceptPayment from '../../../internal/AcceptPayment.js'
import * as CredentialExpiry from '../../../internal/CredentialExpiry.js'
import * as Html from '../../../internal/html/config.js'
import { serviceWorker } from '../../../internal/html/serviceWorker.gen.js'
import * as Https from '../../../internal/https.js'
import type { DeepReadonly } from '../../../internal/types.js'
import * as Mcp from '../../../Mcp.js'
import * as Method from '../../../Method.js'
import * as x402_Types from '../../../x402/internal/Types.js'
import * as Request from '../../Request.js'
import * as Transport from '../../Transport.js'
import * as Problem from '../problem.js'
import * as RequestLine from '../requestLine.js'
import * as Scope from '../scope.js'
import {
  getConfiguredRequestBindingMismatch,
  getConfiguredStableBindingMismatch,
  getDispatchBindingMatch,
  getStableBinding,
  opaqueValuesMatch,
} from './binding.js'
import { hydrateCredentialMeta } from './challenge.js'
import {
  challengeHeaderMerges,
  paymentAuthChallengeHeader,
  paymentChecked,
  setPaymentCheckHeaders,
  withWithheldX402,
  withheldX402,
} from './headers.js'
import type {
  ComposedHandler,
  ConfiguredHandler,
  HandlerDiscoveryMetadata,
  InternalHandler,
  MethodFn,
  SelectOffers,
  ServerOffer,
} from './types.js'

/**
 * Combines multiple configured payment handlers into a single route handler
 * that presents all methods to the client via multiple `WWW-Authenticate` headers.
 *
 * When no credential is present, all handlers are called and their challenges
 * are merged into a single 402 response. When a credential is present, it is
 * dispatched to the handler matching the credential's `method`+`intent`.
 *
 * @example
 * ```ts
 * import { Mppx, tempo, stripe } from 'mppx/server'
 *
 * const mppx = Mppx.create({
 *   methods: [tempo(), stripe()],
 *   secretKey: process.env.PAYMENT_SECRET_KEY,
 * })
 *
 * app.get('/api/resource', async (req) => {
 *   const result = await Mppx.compose(
 *     mppx['tempo/charge']({ amount: '100', currency: USDC, recipient: '0x...' }),
 *     mppx['stripe/charge']({ amount: '100', currency: 'usd' }),
 *   )(req)
 *   if (result.status === 402) return result.challenge
 *   return result.withReceipt(new Response('OK'))
 * })
 * ```
 */
type ComposeHtmlOptions = Html.Config

export function compose(...args: readonly unknown[]): ComposedHandler {
  // Extract optional html options from last argument
  const last = args[args.length - 1]
  const composeOptions: Html.Options | undefined =
    typeof last === 'object' &&
    last !== null &&
    typeof last !== 'function' &&
    !('_internal' in last)
      ? (() => {
          const opts = last as ComposeHtmlOptions
          return {
            config: {},
            content: '',
            formatAmount: () => '',
            text: opts.text,
            theme: opts.theme,
          }
        })()
      : undefined
  const handlers = (composeOptions ? args.slice(0, -1) : args) as readonly ((
    input: Request,
  ) => Promise<MethodFn.Response<Transport.Http>>)[]

  return composeHandlers(handlers, composeOptions)
}

export function composeHandlers(
  handlers: readonly ((input: Request) => Promise<MethodFn.Response<Transport.Http>>)[],
  composeOptions?: Html.Options,
  selectOffers?: SelectOffers<readonly Method.AnyServer[]>,
): (input: Request) => Promise<MethodFn.Response<Transport.Http>> {
  // Flatten only shared policies; a static wrapper must retain a nested server's selector.
  handlers = handlers.flatMap<(typeof handlers)[number]>((handler) => {
    const internal = (handler as ComposedHandler)._internal
    return internal?.selectOffers === selectOffers ? (internal?.handlers ?? [handler]) : [handler]
  })
  if (handlers.length === 0) throw new Error('compose() requires at least one handler')
  if (
    handlers.some((handler) =>
      getConfiguredOffers(handler as ConfiguredHandler).some((offer) => offer._settleAfterHandler),
    )
  )
    throw new TypeError("compose() doesn't support routes with settle: 'after-handler' yet.")
  // A Credential names no offer, so dispatch may send it to any offer with the same terms: every
  // offer with a payment check must use the same one, or a stricter check could be skipped.
  const paymentChecks = new Set(
    handlers
      .flatMap((handler) => getConfiguredOffers(handler as ConfiguredHandler))
      .flatMap((offer) => offer._paymentCheck ?? []),
  )
  if (paymentChecks.size > 1)
    throw new TypeError('Offers in a composed route must use the same identity payment check.')
  // A Credential names no offer, so one for terms shared by a checked and an unchecked offer could
  // reach either: the checked offer would ask for identities a 402 may never have listed (an
  // offer-selection policy, a request-stage rejection), or the unchecked one would skip the check.
  // Such a pair is ambiguous, so it is refused.
  if (
    hasCheckedTwin(handlers.flatMap((handler) => getConfiguredOffers(handler as ConfiguredHandler)))
  )
    throw new TypeError(
      'A composed route cannot pair offers with the same payment terms where only one has an identity payment check.',
    )

  const offerSelector = selectOffers
  const requireHttps = handlers.some((handler) =>
    getConfiguredOffers(handler as ConfiguredHandler).some((offer) => offer._requireHttps),
  )
  const offerEntries = handlers.map((handler) => {
    const internal = (handler as ConfiguredHandler)._internal
    const offer =
      internal && !isComposedHandlerMetadata(internal) ? createServerOffer(internal) : undefined
    const method = internal && !isComposedHandlerMetadata(internal) ? internal._method : undefined
    return { handler, method, offer }
  })
  const hasOfferPolicy =
    offerSelector !== undefined || offerEntries.some(({ method }) => method?.canOffer !== undefined)

  const composed: ComposedHandler = async (input: Request, context?: unknown) => {
    // One identity context for every offer called with this request, so each verifier runs at
    // most once. Offers are called through `call`, which passes it on.
    const identityContext = IdentityServer.contextOf(context)
    const call = (handler: (typeof handlers)[number]) =>
      (handler as InternalHandler)(input, identityContext)
    // Refused before any offer runs, so no offer's Challenge is merged into the answer.
    if (requireHttps && !Https.allowsRequest(input))
      return { challenge: Https.refusal(), status: 402 } as MethodFn.Response<Transport.Http>
    // Serve service worker for html-enabled compose
    if (new URL(input.url).searchParams.has(Html.params.serviceWorker)) {
      const hasHtml = handlers.some((h) => (h as ConfiguredHandler)._internal?.html)
      if (hasHtml)
        return {
          status: 402,
          challenge: new Response(serviceWorker, {
            status: 200,
            headers: {
              'Content-Type': 'application/javascript',
              'Cache-Control': 'no-store',
            },
          }),
        } as MethodFn.Response<Transport.Http>
    }

    // Try to extract a Payment credential to decide whether to dispatch or challenge.
    // Only gate on the Payment scheme — other auth schemes (Bearer, Basic, etc.)
    // should fall through to the merged-402 path so all offers are presented.
    const credentialHeaders = new Set(
      handlers.flatMap((handler) =>
        getConfiguredOffers(handler).flatMap((internal) => internal.credentialHeaders ?? []),
      ),
    )
    const paymentHeader = Array.from(credentialHeaders)
      .map((header) => input.headers.get(header))
      .filter((value): value is string => value !== null)
      .map((value) => Credential.extractPaymentScheme(value))
      .find((value): value is string => value !== null)

    if (paymentHeader) {
      // Parse the credential to find method+intent for dispatch.
      let credential: Credential.Credential | undefined
      try {
        credential = hydrateCredentialMeta(Credential.deserializeReceived(paymentHeader))
      } catch {}

      if (credential) {
        const { method: credMethod, intent: credIntent } = credential.challenge
        const credReq = credential.challenge.request as Record<string, unknown>

        // Filter by name+intent, then narrow by comparing stable request fields
        // from the echoed challenge against each handler's configured offers.
        // Uses the schema-parsed canonical form (not raw options) so that
        // transformed fields (e.g. amount with decimals) match correctly.
        // Also checks inside methodDetails for fields moved there by transforms.
        const bindingMatch = (internal: ReturnType<typeof getConfiguredOffers>[number]) => {
          try {
            if (internal.name !== credMethod || internal.intent !== credIntent) return undefined
            // A Credential without a digest answers an offer that binds no body, so an offer that
            // binds this request's body is left to a twin without a digest.
            if (
              internal._digest &&
              credential.challenge.digest === undefined &&
              input.body !== null
            )
              return undefined
            // A handler without a static scope issues challenges scoped to the request's route.
            const effectiveMeta =
              internal.scope === undefined
                ? Scope.merge({ meta: internal.meta, scope: Scope.get(input) })
                : internal.meta
            if (!opaqueValuesMatch(effectiveMeta, credential.challenge.meta)) return undefined
            return getDispatchBindingMatch(internal, credReq)
          } catch {
            return undefined
          }
        }
        const termsMatch = (internal: ReturnType<typeof getConfiguredOffers>[number]) => {
          try {
            if (internal.name !== credMethod || internal.intent !== credIntent) return undefined
            return getDispatchBindingMatch(internal, credReq)
          } catch {
            return undefined
          }
        }
        const matches = (internal: ReturnType<typeof getConfiguredOffers>[number]) =>
          bindingMatch(internal) !== undefined
        const exact = (internal: ReturnType<typeof getConfiguredOffers>[number]) =>
          bindingMatch(internal) === 'exact'
        const candidates = handlers.filter((handler) => getConfiguredOffers(handler).some(matches))
        const prefer = (
          predicate: (internal: ReturnType<typeof getConfiguredOffers>[number]) => boolean,
        ) => candidates.find((handler) => getConfiguredOffers(handler).some(predicate))

        // An offer whose whole binding matches the echoed Challenge is preferred over one that
        // only leaves the differing fields unset, so an offer without (for example) metadata
        // cannot take a Credential issued for a twin with metadata. Offers with the same terms
        // are indistinguishable, so a handler whose matching offer has a payment check (all share
        // the same one) is preferred and an unchecked twin cannot skip it, including one inside a
        // nested composer. compose() refuses a checked and an unchecked offer whose configured
        // terms match, so preferring an exact match never skips a payment check. Between offers
        // that differ only in their credentialGraceMs, the one that marks its Challenges as this
        // one is marked is preferred, else (after the option changed) one that gives a grace.
        const checked = (internal: ReturnType<typeof getConfiguredOffers>[number]) =>
          exact(internal) && internal._paymentCheck !== undefined
        const closestGrace = (
          predicate: (internal: ReturnType<typeof getConfiguredOffers>[number]) => boolean,
        ) =>
          prefer(
            (internal) =>
              predicate(internal) &&
              CredentialExpiry.issuesSameGrace(internal, credential.challenge),
          ) ??
          prefer(
            (internal) =>
              predicate(internal) &&
              CredentialExpiry.getGraceMs(internal, credential) !== undefined,
          ) ??
          prefer(predicate)
        const match =
          closestGrace(checked) ??
          closestGrace(exact) ??
          prefer((internal) => matches(internal) && internal._paymentCheck !== undefined) ??
          candidates[0]
        if (match) return call(match)

        // No offer accepts the Credential (for example, its Challenge was scoped to another HTTP
        // method). The offer with the Credential's terms rejects it, an exact match first, so its
        // retry Challenge is for the offer the client is paying. An offer that can't be made for
        // this request is skipped, and the 402 below answers when none is left.
        const withOffer = (
          predicate: (internal: ReturnType<typeof getConfiguredOffers>[number]) => boolean,
        ) => handlers.filter((handler) => getConfiguredOffers(handler).some(predicate))
        const fallbacks = new Set([
          ...withOffer((internal) => termsMatch(internal) === 'exact'),
          ...withOffer((internal) => termsMatch(internal) !== undefined),
          ...withOffer(
            (internal) => internal.name === credMethod && internal.intent === credIntent,
          ),
        ])
        for (const handler of fallbacks)
          try {
            return await call(handler)
          } catch (error) {
            if (!(error instanceof Errors.OfferUnavailableError)) throw error
          }
      }

      // Unrecognized or malformed credentials still use the currently eligible
      // offer set before the first handler issues its rejection challenge.
    }

    const selectedHandlers = hasOfferPolicy
      ? await selectOfferHandlers({
          entries: offerEntries,
          input,
          selectOffers: offerSelector,
        })
      : handlers

    const transportResults = new Map<(typeof handlers)[number], MethodFn.Response<Transport.Http>>()
    // A transport Credential (x402) names no offer, so a handler whose matching offer has a payment
    // check tries it first, judged per offer so a nested composer counts by the offer that
    // matched, and its identity rejection is final: an unchecked offer with the same terms
    // cannot settle it instead.
    const transportMatches: { handler: (typeof handlers)[number]; checked: boolean }[] = []
    for (const handler of selectedHandlers) {
      let matched = false
      let checked = false
      for (const internal of getConfiguredOffers(handler)) {
        const matchCredential = internal._transport.matchCredential
        if (!matchCredential) continue
        try {
          if (!(await matchCredential({ input, request: internal._canonicalRequest }))) continue
        } catch {
          continue
        }
        matched = true
        if (internal._paymentCheck !== undefined) checked = true
      }
      if (matched) transportMatches.push({ handler, checked })
    }
    // An offer that can't be made for this request (OfferUnavailableError) can't take its
    // Credential either: a matching offer after it, or the 402 below, answers instead.
    const unavailableHandlers = new Set<(typeof handlers)[number]>()
    for (const { handler } of [
      ...transportMatches.filter(({ checked }) => checked),
      ...transportMatches.filter(({ checked }) => !checked),
    ]) {
      let result: MethodFn.Response<Transport.Http>
      try {
        result = await call(handler)
      } catch (error) {
        if (!(error instanceof Errors.OfferUnavailableError)) throw error
        unavailableHandlers.add(handler)
        continue
      }
      transportResults.set(handler, result)
      if (result.status === 200 || result.rejection) return result
    }

    const transportCredentialHandler = selectedHandlers.find(
      (handler) =>
        !unavailableHandlers.has(handler) &&
        getConfiguredOffers(handler).some((internal) =>
          internal.credentialHeaders?.some((header) => {
            const value = input.headers.get(header)
            return (
              header.toLowerCase() !== Constants.Headers.authorization.toLowerCase() &&
              value !== null &&
              Credential.extractPaymentScheme(value) === null
            )
          }),
        ),
    )
    if (transportCredentialHandler)
      try {
        return await call(transportCredentialHandler)
      } catch (error) {
        if (!(error instanceof Errors.OfferUnavailableError)) throw error
      }

    // No credential — evaluate handlers sequentially so authorize()/renewal hooks
    // can safely claim the request without racing each other.
    // An identity rejection from one offer does not hide the others: it is returned only
    // when no offer issued a payment challenge.
    // An offer that can't be made for this request (OfferUnavailableError) is dropped, and the
    // others still go out. The error is thrown only when no offer is left.
    const results: MethodFn.Response<Transport.Http>[] = []
    const offeredHandlers: (typeof handlers)[number][] = []
    let unavailable: Errors.OfferUnavailableError | undefined
    for (const handler of selectedHandlers) {
      let result = transportResults.get(handler)
      if (!result)
        try {
          result = await call(handler)
        } catch (error) {
          if (!(error instanceof Errors.OfferUnavailableError)) throw error
          unavailable = error
          continue
        }
      if (result.status === 200) return result
      if (result.challenge.status !== 402 && !result.rejection) return result
      results.push(result)
      offeredHandlers.push(handler)
    }
    if (unavailable && results.length === 0) throw unavailable
    const offers = results.filter((result) => result.status === 402 && !result.rejection)
    if (offers.length === 0 && results[0]) return results[0]

    const challengeEntries = (() => {
      const entries: {
        handler: ConfiguredHandler
        challenge: Challenge.Challenge
        result: Extract<MethodFn.Response<Transport.Http>, { status: 402 }>
      }[] = []

      for (let i = 0; i < offeredHandlers.length; i++) {
        const result = results[i]
        if (result?.status !== 402) continue
        // Identity rejections may carry non-Payment challenges (e.g. Bearer); they are not offers.
        if (result.rejection) continue

        const response = result.challenge as Response
        const wwwAuth = response.headers.get(paymentAuthChallengeHeader)
        if (!wwwAuth) continue

        entries.push({
          handler: offeredHandlers[i] as ConfiguredHandler,
          challenge: Challenge.deserialize(wwwAuth),
          result,
        })
      }

      const acceptPayment = input.headers.get(Constants.Headers.acceptPayment)
      if (!acceptPayment) return entries

      try {
        const ranked = AcceptPayment.rank(
          entries.map((entry) => entry.challenge),
          AcceptPayment.parse(acceptPayment),
        )
        if (ranked.length === 0) return entries

        const entriesById = new Map(entries.map((entry) => [entry.challenge.id, entry] as const))
        return ranked.map((challenge) => entriesById.get(challenge.id)!)
      } catch {
        return entries
      }
    })()

    const challengeResponses = offers.map((result) => result.challenge as Response)

    const unnegotiatedX402Responses =
      input.headers.has(Constants.Headers.acceptPayment) || challengeEntries.length === 0
        ? []
        : challengeResponses.filter(
            (response) =>
              response.headers.has(x402_Types.paymentRequiredHeader) &&
              !response.headers.has(paymentAuthChallengeHeader),
          )
    const negotiatedChallengeResponses =
      challengeEntries.length > 0
        ? [
            ...challengeEntries.map((entry) => entry.result.challenge as Response),
            ...unnegotiatedX402Responses,
          ]
        : challengeResponses
    // The identities required by the negotiated responses, merged into one Identity-Required
    // header. Read from each response, so a nested composer's own negotiation is respected.
    const identityRequirements = IdentityRequirements.merge(
      negotiatedChallengeResponses.map((response) =>
        IdentityRequirements.parse(response.headers.get(IdentityRequirements.header)),
      ),
    )

    // x402 requirements withheld by any offer with a payment check, including a nested
    // composer's, are not advertised by another offer either.
    const withheld = results.flatMap((result) =>
      result.status === 402 && result.challenge instanceof globalThis.Response
        ? (withheldX402.get(result.challenge) ?? [])
        : [],
    )

    // Merge challenge headers from the negotiated 402 responses.
    const mergedHeaders = new Headers()
    mergedHeaders.set('Cache-Control', 'no-store')

    for (const header of challengeHeaderMerges) {
      for (const value of header.merge(
        header.values({
          challengeEntries,
          challengeResponses,
          negotiatedChallengeResponses,
          withheldX402: withheld,
        }),
      )) {
        mergedHeaders.append(header.name, value)
      }
    }

    if (identityRequirements.length > 0) {
      mergedHeaders.set(
        IdentityRequirements.header,
        IdentityRequirements.serialize(identityRequirements),
      )
    }

    // The payment check's own 402 headers cover every merged Challenge, not one offer's, whenever
    // a negotiated offer has the check (even one that lists no identity requirements).
    const [paymentCheck] = paymentChecks
    const checked =
      paymentCheck?.challenge !== undefined &&
      mergedHeaders.has(paymentAuthChallengeHeader) &&
      negotiatedChallengeResponses.some((response) => paymentChecked.has(response))
    if (checked)
      setPaymentCheckHeaders(
        mergedHeaders,
        paymentCheck!,
        await paymentCheck!.challenge!({
          challenges: Challenge.fromHeadersList(mergedHeaders),
        }),
      )
    const withChecked = (response: Response) => {
      if (checked) paymentChecked.add(response)
      return response
    }

    // Collect html-enabled handlers and their challenges
    const htmlEntries = challengeEntries.filter((entry) => entry.handler._internal?.html)

    const wantsHtml = input.headers.get('Accept')?.includes('text/html')
    if (wantsHtml && htmlEntries.length > 0) {
      const { theme, text } = Html.resolveOptions(
        // Use compose-level options or first html-enabled method's config for the page shell
        composeOptions ?? htmlEntries[0]?.handler._internal.html ?? ({} as Html.Options),
      )

      // Build data map keyed by challenge.id
      const dataMap: Record<string, Html.Data> = {}
      for (let i = 0; i < htmlEntries.length; i++) {
        const entry = htmlEntries[i]!
        dataMap[entry.challenge.id] = {
          label: entry.handler._internal.name,
          rootId: `${Html.ids.root}-${i}`,
          formattedAmount: await entry.handler._internal.html!.formatAmount(
            entry.challenge.request,
          ),
          config: entry.handler._internal.html!.config,
          challenge: entry.challenge as never,
          text,
          theme,
        }
      }

      mergedHeaders.set('Content-Type', 'text/html; charset=utf-8')

      const firstData = Object.values(dataMap)[0]!
      const entries = await Promise.all(
        htmlEntries.map(async (entry) => ({
          challenge: entry.challenge,
          content: await Html.resolveContent(entry.handler._internal.html!.content),
        })),
      )
      const body = Html.render({
        entries,
        dataMap,
        formattedAmount: firstData.formattedAmount,
        panels: true,
        text,
        theme,
      })

      return {
        status: 402,
        challenge: withChecked(
          withWithheldX402(new Response(body, { status: 402, headers: mergedHeaders }), withheld),
        ),
      }
    }

    // Non-HTML fallback: prefer the first Payment-auth body, otherwise use
    // the first transport-specific 402 body.
    let body: string | null = null
    const bodyResponses =
      challengeEntries.length > 0
        ? challengeEntries.map((entry) => entry.result.challenge as Response)
        : challengeResponses
    for (const response of bodyResponses) {
      if (!body) {
        const contentType = response.headers.get('Content-Type')
        if (contentType) mergedHeaders.set('Content-Type', contentType)
        body = await response.text()
        if (challengeEntries.length > 1 && contentType === 'application/problem+json')
          body = Problem.withOffers(body, response.headers, mergedHeaders)
        break
      }
    }

    return {
      status: 402,
      challenge: withChecked(
        withWithheldX402(new Response(body, { status: 402, headers: mergedHeaders }), withheld),
      ),
    }
  }

  const offers = handlers.flatMap(getConfiguredOffers)
  if (offers.length > 0)
    composed._internal = { offers, handlers: handlers as ConfiguredHandler[], selectOffers }
  return composed
}

/**
 * Whether an offer with a payment check has a twin without one: the same method, intent and
 * payment terms. Scope and meta are not compared: an x402 Credential carries neither.
 */
function hasCheckedTwin(offers: readonly ConfiguredHandler['_internal'][]): boolean {
  const checked = offers.filter((offer) => offer._paymentCheck !== undefined)
  const unchecked = offers.filter((offer) => offer._paymentCheck === undefined)
  return checked.some((a) =>
    unchecked.some(
      (b) => a.name === b.name && a.intent === b.intent && (sameTerms(a, b) || sameTerms(b, a)),
    ),
  )
}

/** Whether a Credential for offer `b`'s terms passes offer `a`'s dispatch binding. */
function sameTerms(a: ConfiguredHandler['_internal'], b: ConfiguredHandler['_internal']): boolean {
  try {
    return !(a._stableBinding
      ? getConfiguredStableBindingMismatch(
          getStableBinding(a._canonicalRequest, a._stableBinding),
          getStableBinding(b._canonicalRequest, a._stableBinding),
        )
      : getConfiguredRequestBindingMismatch(a._canonicalRequest, b._canonicalRequest))
  } catch {
    return false
  }
}

/** Returns the flattened configured offers accepted by a handler. */
function getConfiguredOffers(
  handler: ConfiguredHandler | ComposedHandler,
): readonly ConfiguredHandler['_internal'][] {
  const internal = handler._internal
  if (!internal) return []
  if (isComposedHandlerMetadata(internal)) return internal.offers
  return [internal]
}

/** Dispatches one MCP credential or gathers unsigned offers in their configured order. */
export function composeMcpHandlers(
  handlers: readonly ConfiguredHandler<Transport.Mcp | Transport.McpSdk>[],
  transport: Transport.Mcp | Transport.McpSdk,
): ComposedHandler<Transport.Mcp | Transport.McpSdk> {
  const composed: ComposedHandler<Transport.Mcp | Transport.McpSdk> = async (input) => {
    let credential: Credential.Credential | null
    try {
      const parsed = transport.getCredential(input as never)
      credential = parsed ? hydrateCredentialMeta(parsed) : null
    } catch {
      // Let the method emit the normal malformed-credential error and retry challenge.
      return handlers[0]!(input)
    }
    if (credential) {
      const candidates = handlers.filter((handler) =>
        getConfiguredOffers(handler as never).some(
          (internal) =>
            internal.name === credential.challenge.method &&
            internal.intent === credential.challenge.intent,
        ),
      )
      const bindingMatch = (internal: ConfiguredHandler['_internal']) => {
        try {
          // Only a leaf with the Credential's method and intent can rank its handler.
          if (
            internal.name !== credential.challenge.method ||
            internal.intent !== credential.challenge.intent
          )
            return undefined
          if (!opaqueValuesMatch(internal.meta, credential.challenge.meta)) return undefined
          return getDispatchBindingMatch(internal, credential.challenge.request)
        } catch {
          return undefined
        }
      }
      const prefer = (level?: 'exact' | 'same-grace' | 'some-grace') =>
        candidates.find((handler) =>
          getConfiguredOffers(handler as never).some((internal) => {
            const result = bindingMatch(internal)
            if (
              level === 'same-grace' &&
              !CredentialExpiry.issuesSameGrace(internal, credential.challenge)
            )
              return false
            if (
              level === 'some-grace' &&
              CredentialExpiry.getGraceMs(internal, credential) === undefined
            )
              return false
            return level ? result === 'exact' : result !== undefined
          }),
        )
      // An offer whose whole binding matches the echoed Challenge wins over one that only leaves
      // the differing fields unset, and among those, one that marks its Challenges for a
      // credentialGraceMs as this one is marked, else one that gives it a grace.
      const match = prefer('same-grace') ?? prefer('some-grace') ?? prefer('exact') ?? prefer()
      // Verification and settlement belong to exactly one handler, including failures.
      return (match ?? candidates[0] ?? handlers[0])!(input)
    }

    const challenges: Challenge.Challenge[] = []
    let first: Transport.ChallengeOutputOf<Transport.Mcp | Transport.McpSdk> | undefined
    for (const handler of handlers) {
      const result = await handler(input)
      if (result.status === 200) return result
      const response = result.challenge
      const error = 'code' in response ? response : response.error
      // Request-hook and configuration failures must retain their original error semantics.
      if (!error || error.code !== Mcp.paymentRequiredCode) return result
      const data = error.data as Mcp.ErrorObject['data']
      if (!data?.challenges?.length) return result
      first ??= response
      challenges.push(...data.challenges)
    }
    if (!first) throw new Error('compose() requires at least one handler')
    if ('code' in first) {
      const { McpError } = await import('@modelcontextprotocol/sdk/types.js')
      return {
        status: 402,
        challenge: new McpError(first.code, 'Payment Required', {
          ...(first.data as Mcp.ErrorObject['data']),
          challenges,
        }),
      }
    }
    return {
      status: 402,
      challenge: {
        jsonrpc: first.jsonrpc,
        id: first.id,
        error: { ...first.error!, data: { ...first.error!.data!, challenges } },
      },
    }
  }
  composed._internal = {
    offers: handlers.flatMap((handler) => getConfiguredOffers(handler as never)),
  }
  return composed
}

function isComposedHandlerMetadata(
  internal: HandlerDiscoveryMetadata,
): internal is NonNullable<ComposedHandler['_internal']> {
  return 'offers' in internal && !('_canonicalRequest' in internal)
}

function createServerOffer(internal: ConfiguredHandler['_internal']): ServerOffer {
  return Object.freeze({
    key: `${internal.name}/${internal.intent}`,
    method: Object.freeze({
      ...(internal._method.alias ? { alias: internal._method.alias } : {}),
      intent: internal.intent,
      name: internal.name,
    }),
    request: immutableSnapshot(internal._canonicalRequest),
  }) as ServerOffer
}

/** Applies and validates the server-level offer selection policy. */
async function selectOfferHandlers(parameters: {
  entries: readonly {
    handler: (input: Request) => Promise<MethodFn.Response<Transport.Http>>
    method: Method.AnyServer | undefined
    offer: ServerOffer | undefined
  }[]
  input: Request
  selectOffers: SelectOffers<readonly Method.AnyServer[]> | undefined
}) {
  const { entries, input, selectOffers } = parameters
  const eligibleEntries: (typeof entries)[number][] = []
  for (const entry of entries) {
    const canOffer = entry.method?.canOffer
    if (canOffer) {
      const approved = await canOffer({
        input: cloneOfferInput(input),
        request: entry.offer!.request,
      })
      if (typeof approved !== 'boolean') throw new Error('canOffer() must return a boolean')
      if (!approved) continue
    }
    eligibleEntries.push(entry)
  }

  if (eligibleEntries.length === 0)
    throw new Error('No payment offers are available for this request')
  if (!selectOffers) return eligibleEntries.map(({ handler }) => handler)

  const offers = eligibleEntries.map(({ offer }) => {
    if (!offer) throw new Error('selectOffers() can only select configured payment offers')
    return offer
  })
  const selected = await selectOffers(
    Object.freeze(offers),
    Object.freeze({ request: cloneOfferInput(input) }),
  )

  if (!Array.isArray(selected)) throw new Error('selectOffers() must return an array of offers')
  if (selected.length === 0) throw new Error('selectOffers() must select at least one offer')

  let previousIndex = -1
  const selectedHandlers = selected.map((offer) => {
    const index = offers.indexOf(offer)
    if (index === -1) throw new Error('selectOffers() must return only offers from its input array')
    if (index <= previousIndex)
      throw new Error('selectOffers() must preserve offer order and must not return duplicates')
    previousIndex = index
    return eligibleEntries[index]!.handler
  })

  return selectedHandlers
}

/** Clones a request for offer hooks, falling back to a bodyless metadata copy. */
function cloneOfferInput(input: Request): Request {
  try {
    return RequestLine.copy(input, input.clone())
  } catch {
    return RequestLine.copy(
      input,
      new globalThis.Request(input.url, {
        headers: new Headers(input.headers),
        method: input.method,
        signal: input.signal,
      }),
    )
  }
}

/** Clones and recursively freezes protocol data exposed to offer hooks. */
function immutableSnapshot<value>(value: value): DeepReadonly<value> {
  return deepFreeze(structuredClone(value))
}

function deepFreeze<value>(value: value): DeepReadonly<value> {
  if (!value || typeof value !== 'object' || Object.isFrozen(value))
    return value as DeepReadonly<value>

  for (const nested of Object.values(value)) deepFreeze(nested)
  return Object.freeze(value) as DeepReadonly<value>
}
