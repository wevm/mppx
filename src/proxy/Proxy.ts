import type * as http from 'node:http'

import * as Credential from '../Credential.js'
import * as Metadata from '../discovery/internal/Metadata.js'
import { generateProxy } from '../discovery/OpenApi.js'
import * as PaymentReplay from '../internal/PaymentReplay.js'
import * as Scope from '../server/internal/scope.js'
import * as Mppx from '../server/Mppx.js'
import * as Request from '../server/Request.js'
import * as Transport from '../server/Transport.js'
import {
  captureRequestBodyProbe,
  isSessionContentRequest,
} from '../tempo/server/internal/request-body.js'
import * as Headers from './internal/Headers.js'
import * as Replay from './internal/Replay.js'
import * as Route from './internal/Route.js'
import * as Service from './Service.js'

/** Options for {@link create.Config.replay}. */
export type ReplayOptions = Replay.Options

/** Sends a request to one service's upstream origin. */
type Proxy_ = (
  input: URL | RequestInfo,
  init?: RequestInit,
  options?: { mountRootSlash?: boolean | undefined },
) => Promise<Response>

/** A paid API proxy that gates upstream services behind the mppx 402 protocol. */
export type Proxy = {
  /** Fetch API handler. Works with Bun, Deno, Next.js, Hono, Elysia, SvelteKit, etc. */
  fetch: (request: Request) => Promise<Response>
  /** Node.js request listener. Works with Express, Fastify, `http.createServer`, etc. */
  listener: (req: http.IncomingMessage, res: http.ServerResponse) => void
}

/**
 * Creates a paid API proxy.
 *
 * Routes incoming requests to upstream services, injects credentials,
 * and requires payment via the mppx 402 protocol for non-free endpoints.
 *
 * @example
 * ```ts
 * import { Store } from 'mppx'
 * import { Proxy, openai } from 'mppx/proxy'
 * import { Mppx, tempo } from 'mppx/server'
 *
 * // Store.memory() covers one instance; share an atomic store across instances in production.
 * const mppx = Mppx.create({ methods: [tempo({ store: Store.memory() })] })
 *
 * const proxy = Proxy.create({
 *   services: [
 *     openai({
 *       apiKey: 'sk-...',
 *       routes: {
 *         'POST /v1/chat/completions': mppx.charge({ amount: '0.05' }),
 *         'GET /v1/models': true,
 *       },
 *     }),
 *   ],
 * })
 * ```
 */
export function create(config: create.Config): Proxy {
  const maxRequestBodySize = config.maxRequestBodySize ?? 10 * 1024 * 1024
  if (!Number.isSafeInteger(maxRequestBodySize) || maxRequestBodySize < 0)
    throw new RangeError('maxRequestBodySize must be a non-negative safe integer')
  const fetchImpl = config.fetch ?? globalThis.fetch
  const replay = config.replay ? Replay.resolve(config.replay) : undefined
  const strip = stripHeadersOf(config.services)
  /** Forwards a request to a service's upstream, with the proxy's header stripping and retries. */
  const forward = (
    service: Service.Service,
    proxy: Proxy_,
    request: globalThis.Request,
    ctx: Service.Context,
  ) =>
    proxyUpstream({
      ctx,
      onUpstreamError: service.onUpstreamError ?? config.onUpstreamError,
      proxy,
      request,
      service,
      strip,
    })

  const services = new Map(
    config.services.map((s) => {
      const proxy = createFetchProxy(s.baseUrl, {
        fetch: fetchImpl,
        mountPath: withBasePath(config.basePath, `/${s.id}`),
      })
      return [s.id, { service: s, proxy }] as const
    }),
  )

  // Pre-generate static discovery responses once at startup.
  const openApiJson = JSON.stringify(
    generateProxy({
      basePath: config.basePath,
      info: {
        title: config.title ?? 'API Proxy',
        version: config.version ?? '1.0.0',
      },
      routes: buildDiscoveryRoutes(config.services),
      serviceInfo: buildServiceInfo(config),
    }),
  )
  const llmsTxt = Service.toLlmsTxt(config.services, {
    title: config.title,
    description: config.description,
    openApiPath: withBasePath(config.basePath, '/openapi.json'),
  })

  async function handle(request: globalThis.Request): Promise<Response> {
    const url = new URL(request.url)

    const pathname = Route.pathname(url, config.basePath)

    if (!pathname) return new Response('Not Found', { status: 404 })

    if (
      request.method === 'GET' &&
      (pathname === '/openapi.json' || pathname === '/openapi.json/')
    ) {
      return new Response(openApiJson, {
        headers: {
          'Cache-Control': 'public, max-age=300',
          'Content-Type': 'application/json',
        },
      })
    }

    if (request.method === 'GET' && pathname === '/llms.txt')
      return new Response(llmsTxt, {
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      })
    const parsed = Route.parse(pathname)
    if (!parsed) return new Response('Not Found', { status: 404 })

    const { serviceId, upstreamPath } = parsed
    const entry = services.get(serviceId)
    if (!entry) return new Response('Not Found', { status: 404 })

    const { service, proxy } = entry

    // Routes, and so prices, match the path as the upstream decodes it.
    // Routes match a path with or without its trailing slash, as before it was forwarded.
    const routePath = Route.decode(upstreamPath.replace(/(.)\/$/, '$1'))
    if (routePath === null) return new Response('Not Found', { status: 404 })

    const exactMatch = Route.match(service.routes, request.method, routePath)
    const fallbackBinding =
      !exactMatch && request.method === 'POST' && request.headers.has('authorization')
        ? getPaymentBinding(request)
        : null
    const fallbackMatch =
      !exactMatch && request.method === 'POST' && request.headers.has('authorization')
        ? // Management POSTs (e.g. session close) may target a path whose route
          // is registered for a different HTTP method (e.g. GET). Fall back to
          // path-only matching so the payment handler can process the action.
          // When the credential parses cleanly, also bind on payment method+intent
          // so same-path paid routes can coexist without sharing credentials.
          Route.matchPath(
            service.routes,
            routePath,
            // skip free routes (e.g. `'GET /foo/bar': true`)
            (endpoint) =>
              Service.getHandler(endpoint as Service.Endpoint) !== undefined &&
              matchesPaymentBinding(endpoint, fallbackBinding),
          )
        : null
    const matched = exactMatch ?? fallbackMatch
    if (!matched) return new Response('Not Found', { status: 404 })

    const endpoint = matched.value as Service.Endpoint
    const handler = Service.getHandler(endpoint)
    const declaredLength = Number(request.headers.get('content-length'))
    if (Number.isFinite(declaredLength) && declaredLength > maxRequestBodySize)
      return new Response('Payload Too Large', { status: 413 })
    const paymentCredential = handler
      ? Replay.credentialOf(request, credentialHeaders(handler))
      : undefined
    let boundedBody: Uint8Array | undefined
    let bodyExceeded = () => false
    // A route that binds the body reads it before its Challenge, so it is bounded here too.
    if ((!handler || paymentCredential || bindsBody(handler)) && request.body) {
      const body = await Replay.readBody(request, maxRequestBodySize)
      if (!body) return new Response('Payload Too Large', { status: 413 })
      boundedBody = body
      request = Replay.withBody(request, body)
    } else if (request.body) {
      // Without a credential the Challenge is sent without reading the body, but anything
      // that reads it first, such as an identity verifier, reads at most maxRequestBodySize.
      const limited = Replay.withBodyLimit(request, maxRequestBodySize)
      bodyExceeded = limited.exceeded
      request = limited.request
    }
    const ctx: Service.Context = { request, service, upstreamPath }

    if (!handler)
      return forward(service, proxy, request, { ...ctx, ...Service.getOptions(endpoint) })

    let selected: Credential.Credential | undefined
    try {
      selected = paymentCredential ? Credential.deserializeReceived(paymentCredential) : undefined
    } catch {}
    const manualGeneration = requiresManualGeneration(handler, selected?.challenge)
    const payload = selected?.payload
    const action =
      payload && typeof payload === 'object' && 'action' in payload ? payload.action : undefined
    // Unverified input only routes management to the verifier; it never authorizes upstream work.
    const management =
      selected?.challenge.intent === 'session' &&
      (action === 'close' ||
        action === 'topUp' ||
        !isSessionContentRequest(captureRequestBodyProbe(request)))
    const unsupportedGeneration = () =>
      new Response(
        'Per-item session proxy routes require a manual-charge generator; use request pricing for automatic proxying.',
        { status: 500 },
      )
    if (manualGeneration && !management) return unsupportedGeneration()

    // With replay, a paid request whose credential already paid for this exact
    // request collects its recorded delivery instead of paying again.
    let paidRequest = request
    let replayBody: Uint8Array | undefined
    let replayKey: string | undefined
    // Identity and session routes retain their normal verification and metered delivery.
    // A request with more than one Payment credential is a bad request: its handler answers it
    // with 400, never with the delivery one of those credentials paid for.
    const credential =
      replay &&
      !fallbackMatch &&
      !requiresFreshVerification(handler, selected?.challenge) &&
      Transport.paymentCredentialCount(request.headers) <= 1
        ? paymentCredential
        : undefined
    if (replay && credential) {
      const body =
        boundedBody ??
        (await Replay.readBody(request, Math.min(maxRequestBodySize, replay.maxRequestBodySize)))
      if (body && body.length > replay.maxRequestBodySize)
        return new Response('Payload Too Large', { status: 413 })
      if (!body) return new Response('Payload Too Large', { status: 413 })
      replayBody = body
      // Replay delivers a duplicate's paid response itself, so the payment method must not
      // recover the payment and run the upstream again.
      paidRequest = PaymentReplay.skip(Replay.withBody(request, body))
      replayKey = Replay.key({
        authority: replay.authority,
        scope: JSON.stringify([
          (config.basePath ?? '').replace(/\/+$/, ''),
          serviceId,
          normalizeBaseUrl(service.baseUrl).href,
          Route.parseRouteKey(matched.key),
          getConfiguredScope(handler),
        ]),
        body,
        credential,
        method: request.method,
        target: url.origin + url.pathname + url.search,
      })
      const found = await Replay.lookup(replay, replayKey)
      if (found.type === 'respond') return found.response
      if (found.type === 'retry') {
        const options = Service.getOptions(endpoint)
        return Replay.deliver({
          applyReceipt: (response) => Replay.withReceiptHeader(response, found.receipt),
          attempts: found.attempts,
          replay,
          replayKey,
          requestHeaders: found.requestHeaders,
          run: (signal) => {
            // Send the headers of the request that was paid for, not the retry's.
            const upstream = Replay.withBody(paidRequest, body, signal, found.requestHeaders)
            return forward(service, proxy, upstream, { ...ctx, request: upstream, ...options })
          },
        })
      }
    }

    const scope =
      getConfiguredScope(handler) ??
      deriveRouteScope({
        basePath: config.basePath,
        routeKey: matched.key,
        serviceId,
      })
    const result = await handler(
      getConfiguredScope(handler) ? paidRequest : Scope.attach(paidRequest, scope),
    ).catch((error) => {
      if (bodyExceeded()) return null
      throw error
    })
    // Also when a hook caught the read error and answered on its own.
    if (!result || bodyExceeded()) return new Response('Payload Too Large', { status: 413 })
    if (result.status === 402) return result.challenge

    const managementResponse = (() => {
      try {
        return (result.withReceipt as () => Response)()
      } catch (error) {
        if (Mppx.isMissingReceiptResponseError(error)) return null
        throw error
      }
    })()

    if (managementResponse) return managementResponse
    if (fallbackMatch) return new Response('Method Not Allowed', { status: 405 })

    if (manualGeneration) return unsupportedGeneration()

    if (!boundedBody && !replayBody && request.body) {
      const body = await Replay.readBody(request, maxRequestBodySize).catch((error) => {
        if (bodyExceeded()) return null
        throw error
      })
      if (!body)
        return result.withReceipt(new Response('Payload Too Large', { status: 413 })) as Response
      request = Replay.withBody(request, body)
      ctx.request = request
    }
    const options = Service.getOptions(endpoint)
    if (replay && replayKey && replayBody) {
      const body = replayBody
      return Replay.deliver({
        applyReceipt: (response) => result.withReceipt(response) as Response | Promise<Response>,
        attempts: 1,
        replay,
        replayKey,
        requestHeaders: [...Headers.scrub(paidRequest.headers, strip).entries()],
        run: (signal) => {
          const upstream = Replay.withBody(paidRequest, body, signal)
          return forward(service, proxy, upstream, { ...ctx, request: upstream, ...options })
        },
      })
    }
    const upstreamRes = await forward(service, proxy, request, { ...ctx, ...options })
    return result.withReceipt(upstreamRes)
  }

  return {
    fetch: handle,
    listener: Request.toNodeListener(handle, { maxBodySize: maxRequestBodySize }),
  }
}

export declare namespace create {
  export type Config = {
    /** Base path prefix to strip before routing (e.g. `'/api/proxy'`). */
    basePath?: string | undefined
    /** Free-form categories for root discovery metadata. */
    categories?: string[] | undefined
    /** Short description of the proxy shown in `llms.txt`. */
    description?: string | undefined
    /** Structured documentation links for root discovery metadata. */
    docs?: Service.Docs | undefined
    /** Custom `fetch` implementation. Defaults to `globalThis.fetch`. */
    fetch?: typeof globalThis.fetch | undefined
    /** Maximum request body bytes on every route, including free routes. Defaults to 10 MiB. */
    maxRequestBodySize?: number | undefined
    /** Default handler for failed upstream attempts. Services may override it. */
    onUpstreamError?: Service.UpstreamErrorHandler | undefined
    /**
     * Lets a payer collect a paid response after losing the connection.
     *
     * The paid upstream request runs detached from the client (its response must
     * start within `ttl`), and its outcome is recorded under a key derived from the
     * credential and the request's method, target and body. A retry with the
     * same credential and request never pays again: it gets the stored
     * response, `202` while the delivery runs, or, after a failed delivery, a
     * new upstream attempt up to `maxAttempts`. Streamed (`text/event-stream`)
     * and oversized responses are delivered but not stored. Off by default.
     */
    replay?: ReplayOptions | undefined
    /** Services to proxy. Each service is mounted at `/{serviceId}/`. */
    services: Service.Service[]
    /** Human-readable title for the proxy shown in `llms.txt`. */
    title?: string | undefined
    /** Version to include in the generated OpenAPI document. */
    version?: string | undefined
  }
}

declare namespace proxyUpstream {
  type Options = {
    ctx: Service.Context
    onUpstreamError?: Service.UpstreamErrorHandler | undefined
    proxy: Proxy_
    request: globalThis.Request
    service: Service.Service
    strip?: Headers.Strip | undefined
  }
}

/** @internal */
async function proxyUpstream(options: proxyUpstream.Options): Promise<Response> {
  const { request, service, ctx, proxy, onUpstreamError, strip } = options
  const url = ctx.upstreamPath + new URL(request.url).search
  const headers = Headers.scrub(request.headers, strip)

  const method = request.method.toUpperCase()
  const hasBody = method !== 'GET' && method !== 'HEAD'

  const init: RequestInit & { duplex?: 'half' } = {
    method: request.method,
    headers,
    signal: request.signal,
  }

  if (hasBody && request.body) {
    init.body = request.body
    init.duplex = 'half'
  }

  const upstreamRequest = new globalThis.Request(
    new URL(url, new URL(service.baseUrl).origin),
    init,
  )

  if (!onUpstreamError)
    return proxyUpstreamOnce({
      ctx,
      proxy,
      service,
      strip,
      upstreamRequest,
    })

  for (let attempt = 1; ; attempt++) {
    const outcome = await proxyUpstreamAttempt({
      ctx,
      proxy,
      service,
      strip,
      upstreamRequest,
    })

    let response = outcome.response
    if (response && service.rewriteResponse) response = await service.rewriteResponse(response, ctx)
    if (response?.ok) return response

    const handlerResponse = response?.clone()

    const action = await onUpstreamError({
      ...ctx,
      attempt,
      error: outcome.error,
      response: handlerResponse,
      upstreamRequest: outcome.upstreamRequest,
    })

    if (!action.retry) {
      if (action.response) {
        if (response) void cancelResponseBody(response)
        return action.response
      }
      if (response) {
        if (handlerResponse) void cancelResponseBody(handlerResponse)
        return response
      }
      throw outcome.error
    }

    for (const failedResponse of [response, handlerResponse])
      if (failedResponse) void cancelResponseBody(failedResponse)
    await waitForRetry(action.delay, request.signal)
  }
}

/** Applies the service's request rewrite, if any. */
async function rewrite(options: proxyUpstreamAttempt.Options): Promise<Request> {
  const { ctx, service, upstreamRequest } = options
  return service.rewriteRequest ? service.rewriteRequest(upstreamRequest, ctx) : upstreamRequest
}

/** Sends a rewritten request upstream and strips the response's headers. */
async function send(options: proxyUpstreamAttempt.Options, request: Request): Promise<Response> {
  const { ctx } = options
  // The service's mount root with and without its trailing slash are distinct upstream paths.
  const mountRootSlash = ctx.upstreamPath === '/' && new URL(ctx.request.url).pathname.endsWith('/')
  return Headers.scrubResponse(
    await options.proxy(request, undefined, { mountRootSlash }),
    options.strip,
  )
}

/** Proxies one request without retaining a replay copy of its body. */
async function proxyUpstreamOnce(options: proxyUpstreamAttempt.Options): Promise<Response> {
  const response = await send(options, await rewrite(options))
  return options.service.rewriteResponse
    ? options.service.rewriteResponse(response, options.ctx)
    : response
}

declare namespace proxyUpstreamAttempt {
  type Options = {
    ctx: Service.Context
    proxy: Proxy_
    service: Service.Service
    strip?: Headers.Strip | undefined
    upstreamRequest: Request
  }

  type Result = {
    error: unknown | undefined
    response: Response | undefined
    upstreamRequest: Request
  }
}

/** Performs one independently replayable upstream request attempt. */
async function proxyUpstreamAttempt(
  options: proxyUpstreamAttempt.Options,
): Promise<proxyUpstreamAttempt.Result> {
  // The result carries the request as rewritten, as `onUpstreamError` documents.
  let upstreamRequest = options.upstreamRequest.clone()
  try {
    upstreamRequest = await rewrite({ ...options, upstreamRequest })
    return { error: undefined, response: await send(options, upstreamRequest), upstreamRequest }
  } catch (error) {
    return { error, response: undefined, upstreamRequest }
  }
}

/** Cancels an unused failed response body before a retry. */
async function cancelResponseBody(response: Response): Promise<void> {
  if (!response.body || response.bodyUsed) return
  try {
    await response.body.cancel()
  } catch {
    return
  }
}

/** Waits for a retry delay while respecting request cancellation. */
async function waitForRetry(delay = 0, signal: AbortSignal): Promise<void> {
  if (signal.aborted)
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  if (!Number.isFinite(delay) || delay <= 0) return

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason ?? new DOMException('The operation was aborted.', 'AbortError'))
    }
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, delay)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
}

function buildDiscoveryRoutes(services: Service.Service[]) {
  return services.flatMap((service) =>
    Object.entries(service.routes).flatMap(([pattern, endpoint]) => {
      if (typeof endpoint === 'object' && endpoint?.hidden) return []
      const tokens = pattern.trim().split(/\s+/)
      const hasMethod = tokens.length >= 2
      const path = hasMethod ? tokens.slice(1).join(' ') : tokens[0]
      return {
        method: hasMethod ? tokens[0]! : 'GET',
        path: `/${service.id}${path}`,
        payment: endpoint ? Service.paymentOf(endpoint) : null,
        ...(typeof endpoint === 'object' && endpoint?.parameters
          ? { parameters: endpoint.parameters }
          : {}),
        ...(typeof endpoint === 'object' && endpoint?.requestBody
          ? { requestBody: endpoint.requestBody }
          : {}),
        ...(typeof endpoint === 'object' && endpoint?.summary ? { summary: endpoint.summary } : {}),
      }
    }),
  )
}

/** Headers the handler reads Payment credentials from, lowercased (Authorization by default). */
function credentialHeaders(handler: Service.IntentHandler): string[] {
  const internal = ('_internal' in handler ? handler._internal : undefined) as
    | {
        credentialHeaders?: readonly string[]
        offers?: readonly { credentialHeaders?: readonly string[] }[]
      }
    | undefined
  const headers = internal?.offers
    ? internal.offers.flatMap((offer) => offer.credentialHeaders ?? [])
    : (internal?.credentialHeaders ?? [])
  const names = [...new Set(headers.map((header) => header.toLowerCase()))]
  return names.length > 0 ? names : ['authorization']
}

function requiresManualGeneration(
  handler: Service.IntentHandler,
  selected?: PaymentBinding,
): boolean {
  if (!('_internal' in handler)) return selected?.intent === 'session'
  type Offer = {
    name?: string
    intent?: string
    _canonicalRequest?: { unitType?: unknown; amount?: unknown }
    _transport?: { name?: string }
  }
  const internal = handler._internal as (Offer & { offers?: readonly Offer[] }) | undefined
  const offers = internal?.offers ?? (internal ? [internal] : [])
  const unsupported = (offer: Offer) =>
    offer.intent === 'session' &&
    offer._transport?.name !== 'http' &&
    offer._canonicalRequest?.amount !== '0' &&
    offer._canonicalRequest?.unitType !== 'request'
  // Mixed methods can still challenge and serve their one-shot charge offer. A session's
  // canonical route pricing is authoritative, never the unitType echoed by its credential.
  if (!selected) return offers.length > 0 && offers.every(unsupported)
  const selectedOffers = offers.filter(
    (offer) => (!offer.name || offer.name === selected.method) && offer.intent === selected.intent,
  )
  return (
    (selected.intent === 'session' && selectedOffers.length === 0) ||
    selectedOffers.some(unsupported)
  )
}

/**
 * Headers the proxy strips beyond the built-in ones: those declared by the identity verifiers and
 * payment checks of its routes (`headers` on each), so a route that uses an identity extension
 * never needs them listed by hand. The names are validated and lowercased when each route is
 * created (`IdentityServer.headersOf`), so a bad declaration fails before the proxy starts.
 */
function stripHeadersOf(services: readonly Service.Service[]): Headers.Strip {
  type Offer = Metadata.Offer & { _identityHeaders?: Headers.Strip | undefined }
  const request = new Set<string>()
  const response = new Set<string>()
  for (const service of services)
    for (const endpoint of Object.values(service.routes)) {
      const handler = endpoint === undefined ? undefined : Service.getHandler(endpoint)
      if (!handler || !('_internal' in handler) || !handler._internal) continue
      for (const offer of Metadata.offers(handler._internal as Metadata.Metadata) as Offer[]) {
        for (const name of offer._identityHeaders?.request ?? []) request.add(name)
        for (const name of offer._identityHeaders?.response ?? []) response.add(name)
      }
    }
  return { request: [...request], response: [...response] }
}

/** Identity and session offers must re-run authorization and delivery-time metering on every request. */
function requiresFreshVerification(
  handler: Service.IntentHandler,
  selected?: PaymentBinding,
): boolean {
  if (selected?.intent === 'session') return true
  if (!('_internal' in handler)) return false
  type Offer = { _identity?: boolean; name?: string; intent?: string }
  const internal = handler._internal as (Offer & { offers?: readonly Offer[] }) | undefined
  const offers = internal?.offers ?? (internal ? [internal] : [])
  return (
    offers.some((offer) => offer._identity) ||
    (!selected && offers.some((offer) => offer.intent === 'session'))
  )
}

/** Whether any offer of a handler binds its Challenges to the request body. */
function bindsBody(handler: Service.IntentHandler): boolean {
  if (!('_internal' in handler)) return false
  type Offer = { _digest?: boolean | undefined }
  const internal = handler._internal as (Offer & { offers?: readonly Offer[] }) | undefined
  const offers = internal?.offers ?? (internal ? [internal] : [])
  return offers.some((offer) => offer._digest === true)
}

function getConfiguredScope(handler: Service.IntentHandler): string | undefined {
  if (!('_internal' in handler)) return undefined
  const internal = handler._internal as { meta?: Record<string, string>; scope?: string }
  return Scope.read(internal.meta) ?? internal.scope
}

function deriveRouteScope(parameters: {
  basePath?: string | undefined
  routeKey: string
  serviceId: string
}): string {
  const { basePath, routeKey, serviceId } = parameters
  const { method, pattern } = Route.parseRouteKey(routeKey)
  return `${method ?? '*'} ${withBasePath(basePath, `/${serviceId}${pattern}`)}`
}

function buildServiceInfo(config: create.Config): { categories?: string[]; docs?: Service.Docs } {
  const categories =
    config.categories ??
    Array.from(new Set(config.services.flatMap((service) => service.categories ?? [])))

  const docs = {
    ...(config.docs ?? {}),
    llms: config.docs?.llms ?? withBasePath(config.basePath, '/llms.txt'),
  }

  return {
    ...(categories.length > 0 ? { categories } : {}),
    docs,
  }
}

function withBasePath(basePath: string | undefined, path: string) {
  if (!basePath) return path
  const normalized = basePath.startsWith('/') ? basePath : `/${basePath}`
  const trimmed = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
  return `${trimmed}${path}`
}

type PaymentBinding = {
  intent: string
  method: string
}

function getPaymentBinding(request: Request): PaymentBinding | null {
  for (const [, value] of request.headers) {
    const payment = Credential.extractPaymentScheme(value)
    if (!payment) continue
    try {
      const credential = Credential.deserializeReceived(payment)
      return {
        intent: credential.challenge.intent,
        method: credential.challenge.method,
      }
    } catch {
      // A malformed payment header is handled by the selected route.
    }
  }
  return null
}

function matchesPaymentBinding(endpoint: unknown, binding: PaymentBinding | null): boolean {
  const handler = Service.getHandler(endpoint as Service.Endpoint)
  if (!handler) return false
  if (!binding) return true
  // Match on the handler's own offers: an endpoint's discovery `offers` are advisory.
  const payment = Service.paymentOf(handler)
  if (!payment) return true
  const offers = Array.isArray(payment.offers) ? payment.offers : [payment]
  return offers.some(
    (offer) =>
      typeof offer === 'object' &&
      offer !== null &&
      offer.method === binding.method &&
      offer.intent === binding.intent,
  )
}

function createFetchProxy(
  target: string | URL,
  options?: { fetch?: typeof globalThis.fetch; mountPath?: string | undefined },
): Proxy_ {
  const localFetch = options?.fetch ?? globalThis.fetch
  const targetUrl = normalizeBaseUrl(target)
  const mountPath = options?.mountPath ?? ''

  return async (input, init, forward) => {
    const request = new globalThis.Request(input, init)
    const url = new URL(request.url)
    const proxyUrl = new URL(url.search, targetUrl)
    if (url.pathname !== '/')
      proxyUrl.pathname =
        proxyUrl.pathname === '/' ? url.pathname : proxyUrl.pathname + url.pathname
    // So an upstream redirect from its base path to the same path with a slash, mapped onto
    // the mount root with a slash, reaches that path instead of redirecting again.
    else if (forward?.mountRootSlash && proxyUrl.pathname !== '/') proxyUrl.pathname += '/'

    const proxyInit: RequestInit & { duplex?: 'half' } = {
      method: request.method,
      headers: new globalThis.Headers(request.headers),
      signal: request.signal,
      ...init,
      // The client gets the upstream's redirect: following it would send the service's
      // credentials to a path, or an origin, its routes never priced.
      redirect: 'manual',
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      proxyInit.body = request.body
      proxyInit.duplex = 'half'
    }
    return rewriteLocation(await localFetch(proxyUrl, proxyInit), proxyUrl, targetUrl, mountPath)
  }
}

/**
 * Maps an upstream `Location` onto the proxy. A relative or same-origin
 * `Location` would otherwise resolve against the proxy's origin and send the
 * client (and, for a 307 or 308, its body) to another mounted service. A `Location`
 * on another origin, such as a CDN or presigned URL, is returned as sent.
 */
function rewriteLocation(
  response: Response,
  requestUrl: URL,
  targetUrl: URL,
  mountPath: string,
): Response {
  const location = response.headers.get('location')
  if (location === null) return response

  let resolved: URL | undefined
  try {
    resolved = new URL(location, requestUrl)
  } catch {}
  if (!resolved || resolved.origin !== targetUrl.origin) return response
  const base = targetUrl.pathname === '/' ? '' : targetUrl.pathname
  const headers = new globalThis.Headers(response.headers)
  // The base path itself maps to the mount root without a trailing slash.
  const path =
    resolved.pathname === base || resolved.pathname.startsWith(`${base}/`)
      ? resolved.pathname.slice(base.length)
      : undefined
  // A path outside the service's base URL, or one with an empty segment the proxy would drop
  // before forwarding it, has no address on the proxy.
  if (path !== undefined && !path.includes('//'))
    headers.set('location', `${mountPath}${path}${resolved.search}${resolved.hash}`)
  else headers.delete('location')

  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
}

/** Uses the same canonical upstream base for delivery and replay scope. */
function normalizeBaseUrl(target: string | URL): URL {
  const url = new URL(target)
  url.pathname = url.pathname.replace(/\/+$/, '')
  return url
}
