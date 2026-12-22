import * as Challenge from '../Challenge.js'
import * as Constants from '../Constants.js'
import * as Credential from '../Credential.js'
import * as Errors from '../Errors.js'
import * as CredentialExpiry from '../internal/CredentialExpiry.js'
import * as Env from '../internal/env.js'
import * as Https from '../internal/https.js'
import * as Method from '../Method.js'
import type * as Receipt from '../Receipt.js'
import * as z from '../zod.js'
import * as MethodEvents from './internal/methodEvents.js'
import { getChallengeBindingMismatch, matchesStandaloneMethod } from './internal/mppx/binding.js'
import {
  hydrateCredentialMeta,
  resolveRouteChallenge,
  withParsedCredentialPayload,
} from './internal/mppx/challenge.js'
import { composeHandlers, composeMcpHandlers } from './internal/mppx/compose.js'
import {
  createPaymentFailedContext,
  createPaymentSuccessContext,
  createServerEventDispatcher,
} from './internal/mppx/events.js'
import { createChallengeFn, createMethodFn, requestSchemaHasKey } from './internal/mppx/methodFn.js'
import type {
  MethodFn as MethodFn_internal,
  AnyMethodFn,
  AnyMethodFnWithMethod,
  ConfiguredHandler,
  FlattenMethods,
  Methods,
  Mppx,
  SelectOffers,
  ServerEventHandler,
  ServerMethodDescriptor,
  VerifyCredentialOptions,
} from './internal/mppx/types.js'
import * as Scope from './internal/scope.js'
import * as SecretKey from './internal/SecretKey.js'
import * as Transport from './Transport.js'

export type {
  Methods,
  ServerEventMap,
  ServerEventName,
  ServerEventEnvelope,
  ServerEventPayload,
  ServerEventHandler,
  Unsubscribe,
  ServerMethodDescriptor,
  ServerOffer,
  ServerOfferMethodDescriptor,
  SelectOffers,
  SettlementSuccessContext,
  SettlementFailedContext,
  ChallengeContext,
  PaymentFailedContext,
  PaymentSuccessContext,
  VerifyCredentialOptions,
  Mppx,
  AnyMethodFn,
} from './internal/mppx/types.js'
export {
  settlesAfterHandler,
  supportsStreamingReceipts,
  createCredentialClaims,
  MissingReceiptResponseError,
  isMissingReceiptResponseError,
} from './internal/mppx/methodFn.js'
export { compose } from './internal/mppx/compose.js'
export { toNodeListener } from './internal/mppx/nodeListener.js'

// Declared as an alias so the internal `MethodFn` namespace stays out of the public API.
export type MethodFn<
  method extends Method.Method,
  transport extends Transport.AnyTransport,
  defaults extends Record<string, unknown>,
> = MethodFn_internal<method, transport, defaults>

const reservedMppxKeyValues = [
  'challenge',
  'compose',
  'methods',
  'on',
  'onChallengeCreated',
  'onPaymentFailed',
  'onPaymentSuccess',
  'realm',
  'broadcastCredential',
  'transport',
  'validateCredential',
  'verifyCredential',
] as const

/** Public instance keys that payment method names and shorthand intents cannot shadow. */
export type ReservedKey = (typeof reservedMppxKeyValues)[number]

/** Public instance keys that payment method names and shorthand intents cannot shadow. */
export const reservedMppxKeys: ReadonlySet<ReservedKey> = new Set(reservedMppxKeyValues)

/**
 * Creates a server-side payment handler from methods.
 *
 * It is highly recommended to set a `secretKey` to bind challenges to their contents,
 * and allow the server to verify that incoming credentials match challenges it issued.
 *
 * @example
 * ```ts
 * import { Mppx, tempo } from 'mppx/server'
 *
 * const payment = Mppx.create({
 *   methods: [tempo()],
 *   secretKey: process.env.PAYMENT_SECRET_KEY,
 * })
 * ```
 */
export function create<
  const methods extends Methods,
  const transport extends Transport.AnyTransport = Transport.Http,
>(config: create.Config<methods, transport>): Mppx<methods, transport> {
  const {
    challengeNonce = true,
    requiresAuth,
    realm = Env.get('realm'),
    requireHttps = Https.required(),
    selectOffers,
    secretKey: secretKeyOption = Env.get('secretKey'),
    transport = Transport.http({ requiresAuth }) as transport,
  } = config
  // Challenges are issued with the first key and verified against every key, so a rotated key
  // keeps unexpired Challenges valid.
  const secretKeys =
    typeof secretKeyOption === 'string' ? [secretKeyOption] : [...(secretKeyOption ?? [])]
  const secretKey = secretKeys[0]
  const credentialHeader = requiresAuth ? Constants.Headers.paymentAuthorization : undefined
  if ('attestation' in config)
    throw new TypeError(
      'Mppx server `attestation` was replaced by per-route `identity`: pass `identity: [verifier]` to each route.',
    )
  // Identity is configured per route; a top-level option would otherwise be ignored (fail open).
  if ('identity' in config)
    throw new TypeError(
      'Mppx server identity is configured per route: pass `identity: [verifier]` to each route.',
    )

  if (!secretKey) {
    throw new Error(
      'Missing secret key. Set the MPP_SECRET_KEY environment variable or pass `secretKey` to Mppx.create().',
    )
  }
  for (const key of secretKeys) SecretKey.assert(key)
  const methods = config.methods.flat() as unknown as FlattenMethods<methods>
  // Fail at startup rather than on every 402: a challenge can't carry these values. MCP
  // transports return the Challenge as JSON, so only a header-emitting transport needs the realm check.
  for (const mi of methods) Challenge.assertMethod(mi.name)
  const emitsHeader = (methods as readonly Method.AnyServer[]).some((mi) => {
    const name = (mi.transport ?? transport).name
    return name !== 'mcp' && name !== 'mcp-sdk'
  })
  if (realm !== undefined && emitsHeader) Challenge.assertRealm(realm)
  const serverEvents = createServerEventDispatcher<FlattenMethods<methods>, transport>()

  const handlers: Record<string, unknown> = {}
  const methodHandlers = new Map<Method.AnyServer, AnyMethodFn>()
  const intentCount: Record<string, number> = {}

  function composeConfigured(configured: ConfiguredHandler[]) {
    if (transport.name === 'mcp' || transport.name === 'mcp-sdk')
      return composeMcpHandlers(
        configured as unknown as ConfiguredHandler<Transport.Mcp | Transport.McpSdk>[],
        transport as Transport.Mcp | Transport.McpSdk,
      )
    return composeHandlers(
      configured,
      undefined,
      selectOffers as SelectOffers<readonly Method.AnyServer[]> | undefined,
    )
  }

  function createGroupedHandler(group: readonly Method.AnyServer[]) {
    return (options: Record<string, unknown>) => {
      // Types can't tell one method from several here (`tempo({ currencies })` gives either).
      if (
        options.settle === 'after-handler' &&
        group.some((method) => !requestSchemaHasKey(method.schema.request, 'settle'))
      )
        throw new TypeError(
          `settle: 'after-handler' needs a route with one method, but ${group[0]!.intent}() offers ${group.length}: ${group.map((method) => `${method.name}/${method.intent}`).join(', ')}. Use one of them, such as mppx['${group[0]!.name}/${group[0]!.intent}'](), instead.`,
        )
      return composeConfigured(
        group.map((method) => methodHandlers.get(method)!(options)) as ConfiguredHandler[],
      )
    }
  }

  for (const mi of methods) {
    intentCount[mi.intent] = (intentCount[mi.intent] ?? 0) + 1
  }
  assertNoReservedMppxKeys(methods as readonly Method.AnyServer[])

  for (const mi of methods) {
    MethodEvents.get(mi)?.subscribe(serverEvents as never, mi)
    const fn = createMethodFn({
      authorize: mi.authorize as never,
      challengeNonce,
      credentialHeader,
      defaults: mi.defaults,
      method: mi,
      realm,
      events: serverEvents as never,
      preflight: mi.preflight as never,
      rebuildChallengeOnFailure: mi.rebuildChallengeOnFailure,
      request: mi.request as never,
      requireHttps,
      respond: mi.respond as never,
      broadcast: mi.broadcast as never,
      secretKey,
      secretKeys,
      stableBinding: mi.stableBinding as never,
      transport: (mi.transport ?? transport) as never,
      validate: mi.validate as never,
      verify: mi.verify as never,
    })
    const wireKey = `${mi.name}/${mi.intent}`
    const aliasKey = mi.alias ? `${mi.name}/${mi.alias}` : undefined
    if (mi.extensions) Object.assign(fn, mi.extensions)
    Object.assign(fn, { _method: mi })
    methodHandlers.set(mi, fn as AnyMethodFn)
    if (!aliasKey || !handlers[wireKey]) handlers[wireKey] = fn
    if (aliasKey) handlers[aliasKey] = fn
  }

  // Set shorthand intent key: single method gets direct handler,
  // multiple methods get an implicit compose wrapper.
  const processedIntents = new Set<string>()
  for (const mi of methods) {
    if (processedIntents.has(mi.intent)) continue
    processedIntents.add(mi.intent)

    if (intentCount[mi.intent] === 1) {
      handlers[mi.intent] = handlers[`${mi.name}/${mi.intent}`]
    } else {
      const intentMethods = (methods as readonly Method.AnyServer[]).filter(
        (m) => m.intent === mi.intent,
      )
      handlers[mi.intent] = createGroupedHandler(intentMethods)
    }
  }

  // Preserve distinct configured offers sharing a wire method, including nested handlers.
  for (const key of new Set(methods.filter((m) => !m.alias).map((m) => `${m.name}/${m.intent}`))) {
    const matching = methods.filter((m) => !m.alias && `${m.name}/${m.intent}` === key)
    if (matching.length < 2) continue
    const composed = createGroupedHandler(matching)
    Object.assign(composed, matching[0]!.extensions)
    handlers[key] = composed
  }

  // Build nested handlers: mppx.tempo.charge(...)
  for (const mi of methods) {
    if (!handlers[mi.name]) handlers[mi.name] = {}
    const key = mi.alias ? `${mi.name}/${mi.alias}` : `${mi.name}/${mi.intent}`
    const fn = handlers[key] as AnyMethodFn & { _method?: Method.AnyServer }
    fn._method ??= mi
    ;(handlers[mi.name] as Record<string, unknown>)[mi.alias ?? mi.intent] = fn
  }

  // Build challenge generators: mppx.challenge.tempo.charge(...)
  const challengeHandlers: Record<string, Record<string, unknown>> = {}
  for (const mi of methods) {
    if (!challengeHandlers[mi.name]) challengeHandlers[mi.name] = {}
    if (challengeHandlers[mi.name]![mi.alias ?? mi.intent]) continue
    challengeHandlers[mi.name]![mi.alias ?? mi.intent] = createChallengeFn({
      challengeNonce,
      credentialHeader,
      defaults: mi.defaults,
      method: mi,
      realm,
      request: mi.request as never,
      secretKey,
    })
  }

  async function prepareStandaloneCredential(
    input: string | Credential.Credential,
    options: VerifyCredentialOptions | undefined,
    parameters: { emitFailures?: boolean | undefined; requireValidate?: boolean | undefined } = {},
  ) {
    const credential = hydrateCredentialMeta(
      typeof input === 'string' ? Credential.deserializeReceived(input) : input,
    )

    const emitFailures = parameters.emitFailures === true
    const { method: credMethod, intent: credIntent } = credential.challenge
    const methodCandidates = (methods as readonly Method.AnyServer[]).filter(
      (m) => m.name === credMethod && m.intent === credIntent,
    )
    let mi = methodCandidates[0]
    const eventMethod =
      mi ?? ({ intent: credIntent, name: credMethod } satisfies ServerMethodDescriptor)

    const emitStandalonePaymentFailed = async (failure: {
      challenge: Challenge.Challenge
      credential: Credential.Credential | null
      error: Errors.PaymentError
      request: Record<string, unknown>
      submittedChallenge?: Challenge.Challenge | undefined
    }) => {
      if (!emitFailures) return
      await serverEvents.emit(
        'payment.failed',
        createPaymentFailedContext({
          capturedRequest: options?.capturedRequest,
          challenge: failure.challenge,
          credential: failure.credential,
          error: failure.error,
          method: eventMethod,
          request: failure.request,
          submittedChallenge: failure.submittedChallenge,
        }) as never,
      )
    }

    const fail = async (
      error: Errors.PaymentError,
      failure: {
        credential?: Credential.Credential | null | undefined
        request?: Record<string, unknown> | undefined
        submittedChallenge?: Challenge.Challenge | undefined
      } = {},
      thrown: unknown = error,
    ): Promise<never> => {
      await emitStandalonePaymentFailed({
        challenge: credential.challenge,
        credential: failure.credential ?? credential,
        error,
        request: failure.request ?? (credential.challenge.request as Record<string, unknown>),
        submittedChallenge: failure.submittedChallenge ?? credential.challenge,
      })
      throw thrown
    }

    if (!mi) {
      await fail(
        new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason: `no registered method for ${credMethod}/${credIntent}`,
        }),
      )
    }

    if (!Challenge.verify(credential.challenge, { secretKey: secretKeys })) {
      await fail(
        new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason: 'challenge was not issued by this server',
        }),
      )
    }

    if (methodCandidates.length > 1) {
      const matches = [
        ...new Set(
          methodCandidates.filter((candidate) =>
            matchesStandaloneMethod(candidate, credential.challenge.request, options?.request),
          ),
        ),
      ]
      if (matches.length !== 1)
        await fail(
          new Errors.InvalidChallengeError({
            id: credential.challenge.id,
            reason:
              matches.length === 0
                ? 'no configured method matches the challenge request'
                : 'multiple configured methods match the challenge request; use a configured route handler',
          }),
        )
      mi = matches[0]!
    }

    // Checked against the method that matched: only it knows how long after expiry it accepts
    // the credential.
    try {
      CredentialExpiry.assertFor(mi, credential)
    } catch (e) {
      if (e instanceof Errors.PaymentError) await fail(e)
      throw e
    }

    if (parameters.requireValidate && !mi.validate)
      await fail(
        new Errors.VerificationFailedError({
          details: { intent: credIntent, method: credMethod },
          reason: `${credMethod}/${credIntent} does not support non-mutating credential validation`,
        }),
      )

    let parsedCredential!: Credential.Credential
    try {
      parsedCredential = withParsedCredentialPayload(
        credential,
        mi.schema.credential.payload.parse(credential.payload),
      )
    } catch (e) {
      await fail(new Errors.InvalidPayloadError(), {}, e)
    }

    const expectedMeta = Scope.merge({ meta: options?.meta, scope: options?.scope })

    if (options?.scope !== undefined && Scope.read(credential.challenge.meta) !== options.scope) {
      await fail(
        new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason: "credential scope does not match this route's requirements",
        }),
        { credential: parsedCredential },
      )
    }

    const shouldValidateRoute =
      options?.capturedRequest !== undefined ||
      options?.meta !== undefined ||
      options?.realm !== undefined ||
      options?.request !== undefined
    const expectedRealm = options?.realm ?? realm

    if (
      (expectedRealm === undefined && options?.capturedRequest === undefined) ||
      (expectedRealm !== undefined && credential.challenge.realm !== expectedRealm)
    )
      await fail(
        new Errors.InvalidChallengeError({
          id: credential.challenge.id,
          reason:
            'standalone verification requires a matching configured realm or trusted route context',
        }),
        { credential: parsedCredential },
      )

    let parsedRequest = credential.challenge.request as Record<string, unknown>
    let request: z.input<typeof mi.schema.request>
    try {
      request = shouldValidateRoute
        ? await resolveRouteChallenge({
            capturedRequest: options?.capturedRequest,
            credential: parsedCredential,
            defaults: mi.defaults,
            expires: credential.challenge.expires,
            header: credential.challenge.header,
            meta: expectedMeta,
            method: mi,
            realm: expectedRealm,
            request: mi.request as never,
            routeRequest: options?.request ?? {},
            secretKey: secretKey!,
          }).then((resolved) => {
            const mismatch = getChallengeBindingMismatch(
              resolved.challenge,
              credential.challenge,
              mi.stableBinding as never,
            )
            if (mismatch)
              throw new Errors.InvalidChallengeError({
                id: credential.challenge.id,
                reason: `credential ${mismatch} does not match this route's requirements`,
              })

            parsedRequest = resolved.parsedRequest
            return resolved.request as z.input<typeof mi.schema.request>
          })
        : (credential.challenge.request as z.input<typeof mi.schema.request>)
    } catch (e) {
      if (e instanceof Errors.PaymentError)
        await fail(e, {
          credential: parsedCredential,
          request: credential.challenge.request as Record<string, unknown>,
        })
      throw e
    }

    const envelope = options?.capturedRequest
      ? ({
          capturedRequest: options.capturedRequest,
          challenge: credential.challenge,
          credential: parsedCredential,
          request: parsedRequest,
        } as Method.VerifiedChallengeEnvelope)
      : undefined

    return {
      credential,
      envelope,
      eventMethod,
      method: mi,
      parsedCredential,
      parsedRequest,
      request,
      requestInput: shouldValidateRoute ? request : undefined,
    }
  }

  async function validateCredentialFn(
    input: string | Credential.Credential,
    options?: VerifyCredentialOptions,
  ): Promise<Method.Validation> {
    const prepared = await prepareStandaloneCredential(input, options, { requireValidate: true })
    return prepared.method.validate!({
      credential: prepared.parsedCredential,
      envelope: prepared.envelope,
      operation: 'validate',
      request: prepared.request,
    } as never)
  }

  // broadcastCredential: single-call end-to-end validation and broadcast
  async function broadcastCredentialFn(
    input: string | Credential.Credential,
    options?: VerifyCredentialOptions,
  ): Promise<Receipt.Receipt> {
    const prepared = await prepareStandaloneCredential(input, options, { emitFailures: true })
    const {
      method: mi,
      parsedCredential,
      parsedRequest,
      request,
      requestInput,
      envelope,
    } = prepared

    const emitStandalonePaymentFailed = async (parameters: {
      challenge: Challenge.Challenge
      credential: Credential.Credential | null
      error: Errors.PaymentError
      request: Record<string, unknown>
      submittedChallenge?: Challenge.Challenge | undefined
    }) => {
      await serverEvents.emit(
        'payment.failed',
        createPaymentFailedContext({
          capturedRequest: options?.capturedRequest,
          challenge: parameters.challenge,
          credential: parameters.credential,
          error: parameters.error,
          method: prepared.eventMethod,
          request: parameters.request,
          submittedChallenge: parameters.submittedChallenge,
        }) as never,
      )
    }

    let receipt: Receipt.Receipt
    let validation: Method.Validation | undefined
    try {
      if (mi.broadcast && mi.validate)
        validation = await mi.validate({
          credential: parsedCredential,
          envelope,
          operation: 'broadcast',
          request,
        } as never)
      const broadcast = mi.broadcast ?? mi.verify
      receipt = await broadcast({ credential: parsedCredential, envelope, request } as never)
    } catch (e) {
      const error =
        e instanceof Errors.PaymentError ? e : new Errors.InternalPaymentError({ cause: e })
      await emitStandalonePaymentFailed({
        challenge: prepared.credential.challenge,
        credential: parsedCredential,
        error,
        request: parsedRequest,
        submittedChallenge: prepared.credential.challenge,
      })
      throw e
    }

    await serverEvents.emit(
      'payment.success',
      createPaymentSuccessContext({
        capturedRequest: options?.capturedRequest,
        challenge: prepared.credential.challenge,
        credential: parsedCredential,
        envelope,
        method: mi,
        payer: validation?.payer,
        receipt,
        request: parsedRequest,
        ...(requestInput !== undefined && { requestInput }),
      }) as never,
      mi,
    )

    return receipt
  }

  const verifyCredentialFn = broadcastCredentialFn

  function composeFn(
    ...entries: readonly [
      Method.AnyServer | AnyMethodFnWithMethod | string,
      Record<string, unknown>,
    ][]
  ) {
    const isMcp = transport.name === 'mcp' || transport.name === 'mcp-sdk'
    if (transport.name !== 'http' && !isMcp)
      throw new Error('compose() only supports HTTP and MCP transports')
    if (entries.length === 0) throw new Error('compose() requires at least one entry')
    const configured = entries.map(([methodOrKey, options]) => {
      const method =
        typeof methodOrKey === 'string'
          ? undefined
          : typeof methodOrKey === 'function'
            ? methodOrKey._method
            : methodOrKey
      const key =
        typeof methodOrKey === 'string'
          ? methodOrKey
          : `${method!.name}/${method!.alias ?? method!.intent}`
      const handlerFn =
        typeof methodOrKey === 'function' && handlers[key] === methodOrKey
          ? methodOrKey
          : method
            ? methodHandlers.get(method)
            : (handlers[key] as AnyMethodFn | undefined)
      if (!handlerFn)
        throw new Error(`No handler for "${key}". Is this method in your methods array?`)
      const configuredMethod = (handlerFn as AnyMethodFnWithMethod)._method
      if (
        isMcp &&
        configuredMethod?.transport &&
        configuredMethod.transport.name !== transport.name
      )
        throw new Error('MCP compose() requires methods using the configured MCP transport')
      if (isMcp && configuredMethod?.canOffer)
        throw new Error('MCP compose() does not support HTTP canOffer hooks')
      return handlerFn(options)
    })
    if (isMcp)
      return composeMcpHandlers(
        configured as ConfiguredHandler<Transport.Mcp | Transport.McpSdk>[],
        transport as Transport.Mcp | Transport.McpSdk,
      )
    return composeHandlers(
      configured as ConfiguredHandler[],
      undefined,
      selectOffers as SelectOffers<readonly Method.AnyServer[]> | undefined,
    )
  }

  function onChallengeCreated(
    handler: ServerEventHandler<FlattenMethods<methods>, transport, 'challenge.created'>,
  ) {
    return serverEvents.on('challenge.created', handler)
  }

  function onPaymentFailed(
    handler: ServerEventHandler<FlattenMethods<methods>, transport, 'payment.failed'>,
  ) {
    return serverEvents.on('payment.failed', handler)
  }

  function onPaymentSuccess(
    handler: ServerEventHandler<FlattenMethods<methods>, transport, 'payment.success'>,
  ) {
    return serverEvents.on('payment.success', handler)
  }

  return {
    methods,
    challenge: challengeHandlers,
    compose: composeFn,
    on: serverEvents.on,
    onChallengeCreated,
    onPaymentFailed,
    onPaymentSuccess,
    realm: realm as string | undefined,
    broadcastCredential: broadcastCredentialFn,
    transport,
    validateCredential: validateCredentialFn,
    verifyCredential: verifyCredentialFn,
    ...handlers,
  } as never
}

export declare namespace create {
  type Config<
    methods extends Methods = Methods,
    transport extends Transport.AnyTransport = Transport.Http,
  > = {
    /**
     * Adds a fresh random nonce to every Challenge's `opaque` under `_mpp_nonce`, so each
     * Challenge gets a unique ID. Route matching ignores it.
     *
     * With `false`, requests for the same route with the same `expires` get the same Challenge
     * ID, so a payment bound to that ID could be redeemed by whichever requester presents it
     * first. Tempo charge then accepts only pull (`transaction`) credentials and rejects push
     * (`hash`, Zone) and proof credentials, so set its `supportedModes` to `['pull']`.
     * @default true
     */
    challengeNonce?: boolean | undefined
    /** Array of configured methods. @example [tempo()] */
    methods: methods
    /**
     * Answers 400 instead of issuing a Challenge or accepting a Credential when the request didn't
     * arrive over HTTPS. Loopback hosts (`localhost`, `127.0.0.0/8`, `::1`) stay allowed. Behind a
     * TLS-terminating proxy, have it set `X-Forwarded-Proto`: its first value then decides.
     * @default true when the `MPP_REQUIRE_HTTPS` environment variable is `1` or `true`, else false
     */
    requireHttps?: boolean | undefined
    /** Uses `Payment-Authorization` for Payment credentials so `Authorization` remains available for application authentication. */
    requiresAuth?: transport extends Transport.Http ? boolean | undefined : never
    /** Server realm (e.g., hostname). Resolution order: explicit value > env vars (`MPP_REALM`, `FLY_APP_NAME`, `VERCEL_URL`, etc.) > request URL hostname > `"MPP Payment"`. */
    realm?: string | undefined
    /**
     * Secret key for HMAC-bound challenge IDs for stateless verification. Must be at least 32 bytes. Auto-detected from `MPP_SECRET_KEY` environment variable.
     *
     * To rotate the key, pass an array with the new key first and the previous keys after it:
     * Challenges are issued with the first key and verified against every key, so Challenges
     * issued before the rotation stay valid until they expire.
     *
     * @example [newSecretKey, previousSecretKey]
     */
    secretKey?: string | readonly string[] | undefined
    /** Selects a subset of composed HTTP offers before challenges are issued. Authenticated Payment credentials bypass this hook; native transport credentials must remain eligible. */
    selectOffers?: transport extends Transport.Http
      ? SelectOffers<FlattenMethods<methods>> | undefined
      : never
    /** Transport to use. @default Transport.http() */
    transport?: transport | undefined
  }
}

function assertNoReservedMppxKeys(methods: readonly Method.AnyServer[]) {
  for (const method of methods) {
    if (reservedMppxKeys.has(method.name as ReservedKey))
      throw new Error(`Method name "${method.name}" conflicts with a reserved Mppx property.`)
    if (reservedMppxKeys.has(method.intent as ReservedKey))
      throw new Error(`Method intent "${method.intent}" conflicts with a reserved Mppx property.`)
  }
}
