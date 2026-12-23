import * as Challenge from '../Challenge.js'
import * as Constants from '../Constants.js'
import * as Errors from '../Errors.js'
import * as Expires from '../Expires.js'
import * as IdentityClient from '../identity/Client.js'
import * as IdentityHeaders from '../identity/Headers.js'
import type * as Identity from '../identity/Types.js'
import * as AcceptPayment from '../internal/AcceptPayment.js'
import { exactText } from '../internal/exactText.js'
import * as Https from '../internal/https.js'
import type * as Method from '../Method.js'
import type * as z from '../zod.js'
import * as Fetch from './internal/Fetch.js'
import * as MethodChallenge from './internal/MethodChallenge.js'
import * as MethodResponse from './internal/MethodResponse.js'
import * as ProofRealm from './internal/ProofRealm.js'
import * as SpendGate from './internal/SpendGate.js'
import * as SpendHooks from './internal/SpendHooks.js'
import * as Spend from './Spend.js'
import * as Transport from './Transport.js'

export type Methods = readonly (Method.AnyClient | readonly Method.AnyClient[])[]
type EventResponseOf<transport extends Transport.AnyTransport> =
  | Response
  | Transport.ResponseOf<transport>
const preparedPaymentMethods = new WeakMap<object, Method.AnyClient>()
/** A prepared payment's spending checks, run once before any of its signing work. */
const preparedPaymentSpend = new WeakMap<object, SpendGate.Payment>()

/**
 * A selected payment that can be inspected before its credential is created.
 *
 * Prepared payments retain transport-local protocol state and are not serializable.
 */
export type PreparedPayment<
  methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
  transport extends Transport.AnyTransport = Transport.Transport,
> = Readonly<{
  /** The selected payment challenge. */
  challenge: Challenge.Challenge
  /** All supported payment challenges extracted from the response. */
  challenges: readonly Challenge.Challenge[]
  /** Creates the selected challenge's credential at most once. */
  createCredential: (context?: AnyContextFor<methods> | undefined) => Promise<string>
  /** The configured client method selected for the challenge. */
  method: methods[number]
  /** Attaches a credential using the protocol that produced the selected challenge. */
  setCredential: (
    request: Transport.RequestOf<transport>,
    credential: string,
  ) => Transport.RequestOf<transport>
}>

/** An HTTP request prepared together with its response and optional payment. */
export type PreparedRequest<
  methods extends readonly Method.AnyClient[],
  requirePayment extends boolean = false,
> = Readonly<{
  /** Exact request that produced {@link response}. */
  request: Request
  /** Response returned for {@link request}. */
  response: Response
  /** Redirects followed before receiving {@link response}. */
  redirects: readonly PreparedRequest.Redirect[]
  /** Selected payment when the response requires payment. */
  payment: requirePayment extends true
    ? PreparedRequest.Payment<methods>
    : PreparedRequest.Payment<methods> | undefined
}>

export declare namespace PreparedRequest {
  /** A request-bound payment that can be inspected or paid. */
  type Payment<methods extends readonly Method.AnyClient[]> = Readonly<
    PreparedPayment<methods, Transport.Transport<RequestInit, Response>> & {
      /**
       * Creates and sends a credential to the prepared request without following redirects.
       * For a charge, a transport error, 5xx or 402 carrying a Receipt also notifies
       * `payment.failed` observers with a `PaymentOutcomeUnknownError`, as does any 402 or
       * identity proof failure after a push payment was broadcast. The caller still
       * receives the response or error. When observers are registered, that
       * response's body is read first, and one over 64 KiB or still arriving after 2 seconds is
       * cut off and marked with an `Mppx-Body-Truncated: true` header.
       */
      pay: (context?: AnyContextFor<methods> | undefined) => Promise<Response>
    }
  >

  /** A redirect followed while discovering a payment challenge. */
  type Redirect = Readonly<{
    from: string
    status: number
    to: string
  }>
}

/**
 * Client-side payment handler.
 */
export type Mppx<
  methods extends Methods = Methods,
  transport extends Transport.AnyTransport = Transport.Transport,
> = {
  /** Payment-aware fetch function that automatically handles 402 responses. */
  fetch: Fetch.from.Fetch<FlattenMethods<methods>>
  /** The original, unwrapped fetch function (pre-polyfill). Useful when you need to make requests that should not be intercepted (e.g. 402 probes for websocket auth). */
  rawFetch: typeof globalThis.fetch
  /** Methods to configure. */
  methods: FlattenMethods<methods>
  /** The transport used. */
  transport: transport
  /**
   * Selects a payment challenge without creating its credential.
   * Native HTTP responses in payment events preserve status and headers only;
   * the caller retains ownership of the original response body.
   *
   * @example
   * ```ts
   * const request = { method: 'POST' }
   * const response = await mppx.rawFetch('/resource', request)
   * const payment = await mppx.preparePayment(response, { request })
   * inspect(payment.challenge)
   * const credential = await payment.createCredential()
   * const init = payment.setCredential(request, credential)
   * ```
   */
  preparePayment: (
    response: Transport.ResponseOf<transport>,
    options?: preparePayment.Options<FlattenMethods<methods>, transport> | undefined,
  ) => Promise<PreparedPayment<FlattenMethods<methods>, transport>>
  /**
   * Follows safe pre-payment redirects and returns the response with its exact request. When the
   * response requires payment, prepares its selected challenge without creating a credential.
   * Credential-bearing requests never follow redirects. Requires a runtime that exposes manual
   * redirect responses; browsers return opaque redirects and are not supported.
   */
  prepareRequest: transport extends Transport.Transport<RequestInit, Response>
    ? {
        <const requirePayment extends boolean>(
          input: RequestInfo | URL,
          init: RequestInit | undefined,
          options: prepareRequest.Options<FlattenMethods<methods>, requirePayment> & {
            requirePayment: requirePayment
          },
        ): Promise<PreparedRequest<FlattenMethods<methods>, requirePayment>>
        (
          input: RequestInfo | URL,
          init?: RequestInit | undefined,
          options?: prepareRequest.Options<FlattenMethods<methods>> | undefined,
        ): Promise<PreparedRequest<FlattenMethods<methods>>>
      }
    : never
  /** Creates a credential from a payment-required response by routing to the correct method. */
  createCredential: (
    response: Transport.ResponseOf<transport>,
    context?: AnyContextFor<FlattenMethods<methods>> | undefined,
    options?: createCredential.Options<FlattenMethods<methods>, transport> | undefined,
  ) => Promise<string>
  /** Register a client event handler by canonical event name. */
  on<name extends Fetch.ClientEventName<FlattenMethods<methods>, EventResponseOf<transport>>>(
    name: name,
    handler: Fetch.ClientEventHandler<FlattenMethods<methods>, name, EventResponseOf<transport>>,
  ): Fetch.Unsubscribe
  /**
   * Register a handler for received payment challenges.
   *
   * @deprecated Use `mppx.on('challenge.received', handler)`. Returning a credential from the
   * handler is also deprecated: decide how to pay in `onChallenge`.
   */
  onChallengeReceived(
    handler: Fetch.ClientEventHandler<
      FlattenMethods<methods>,
      'challenge.received',
      EventResponseOf<transport>
    >,
  ): Fetch.Unsubscribe
  /**
   * Register a handler for created credentials.
   *
   * @deprecated Use `mppx.on('credential.created', handler)`. Will be removed in a later release.
   */
  onCredentialCreated(
    handler: Fetch.ClientEventHandler<
      FlattenMethods<methods>,
      'credential.created',
      EventResponseOf<transport>
    >,
  ): Fetch.Unsubscribe
  /**
   * Register a handler for failed automatic payment handling.
   *
   * @deprecated Use `mppx.on('payment.failed', handler)`. Will be removed in a later release.
   */
  onPaymentFailed(
    handler: Fetch.ClientEventHandler<
      FlattenMethods<methods>,
      'payment.failed',
      EventResponseOf<transport>
    >,
  ): Fetch.Unsubscribe
  /**
   * Register a handler for payment retry responses.
   *
   * @deprecated Use `mppx.on('payment.response', handler)`. Will be removed in a later release.
   */
  onPaymentResponse(
    handler: Fetch.ClientEventHandler<
      FlattenMethods<methods>,
      'payment.response',
      EventResponseOf<transport>
    >,
  ): Fetch.Unsubscribe
}

/**
 * Creates a client-side payment handler from an array of methods.
 *
 * Returns a payment handler with a `fetch` function that automatically handles
 * 402 Payment Required responses. By default, also polyfills `globalThis.fetch`.
 *
 * @example
 * ```ts
 * import { Mppx, tempo } from 'mppx/client'
 *
 * const mppx = Mppx.create({
 *   methods: [tempo({ account })],
 * })
 *
 * // Use the returned fetch — handles 402 automatically
 * const res = await mppx.fetch('/resource')
 *
 * // Or use globalThis.fetch (polyfilled by default)
 * const res2 = await fetch('/resource')
 * ```
 */
export function create<
  const methods extends Methods,
  const transport extends Transport.Transport<any, any> = Transport.Transport<
    RequestInit,
    Response
  >,
>(config: create.Config<methods, transport>): Mppx<methods, transport> {
  const {
    identity,
    maxPaymentRetries,
    onChallenge,
    orderChallenges,
    polyfill = true,
    acceptPaymentPolicy = polyfill && typeof globalThis.location !== 'undefined'
      ? 'same-origin'
      : 'always',
    transport = Transport.http() as transport,
    trustedTempoProofRealms,
  } = config

  if ('attestation' in config)
    throw new TypeError('Mppx client `attestation` was replaced by `identity: [prover]`.')
  const rawFetch = Fetch.unwrapFetch(config.fetch ?? globalThis.fetch)
  // Rewrapping an mppx fetch in HTTPS-only mode keeps that mode.
  const requireHttps =
    (config.requireHttps ?? Https.required()) ||
    Fetch.requiresHttps(config.fetch ?? globalThis.fetch)
  // Rewrapping an mppx fetch keeps its identity provers unless new ones are configured.
  const identityClient = identity
    ? IdentityClient.from(identity as readonly Identity.Prover[])
    : config.fetch && Fetch.identityOf(config.fetch)
  const methods = config.methods.flat() as unknown as FlattenMethods<methods>
  const acceptPayment = AcceptPayment.resolve(methods, config.paymentPreferences)
  const events = Fetch.createEventDispatcher<FlattenMethods<methods>, EventResponseOf<transport>>()
  // Rewrapping a limited mppx fetch keeps its spending options, so its limits still apply.
  const spendConfig = SpendGate.inherit(config, config.fetch && Fetch.spendConfigOf(config.fetch))
  const spender = SpendGate.from(spendConfig)

  const resolvedOnChallenge = onChallenge as Fetch.from.Config<
    FlattenMethods<methods>
  >['onChallenge']
  const config_fetch = {
    acceptPayment,
    acceptPaymentPolicy,
    ...spendConfig,
    ...(config.fetch && { fetch: rawFetch }),
    ...(identityClient && { identity: identityClient }),
    eventDispatcher: events,
    ...(maxPaymentRetries !== undefined && { maxPaymentRetries }),
    ...(resolvedOnChallenge && { onChallenge: resolvedOnChallenge }),
    ...(orderChallenges && { orderChallenges }),
    methods,
    requireHttps,
    transport,
    ...(trustedTempoProofRealms && { trustedTempoProofRealms }),
  } satisfies Fetch.from.Config<FlattenMethods<methods>>
  const fetch = Fetch.from<FlattenMethods<methods>>(config_fetch)

  if (polyfill) Fetch.polyfill(config_fetch)

  function onChallengeReceived(
    handler: Fetch.ClientEventHandler<
      FlattenMethods<methods>,
      'challenge.received',
      EventResponseOf<transport>
    >,
  ) {
    return events.on('challenge.received', handler)
  }

  function onCredentialCreated(
    handler: Fetch.ClientEventHandler<
      FlattenMethods<methods>,
      'credential.created',
      EventResponseOf<transport>
    >,
  ) {
    return events.on('credential.created', handler)
  }

  function onPaymentFailed(
    handler: Fetch.ClientEventHandler<
      FlattenMethods<methods>,
      'payment.failed',
      EventResponseOf<transport>
    >,
  ) {
    return events.on('payment.failed', handler)
  }

  function onPaymentResponse(
    handler: Fetch.ClientEventHandler<
      FlattenMethods<methods>,
      'payment.response',
      EventResponseOf<transport>
    >,
  ) {
    return events.on('payment.response', handler)
  }

  async function preparePayment(
    response: Transport.ResponseOf<transport>,
    options?: preparePayment.Options<FlattenMethods<methods>, transport>,
    // Credential context known before selection, such as an explicit session close passed to
    // `createCredential`, so methods can accept offers they would otherwise skip.
    selectionContext?: unknown,
  ): Promise<PreparedPayment<FlattenMethods<methods>, transport>> {
    // Refused before a Challenge is selected, so nothing is signed: the Response's own URL, and
    // its request's when given, must not be plain HTTP.
    if (requireHttps)
      for (const url of [(response as { url?: unknown })?.url, requestUrlOf(options?.request)])
        if (url) Https.assertSecureUrl(String(url))
    const eventResponse = snapshotResponse(response)
    const challenges = await transport.getChallenges(response as never, options?.request as never)
    const challengeSnapshots = Object.freeze(
      challenges.map((candidate) => snapshotValue(candidate)),
    )
    const preferences = resolveChallengePreferences(acceptPayment.entries, options?.acceptPayment)

    let challenge: Challenge.Challenge | undefined
    let mi: FlattenMethods<methods>[number] | undefined
    try {
      let candidates: AcceptPayment.ChallengeCandidate<FlattenMethods<methods>[number]>[]
      let legacyError: Errors.LegacyUnicodeEscapedChallengeError | undefined
      try {
        candidates = AcceptPayment.selectChallengeCandidates(
          challenges,
          methods,
          preferences,
          selectionContext,
        )
      } catch (error) {
        // Only legacy-escaped offers passed the policy, but the deferred pass below may still
        // find a clean offer the policy skipped.
        if (!(error instanceof Errors.LegacyUnicodeEscapedChallengeError)) throw error
        if (selectionContext !== undefined) throw error
        candidates = []
        legacyError = error
      }
      // Without a context yet, as in `preparePayment(response).createCredential(context)`, fall back
      // to offers a method skips only by policy: an explicit close may still use them, and the
      // method enforces the policy for anything else when the credential is created.
      if (candidates.length === 0 && selectionContext === undefined)
        candidates = AcceptPayment.selectChallengeCandidates(
          challenges,
          methods,
          preferences,
          AcceptPayment.deferredContext,
        )
      if (candidates.length === 0 && legacyError) throw legacyError
      const orderedCandidates = await resolveChallengeOrder(
        candidates,
        options?.orderChallenges ?? orderChallenges,
      )
      const selected = orderedCandidates[0]
      if (!selected)
        throw new Error(
          Challenge.withSkippedChallenges(
            AcceptPayment.noMethodFoundMessage(
              challenges,
              methods,
              selectionContext ?? AcceptPayment.deferredContext,
            ),
            Fetch.skippedChallengeCount(response),
          ),
        )

      // Signing must use what the caller inspects, while attachment needs the adapter's original
      // object identity to retain protocol provenance.
      const transportChallenge = selected.challenge
      challenge = challengeSnapshots[selected.index]!
      mi = selected.method as FlattenMethods<methods>[number]
      if (challenge.expires) Expires.assert(challenge.expires, challenge.id)
      const responseUrl = resolveResponseUrl(response)
      if (responseUrl) ProofRealm.assert(challenge, responseUrl, trustedTempoProofRealms)
      // The MCP transport has no origin that could own the realm. Custom transports, such as the
      // CLI's, check the realm against their own target.
      else if (transport.name === 'mcp')
        ProofRealm.assertWithoutOrigin(
          challenge,
          trustedTempoProofRealms && Object.values(trustedTempoProofRealms),
        )

      const selectedChallenge = challenge
      const selectedMethod = mi
      // A canceled request starts no authorization, funding or signing for this payment.
      const spend = SpendGate.payment(
        spender,
        selectedChallenge,
        requestSignal(options?.request),
        selectedMethod,
        methods,
      )
      const createPreparedCredential = memoizeCreateCredential<FlattenMethods<methods>>(
        async (context) => {
          try {
            if (selectedChallenge.expires)
              Expires.assert(selectedChallenge.expires, selectedChallenge.id)

            let checkedCredential: Promise<string> | undefined
            const createCredential = memoizeCreateCredential<FlattenMethods<methods>>(
              (overrideContext) => {
                const credentialContext = overrideContext ?? context
                // Spending limits, authorization and funding run before signing.
                return (checkedCredential = spend.track(
                  (constraints) =>
                    createCredentialForMethod(
                      selectedChallenge,
                      selectedMethod,
                      credentialContext,
                      responseUrl?.origin,
                      constraints,
                      responseUrl && MethodResponse.resourceOf(responseUrl),
                    ),
                  credentialContext,
                ))
              },
            )
            const eventCredential = await events.emit(
              'challenge.received',
              createChallengeReceivedPayload({
                challenge: selectedChallenge,
                challenges,
                createCredential,
                method: selectedMethod,
                response: eventResponse,
              }),
            )
            const credential = eventCredential ?? (await createCredential())
            Fetch.validateCredentialHeaderValue(credential)
            // A credential an event handler made itself is checked against the offer it pays
            // before it is returned. For the selected offer it takes the reservation already
            // prepared, so funders run once.
            if (
              !checkedCredential ||
              (await checkedCredential.catch(() => undefined)) !== credential
            )
              await spend.commitReplacement(credential, challengeSnapshots)
            await events.emit(
              'credential.created',
              createCredentialCreatedPayload({
                challenge: selectedChallenge,
                credential,
                method: selectedMethod,
                response: eventResponse,
              }),
            )
            return credential
          } catch (error) {
            // A no-op once a credential committed it.
            await spend.release()
            await events.emit(
              'payment.failed',
              createPaymentFailedPayload({
                challenge: selectedChallenge,
                challenges,
                error,
                method: selectedMethod,
                response: eventResponse,
              }),
            )
            throw error
          }
        },
      )
      const prepared = Object.freeze({
        challenge: selectedChallenge,
        challenges: challengeSnapshots,
        createCredential: createPreparedCredential,
        method: snapshotMethod(selectedMethod),
        setCredential(request: Transport.RequestOf<transport>, credential: string) {
          Fetch.validateCredentialHeaderValue(credential)
          return transport.setCredential(request, credential, { challenge: transportChallenge })
        },
      })
      preparedPaymentMethods.set(prepared, selectedMethod)
      if (spender.prepare) preparedPaymentSpend.set(prepared, spend)
      return prepared
    } catch (error) {
      await events.emit(
        'payment.failed',
        createPaymentFailedPayload({
          challenge,
          challenges,
          error,
          method: mi,
          response: eventResponse,
        }),
      )
      throw error
    }
  }

  async function prepareRequest(
    input: RequestInfo | URL,
    init?: RequestInit,
    options?: prepareRequest.Options<FlattenMethods<methods>, boolean>,
  ): Promise<PreparedRequest<FlattenMethods<methods>, boolean>> {
    const { maxRedirects = 20, requirePayment = false, ...paymentOptions } = options ?? {}
    const preparedHttp = await prepareHttpRequest({
      acceptPayment: acceptPayment.header,
      acceptPaymentPolicy,
      fetch: rawFetch,
      init,
      input,
      maxRedirects,
      identity: identityClient,
      requireHttps,
    })
    const requestInit = requestToInit(preparedHttp.replayRequest, preparedHttp.body)
    if (
      !(await transport.isPaymentRequired(preparedHttp.response as never, requestInit as never))
    ) {
      if (requirePayment) throw new Error('Response does not require payment.')
      return Object.freeze({
        payment: undefined,
        request: preparedHttp.request,
        response: preparedHttp.response,
        redirects: preparedHttp.redirects,
      })
    }
    // Refused before any credential is created, so nothing is signed or paid. Every hop counts:
    // a redirect answered over plain HTTP could have been rewritten to choose the payee.
    if (requireHttps)
      for (const url of [
        ...preparedHttp.redirects.map((redirect) => redirect.from),
        preparedHttp.replayRequest.url,
      ])
        Https.assertSecureUrl(url)

    const payment = (await preparePayment(preparedHttp.response as never, {
      ...paymentOptions,
      request: requestInit as never,
    })) as unknown as PreparedPayment<
      FlattenMethods<methods>,
      Transport.Transport<RequestInit, Response>
    >

    ProofRealm.assert(
      payment.challenge,
      new URL(preparedHttp.replayRequest.url),
      trustedTempoProofRealms,
    )

    const paymentMethod = preparedPaymentMethods.get(payment) ?? payment.method
    const spend = preparedPaymentSpend.get(payment)
    const createRequestCredential = memoizeCreateCredential(async (context) => {
      await identityClient?.challenge(
        preparedHttp.response as Response,
        { challenge: payment.challenge },
        preparedHttp.replayRequest.url,
      )
      // Method preparation can sign (such as opening a channel), so limits run first.
      try {
        if (MethodChallenge.has(paymentMethod)) {
          await spend?.prepare(context)
          await MethodChallenge.handle(paymentMethod, {
            challenge: payment.challenge,
            context,
            fetch: identityClient
              ? IdentityClient.wrapFetch(rawFetch, identityClient, {
                  challenge: payment.challenge,
                })
              : rawFetch,
            input: preparedHttp.replayRequest,
            signal: preparedHttp.replayRequest.signal,
          })
        }
        return await payment.createCredential(context)
      } catch (error) {
        // A no-op once the created credential committed it.
        await spend?.release()
        throw error
      }
    })

    const preparedPayment = Object.freeze({
      ...payment,
      createCredential: createRequestCredential,
      async pay(context?: AnyContextFor<FlattenMethods<methods>>) {
        const credential = await createRequestCredential(context)
        const paidInit = payment.setCredential(
          requestToInit(preparedHttp.replayRequest, preparedHttp.body),
          credential,
        )
        const paidRequest = new Request(preparedHttp.replayRequest.url, {
          ...paidInit,
          redirect: 'manual',
        })
        // A resumed payment may carry an earlier Challenge, and a handler's Credential may pay
        // another offer, even one sharing the selected offer's ID: report the offer its echo
        // repeats exactly, else the echo.
        const challenge =
          SpendGate.replacedChallenge(credential, payment.challenges) ??
          MethodResponse.credentialChallenge(credential, payment.challenge, { exact: true })
        const method =
          paymentMethod.name === challenge.method && paymentMethod.intent === challenge.intent
            ? paymentMethod
            : methods.find((m) => m.name === challenge.method && m.intent === challenge.intent)
        // The push payment broadcast when the Credential was created, read through any installed
        // method for the offer it pays, as automatic payment does.
        const broadcast = Fetch.getBroadcastPayment(methods, paymentMethod, credential, challenge)
        const report = (response?: Response, cause?: unknown) => {
          if (challenge.intent !== Constants.Intents.charge) return
          return events.emit(
            'payment.failed',
            createPaymentFailedPayload({
              challenge,
              challenges: payment.challenges,
              method,
              error: new Errors.PaymentOutcomeUnknownError({
                challenge,
                credential,
                transactionHash:
                  broadcast?.transactionHash ??
                  (method && MethodResponse.getTransactionHash(method, credential)),
                cause,
              }),
              response,
            }),
          )
        }
        let sent = false
        // Observe the wire send, not credential creation or a prover that may decline before it.
        const send: typeof rawFetch = async (...args) => {
          sent = true
          const [input, init] = args
          const abortedBeforeSend = (
            init?.signal ?? (input instanceof Request ? input.signal : undefined)
          )?.aborted
          let response: Response
          try {
            response = await rawFetch(...args)
          } catch (cause) {
            // fetch rejects an already aborted request before sending it: a pull Credential then
            // paid nothing, but a push payment was broadcast when its Credential was created.
            if (!abortedBeforeSend || !method || broadcast) await report(undefined, cause)
            throw cause
          }
          if (
            challenge.intent === Constants.Intents.charge &&
            (response.status >= 500 ||
              (response.status === 402 &&
                // A Receipt (MPP or a settled x402 PAYMENT-RESPONSE) contradicts the 402, and a
                // push payment already moved funds whatever the server answers.
                (response.headers.has(Constants.Headers.paymentReceipt) ||
                  Spend.readReceipt(response) !== undefined ||
                  broadcast !== undefined)))
          ) {
            // Release the connection before observers can make requests through it.
            if (Fetch.hasEventObservers(events, 'payment.failed')) {
              try {
                response = await Fetch.bufferErrorBody(response)
              } catch {
                // The body cannot be read for observers; they still get its status and headers.
              }
            }
            await report(response)
          }
          return response
        }
        if (!identityClient) return send(paidRequest)
        try {
          const { response } = await identityClient.send(send, paidRequest, {
            challenge: payment.challenge,
            headers: preparedHttp.identityHeaders,
          })
          return response
        } catch (error) {
          // A prover that declines before the send leaves a push payment already broadcast.
          if (!sent && broadcast) await report(undefined, error)
          throw error
        }
      },
    })
    return Object.freeze({
      payment: preparedPayment,
      request: preparedHttp.request,
      response: preparedHttp.response,
      redirects: preparedHttp.redirects,
    })
  }

  return {
    fetch,
    rawFetch,
    methods,
    transport,
    on: events.on,
    onChallengeReceived,
    onCredentialCreated,
    onPaymentFailed,
    onPaymentResponse,
    preparePayment,
    prepareRequest: prepareRequest as never,
    async createCredential(
      response: Transport.ResponseOf<transport>,
      context?: AnyContextFor<FlattenMethods<methods>>,
      options?: createCredential.Options<FlattenMethods<methods>, transport>,
    ) {
      const prepared = await preparePayment(response, options, context)
      return prepared.createCredential(context)
    },
  }
}

export declare namespace preparePayment {
  /** Options for selecting a payment without creating its credential. */
  type Options<
    methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
    transport extends Transport.AnyTransport = Transport.Transport,
  > = createCredential.Options<methods, transport>
}

export declare namespace prepareRequest {
  /** Options for preparing a request-bound payment. */
  type Options<
    methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
    requirePayment extends boolean = false,
  > = Omit<
    preparePayment.Options<methods, Transport.Transport<RequestInit, Response>>,
    'request'
  > & {
    /** Maximum redirects followed before rejecting the request. @default 20 */
    maxRedirects?: number | undefined
    /** Throw when the response does not require payment. @default false */
    requirePayment?: requirePayment | undefined
  }
}

export declare namespace createCredential {
  type Options<
    methods extends readonly Method.AnyClient[] = readonly Method.AnyClient[],
    transport extends Transport.AnyTransport = Transport.Transport,
  > = {
    /** Request-local Accept-Payment override for manual rawFetch + createCredential flows. */
    acceptPayment?: string | readonly AcceptPayment.Entry[] | undefined
    /** Request-local challenge filtering and sorting. */
    orderChallenges?: AcceptPayment.OrderChallenges<methods> | undefined
    /** Request that produced the response, when challenge extraction depends on both values. */
    request?: Transport.RequestOf<transport> | undefined
  }
}

/**
 * Restores the original `fetch` after `create()` polyfilled it.
 *
 * @example
 * ```ts
 * import { Mppx, tempo } from 'mppx/client'
 *
 * Mppx.create({ methods: [tempo({ account })] })
 *
 * // ... use payment-aware fetch ...
 *
 * Mppx.restore()
 * ```
 */
export function restore(): void {
  Fetch.restore()
}

export declare namespace create {
  type Config<
    methods extends Methods = Methods,
    transport extends Transport.AnyTransport = Transport.Transport,
  > = SpendGate.Config & {
    /**
     * Identity provers applied to every in-scope HTTP attempt, in order.
     * List request signers last so they cover headers added by earlier provers.
     */
    identity?: transport extends Transport.Transport<RequestInit, Response>
      ? readonly Identity.Prover[] | undefined
      : never
    /** Controls when `Accept-Payment` is injected. */
    acceptPaymentPolicy?: Fetch.from.Config['acceptPaymentPolicy'] | undefined
    /**
     * Custom fetch function to wrap. Defaults to `globalThis.fetch`. A Challenge's `digest` is
     * checked against the request body passed to this function, so a function that re-encodes
     * request bodies (such as compressing them) belongs in front of this wrapper, not inside it.
     */
    fetch?: typeof globalThis.fetch
    /**
     * Called when a 402 challenge is received and no event handler supplies a credential, before
     * paying. Return a credential to send it, `undefined` to pay with the method's default
     * credential, or `false` to decline: nothing is paid and the 402 response is returned.
     *
     * This is the one place to decide whether and how to pay. Use events (`mppx.on(...)`) only to
     * observe payments.
     */
    onChallenge?:
      | ((
          challenge: Challenge.Challenge,
          helpers: {
            createCredential: (context?: AnyContextFor<FlattenMethods<methods>>) => Promise<string>
          },
        ) => Promise<string | undefined | false>)
      | undefined
    /** Maximum number of payment challenge retries after the initial response. @default 3 */
    maxPaymentRetries?: Fetch.from.Config['maxPaymentRetries'] | undefined
    /** Filters and sorts supported challenges before credential creation. */
    orderChallenges?: AcceptPayment.OrderChallenges<FlattenMethods<methods>> | undefined
    /** Client-declared supported payment methods, keyed by typed `method/intent` strings. */
    paymentPreferences?: AcceptPayment.Config<FlattenMethods<methods>> | undefined
    /** Array of methods to use. Accepts individual clients or tuples (e.g. from `tempo()`). */
    methods: methods
    /** Whether to polyfill `globalThis.fetch` with the payment-aware wrapper. @default true */
    polyfill?: boolean | undefined
    /**
     * Throws instead of paying when the Credential would go to a plain `http:` URL, in `fetch`
     * and `prepareRequest`. `prepareRequest` also refuses a plain `http:` URL, or a redirect to
     * one, before sending it, so the unpaid request never goes out in the clear.
     * `preparePayment` and `createCredential` throw when the Response's URL, or the `request`
     * option's, is plain `http:`. Loopback hosts (`localhost`, `127.0.0.0/8`, `::1`) stay
     * allowed.
     * @default true when the `MPP_REQUIRE_HTTPS` environment variable is `1` or `true`, else false
     */
    requireHttps?: boolean | undefined
    /** Transport to use (defaults to HTTP). */
    transport?: transport | undefined
    /**
     * Server origins allowed to request zero-amount Tempo proofs or session payments for a realm other than their
     * hostname, mapped to that realm, such as `{ 'https://api.example.com': 'MPP Payment' }`.
     * With `Transport.mcp()`, which has no origin, only realms listed here are trusted,
     * whatever their origin.
     */
    trustedTempoProofRealms?: Fetch.from.Config['trustedTempoProofRealms'] | undefined
  }
}

const redirectStatuses = new Set([301, 302, 303, 307, 308])
const bodyHeaders = [
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
  'transfer-encoding',
]
/** Credential headers never sent across origins; identity headers come from `Identity.Headers` and the provers. */
const crossOriginHeaders = [
  'authorization',
  'cookie',
  'cookie2',
  'host',
  'payment-authorization',
  'payment-signature',
  'proxy-authorization',
  'x-payment',
]

async function prepareHttpRequest(parameters: {
  acceptPayment: string
  acceptPaymentPolicy: NonNullable<Fetch.from.Config['acceptPaymentPolicy']>
  fetch: typeof globalThis.fetch
  init: RequestInit | undefined
  input: RequestInfo | URL
  maxRedirects: number
  identity: IdentityClient.Client | undefined
  /** Refuses each plain `http:` hop before sending it, not only once a Challenge arrives. */
  requireHttps: boolean
}): Promise<{
  body: BodyInit | undefined
  /** Retry headers the final attempt carried, which the paid attempt carries too. */
  identityHeaders: IdentityClient.ResendHeaders
  replayRequest: Request
  request: Request
  response: Response
  redirects: readonly PreparedRequest.Redirect[]
}> {
  const {
    acceptPayment,
    acceptPaymentPolicy,
    fetch,
    identity,
    init,
    input,
    maxRedirects,
    requireHttps,
  } = parameters
  if (!Number.isInteger(maxRedirects) || maxRedirects < 0)
    throw new TypeError('maxRedirects must be a non-negative integer.')

  const stripped = new Set([
    ...crossOriginHeaders,
    ...IdentityHeaders.request,
    ...(identity?.headers ?? []),
  ])
  let request = new Request(input, { ...init, redirect: 'manual' })
  const explicitAcceptPayment = request.headers.has(Constants.Headers.acceptPayment)
  let body = await replayBody(request, init?.body)
  const redirects: PreparedRequest.Redirect[] = []

  for (;;) {
    // A plain-HTTP hop would carry the caller's headers and body in the clear, paid or not.
    if (requireHttps) Https.assertSecureUrl(request.url, 'a payment request')
    request = withAcceptPayment(request, acceptPayment, explicitAcceptPayment, acceptPaymentPolicy)
    const {
      request: sentRequest,
      response,
      headers: identityHeaders,
    } = await (async () => {
      // `request` stays unread for replay; the reported request is the one actually sent.
      if (identity) return identity.send(fetch, request.clone())
      const sent = request.clone()
      return { request: sent, response: await fetch(sent), headers: [] as const }
    })()
    if (response.type === 'opaqueredirect' || response.status === 0)
      throw new Error('prepareRequest requires a runtime that exposes manual redirect responses.')
    if (!redirectStatuses.has(response.status))
      return {
        body,
        identityHeaders,
        replayRequest: request,
        request: sentRequest,
        response,
        redirects: Object.freeze(redirects),
      }

    const location = response.headers.get('location')
    if (!location)
      return {
        body,
        identityHeaders,
        replayRequest: request,
        request: sentRequest,
        response,
        redirects: Object.freeze(redirects),
      }
    if (redirects.length >= maxRedirects) {
      await response.body?.cancel()
      throw new Error(`Payment request exceeded ${maxRedirects} redirects.`)
    }

    const from = new URL(request.url)
    const to = new URL(location, from)
    if (requireHttps)
      try {
        Https.assertSecureUrl(to, 'a payment request')
      } catch (error) {
        await response.body?.cancel()
        throw error
      }
    if (from.protocol === 'https:' && to.protocol !== 'https:') {
      await response.body?.cancel()
      throw new Error(`Payment request refused HTTPS downgrade redirect to ${to.href}`)
    }

    const headers = new Headers(request.headers)
    let method = request.method
    const switchesToGet =
      ((response.status === 301 || response.status === 302) && method === 'POST') ||
      (response.status === 303 && method !== 'GET' && method !== 'HEAD')
    if (switchesToGet) {
      method = 'GET'
      body = undefined
      for (const header of bodyHeaders) headers.delete(header)
    }
    if (from.origin !== to.origin)
      for (const header of [...headers.keys()]) {
        const value = headers.get(header) ?? ''
        if (stripped.has(header) || value.startsWith('Payment ')) headers.delete(header)
      }

    redirects.push(Object.freeze({ from: from.href, status: response.status, to: to.href }))
    await response.body?.cancel()
    request = new Request(to, requestInit(request, headers, method, body))
  }
}

function requestToInit(request: Request, body: BodyInit | undefined): RequestInit {
  return requestInit(request, new Headers(request.headers), request.method, body)
}

async function replayBody(
  request: Request,
  suppliedBody: BodyInit | null | undefined,
): Promise<BodyInit | undefined> {
  if (typeof suppliedBody === 'string') return suppliedBody
  if (!request.body) return undefined
  const accept = request.headers.get('accept')?.toLowerCase() ?? ''
  if (
    request.headers.has('mcp-method') ||
    (accept.includes('application/json') && accept.includes('text/event-stream'))
  ) {
    const body = await request.clone().arrayBuffer()
    return exactText(body) ?? body
  }
  return request.clone().arrayBuffer()
}

function withAcceptPayment(
  request: Request,
  acceptPayment: string,
  explicit: boolean,
  policy: NonNullable<Fetch.from.Config['acceptPaymentPolicy']>,
): Request {
  if (explicit) return request
  const headers = new Headers(request.headers)
  headers.delete(Constants.Headers.acceptPayment)
  if (acceptPayment && Fetch.shouldInjectForPolicy(request, policy))
    headers.set(Constants.Headers.acceptPayment, acceptPayment)
  return new Request(request, { headers })
}

function requestInit(
  request: Request,
  headers: Headers,
  method: string,
  body: BodyInit | undefined,
): RequestInit {
  return {
    ...(body ? { body } : {}),
    cache: request.cache,
    credentials: request.credentials,
    headers,
    integrity: request.integrity,
    keepalive: request.keepalive,
    method,
    mode: request.mode,
    redirect: 'manual',
    referrer: request.referrer,
    referrerPolicy: request.referrerPolicy,
    signal: request.signal,
  }
}

/**
 * Union of all context types from all methods that have context schemas.
 * @internal
 */
type AnyContextFor<methods extends readonly Method.AnyClient[]> = {
  [method in keyof methods]: NonNullable<methods[method]['context']> extends infer ctx
    ? ctx extends z.ZodMiniType
      ? z.input<ctx>
      : undefined
    : undefined
}[number]

function memoizeCreateCredential<methods extends readonly Method.AnyClient[]>(
  createCredential: (context?: AnyContextFor<methods>) => Promise<string>,
) {
  let promise: Promise<string> | undefined
  return (context?: AnyContextFor<methods>) => {
    promise ??= createCredential(context)
    return promise
  }
}

function createChallengeReceivedPayload<
  methods extends readonly Method.AnyClient[],
  response,
>(parameters: {
  challenge: Challenge.Challenge
  challenges: readonly Challenge.Challenge[]
  createCredential: (context?: AnyContextFor<methods>) => Promise<string>
  method: methods[number]
  response: response
}): Fetch.ChallengeReceivedPayload<methods, response> {
  return Object.freeze({
    challenge: snapshotValue(parameters.challenge),
    challenges: parameters.challenges.map((challenge) => snapshotValue(challenge)),
    createCredential: parameters.createCredential,
    method: snapshotMethod(parameters.method),
    response: snapshotResponse(parameters.response),
  }) as never
}

function createCredentialCreatedPayload<
  methods extends readonly Method.AnyClient[],
  response,
>(parameters: {
  challenge: Challenge.Challenge
  credential: string
  method: methods[number]
  response: response
}): Fetch.CredentialCreatedPayload<methods, response> {
  return Object.freeze({
    challenge: snapshotValue(parameters.challenge),
    credential: parameters.credential,
    method: snapshotMethod(parameters.method),
    response: snapshotResponse(parameters.response),
  }) as never
}

function createPaymentFailedPayload<
  methods extends readonly Method.AnyClient[],
  response,
>(parameters: {
  challenge?: Challenge.Challenge | undefined
  challenges?: readonly Challenge.Challenge[] | undefined
  error: unknown
  method?: methods[number] | undefined
  response?: response | undefined
}): Fetch.PaymentFailedPayload<methods, response> {
  return Object.freeze({
    ...(parameters.challenge ? { challenge: snapshotValue(parameters.challenge) } : {}),
    ...(parameters.challenges
      ? { challenges: parameters.challenges.map((challenge) => snapshotValue(challenge)) }
      : {}),
    error: parameters.error,
    ...(parameters.method ? { method: snapshotMethod(parameters.method) } : {}),
    ...(parameters.response !== undefined
      ? { response: snapshotResponse(parameters.response) }
      : {}),
  }) as never
}

function snapshotMethod<method extends Method.AnyClient>(method: method): method {
  return freezeSnapshot(Object.assign({}, method)) as method
}

function snapshotResponse<response>(response: response): response {
  if (response instanceof Response) {
    if (response.body === null) return response.clone() as response
    // Event context can outlive an SSE response. Retaining a clone would queue
    // every chunk consumed by the caller on an unread body branch.
    return new Response(null, {
      headers: response.headers,
      status: response.status,
      statusText: response.statusText,
    }) as response
  }
  return snapshotValue(response)
}

function snapshotValue<value>(value: value): value {
  try {
    const snapshot = structuredClone(value)
    // Protocol adapters may attach non-enumerable symbol metadata to otherwise plain challenges.
    if (value && snapshot && typeof value === 'object' && typeof snapshot === 'object')
      for (const symbol of Object.getOwnPropertySymbols(value)) {
        const descriptor = Object.getOwnPropertyDescriptor(value, symbol)
        if (descriptor) Object.defineProperty(snapshot, symbol, descriptor)
      }
    return deepFreeze(snapshot)
  } catch {
    return freezeSnapshot(value)
  }
}

function deepFreeze<value>(value: value): value {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child)
  return value
}

function freezeSnapshot<value>(value: value): value {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  return value
}

/**
 * Flattens a methods config tuple, preserving positional types.
 * @internal
 */
type FlattenMethods<methods extends Methods> = methods extends readonly [
  infer head,
  ...infer tail extends Methods,
]
  ? head extends readonly Method.AnyClient[]
    ? readonly [...head, ...FlattenMethods<tail>]
    : head extends Method.AnyClient
      ? readonly [head, ...FlattenMethods<tail>]
      : never
  : readonly []

function resolveChallengePreferences(
  fallback: readonly AcceptPayment.Entry[],
  override?: string | readonly AcceptPayment.Entry[] | undefined,
): readonly AcceptPayment.Entry[] {
  if (!override) return fallback
  return typeof override === 'string' ? AcceptPayment.parse(override) : override
}

async function resolveChallengeOrder<methods extends readonly Method.AnyClient[]>(
  candidates: readonly AcceptPayment.ChallengeCandidate<methods[number]>[],
  orderChallenges: AcceptPayment.OrderChallenges<methods> | undefined,
): Promise<readonly AcceptPayment.ChallengeCandidate<methods[number]>[]> {
  return orderChallenges ? orderChallenges(candidates) : candidates
}

async function createCredentialForMethod(
  challenge: Challenge.Challenge,
  mi: Method.AnyClient,
  context: unknown,
  origin?: string,
  constraints?: SpendHooks.Constraints | undefined,
  resource?: string | undefined,
): Promise<string> {
  const parsedContext = mi.context && context !== undefined ? mi.context.parse(context) : undefined
  const parameters =
    parsedContext !== undefined ? { challenge, context: parsedContext } : { challenge }
  if (constraints) SpendHooks.constrain(parameters, constraints)
  if (origin) MethodResponse.attachOrigin(parameters, origin)
  if (resource) MethodResponse.attachResource(parameters, resource)
  return mi.createCredential(parameters as never)
}

/** Returns the abort signal of an HTTP request init, when it has one. */
function requestSignal(request: unknown): AbortSignal | undefined {
  const signal = (request as { signal?: unknown } | undefined)?.signal
  return typeof AbortSignal !== 'undefined' && signal instanceof AbortSignal ? signal : undefined
}

/** Returns the URL of the HTTP server that sent `response`, or `undefined` when it has none. */
function resolveResponseUrl(response: unknown): URL | undefined {
  if (typeof Response !== 'undefined' && response instanceof Response && response.url)
    return new URL(response.url)
  return undefined
}

/** The URL of a request-like value (a `Request`, `URL` or string), when it has one. */
function requestUrlOf(request: unknown): unknown {
  if (request instanceof URL || typeof request === 'string') return request
  return (request as { url?: unknown } | undefined)?.url
}
