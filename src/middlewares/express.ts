import type {
  Express,
  Request as ExpressRequest,
  Response as ExpressResponse,
  NextFunction,
  RequestHandler,
} from 'express'

import { generate, type GenerateConfig, type RouteConfig } from '../discovery/OpenApi.js'
import * as Host from '../server/internal/host.js'
import * as Scope from '../server/internal/scope.js'
import * as Mppx_core from '../server/Mppx.js'
import * as ExpressAdapter from './internal/express.js'
import * as Mppx_internal from './internal/mppx.js'

export * from '../server/Methods.js'

export namespace Mppx {
  /**
   * Creates an Express-aware payment handler where each intent
   * returns an Express `RequestHandler`.
   *
   * @example
   * ```ts
   * import express from 'express'
   * import { Store } from 'mppx'
   * import { Mppx, tempo } from 'mppx/express'
   *
   * const app = express()
   * // Store.memory() covers one instance; share an atomic store across instances in production.
   * const mppx = Mppx.create({ methods: [tempo({ store: Store.memory() })] })
   *
   * app.get('/premium', mppx.charge({ amount: '1' }), (req, res) => {
   *   res.json({ data: 'paid content' })
   * })
   * ```
   */
  export function create<const methods extends Mppx_core.Methods>(
    config: Mppx_core.create.Config<methods> & AdapterOptions,
  ): Mppx_internal.Wrap<Mppx_core.Mppx<methods>, RequestHandler> {
    return Mppx_internal.wrap(Mppx_core.create(config), (method, options) =>
      payment(method, options, config),
    )
  }
}

/** Optional ingress validation shared by Express payment handlers. */
export type AdapterOptions = {
  /** Exact incoming hosts, including ports. Treat the list as immutable; replace the array to change it. Required for signed identity requests unless a fixed Node host is configured; an empty list rejects all hosts. Configure trusted ingress to enforce the same list. */
  allowedHosts?: readonly string[] | undefined
}

/**
 * Express middleware that gates a route behind a payment intent.
 *
 * Returns a 402 challenge if no valid credential is provided,
 * otherwise attaches a `Payment-Receipt` header to the response.
 *
 * mppx sees the original request target (`req.originalUrl`) and, when the app keeps them,
 * the raw body bytes: `req.rawBody` or a `Buffer` or string body. A route with `digest`, or an
 * identity signature that covers the body, needs those raw bytes: a parsed JSON or form body is
 * serialized again and may not match what the client sent, so mppx doesn't hash it: a signature
 * over the body refuses such a request with a 500, and a `digest` offer is left out of a
 * composed route's Challenges or, as the only offer, answers with a 500. Keep the raw bytes with
 * `express.raw()` or a body parser's `verify` callback:
 *
 * ```ts
 * app.use(express.json({ verify: (req, _res, buf) => { (req as any).rawBody = buf } }))
 * ```
 *
 * @example
 * ```ts
 * import express from 'express'
 * import { Store } from 'mppx'
 * import { Mppx } from 'mppx/server'
 * import { payment } from 'mppx/express'
 *
 * // Store.memory() covers one instance; share an atomic store across instances in production.
 * const mppx = Mppx.create({ methods: [tempo({ store: Store.memory() })] })
 *
 * const app = express()
 * app.get('/premium', payment(mppx.charge, { amount: '1' }), (req, res) => {
 *   res.json({ data: 'paid content' })
 * })
 * ```
 */
const afterHandlerUnsupported =
  "mppx/express doesn't support settle: 'after-handler'. Use Hono or Next.js, or call withReceipt() with the handler's response."

export function payment<const intent extends Mppx_internal.AnyMethodFn>(
  intent: intent,
  options: intent extends (options: infer options) => any ? options : never,
  adapterOptions: AdapterOptions = {},
): RequestHandler {
  return async (req: ExpressRequest, res: ExpressResponse, next: NextFunction) => {
    const protocol = req.protocol.toLowerCase()
    if (
      !Host.isAllowed(req, adapterOptions.allowedHosts, req.get('host')) ||
      (adapterOptions.allowedHosts !== undefined && protocol !== 'http' && protocol !== 'https')
    ) {
      res.status(421).send('Misdirected Request')
      return
    }
    // The core reads the body from `req.body`: without a body parser it would see none and bind
    // nothing, so a route with `digest` fails instead of accepting any body.
    if (
      (options as { digest?: unknown }).digest === true &&
      req.body === undefined &&
      ExpressAdapter.rawBody(req) === undefined &&
      (Number(req.get('content-length')) > 0 || req.get('transfer-encoding') !== undefined)
    ) {
      next(
        new TypeError(
          'A route with `digest` needs the request body: parse it before this handler (for example with express.raw()).',
        ),
      )
      return
    }
    let rawRequest: Request
    try {
      rawRequest = ExpressAdapter.toRequest(req, protocol)
    } catch (error) {
      if (!(error instanceof ExpressAdapter.InvalidRequestTargetError)) throw error
      res.status(400).send('Bad Request')
      return
    }
    const routePath = typeof req.route?.path === 'string' ? req.route.path : req.path
    const request =
      options.scope === undefined && Scope.read(options.meta) === undefined
        ? Scope.attach(rawRequest, `${req.method.toUpperCase()} ${req.baseUrl}${routePath}`)
        : rawRequest
    const result = await intent(options)(request)

    if (result.status === 402) {
      const challenge = result.challenge as Response
      await ExpressAdapter.sendResponse(res, challenge)
      return
    }

    // Express can send the status and headers before the handler finishes, so its response
    // can't decide whether to settle.
    if (Mppx_core.settlesAfterHandler(result)) {
      // Settles nothing and frees the Credential.
      await result.withReceipt(new Response(null, { status: 500 }))
      res.status(500).send(afterHandlerUnsupported)
      return
    }

    const managementResponse = await (async () => {
      try {
        return await (result.withReceipt as () => Response | Promise<Response>)()
      } catch (error) {
        if (Mppx_core.isMissingReceiptResponseError(error)) return null
        throw error
      }
    })()

    if (managementResponse) {
      res.status(managementResponse.status)
      ExpressAdapter.copyHeaders(res, managementResponse.headers)
      if (managementResponse.body === null) {
        res.end()
        return
      }
      res.send(Buffer.from(await managementResponse.arrayBuffer()))
      return
    }

    ExpressAdapter.wrapResponse(res, (response) => result.withReceipt(response), next)

    next()
  }
}

export type DiscoveryConfig = Omit<GenerateConfig, 'routes'> & {
  path?: string
  routes?: RouteConfig[]
}

const discoveryHeaders = { 'Cache-Control': 'public, max-age=300' }

/**
 * Mounts a `GET /openapi.json` route that serves an OpenAPI discovery document.
 */
export function discovery(
  app: Express,
  mppx: { methods: readonly Mppx_internal.AnyServer[]; realm: string },
  config: DiscoveryConfig = {},
): void {
  const mountPath = config.path ?? '/openapi.json'

  const cached = JSON.stringify(
    generate(mppx, {
      ...(config.info ? { info: config.info } : {}),
      routes: config.routes ?? [],
      ...(config.serviceInfo ? { serviceInfo: config.serviceInfo } : {}),
    }),
  )

  app.get(mountPath, (_req: ExpressRequest, res: ExpressResponse) => {
    res.setHeader('Cache-Control', discoveryHeaders['Cache-Control'])
    res.setHeader('Content-Type', 'application/json')
    res.end(cached)
  })
}
