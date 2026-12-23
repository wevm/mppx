import type * as Discovery from '../discovery/Discovery.js'
import * as Metadata from '../discovery/internal/Metadata.js'

/** A proxied upstream service with route definitions and optional request/response hooks. */
export type Service = {
  /** Base URL of the upstream service (e.g. `'https://api.openai.com'`). */
  baseUrl: string
  /** Free-form service categories for discovery metadata. */
  categories?: string[] | undefined
  /** Short description of the service. */
  description?: string | undefined
  /** Structured service documentation links for discovery metadata. */
  docs?: Docs | undefined
  /** Unique identifier used as the URL prefix (e.g. `'openai'` → `/{id}/...`). */
  id: string
  /** Handles failed upstream attempts before the proxy returns a response. Retries do not re-verify payment. */
  onUpstreamError?: UpstreamErrorHandler | undefined
  /** Hook to modify the upstream request before sending (e.g. inject auth headers). */
  rewriteRequest?: ((req: Request, ctx: Context) => Request | Promise<Request>) | undefined
  /** Hook to modify the upstream response before returning to the client. */
  rewriteResponse?: ((res: Response, ctx: Context) => Response | Promise<Response>) | undefined
  /** Map of route patterns to endpoint handlers. */
  routes: EndpointMap
  /** Human-readable title for the service (e.g. `'OpenAI'`). */
  title?: string | undefined
}

export type Docs = {
  apiReference?: string | undefined
  homepage?: string | undefined
  llms?: string | undefined
}

/**
 * An endpoint definition.
 *
 * - `IntentHandler` — payment required, calls the handler to issue a 402 challenge or verify payment.
 * - `EndpointConfig` — `{ pay, options, summary, requestBody }` (paid) or `{ free: true, options, summary, requestBody }` (free).
 * - `true` — free passthrough, no payment required, rewriteRequest is applied.
 */
export type Endpoint = IntentHandler | EndpointConfig | true

/**
 * An endpoint definition with per-endpoint config overrides and discovery metadata.
 *
 * @example
 * ```ts
 * routes: {
 *   'POST /v1/search': {
 *     pay: mppx.charge({ amount: '0.01' }),
 *     summary: 'Search the web',
 *     requestBody: {
 *       content: { 'application/json': { schema: { type: 'object' } } },
 *     },
 *   },
 *   'GET /v1/status': { free: true, summary: 'Service status' },
 * }
 * ```
 */
export type EndpointConfig = EndpointMetadata &
  (
    | {
        /** Payment handler. */
        pay: IntentHandler
        free?: undefined
      }
    | {
        /** Free passthrough route, declared explicitly so a missing handler never means free. */
        free: true
        pay?: undefined
      }
  )

/** Per-endpoint config and discovery metadata shared by paid and free endpoint objects. */
export type EndpointMetadata = {
  /** Leaves the route out of `/openapi.json`. The route still serves requests. */
  hidden?: boolean | undefined
  /**
   * Discovery offers emitted in `/openapi.json` instead of the ones derived from the payment
   * handler, for a handler whose price depends on the request. Omit `amount` for a price computed
   * per request; discovery publishes it as `null`. The handler's 402 Challenge stays authoritative.
   */
  offers?: readonly Discovery.PaymentOffer[] | undefined
  /** Per-endpoint config overrides passed to request hooks via `ctx`. */
  options?: EndpointOptions | undefined
  /** OpenAPI parameter objects emitted in `/openapi.json`. */
  parameters?: readonly Record<string, unknown>[] | undefined
  /** OpenAPI request body object emitted in `/openapi.json`. */
  requestBody?: Record<string, unknown> | undefined
  /** Short summary emitted in `/openapi.json`. */
  summary?: string | undefined
}

/** Map of `"METHOD /pattern"` keys to endpoint definitions. */
export type EndpointMap<routes extends string = string> = Partial<Record<routes, Endpoint>> &
  Record<string & {}, Endpoint>

/** Per-endpoint configuration overrides (e.g. `{ apiKey: 'sk-...' }`). */
export type EndpointOptions = {
  [key: string]: unknown
}

/** A function that handles the mppx payment flow for a request. */
export type IntentHandler = (input: Request) => Promise<IntentResult>

/** Result of an intent handler — either a 402 challenge or a 200 with receipt attachment. */
export type IntentResult =
  | { challenge: Response; status: 402 }
  | { status: 200; withReceipt: <response>(response: response) => response }

/** Context passed to `rewriteRequest`/`rewriteResponse` hooks, including any per-endpoint options. */
export type Context = {
  request: Request
  service: Service
  upstreamPath: string
} & EndpointOptions

/** Context passed to an upstream error handler after a failed proxy attempt. */
export type UpstreamErrorContext = Context & {
  /** One-based upstream attempt number. */
  attempt: number
  /** Error thrown while preparing or sending the request. Undefined for HTTP error responses. */
  error: unknown | undefined
  /** Non-2xx upstream response. Undefined when the attempt threw. */
  response: Response | undefined
  /** Rewritten request sent to the upstream service. */
  upstreamRequest: Request
}

/** Action returned by an upstream error handler. */
export type UpstreamErrorAction =
  | {
      /** Wait this many milliseconds before retrying. */
      delay?: number | undefined
      retry: true
    }
  | {
      /** Optional response to return instead of the original failure. */
      response?: Response | undefined
      retry: false
    }

/**
 * Handles a non-2xx upstream response or thrown request error.
 *
 * This hook runs before the response is returned. It cannot observe failures
 * from a streaming body after response headers have been sent.
 */
export type UpstreamErrorHandler<options = unknown> = (
  context: UpstreamErrorContext & Partial<Omit<options & {}, 'onUpstreamError' | 'routes'>>,
) => UpstreamErrorAction | Promise<UpstreamErrorAction>

export type From<
  options extends {
    routes: string
  },
> = {
  routes: EndpointMap<options['routes']>
} & Omit<options, 'onUpstreamError' | 'routes'> & {
    onUpstreamError?: UpstreamErrorHandler<options> | undefined
  }

/**
 * Creates a service definition.
 *
 * @example
 * ```ts
 * Service.from('my-api', {
 *   baseUrl: 'https://api.example.com',
 *   bearer: 'sk-...',
 *   routes: {
 *     'POST /v1/generate': mppx.charge({ amount: '0.01' }),
 *     'GET /v1/status': true,
 *   },
 * })
 * ```
 */
export function from<options = unknown>(id: string, config: from.Config<options>): Service {
  const rewriteFromConfig = resolveRewriteRequest(config)
  return {
    baseUrl: config.baseUrl,
    categories: config.categories,
    description: config.description,
    docs: resolveDocs(config),
    id,
    onUpstreamError: config.onUpstreamError as Service['onUpstreamError'],
    routes: config.routes,
    title: config.title,
    rewriteRequest: config.rewriteRequest
      ? rewriteFromConfig
        ? async (req, ctx) => {
            req = await rewriteFromConfig(req, ctx)
            return (config.rewriteRequest as Service['rewriteRequest'])!(req, ctx)
          }
        : (config.rewriteRequest as Service['rewriteRequest'])
      : rewriteFromConfig,
  }
}

export declare namespace from {
  export type Config<options = unknown> = {
    /** Base URL of the upstream service. */
    baseUrl: string
    /** Shorthand: inject `Authorization: Bearer {token}` header. */
    bearer?: string | undefined
    /** Free-form service categories for discovery metadata. */
    categories?: string[] | undefined
    /** Short description of the service. */
    description?: string | undefined
    /** Structured service documentation links for discovery metadata. */
    docs?: Docs | undefined
    /** Shorthand: inject custom headers. */
    headers?: Record<string, string> | undefined
    /** Documentation URL for the service. String for a static base URL, or a function receiving an optional endpoint pattern. */
    docsLlmsUrl?:
      | string
      | ((options: { route?: string | undefined }) => string | undefined)
      | undefined
    /** Shorthand: full request mutation function. Takes priority over `bearer`/`headers`. */
    mutate?: ((req: Request) => Request | Promise<Request>) | undefined
    /** Handles failed upstream attempts before the proxy returns a response. Retries do not re-verify payment. */
    onUpstreamError?: UpstreamErrorHandler<options> | undefined
    /** Hook to modify the upstream request. Receives typed per-endpoint options via `ctx`. */
    rewriteRequest?:
      | ((req: Request, ctx: Context & Partial<options & {}>) => Request | Promise<Request>)
      | undefined
    /** Map of route patterns to endpoint definitions. */
    routes: EndpointMap
    /** Human-readable title for the service. */
    title?: string | undefined
  }
}

export { from as custom }

function resolveRewriteRequest(
  config: from.Config,
): ((req: Request, ctx: Context) => Request | Promise<Request>) | undefined {
  if (config.mutate) {
    const mutate = config.mutate
    return (req, ctx) => {
      const options = ctx as Partial<from.Config>
      const m = options.mutate ?? mutate
      return m(req)
    }
  }
  if (config.bearer) {
    const bearer = config.bearer
    return (req, ctx) => {
      const options = ctx as Partial<from.Config>
      req.headers.set('Authorization', `Bearer ${options.bearer ?? bearer}`)
      return req
    }
  }
  if (config.headers) {
    const headers = config.headers
    return (req, ctx) => {
      const options = ctx as Partial<from.Config>
      const h = options.headers ?? headers
      for (const [name, value] of Object.entries(h)) req.headers.set(name, value)
      return req
    }
  }
  return undefined
}

/** Renders an llms.txt markdown string for a list of services. */
export function toLlmsTxt(
  services: Service[],
  options?: {
    description?: string | undefined
    openApiPath?: string | undefined
    title?: string | undefined
  },
): string {
  const lines: string[] = [
    `# ${options?.title ?? 'API Proxy'}`,
    '',
    `> ${options?.description ?? 'Paid API proxy powered by [Machine Payments Protocol](https://mpp.tempo.xyz).'}`,
    '',
  ]

  if (services.length === 0) return lines.join('\n')

  lines.push('## Services', '')
  for (const s of services) {
    const label = s.title ?? s.id
    const desc = s.description ? `: ${s.description}` : ''
    lines.push(`- ${label}${desc}`)
  }
  lines.push('', `[OpenAPI discovery](${options?.openApiPath ?? '/openapi.json'})`)

  return lines.join('\n')
}

/** Extracts per-endpoint options from an endpoint definition. */
export function getOptions(endpoint: Endpoint): EndpointOptions | undefined {
  if (typeof endpoint === 'object' && endpoint !== null) return endpoint.options
  return undefined
}

/**
 * Returns the payment handler of an endpoint, or `undefined` for a route declared free (`true` or
 * `{ free: true }`). Throws for anything else, such as `{ pay: undefined }`, so a missing handler
 * fails closed instead of proxying for free with the service's credentials.
 */
export function getHandler(endpoint: Endpoint): IntentHandler | undefined {
  if (typeof endpoint === 'function') return endpoint
  if (endpoint === true) return undefined
  if (typeof endpoint === 'object' && endpoint !== null) {
    if (typeof endpoint.pay === 'function') return endpoint.pay
    if (endpoint.free === true && endpoint.pay === undefined) return undefined
  }
  throw new Error('Invalid proxy endpoint: expected a payment handler, `true` or `{ free: true }`.')
}

/** Derives discovery payment metadata from an explicitly priced endpoint handler. */
export function paymentOf(endpoint: Endpoint): Record<string, unknown> | null {
  const handler = getHandler(endpoint)
  if (handler && typeof endpoint === 'object' && endpoint.offers?.length)
    return { offers: endpoint.offers.map((offer) => ({ ...offer, amount: offer.amount ?? null })) }
  if (!handler || !('_internal' in handler)) return null
  const metadata = handler._internal as Metadata.Metadata | undefined
  if (!metadata) return null
  if (Metadata.isComposed(metadata))
    return { offers: Metadata.offers(metadata).map(Metadata.paymentOffer) }
  return Metadata.paymentOffer(metadata)
}

function resolveDocs(config: from.Config): Docs | undefined {
  if (config.docs) {
    return {
      ...config.docs,
      ...(config.docs.llms ? {} : { llms: resolveLlmsFromLegacy(config.docsLlmsUrl) }),
    }
  }
  const llms = resolveLlmsFromLegacy(config.docsLlmsUrl)
  return llms ? { llms } : undefined
}

function resolveLlmsFromLegacy(
  input: string | ((options: { route?: string | undefined }) => string | undefined) | undefined,
): string | undefined {
  if (!input) return undefined
  if (typeof input === 'string') return input
  return input({}) ?? undefined
}
