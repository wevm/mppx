import * as Challenge from '../../../Challenge.js'
import * as Constants from '../../../Constants.js'
import * as Credential from '../../../Credential.js'
import * as Errors from '../../../Errors.js'
import * as Expires from '../../../Expires.js'
import * as IdentityServer from '../../../identity/Server.js'
import type * as Identity from '../../../identity/Types.js'
import * as BodyDigest_internal from '../../../internal/bodyDigest.js'
import { constantTimeEqual } from '../../../internal/constantTimeEqual.js'
import * as CredentialExpiry from '../../../internal/CredentialExpiry.js'
import * as Html from '../../../internal/html/config.js'
import { serviceWorker } from '../../../internal/html/serviceWorker.gen.js'
import * as Https from '../../../internal/https.js'
import * as PaymentReplay from '../../../internal/PaymentReplay.js'
import * as Method from '../../../Method.js'
import type * as Receipt from '../../../Receipt.js'
import * as x402_Types from '../../../x402/internal/Types.js'
import * as z from '../../../zod.js'
import * as Request from '../../Request.js'
import * as Transport from '../../Transport.js'
import * as Scope from '../scope.js'
import { getChallengeBindingMismatch } from './binding.js'
import {
  captureRequest,
  computeBodyDigest,
  createFallbackChallenge,
  hydrateCredentialMeta,
  matchesBodyDigest,
  normalizeExpires,
  resolveRouteChallenge,
  routeRequest,
  withParsedCredentialPayload,
} from './challenge.js'
import {
  createChallengeContext,
  createPaymentFailedContext,
  createPaymentSuccessContext,
  type ServerEventDispatcher,
} from './events.js'
import {
  identityRejection,
  withIdentityRequirements,
  withPaymentCheckHeaders,
  withoutX402Offer,
} from './headers.js'
import type { ConfiguredHandler, MethodFn } from './types.js'

type ReceiptWrapper = (response?: unknown) => unknown

/**
 * Adds `handle()` to a route handler: it returns the 402 Challenge, returns a payment management
 * response (such as a session's) without running the route, and otherwise runs the route and
 * attaches the Receipt to its response.
 * @internal
 */
export function withHandle<handler extends (input: any) => Promise<any>>(
  handler: handler,
): handler & { handle: (input: any, run: (result: any) => any) => Promise<any> } {
  return Object.assign(handler, {
    async handle(input: any, run: (result: any) => any) {
      const result = await handler(input)
      if (result.status === 402) return result.challenge
      try {
        return await result.withReceipt()
      } catch (error) {
        if (!isMissingReceiptResponseError(error)) throw error
      }
      let response: unknown
      try {
        response = await run(result)
      } catch (error) {
        // settle: 'after-handler' settles nothing and frees the Credential for a retry.
        if (settlesAfterHandler(result))
          await result.withReceipt(new globalThis.Response(null, { status: 500 }))
        throw error
      }
      return result.withReceipt(response)
    },
  })
}

const streamingReceiptWrappers = new WeakSet<ReceiptWrapper>()
const deferredReceiptWrappers = new WeakSet<ReceiptWrapper>()

/**
 * Returns whether a successful payment result settles in `withReceipt()` (`settle:
 * 'after-handler'`), so it must get the handler's real response, not a placeholder. @internal
 */
export function settlesAfterHandler(result: { withReceipt: ReceiptWrapper }): boolean {
  return deferredReceiptWrappers.has(result.withReceipt)
}

/** Returns whether a successful payment result accepts streaming receipt responses. @internal */
export function supportsStreamingReceipts(result: { withReceipt: ReceiptWrapper }): boolean {
  return streamingReceiptWrappers.has(result.withReceipt)
}

/**
 * Parses a route's payment options when the route is defined. A Zod error's message is its issue
 * array as JSON, so rethrow it as one readable line naming the route's method and each bad field.
 */
/**
 * Whether a request schema (an object, possibly piped, optional or intersected) declares `key`
 * itself.
 */
export function requestSchemaHasKey(schema: unknown, key: string, depth = 0): boolean {
  const def = (schema as any)?._zod?.def
  if (!def || depth > 8) return false
  if (def.type === 'object') return Object.hasOwn(def.shape ?? {}, key)
  if (def.type === 'pipe') return requestSchemaHasKey(def.in, key, depth + 1)
  if (def.type === 'optional' || def.type === 'nullable')
    return requestSchemaHasKey(def.innerType, key, depth + 1)
  if (def.type === 'intersection')
    return (
      requestSchemaHasKey(def.left, key, depth + 1) ||
      requestSchemaHasKey(def.right, key, depth + 1)
    )
  return false
}

/** Adds `private` to a `Cache-Control` value, as the HTTP transport does for a Receipt. */
function withPrivateCacheControl(value: string | null): string {
  if (!value) return 'private'
  const directives = value.split(',').map((directive) => directive.trim().toLowerCase())
  return directives.includes('private') ? value : `${value}, private`
}

/** Seconds an after-handler authorization must stay valid past admission, to settle it later. */
const afterHandlerMinValidSeconds = 60n

/** Most pending claims, and most settled claims, kept at once (each key is under 200 bytes). */
const maxAfterHandlerClaims = 100_000

/**
 * Process-local claims on Credentials answered by `settle: 'after-handler'` routes, so one
 * Credential runs the paid handler once. Shared by every route in the process, since framework
 * middleware defines its route again on each request. A claim ends when it is released (nothing
 * was charged) or when its Challenge expires (default: 15 minutes).
 */
const afterHandlerClaims = createCredentialClaims()

/**
 * Pending claims (handler not settled yet) are never evicted: when they are full, new Credentials
 * are refused until some finish. Settled claims are evicted oldest first, since the token has spent
 * their nonce and the facilitator's `/verify` refuses a copy anyway. @internal
 */
export function createCredentialClaims(maxClaims = maxAfterHandlerClaims) {
  const pending = new Map<string, number>()
  const settled = new Map<string, number>()
  // Expired claims are swept at most once a minute, so a claim costs O(1) on average.
  let nextSweep = 0
  let nextFullSweep = 0
  const sweep = (now: number) => {
    for (const claims of [pending, settled])
      for (const [key, until] of claims) if (until <= now) claims.delete(key)
  }
  return {
    /** Returns `'replayed'` for a live claim, `'full'` when too many claims are pending. */
    claim(id: string, expires: string | undefined): true | 'full' | 'replayed' {
      const now = Date.now()
      if (now >= nextSweep) {
        sweep(now)
        nextSweep = now + 60_000
      }
      for (const claims of [pending, settled]) {
        const until = claims.get(id)
        if (until === undefined) continue
        if (until > now) return 'replayed'
        claims.delete(id)
      }
      // When full, expired claims are swept at most once a second, so refusing stays O(1) on average.
      if (pending.size >= maxClaims && now >= nextFullSweep) {
        sweep(now)
        nextFullSweep = now + 1_000
      }
      if (pending.size >= maxClaims) return 'full'
      const until = expires ? Date.parse(expires) : Number.NaN
      pending.set(id, Number.isFinite(until) && until > now ? until : now + 15 * 60_000)
      return true
    },
    /** Marks a claim as settled, which lets it be evicted once settled claims are full. */
    settle(id: string) {
      const until = pending.get(id)
      if (until === undefined) return
      pending.delete(id)
      settled.set(id, until)
      if (settled.size <= maxClaims) return
      // Evicts the oldest tenth in one pass, so eviction costs O(1) per claim on average.
      let evict = Math.max(1, Math.floor(maxClaims / 10))
      for (const key of settled.keys()) {
        if (evict-- <= 0) break
        settled.delete(key)
      }
    },
    release(id: string) {
      pending.delete(id)
    },
  }
}

export function createMethodFn<
  method extends Method.Method,
  transport extends Transport.AnyTransport,
  defaults extends Record<string, unknown>,
>(
  parameters: createMethodFn.Parameters<method, transport, defaults>,
): createMethodFn.ReturnType<method, transport, defaults>
// biome-ignore lint/correctness/noUnusedVariables: _
export function createMethodFn(parameters: createMethodFn.Parameters): createMethodFn.ReturnType {
  const {
    authorize,
    challengeNonce,
    credentialHeader,
    defaults,
    events,
    method,
    preflight,
    realm,
    requireHttps,
    respond,
    secretKey,
    secretKeys,
    broadcast,
    stableBinding,
    transport,
    validate,
  } = parameters
  // Fail at setup, not after a client has signed a Credential.
  if (typeof broadcast !== 'function')
    throw new TypeError(Method.missingBroadcastMessage(method, method as object))

  // One implementation for both overloads: the `settle` option picks the response shape at runtime.
  return ((routeOptions: Parameters<createMethodFn.ReturnType>[0]) => {
    const { identity, ...options } = routeOptions as typeof routeOptions & {
      identity?: Identity.Route | undefined
    }
    const identityRoute = IdentityServer.route(identity)
    const paymentCheck = identityRoute.payment
    const identityRequirements = paymentCheck?.requires ?? []
    const hasIdentity = identityRoute.request.length > 0 || paymentCheck !== undefined
    // A verifier that reads Authorization would lose its credential to the Payment Credential.
    if (
      (identityRoute.request.some((verifier) => verifier.authorization) ||
        paymentCheck?.authorization) &&
      credentialHeader !== Constants.Headers.paymentAuthorization
    )
      throw new TypeError(
        'An identity verifier on this route reads Authorization: create the server with requiresAuth: true.',
      )
    // Preflight hooks (e.g. session bootstrap) issue and settle their own challenges, which
    // the payment check cannot see; reject the combination instead of skipping identity.
    if (paymentCheck && preflight)
      throw new TypeError(
        `Payment-stage identity is not supported on ${method.name}/${method.intent} routes with a preflight hook.`,
      )
    // The HTML checkout cannot answer identity requirements, and it pays before resubmitting, so
    // a browser would pay and then be rejected.
    if (paymentCheck && method.html)
      throw new TypeError(
        `Payment-stage identity is not supported on ${method.name}/${method.intent} routes with the HTML checkout.`,
      )
    const { description, meta, scope, ...rest } = options
    // A boolean `digest` is the route option; any other value is a custom Method's own `digest`
    // request input, which stays in the request.
    const digest = typeof rest.digest === 'boolean' ? rest.digest : undefined
    if (digest !== undefined) delete rest.digest
    // `settle` is the route option unless the Method's request has a `settle` input of its own.
    const settleOption =
      'settle' in rest && !requestSchemaHasKey(method.schema.request, 'settle')
        ? rest.settle
        : undefined
    if ('settle' in rest && settleOption !== undefined) delete rest.settle
    if (
      settleOption !== undefined &&
      settleOption !== 'after-handler' &&
      settleOption !== 'before-handler'
    )
      throw new TypeError(
        `Invalid settle option ${JSON.stringify(settleOption)}: use 'before-handler' or 'after-handler'.`,
      )
    const settleAfterHandler = settleOption === 'after-handler'
    if (settleAfterHandler) {
      // Only mppx's own evm charge with an x402 facilitator: its `/verify` checks the payer can
      // pay before the handler runs. Sessions, management Credentials (`respond`) and custom
      // settlers can't wait for the handler.
      if (
        method.name !== 'evm' ||
        method.intent !== 'charge' ||
        !(method as { _verifiesBeforeSettle?: boolean })._verifiesBeforeSettle ||
        !validate ||
        respond
      )
        throw new TypeError(
          `${method.name}/${method.intent} can't settle after the handler: settle: 'after-handler' supports evm charges settled by an x402 facilitator only.`,
        )
      // The HTTP transport, or the evm charge's own HTTP transport (`evm-http`).
      if (transport.name !== 'http' && transport.name !== 'evm-http')
        throw new TypeError("settle: 'after-handler' needs the HTTP transport.")
      // x402 clients sign for `maxTimeoutSeconds`: leave room for signing, the trip and the handler
      // beyond the validity the route requires, or no Credential could be admitted.
      const maxTimeoutSeconds = (method as { _maxTimeoutSeconds?: number })._maxTimeoutSeconds
      if (
        maxTimeoutSeconds !== undefined &&
        maxTimeoutSeconds < Number(afterHandlerMinValidSeconds) * 2
      )
        throw new TypeError(
          `settle: 'after-handler' needs x402 maxTimeoutSeconds of at least ${Number(afterHandlerMinValidSeconds) * 2}, but the evm charge has ${maxTimeoutSeconds}.`,
        )
    }
    const staticMeta = Scope.merge({ meta, scope })
    const internal = {
      ...method,
      ...defaults,
      ...options,
      ...(staticMeta !== undefined ? { meta: staticMeta } : {}),
      name: method.name,
      intent: method.intent,
      html: method.html,
      credentialHeaders: [
        ...new Set([
          credentialHeader ?? Constants.Headers.authorization,
          ...(transport.credentialHeaders ?? []),
        ]),
      ],
      _canonicalRequest: routeRequest(method, { ...defaults, ...rest }),
      _digest: digest === true,
      _settleAfterHandler: settleAfterHandler,
      _identity: hasIdentity,
      _identityHeaders: IdentityServer.headersOf([...identityRoute.request, paymentCheck]),
      _paymentCheck: paymentCheck,
      _requireHttps: requireHttps,
      _stableBinding: stableBinding as never,
      _transport: transport,
    } as unknown as ConfiguredHandler['_internal']
    Object.defineProperty(internal, '_method', { value: method })

    const handler = async (
      input: Transport.InputOf,
      context?: unknown,
    ): Promise<MethodFn.Response> => {
      // Challenges and Credentials don't cross plain HTTP when HTTPS is required.
      if (requireHttps && input instanceof globalThis.Request && !Https.allowsRequest(input))
        return { challenge: Https.refusal(), status: 402 } as MethodFn.Response
      // `compose` passes one identity context to every offer it calls, so each verifier runs
      // at most once per request; a route called directly creates its own.
      const identityContext = IdentityServer.contextOf(context)
      if (hasIdentity && !(input instanceof globalThis.Request))
        throw new TypeError('Route identity requires the HTTP transport.')
      let identityState = IdentityServer.transition(IdentityServer.initial, {
        type: 'verified',
        outcome:
          identityRoute.request.length > 0
            ? await IdentityServer.verify(
                identityContext,
                input as globalThis.Request,
                identityRoute.request,
              )
            : IdentityServer.none,
      })
      if (identityState.phase === 'rejected')
        return identityRejection(identityState, {
          credential: Transport.paymentCredentialCount((input as globalThis.Request).headers) > 0,
        })
      // Runs the payment check (if any) for a Challenge: on the paid retry with its Credential,
      // or without one before `authorize`.
      const checkIdentity = async (
        challenge: Challenge.Challenge,
        credential: Credential.Credential | undefined,
        options: { readonly challengeFromTransport?: boolean } = {},
      ) => {
        identityState = IdentityServer.transition(identityState, {
          type: 'pay',
          challenge,
          credential,
        })
        identityState = IdentityServer.transition(identityState, {
          type: 'checked',
          outcome: !paymentCheck
            ? IdentityServer.none
            : options.challengeFromTransport
              ? // Fails closed before settlement: the client proved nothing bound to this Challenge.
                IdentityServer.decide([
                  {
                    status: 'invalid',
                    reason: "This route's identity payment check does not accept x402 credentials.",
                  },
                ])
              : await IdentityServer.check(identityContext, paymentCheck, {
                  challenge,
                  credential,
                  request: input as globalThis.Request,
                }),
        })
        return identityState
      }

      if (method.html && isServiceWorkerRequest(input))
        return {
          status: 402,
          challenge: createServiceWorkerResponse(),
        } as MethodFn.Response<Transport.Http>

      let expires =
        'expires' in options
          ? normalizeExpires(options.expires as z.DatetimeInput | undefined)
          : Expires.minutes(5)
      const capturedRequest = await captureRequest(transport, input)
      const effectiveMeta =
        scope === undefined && input instanceof globalThis.Request
          ? Scope.merge({ meta: staticMeta, scope: Scope.get(input) })
          : staticMeta
      const challengeMeta = effectiveMeta

      // Extract credential once — getCredential may have side effects (e.g. SSE transports).
      let [credential, credentialError] = (() => {
        try {
          const credential = transport.getCredential(input) as Credential.Credential | null
          return [credential ? hydrateCredentialMeta(credential) : null, undefined] as const
        } catch (e) {
          return [null, e as Error] as const
        }
      })()

      // More than one Payment credential is a bad request (400, no Challenge), even on routes
      // whose preflight would otherwise answer a credential-less request with its own Challenge.
      if (
        preflight &&
        !(credentialError instanceof Errors.MultipleCredentialsError) &&
        input instanceof globalThis.Request
      ) {
        const response = await preflight({
          capturedRequest,
          credential,
          expires,
          input,
          options: { ...defaults, ...rest },
          realm: realm ?? new URL(input.url).hostname ?? 'MPP Payment',
          secretKey,
          secretKeys,
        } as never)
        if (response) {
          if (response.status === 402) return { challenge: response, status: 402 }
          return {
            status: 200,
            identity: IdentityServer.results(identityState),
            withReceipt() {
              return response
            },
          } as MethodFn.Response
        }
      }

      const emitChallenge = async (parameters: {
        challenge: Challenge.Challenge
        credential?: Credential.Credential | null | undefined
        error?: Errors.PaymentError | undefined
        html?: Method.Method['html'] | undefined
        request: Record<string, unknown>
      }) => {
        let response = await transport.respondChallenge({
          challenge: parameters.challenge,
          input,
          ...(parameters.error && { error: parameters.error }),
          ...(parameters.html && { html: parameters.html }),
        })
        // A route with a payment check rejects x402 Credentials, so it does not offer x402.
        if (
          paymentCheck &&
          response instanceof globalThis.Response &&
          response.headers.has(x402_Types.paymentRequiredHeader)
        )
          response = withoutX402Offer(response) as typeof response
        // Every 402 of a route with a payment check lists the identities it requires.
        const challenged = IdentityServer.transition(identityState, {
          type: 'challenge',
          requirements: identityRequirements,
        })
        identityState = challenged
        if (
          challenged.phase === 'challenged' &&
          challenged.requirements.length > 0 &&
          response instanceof globalThis.Response
        )
          response = withIdentityRequirements(response, challenged.requirements) as typeof response
        // The payment check's own 402 headers, even when it lists no identity requirements.
        if (response instanceof globalThis.Response)
          response = (await withPaymentCheckHeaders(response, paymentCheck)) as typeof response
        // An unknown payment outcome answers without a Challenge.
        if (
          !(parameters.error instanceof Errors.PaymentOutcomeUnknownError) &&
          isIssuedChallengeResponse(response)
        )
          await events.emit(
            'challenge.created',
            createChallengeContext({
              capturedRequest,
              challenge: parameters.challenge,
              credential: parameters.credential,
              error: parameters.error,
              input,
              method,
              request: parameters.request,
            }) as never,
          )
        return response
      }

      const emitPaymentFailed = async (parameters: {
        challenge: Challenge.Challenge
        credential: Credential.Credential | null
        error: Errors.PaymentError
        request: Record<string, unknown>
        retryChallenge?: Challenge.Challenge | undefined
        submittedChallenge?: Challenge.Challenge | undefined
      }) => {
        await events.emit(
          'payment.failed',
          createPaymentFailedContext({
            capturedRequest,
            challenge: parameters.challenge,
            credential: parameters.credential,
            error: parameters.error,
            input,
            method,
            request: parameters.request,
            retryChallenge: parameters.retryChallenge,
            submittedChallenge: parameters.submittedChallenge,
          }) as never,
        )
      }

      // More than one Payment credential gets a 400 without a Challenge, so its body is not hashed.
      const bodyDigest =
        digest && !(credentialError instanceof Errors.MultipleCredentialsError)
          ? await computeBodyDigest(input)
          : undefined
      // The default expiry counts from when the body has arrived, not from before its upload.
      if (bodyDigest !== undefined && !('expires' in options)) expires = Expires.minutes(5)
      const routeChallenge = await resolveRouteChallenge({
        capturedRequest,
        challengeNonce,
        credential,
        defaults,
        description,
        digest: bodyDigest,
        expires,
        header: credentialHeader,
        meta: challengeMeta,
        method,
        realm,
        request: parameters.request,
        routeRequest: rest,
        secretKey,
      }).catch(async (e) => {
        if (!(e instanceof Errors.PaymentError)) throw e
        const challenge = createFallbackChallenge({
          capturedRequest,
          challengeNonce,
          defaults: defaults ?? {},
          description,
          digest: bodyDigest,
          expires,
          header: credentialHeader,
          meta: challengeMeta,
          method,
          realm,
          routeRequest: rest,
          secretKey,
        })
        if (credential)
          await emitPaymentFailed({
            challenge,
            credential,
            error: e,
            request: challenge.request,
            retryChallenge: challenge,
            submittedChallenge: credential.challenge,
          })
        const response = await emitChallenge({
          challenge,
          credential,
          request: challenge.request,
          error: e,
          html: method.html,
        })
        return { response }
      })
      if ('response' in routeChallenge) return { challenge: routeChallenge.response, status: 402 }
      const { challenge, parsedRequest, request } = routeChallenge

      // A transport that builds the Credential's Challenge itself (x402, whose Credentials name
      // no Challenge) leaves nothing the client proved a payment check against.
      let challengeFromTransport = false
      if (credential && transport.bindCredential) {
        const submitted = credential.challenge
        try {
          credential = hydrateCredentialMeta(
            (await transport.bindCredential({
              challenge,
              credential,
              input,
            })) as Credential.Credential,
          )
          challengeFromTransport = credential.challenge.id !== submitted.id
        } catch (e) {
          credential = null
          credentialError = e as Error
        }
      }

      // Credential was provided but malformed
      if (credentialError) {
        const reason = getSafeCredentialReason(credentialError)
        const error =
          credentialError instanceof Errors.PaymentError
            ? credentialError
            : reason
              ? new Errors.MalformedCredentialError({ reason: reason.replace(/\.$/, '') })
              : new Errors.InternalPaymentError({ cause: credentialError })
        await emitPaymentFailed({
          challenge,
          credential: null,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
        })
        const response = await emitChallenge({
          challenge,
          credential: null,
          request: parsedRequest,
          error,
          html: method.html,
        })
        return { challenge: response, status: 402 }
      }

      const success = (
        receiptData: Receipt.Receipt,
        options: {
          challengeId?: string | undefined
          credentialForReceipt?: Credential.Credential | undefined
          envelopeForReceipt?: Method.VerifiedChallengeEnvelope | undefined
          managementResponse?: globalThis.Response | undefined
        } = {},
      ): MethodFn.Response => {
        const {
          challengeId = challenge.id,
          credentialForReceipt = { challenge, payload: {} } as Credential.Credential,
          envelopeForReceipt,
          managementResponse,
        } = options

        const result = {
          status: 200,
          challenge,
          identity: IdentityServer.results(identityState),
          withReceipt<response>(response?: response) {
            if (managementResponse) {
              return transport.respondReceipt({
                challengeId,
                credential: credentialForReceipt,
                ...(envelopeForReceipt ? { envelope: envelopeForReceipt } : {}),
                input,
                receipt: receiptData,
                response: managementResponse as never,
              }) as response
            }
            if (!response) throw new MissingReceiptResponseError()
            return transport.respondReceipt({
              challengeId,
              credential: credentialForReceipt,
              ...(envelopeForReceipt ? { envelope: envelopeForReceipt } : {}),
              input,
              receipt: receiptData,
              response: response as never,
            }) as response
          },
        } as const
        if (transport.supportsStreamingReceipts) streamingReceiptWrappers.add(result.withReceipt)
        return result
      }

      // No credential provided—issue challenge
      if (!credential) {
        // Authorization without a payment credential still requires the payment check: it runs
        // without a Credential, and only a valid result lets authorize run; otherwise the route
        // issues its 402.
        if (
          authorize &&
          input instanceof globalThis.Request &&
          (await checkIdentity(challenge, undefined)).phase === 'accepted'
        ) {
          try {
            const authorized = await authorize({
              challenge,
              input,
              request: challenge.request,
            } as never)
            if (authorized) {
              return success(authorized.receipt, {
                managementResponse: authorized.response,
              })
            }
          } catch (e) {
            if (!(e instanceof Errors.PaymentError))
              console.error('mppx: internal authorization error', e)
            const error =
              e instanceof Errors.PaymentError ? e : new Errors.InternalPaymentError({ cause: e })
            await emitPaymentFailed({
              challenge,
              credential: null,
              error,
              request: parsedRequest,
              retryChallenge: challenge,
            })
            const response = await emitChallenge({
              challenge,
              request: parsedRequest,
              error,
              html: method.html,
            })
            return { challenge: response, status: 402 }
          }
        }

        const error = new Errors.PaymentRequiredError({ description })
        const response = await emitChallenge({
          challenge,
          credential: null,
          request: parsedRequest,
          error,
          html: method.html,
        })
        return { challenge: response, status: 402 }
      }

      // ── Tier 1: HMAC provenance check (primary gate) ──────────────────
      //
      // Recompute the HMAC-SHA256 over the credential's echoed challenge
      // parameters (realm|method|intent|request|expires|digest|opaque) and
      // compare to the echoed `id`. This proves the challenge was issued by
      // this server with these exact parameters — including opaque/meta,
      // expires, and the full serialized request blob.
      //
      // This is the authoritative binding per §5.1.2.1.1 of the spec
      // (https://paymentauth.org/draft-httpauth-payment-00.html#section-5.1.2.1.1).
      // No database lookup is needed; the HMAC is stateless verification.
      if (!Challenge.verify(credential.challenge, { secretKey: secretKeys })) {
        const error = new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason: 'challenge was not issued by this server',
        })
        await emitPaymentFailed({
          challenge,
          credential,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
          submittedChallenge: credential.challenge,
        })
        const response = await emitChallenge({
          challenge,
          credential,
          request: parsedRequest,
          error,
          html: method.html,
        })
        return { challenge: response, status: 402 }
      }

      // ── Tier 2: Pinned field safety net ──────────────────────────────
      //
      // The HMAC check above (Tier 1) is the primary gate — it already
      // covers ALL challenge fields including opaque, digest, and the full
      // serialized request. So why this second check?
      //
      // The `request()` hook can produce credential-dependent output: for
      // example, `feePayer` may differ between the 402 challenge call (no
      // credential) and the credential-bearing call. This means the
      // recomputed challenge here has a different `request` blob — and
      // thus a different HMAC — than the original challenge the client
      // echoes back. The HMAC check above verifies the *echoed* challenge
      // was signed by us, but it cannot verify that the echoed challenge
      // matches *this route's current configuration* when the request
      // hook transforms fields between calls.
      //
      // This check compares the fields that MUST be stable across both
      // calls. That includes the economically significant request fields
      // plus `opaque`, which can carry route-scoping metadata (for example,
      // sibling route identity) that must not be replayable across handlers.
      // `expires` still is not pinned here because its default is generated
      // per invocation, and `digest` is already bound by the echoed HMAC.
      {
        const mismatch = getChallengeBindingMismatch(
          challenge,
          credential.challenge,
          stableBinding as never,
        )
        if (mismatch) {
          const error = new Errors.InvalidChallengeError({
            id: credential.challenge.id,
            reason: `credential ${mismatch} does not match this route's requirements`,
          })
          await emitPaymentFailed({
            challenge,
            credential,
            error,
            request: parsedRequest,
            retryChallenge: challenge,
            submittedChallenge: credential.challenge,
          })
          const response = await emitChallenge({
            challenge,
            credential,
            request: parsedRequest,
            error,
            html: method.html,
          })
          return { challenge: response, status: 402 }
        }
      }

      // A body digest bound into the Challenge must match this request's body, and a route that
      // binds the body accepts no Credential without one. A route that already hashed the body
      // compares against that digest rather than hashing it again.
      const submittedDigest = credential.challenge.digest
      if (
        submittedDigest === undefined
          ? bodyDigest !== undefined
          : bodyDigest !== undefined
            ? !constantTimeEqual(bodyDigest, BodyDigest_internal.normalize(submittedDigest))
            : !(await matchesBodyDigest(input, submittedDigest))
      ) {
        const error = new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason: 'request body does not match the challenge digest',
        })
        await emitPaymentFailed({
          challenge,
          credential,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
          submittedChallenge: credential.challenge,
        })
        // No payment page: the credential may already have paid, so clients need the
        // machine-readable problem to stop rather than pay the fresh Challenge.
        const response = await emitChallenge({
          challenge,
          credential,
          request: parsedRequest,
          error,
        })
        return { challenge: response, status: 402 }
      }

      const rejectExpiry = async (error: Errors.PaymentError) => {
        await emitPaymentFailed({
          challenge,
          credential,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
          submittedChallenge: credential.challenge,
        })
        const response = await emitChallenge({
          challenge,
          credential,
          request: parsedRequest,
          error,
        })
        return { challenge: response, status: 402 } as const
      }
      // Whether a Credential sent again after its payment settled (such as when its response was
      // lost) gets the original Receipt once, without settling again.
      const recoverable = PaymentReplay.applies(input, credential.challenge)
      // Reject credentials without expires (fail-closed) or with expired timestamp, unless this
      // same Credential already paid for this request: then it is recovered after the identity
      // check.
      let expired: Errors.PaymentExpiredError | undefined
      try {
        CredentialExpiry.assertFor(method, credential)
      } catch (error) {
        if (
          !recoverable ||
          !(error instanceof Errors.PaymentExpiredError) ||
          !(await PaymentReplay.recover(method, { capturedRequest, credential, take: false }))
        )
          return rejectExpiry(error as Errors.PaymentError)
        expired = error
      }
      // Validate payload structure against method schema
      let parsedCredential: Credential.Credential
      try {
        parsedCredential = withParsedCredentialPayload(
          credential,
          method.schema.credential.payload.parse(credential.payload),
        )
      } catch {
        const error = new Errors.InvalidPayloadError()
        await emitPaymentFailed({
          challenge,
          credential,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
          submittedChallenge: credential.challenge,
        })
        const response = await emitChallenge({
          challenge,
          credential,
          request: parsedRequest,
          error,
        })
        return { challenge: response, status: 402 }
      }

      const fields = {
        capturedRequest,
        challenge: credential.challenge,
        credential: parsedCredential,
        request: parsedRequest,
      }
      const envelope: Method.VerifiedChallengeEnvelope = Object.freeze(
        recoverable ? PaymentReplay.recoverable(fields) : fields,
      )

      // The payment check runs once against the answered Challenge, before settlement.
      const checked = await checkIdentity(credential.challenge, parsedCredential, {
        challengeFromTransport,
      })
      if (checked.phase === 'rejected') {
        const error = new Errors.VerificationFailedError({ reason: checked.rejection.reason })
        await emitPaymentFailed({
          challenge,
          credential: parsedCredential,
          error,
          request: parsedRequest,
          retryChallenge: challenge,
          submittedChallenge: credential.challenge,
        })
        // The client may already have pushed this payment, so a fresh 402 would invite it to
        // pay again. Reject without a Challenge, like a replayed Credential.
        return identityRejection(checked, { credential: true })
      }

      const replay = (receipt: Receipt.Receipt) =>
        success(receipt, {
          challengeId: credential.challenge.id,
          credentialForReceipt: parsedCredential,
          envelopeForReceipt: envelope,
        })
      if (expired) {
        // Takes the one replay only after the identity check passed, so a failed check leaves it
        // for a retry.
        const recovered = await PaymentReplay.recover(method, {
          capturedRequest,
          credential,
          take: true,
        })
        return recovered ? replay(recovered) : rejectExpiry(expired)
      }

      // Answers a failed verification: re-issue the challenge so the client can retry.
      const fail = async (
        e: unknown,
        options: { recover?: boolean } = {},
      ): Promise<MethodFn.Response> => {
        // A duplicate of a Credential whose payment already settled for this request gets that
        // payment's Receipt once instead of the replay error, or the expiry error when its
        // Challenge expired while it was being verified.
        if (
          recoverable &&
          options.recover !== false &&
          (e instanceof Errors.CredentialReplayedError || e instanceof Errors.PaymentExpiredError)
        ) {
          const settled = await PaymentReplay.recover(method, {
            capturedRequest,
            credential,
            take: true,
          })
          if (settled) return replay(settled)
        }
        if (!(e instanceof Errors.PaymentError))
          console.error('mppx: internal verification error', e)
        const error =
          e instanceof Errors.PaymentError
            ? e
            : e instanceof Errors.BroadcastOutcomeUnknownError
              ? // The payment may still settle, so the client may only send this Credential again.
                new Errors.PaymentOutcomeUnknownError({
                  cause: e,
                  challenge: credential.challenge,
                  credential: Credential.serialize(credential),
                  transactionHash: e.transactionHash,
                })
              : new Errors.InternalPaymentError({ cause: e })
        // An unknown outcome offers no Challenge, only the problem for the Challenge the Credential
        // paid: a client sends that Credential again, which settles the same payment, and a client
        // that pays only a Challenge it is offered stops.
        const unknown = error instanceof Errors.PaymentOutcomeUnknownError
        await emitPaymentFailed({
          challenge,
          credential: parsedCredential,
          error,
          request: parsedRequest,
          ...(!unknown && { retryChallenge: challenge }),
          submittedChallenge: credential.challenge,
        })
        const response = await emitChallenge({
          challenge: unknown ? credential.challenge : challenge,
          credential: parsedCredential,
          request: parsedRequest,
          error,
        })
        return { challenge: response, status: 402 }
      }

      // User-provided verification (e.g., check signature, submit tx, verify payment).
      const settle = async (): Promise<MethodFn.Response> => {
        let receiptData: Receipt.Receipt
        let validation: Method.Validation | undefined
        try {
          if (validate)
            validation = await validate({
              credential: parsedCredential,
              envelope,
              operation: 'broadcast',
              request,
            } as never)
          receiptData = await broadcast({
            credential: parsedCredential,
            envelope,
            request,
          } as never)
        } catch (e) {
          return fail(e)
        }

        // If the method's `respond` hook returns a Response, it means this
        // request is a management action (e.g. channel open, voucher POST)
        // and the user's route handler should NOT run. `withReceipt()` will
        // return the management response directly. If undefined, `withReceipt()`
        // expects the caller to pass the user handler's response instead.
        const managementResponse = respond
          ? await respond({
              credential: parsedCredential,
              envelope,
              input,
              receipt: receiptData,
              request,
            } as never)
          : undefined

        await events.emit(
          'payment.success',
          createPaymentSuccessContext({
            capturedRequest,
            challenge: credential.challenge,
            credential: parsedCredential,
            envelope,
            input,
            method,
            payer: validation?.payer,
            receipt: receiptData,
            request: parsedRequest,
            requestInput: request,
          }) as never,
          method,
        )

        return success(receiptData, {
          challengeId: credential.challenge.id,
          credentialForReceipt: parsedCredential,
          envelopeForReceipt: envelope,
          managementResponse,
        })
      }

      if (!settleAfterHandler) return settle()

      // settle: 'after-handler': check the Credential now without spending it, and settle only
      // when the handler's response is a success, so a failing handler charges nothing.
      // The Credential is claimed before the handler runs, so a copy of it, sent again or
      // concurrently, can't run the paid handler while this one is in flight or after it settled.
      // The claim lives in this process: across instances, settlement still accepts it only once.
      // Keyed on what the token itself spends once (chain, token, payer and EIP-3009 nonce), which
      // a copy repeats however its payload is re-encoded or its Challenge rebuilt (x402).
      const authorization = parsedCredential.payload as {
        from?: unknown
        nonce?: unknown
        validBefore?: unknown
      }
      const { currency, methodDetails } = parsedCredential.challenge.request as {
        currency?: unknown
        methodDetails?: { chainId?: unknown }
      }
      const claimKey = [
        'evm/charge',
        methodDetails?.chainId,
        currency,
        authorization?.from,
        authorization?.nonce,
      ]
        .map((part) => String(part).toLowerCase())
        .join(':')
      // The authorization must outlive the handler, or it could expire before it settles and the
      // handler would have run unpaid.
      let validBefore: bigint | undefined
      try {
        validBefore = BigInt(String(authorization?.validBefore))
      } catch {}
      if (
        validBefore === undefined ||
        validBefore < BigInt(Math.floor(Date.now() / 1000)) + afterHandlerMinValidSeconds
      )
        return fail(
          new Errors.VerificationFailedError({
            reason: `authorization must stay valid at least ${afterHandlerMinValidSeconds} seconds to settle after the handler`,
          }),
          { recover: false },
        )
      // A copy gets no Receipt replay either, which would run the handler without settling.
      const claimed = afterHandlerClaims.claim(claimKey, credential.challenge.expires)
      if (claimed === 'replayed')
        return fail(new Errors.CredentialReplayedError(), { recover: false })
      if (claimed === 'full')
        return fail(new Errors.InternalPaymentError({ retryAfter: 1 }), { recover: false })
      try {
        await validate!({
          credential: parsedCredential,
          envelope,
          operation: 'validate',
          request,
        } as never)
      } catch (e) {
        afterHandlerClaims.release(claimKey)
        return fail(e)
      }
      let settled: Promise<globalThis.Response> | undefined
      const withReceipt = (response?: unknown) => {
        // Answered synchronously, like a settled route's `withReceipt`, so callers that probe for
        // a management response with `withReceipt()` can catch it.
        if (!response) throw new MissingReceiptResponseError()
        const handlerResponse = response as globalThis.Response
        if (handlerResponse.status >= 400) {
          // Nothing was charged, so the Credential can be used again.
          if (!settled) afterHandlerClaims.release(claimKey)
          // Answered for one payer, like a settled route's response: keep it out of shared caches.
          const headers = new Headers(handlerResponse.headers)
          headers.set('Cache-Control', withPrivateCacheControl(headers.get('Cache-Control')))
          return Promise.resolve(
            new globalThis.Response(handlerResponse.body, {
              headers,
              status: handlerResponse.status,
              statusText: handlerResponse.statusText,
            }),
          )
        }
        settled ??= settle().then((result) => {
          if (result.status === 402) {
            afterHandlerClaims.release(claimKey)
            // The handler's response is replaced, so stop a body it already started.
            handlerResponse.body?.cancel().catch(() => {})
            return result.challenge as globalThis.Response
          }
          afterHandlerClaims.settle(claimKey)
          return result.withReceipt(handlerResponse as never) as globalThis.Response
        })
        return settled
      }
      deferredReceiptWrappers.add(withReceipt)
      return {
        status: 200,
        challenge,
        identity: IdentityServer.results(identityState),
        withReceipt,
      } as unknown as MethodFn.Response
    }

    return withHandle(Object.assign(handler, { _internal: internal }))
  }) as createMethodFn.ReturnType
}

/**
 * Creates a challenge generator for a single method+intent.
 * Applies the same defaults and request transform as createMethodFn,
 * but returns a Challenge object directly instead of a request handler.
 */
export function createChallengeFn(parameters: {
  challengeNonce?: boolean | undefined
  credentialHeader?: string | undefined
  defaults?: Record<string, unknown>
  method: Method.Method
  realm: string | undefined
  request?: Method.RequestFn<Method.Method>
  secretKey: string
}): (options: Record<string, unknown>) => Promise<Challenge.Challenge> {
  const { challengeNonce, credentialHeader, defaults, method, realm, secretKey } = parameters

  return async (options) => {
    const {
      description,
      identity: _,
      meta,
      scope,
      ...rest
    } = options as {
      description?: string
      expires?: z.DatetimeInput
      identity?: unknown
      meta?: Record<string, string>
      scope?: string
      [key: string]: unknown
    }
    const effectiveMeta = Scope.merge({ meta, scope })
    const expires =
      'expires' in options
        ? normalizeExpires(options.expires as z.DatetimeInput | undefined)
        : Expires.minutes(5)

    return resolveRouteChallenge({
      challengeNonce,
      defaults,
      description,
      expires,
      header: credentialHeader,
      meta: effectiveMeta,
      method,
      realm,
      request: parameters.request,
      routeRequest: rest,
      secretKey,
    }).then((resolved) => resolved.challenge)
  }
}

export declare namespace createMethodFn {
  type Parameters<
    method extends Method.Method = Method.Method,
    transport extends Transport.AnyTransport = Transport.Http,
    defaults extends Record<string, unknown> = Record<string, unknown>,
  > = {
    authorize?: Method.AuthorizeFn<method>
    challengeNonce?: boolean | undefined
    credentialHeader?: string | undefined
    defaults?: defaults
    method: method
    events: ServerEventDispatcher<readonly [method], transport>
    preflight?: Method.PreflightFn<method>
    realm: string | undefined
    request?: Method.RequestFn<method>
    requireHttps?: boolean | undefined
    respond?: Method.RespondFn<method>
    broadcast: Method.BroadcastFn<method>
    secretKey: string
    secretKeys: readonly string[]
    stableBinding?: Method.StableBindingFn<method>
    transport: transport
    validate?: Method.ValidateFn<method>
  }

  type ReturnType<
    method extends Method.Method = Method.Method,
    transport extends Transport.AnyTransport = Transport.Http,
    defaults extends Record<string, unknown> = Record<string, unknown>,
  > = MethodFn<method, transport, defaults>
}

function isServiceWorkerRequest(input: unknown): input is Request {
  return (
    input instanceof globalThis.Request &&
    new URL(input.url).searchParams.has(Html.params.serviceWorker)
  )
}

function createServiceWorkerResponse() {
  return new Response(serviceWorker, {
    status: 200,
    headers: {
      'Content-Type': 'application/javascript',
      'Cache-Control': 'no-store',
    },
  })
}

function isIssuedChallengeResponse(response: unknown): boolean {
  return !(response instanceof globalThis.Response) || response.status === 402
}

function getSafeCredentialReason(error: unknown): string | undefined {
  if (error instanceof Credential.InvalidCredentialEncodingError) return error.message
  if (error instanceof Credential.MissingAuthorizationHeaderError) return error.message
  if (error instanceof Credential.MissingPaymentSchemeError) return error.message
  return undefined
}
const missingReceiptResponseErrorName = 'MissingReceiptResponseError'
const missingReceiptResponseErrorMessage = 'withReceipt() requires a response argument'

/** Error thrown when `withReceipt()` needs a response but none was provided. */
export class MissingReceiptResponseError extends Error {
  override name = missingReceiptResponseErrorName

  constructor() {
    super(missingReceiptResponseErrorMessage)
  }
}

/** Returns true when an error is the typed `withReceipt()` no-response sentinel. */
export function isMissingReceiptResponseError(
  error: unknown,
): error is MissingReceiptResponseError {
  if (error instanceof MissingReceiptResponseError) return true
  if (!error || typeof error !== 'object') return false
  const value = error as { message?: unknown; name?: unknown }
  return (
    value.name === missingReceiptResponseErrorName &&
    value.message === missingReceiptResponseErrorMessage
  )
}
