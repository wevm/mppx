import { isDeepStrictEqual } from 'node:util'

import { Bytes, Hash } from 'ox'
import { getAddress } from 'viem'

import * as BodyDigest from '../../BodyDigest.js'
import * as Challenge from '../../Challenge.js'
import type * as Credential from '../../Credential.js'
import * as Credential_ from '../../Credential.js'
import { VerificationFailedError } from '../../Errors.js'
import * as Types from '../../evm/Types.js'
import * as ChallengeMeta from '../../internal/challengeMeta.js'
import * as x402_Header from '../../internal/x402/Header.js'
import * as Siwx from '../../internal/x402/Siwx.js'
import * as x402_Types from '../../internal/x402/Types.js'
import * as PaymentRequest from '../../PaymentRequest.js'
import * as Scope from '../../server/internal/scope.js'
import * as ServerTransport from '../../server/Transport.js'
import * as x402_RouteBinding from '../internal/RouteBinding.js'
import * as x402_TempoSettlement from '../internal/TempoSettlement.js'
import * as x402_Facilitator from './Facilitator.js'

const pendingX402Credential = Symbol('mppx.evm.pendingX402Credential')
const x402Credential = Symbol('mppx.evm.x402Credential')
const x402PaymentPayload = Symbol('mppx.evm.x402PaymentPayload')
const mppxExtensionKey = 'mppx'
const mppxRouteBindingSchema = {
  additionalProperties: false,
  properties: {
    [Scope.reservedMetaKey]: { type: 'string' },
    digest: { type: 'string' },
    method: { type: 'string' },
    nonce: { type: 'string' },
    opaque: { type: 'string' },
  },
  required: ['method'],
  type: 'object',
}

export type Options = {
  /**
   * x402 extensions to declare in every `PAYMENT-REQUIRED`, such as a Bazaar discovery
   * declaration (`bazaar`). Clients echo them in the payment payload, which reaches the
   * facilitator. They can't override the `mppx` route binding or `sign-in-with-x`.
   */
  extensions?: x402_Types.Extensions | undefined
  /**
   * Extra fields added to every x402 payment requirement's `extra`, for facilitators that read
   * their own keys there. They can't override `assetTransferMethod`, `name` or `version`.
   */
  extra?: Record<string, unknown> | undefined
  /**
   * Headers to send with each request to a URL `facilitator`, such as an API key: a flat record,
   * or an object keyed by `verify`, `settle` and `supported`; a function is called before every
   * request. A `{ url, headers }` facilitator's own `headers` win.
   */
  headers?: x402_Types.FacilitatorConfig['headers']
  /**
   * Facilitator used for x402-compatible settlement: a base URL, a `{ url, headers }`
   * config (the shape `@x402/core`'s `HTTPFacilitatorClient` takes) for one that needs
   * authentication, or a client.
   */
  facilitator?: string | x402_Types.FacilitatorConfig | x402_Types.Facilitator | undefined
  /** Fetch implementation used for facilitator RPCs. */
  fetch?: typeof globalThis.fetch | undefined
  /** Maximum time in seconds allowed for x402-compatible payment completion. @default 300 */
  maxTimeoutSeconds?: number | undefined
  /**
   * How a route-scoped charge binds an x402 credential to its route.
   *
   * - `'resource'` — accept either binding. A credential carrying
   *   `extensions.mppx` is verified in full, including the route-bound nonce; one
   *   without it is bound the way x402 itself binds, by comparing the echoed
   *   `resource` and `accepted`. Any spec-compliant client can pay a scoped route.
   * - `'required'` — every credential must carry `extensions.mppx` and the
   *   route-bound nonce. Only clients that implement mppx's binding can pay:
   *   stock x402 clients such as `@x402/fetch` and purl get a 402 on scoped
   *   routes, and the server logs a one-time warning naming this option.
   *
   * `'resource'` is weaker for clients that don't bind: `resource` sits outside
   * the EIP-3009 signature, so a holder of a valid payload could re-present it at
   * another route with identical `accepted`. It prevents honest cross-route reuse
   * and client bugs, not an active attacker. A Challenge with a body digest
   * needs `extensions.mppx` either way: x402 itself binds no request body.
   *
   * @default 'required'
   */
  routeBinding?: RouteBindingMode | undefined
  /**
   * Accepts x402 `sign-in-with-x` (SIWX) proofs: a wallet that signs the 402's
   * challenge, and that `grant` approves, gets the resource without paying.
   */
  siwx?: Siwx.ServerOptions | undefined
}

/** How a route-scoped charge binds an x402 credential to its route. */
export type RouteBindingMode = 'required' | 'resource'

export type ResolvedOptions = {
  authorization: Types.AuthorizationConfig
  extensions?: x402_Types.Extensions | undefined
  extra?: Record<string, unknown> | undefined
  facilitator?: x402_Types.Facilitator | undefined
  maxTimeoutSeconds: number
  routeBinding: RouteBindingMode
  siwx?: Siwx.ServerOptions | undefined
}

export type Path = {
  credentialHeaders: readonly string[]
  bindCredential: NonNullable<ServerTransport.Http['bindCredential']>
  getCredential: ServerTransport.Http['getCredential']
  matchCredential: NonNullable<ServerTransport.Http['matchCredential']>
  respondChallenge: (
    options: Parameters<ServerTransport.Http['respondChallenge']>[0],
    response?: Response | undefined,
  ) => Response | Promise<Response>
  respondReceipt: (
    options: Parameters<ServerTransport.Http['respondReceipt']>[0],
    response: Response,
  ) => Response
}

/** Resolves optional x402 compatibility options for an EVM charge. */
export function resolveOptions(parameters: {
  authorization: Types.AuthorizationConfig
  options?: Options | undefined
}): ResolvedOptions {
  return {
    authorization: parameters.authorization,
    ...(parameters.options?.extensions ? { extensions: parameters.options.extensions } : {}),
    ...(parameters.options?.extra
      ? {
          // Normalize to the JSON the challenge carries, so credentials echoing it match exactly.
          extra: JSON.parse(JSON.stringify(parameters.options.extra)) as Record<string, unknown>,
        }
      : {}),
    ...(parameters.options?.facilitator
      ? { facilitator: resolveFacilitator(parameters.options) }
      : {}),
    maxTimeoutSeconds: parameters.options?.maxTimeoutSeconds ?? 300,
    routeBinding: parameters.options?.routeBinding ?? 'required',
    ...(parameters.options?.siwx ? { siwx: parameters.options.siwx } : {}),
  }
}

/**
 * Facilitators resolved from each x402 options object. `evm({ currencies })` passes one options
 * object to every currency's offer, so they share one facilitator and its `GET /supported` check.
 */
const resolvedFacilitators = new WeakMap<
  Options,
  {
    facilitator: Options['facilitator']
    headers: Options['headers']
    fetch: Options['fetch']
    resolved: x402_Types.Facilitator
  }
>()

function resolveFacilitator(options: Options): x402_Types.Facilitator {
  const cached = resolvedFacilitators.get(options)
  // Reuse only while the options still name the same facilitator, so editing them takes effect.
  if (
    cached &&
    cached.facilitator === options.facilitator &&
    cached.headers === options.headers &&
    cached.fetch === options.fetch
  )
    return cached.resolved
  const resolved = x402_Facilitator.resolve(
    options.facilitator!,
    'EVM authorization x402 requires `facilitator`.',
    { headers: options.headers, fetch: options.fetch },
  )
  resolvedFacilitators.set(options, {
    facilitator: options.facilitator,
    headers: options.headers,
    fetch: options.fetch,
    resolved,
  })
  return resolved
}

/** The `GET /supported` check for each facilitator, shared by every offer that uses it. */
const supportChecks = new WeakMap<x402_Types.Facilitator, (network: string) => Promise<boolean>>()

function sharedSupportCheck(config: ResolvedOptions): (network: string) => Promise<boolean> {
  const facilitator = config.facilitator
  if (!facilitator) return async () => true
  let check = supportChecks.get(facilitator)
  if (!check) {
    check = facilitatorSupportCheck(config)
    supportChecks.set(facilitator, check)
  }
  return check
}

/** Configs already warned about rejecting a stock x402 client, so each warns once. */
const warnedUnboundClient = new WeakSet<ResolvedOptions>()

/** Tells the server, once per method, how to accept stock x402 clients it is rejecting. */
function warnUnboundClient(config: ResolvedOptions) {
  if (warnedUnboundClient.has(config)) return
  warnedUnboundClient.add(config)
  console.warn(
    "mppx: rejected an x402 payment without mppx route binding, as a stock x402 client (such as @x402/fetch or purl) sends. To accept these clients, set `x402: { routeBinding: 'resource' }` on the method (see its docs for the trade-off). This warning is shown once.",
  )
}

/** Creates the x402 wire path for an EVM charge method. */
export function createPath(
  config: ResolvedOptions,
  options: {
    /** Whether the facilitator settles payments, so its `GET /supported` is worth checking. */
    facilitatorSettles?: boolean | undefined
  } = {},
): Path {
  const supportsNetwork = options.facilitatorSettles ? sharedSupportCheck(config) : async () => true
  return {
    credentialHeaders: [x402_Types.paymentSignatureHeader],
    getCredential(request) {
      const paymentSignature = request.headers.get(x402_Types.paymentSignatureHeader)
      if (!paymentSignature) return null
      const paymentPayload = x402_Header.decodePaymentSignature(paymentSignature)

      return markPendingCredential(
        Credential_.from({
          challenge: pendingChallenge(paymentPayload),
          payload: paymentPayload,
        }),
      )
    },

    matchCredential({ input, request }) {
      const paymentSignature = input.headers.get(x402_Types.paymentSignatureHeader)
      if (!paymentSignature) return false
      try {
        const paymentPayload = x402_Header.decodePaymentSignature(paymentSignature)
        return isDeepStrictEqual(
          paymentPayload.accepted,
          toPaymentRequirements(request as Types.ChargeRequest, config),
        )
      } catch {
        return false
      }
    },

    async bindCredential({ challenge, credential, input }) {
      const paymentPayload = parsePaymentPayload(credential.payload)
      if (!paymentPayload) return credential
      if (!isPendingCredential(credential)) return credential
      await assertBodyDigest(challenge, input)

      const request = challenge.request as Types.ChargeRequest
      const paymentRequirements = toPaymentRequirements(request, config)
      if (!isDeepStrictEqual(paymentPayload.accepted, paymentRequirements))
        throw new VerificationFailedError({
          reason: 'x402 payment payload does not match route requirements',
        })

      const expectedResource = { url: input.url }
      const clientNonce = paymentPayload.extensions?.[mppxExtensionKey]?.info.nonce
      const isRouteBound = clientNonce !== undefined
      const routeRequiresBinding =
        challenge.digest !== undefined ||
        (challenge.meta === undefined
          ? challenge.opaque !== undefined
          : ChallengeMeta.routeMeta(challenge.meta) !== undefined)
      // `extensions.mppx` binding is not part of the x402 spec, so a client mppx
      // did not write cannot produce it. Requiring it makes every scoped route —
      // and everything behind `Proxy`, which scopes what it serves — unpayable by
      // third-party wallets. Under 'resource' such a credential falls through to
      // the binding x402 itself defines instead of being rejected outright.
      if (routeRequiresBinding && !isRouteBound && config.routeBinding === 'required') {
        warnUnboundClient(config)
        throw new VerificationFailedError({
          reason:
            'this route accepts only route-bound x402 payments (extensions.mppx), which this client did not send; pay with an mppx client',
        })
      }
      // Only `extensions.mppx` carries the body digest, so no other credential binds the body.
      if (challenge.digest !== undefined && !isRouteBound)
        throw new VerificationFailedError({
          reason: 'x402 payment payload does not bind the request body',
        })

      if (isRouteBound) {
        if (!isDeepStrictEqual(paymentPayload.resource, expectedResource))
          throw new VerificationFailedError({
            reason: 'x402 payment payload resource does not match route resource',
          })

        const expectedExtensions = routeExtensions(challenge, input)
        if (!containsExtensions(paymentPayload.extensions, expectedExtensions))
          throw new VerificationFailedError({
            reason: 'x402 payment payload extensions do not match route binding',
          })
      } else if (routeRequiresBinding) {
        // A scoped route still binds what x402 makes bindable: the resource must
        // be echoed, not merely left out, which is the one thing a scope can ask
        // of a client that doesn't implement mppx's binding. `accepted` was
        // compared above.
        //
        // Only the URL is compared. `ResourceInfo` carries optional descriptive
        // fields that mppx neither advertises nor attaches meaning to, so
        // demanding their absence would reject a client echoing an enriched
        // resource without binding anything in return.
        if (paymentPayload.resource?.url !== expectedResource.url)
          throw new VerificationFailedError({
            reason: 'x402 payment payload resource does not match route resource',
          })
      } else if (
        paymentPayload.resource !== undefined &&
        paymentPayload.resource.url !== expectedResource.url
      )
        throw new VerificationFailedError({
          reason: 'x402 payment payload resource does not match route resource',
        })

      const payload = payloadToAuthorization(paymentPayload)
      if (isRouteBound) {
        const routeNonce = x402_RouteBinding.nonce({
          accepted: paymentRequirements,
          extensions: paymentPayload.extensions!,
          resource: expectedResource,
        })
        // Under the Tempo facilitator's binding the client salts its recipient commitment with the
        // route-bound nonce, so the payload carries the route nonce as its salt.
        const tempoRecipient = x402_TempoSettlement.recipientOf(paymentRequirements)
        const salt =
          'authorization' in paymentPayload.payload
            ? paymentPayload.payload.tempoSettlementSalt
            : undefined
        const expectedNonce = tempoRecipient
          ? salt?.toLowerCase() === routeNonce.toLowerCase()
            ? x402_TempoSettlement.nonce({
                chainId: request.methodDetails.chainId,
                recipient: tempoRecipient,
                salt: routeNonce,
              })
            : undefined
          : routeNonce
        if (payload.nonce.toLowerCase() !== expectedNonce?.toLowerCase())
          throw new VerificationFailedError({
            reason: 'x402 authorization nonce does not match route binding',
          })
      }

      return markCredential(
        Credential_.from({
          challenge,
          payload,
          source: Types.toSource({
            address: getAddress(payload.from),
            chainId: request.methodDetails.chainId,
          }),
        }),
        // The facilitator gets the resource this route advertised when the client left it out,
        // so echoed extensions (a Bazaar declaration) always come with the URL they describe.
        {
          ...paymentPayload,
          resource: facilitatorResource(paymentPayload.resource ?? expectedResource),
        },
      )
    },

    async respondChallenge(options, response) {
      if (!response) throw new Error('x402 path requires a base challenge response.')
      // A rejection without a Challenge (403, or 400 for more than one credential) gets no offer.
      if (!response.headers.has('WWW-Authenticate')) return response
      const headers = new Headers(response.headers)
      const request = options.challenge.request as Types.ChargeRequest
      // Withhold only the x402 offer: the MPP offer and any composed offers still go out. A route
      // with SIWX keeps it, since this header is the only place its sign-in challenge goes.
      if (!config.siwx && !(await supportsNetwork(toPaymentRequirements(request, config).network)))
        return response
      headers.set(
        x402_Types.paymentRequiredHeader,
        x402_Header.encodePaymentRequired({
          accepts: [toPaymentRequirements(request, config)],
          error:
            options.error?.message ?? `${x402_Types.paymentSignatureHeader} header is required`,
          extensions: {
            ...config.extensions,
            ...routeExtensions(options.challenge, options.input),
            ...(config.siwx
              ? {
                  [Siwx.extensionKey]: Siwx.createExtension({
                    chainId: request.methodDetails.chainId,
                    origin: config.siwx.origin,
                    url: options.input.url,
                  }),
                }
              : {}),
          },
          resource: { url: options.input.url },
          x402Version: 2,
        }),
      )
      return new Response(response.body, {
        headers,
        status: response.status,
        statusText: response.statusText,
      })
    },

    respondReceipt(options, response) {
      if (!options.input.headers.has(x402_Types.paymentSignatureHeader)) return response

      const payload = Types.AuthorizationPayloadSchema.parse(options.credential.payload)
      const request = options.credential.challenge.request as Types.ChargeRequest
      const headers = new Headers(response.headers)
      headers.set(
        x402_Types.paymentResponseHeader,
        x402_Header.encodePaymentResponse({
          network: Types.networkOf(request.methodDetails.chainId),
          payer: payload.from,
          success: true,
          transaction: options.receipt.reference,
          ...(options.receipt.extensions ? { extensions: options.receipt.extensions } : {}),
        }),
      )
      return new Response(response.body, {
        headers,
        status: response.status,
        statusText: response.statusText,
      })
    },
  }
}

/**
 * How long a `GET /supported` answer that omits a network, or a check that failed, is remembered
 * before asking again.
 */
const supportCheckTtlMs = 60_000
/** How long to wait for `GET /supported` before offering without the check. */
const supportedTimeoutMs = 5_000

/**
 * Checks, before offering x402 on a network, that the facilitator lists `exact` x402 v2 payments
 * on it in `GET /supported`. Otherwise a misconfigured server, such as a mainnet charge on a
 * testnet facilitator, would offer payments that fail only after the buyer has signed. An
 * unsupported network withholds the x402 offer and logs why. A facilitator without
 * `supported()`, or a `GET /supported` that fails, times out or returns something unreadable,
 * never blocks the offer. Both outcomes are remembered for a minute, so a facilitator outage
 * costs at most one wait a minute rather than one on every 402.
 */
function facilitatorSupportCheck(config: ResolvedOptions): (network: string) => Promise<boolean> {
  const supportedNetworks = new Set<string>()
  const unsupportedUntil = new Map<string, number>()
  const uncheckedUntil = new Map<string, number>()
  const pending = new Map<string, Promise<boolean>>()

  async function ask(network: string): Promise<boolean> {
    const facilitator = config.facilitator!
    let timer: Parameters<typeof clearTimeout>[0]
    try {
      const response = await Promise.race([
        facilitator.supported!(),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(resolve, supportedTimeoutMs)
        }),
      ])
      if (!response || !Array.isArray(response.kinds)) {
        uncheckedUntil.set(network, Date.now() + supportCheckTtlMs)
        return true
      }
      const networks = response.kinds
        .filter((kind) => kind?.scheme === 'exact' && kind.x402Version === 2)
        .map((kind) => kind.network)
      if (networks.includes(network)) {
        supportedNetworks.add(network)
        return true
      }
      unsupportedUntil.set(network, Date.now() + supportCheckTtlMs)
      console.error(
        `mppx: the x402 facilitator does not support exact payments on ${network}, so routes on it offer no x402 payment. It supports: ${networks.join(', ') || 'none'}.`,
      )
      return false
    } catch {
      uncheckedUntil.set(network, Date.now() + supportCheckTtlMs)
      return true
    } finally {
      clearTimeout(timer)
    }
  }

  return async (network) => {
    if (!config.facilitator?.supported || supportedNetworks.has(network)) return true
    if ((unsupportedUntil.get(network) ?? 0) > Date.now()) return false
    if ((uncheckedUntil.get(network) ?? 0) > Date.now()) return true
    let answer = pending.get(network)
    if (!answer) {
      answer = ask(network).finally(() => pending.delete(network))
      pending.set(network, answer)
    }
    return answer
  }
}

/** Settles a verified EVM authorization through an x402 facilitator. */
export function settleWithFacilitator(parameters: ResolvedOptions): SettleWithFacilitator {
  const { facilitator } = parameters
  if (!facilitator) throw new Error('EVM authorization x402 requires `facilitator`.')

  return async (authorization) => {
    const { paymentPayload, paymentRequirements } = facilitatorPayment(parameters, authorization)
    const settled = await facilitator.settle(paymentPayload, paymentRequirements)
    if (!settled.success)
      throw new VerificationFailedError({
        reason: x402_Types.failureReason(settled.errorReason, 'EVM facilitator settlement failed'),
      })

    return {
      ...(settled.extensions ? { extensions: settled.extensions } : {}),
      reference: settled.transaction,
    }
  }
}

/** Checks an EVM authorization with the facilitator without settling it. */
export async function verifyWithFacilitator(
  parameters: ResolvedOptions,
  authorization: Parameters<SettleWithFacilitator>[0],
): Promise<void> {
  const { facilitator } = parameters
  if (!facilitator) throw new Error('EVM authorization x402 requires `facilitator`.')
  const { paymentPayload, paymentRequirements } = facilitatorPayment(parameters, authorization)
  const verified = await facilitator.verify(paymentPayload, paymentRequirements)
  if (!verified.isValid)
    throw new VerificationFailedError({
      reason: x402_Types.failureReason(verified.invalidReason, 'EVM facilitator verify failed'),
    })
}

function facilitatorPayment(
  parameters: ResolvedOptions,
  { credential, payload, request }: Parameters<SettleWithFacilitator>[0],
) {
  const paymentRequirements = toPaymentRequirements(request, parameters)
  // Facilitators read the client's `extensions` and `resource` (Bazaar catalogs resources
  // from them), so forward them as `@x402/core` servers do. A SIWX proof is checked here, not by
  // the facilitator, and its echoed `uri` holds the request query string, so it stays here.
  const {
    extensions: echoed,
    payload: echoedPayload,
    resource,
  } = (credential as { [x402PaymentPayload]?: x402_Types.PaymentPayload })[x402PaymentPayload] ?? {}
  // The Tempo facilitator recomputes the buyer's recipient commitment from this salt.
  const salt =
    echoedPayload && 'authorization' in echoedPayload
      ? echoedPayload.tempoSettlementSalt
      : undefined
  const { [Siwx.extensionKey]: _siwx, ...forwarded } = echoed ?? {}
  const extensions = Object.keys(forwarded).length > 0 ? forwarded : undefined
  const paymentPayload: x402_Types.PaymentPayload = {
    accepted: paymentRequirements,
    ...(extensions ? { extensions } : {}),
    payload: {
      authorization: {
        from: payload.from,
        nonce: payload.nonce,
        to: payload.to,
        validAfter: payload.validAfter,
        validBefore: payload.validBefore,
        value: payload.value,
      },
      signature: payload.signature,
      ...(salt ? { [x402_TempoSettlement.saltKey]: salt } : {}),
    },
    ...(resource ? { resource } : {}),
    x402Version: 2,
  }
  return { paymentPayload, paymentRequirements }
}

export type SettleWithFacilitator = (parameters: {
  credential: Credential.Credential<Types.AuthorizationPayload>
  payload: Types.AuthorizationPayload
  request: Types.ChargeRequest
  source: ReturnType<typeof Types.toSource>
}) => Promise<{
  extensions?: Record<string, unknown> | undefined
  reference: string
  timestamp?: string | undefined
}>

/** Returns whether a credential was converted from an x402 payment payload. */
export function isCredential(credential: Credential.Credential): boolean {
  return (credential as { [x402Credential]?: true })[x402Credential] === true
}

/** Returns whether a credential was parsed from the x402 payment header. */
export function isPendingCredential(credential: Credential.Credential): boolean {
  return (credential as { [pendingX402Credential]?: true })[pendingX402Credential] === true
}

/** Converts a native EVM charge request to x402 exact payment requirements. */
export function toPaymentRequirements(
  request: Types.ChargeRequest,
  config: Pick<ResolvedOptions, 'authorization' | 'extra' | 'maxTimeoutSeconds'>,
): x402_Types.PaymentRequirements {
  return {
    amount: request.amount,
    asset: request.currency,
    extra: {
      ...config.extra,
      assetTransferMethod: Types.eip3009,
      name: config.authorization.name,
      version: config.authorization.version,
    },
    maxTimeoutSeconds: config.maxTimeoutSeconds,
    network: Types.networkOf(request.methodDetails.chainId),
    payTo: request.recipient,
    scheme: 'exact',
  }
}

function parsePaymentPayload(payload: unknown): x402_Types.PaymentPayload | undefined {
  const parsed = x402_Types.PaymentPayloadSchema.safeParse(payload)
  return parsed.success ? parsed.data : undefined
}

/** Converts an x402 EIP-3009 payment payload to the native EVM authorization payload. */
export function payloadToAuthorization(
  paymentPayload: x402_Types.PaymentPayload,
): Types.AuthorizationPayload {
  if (!('authorization' in paymentPayload.payload))
    throw new VerificationFailedError({
      reason: 'EVM charge only supports x402 EIP-3009 authorization payloads',
    })

  return Types.AuthorizationPayloadSchema.parse({
    ...paymentPayload.payload.authorization,
    signature: paymentPayload.payload.signature,
    type: 'authorization',
  })
}

function pendingChallenge(paymentPayload: x402_Types.PaymentPayload) {
  // The route challenge is built after request normalization in bindCredential().
  // Until then, this deterministic local ID only carries the x402 payload through
  // the standard credential pipeline; it is never HMAC-verified.
  return Challenge.from({
    id: pendingChallengeId(paymentPayload),
    intent: Types.chargeIntent,
    method: Types.paymentMethod,
    realm: 'x402',
    request: paymentPayload.accepted,
  })
}

function pendingChallengeId(paymentPayload: x402_Types.PaymentPayload): string {
  const hash = Hash.sha256(Bytes.fromString(JSON.stringify(paymentPayload)), { as: 'Hex' })
  return `${x402_Types.syntheticChallengeIdPrefix}${hash}`
}

function routeExtensions(challenge: Challenge.Challenge, input: Request): x402_Types.Extensions {
  const binding: Record<string, unknown> = { method: input.method }
  const scope = Scope.read(challenge.meta)
  if (scope !== undefined) binding[Scope.reservedMetaKey] = scope
  if (challenge.digest !== undefined) binding.digest = challenge.digest
  const meta = ChallengeMeta.routeMeta(challenge.meta)
  const opaque =
    challenge.meta === undefined
      ? challenge.opaque
      : meta
        ? PaymentRequest.serialize(meta)
        : undefined
  if (opaque !== undefined) binding.opaque = opaque
  return {
    [mppxExtensionKey]: {
      info: binding,
      schema: mppxRouteBindingSchema,
    },
  }
}

function containsExtensions(
  actual: x402_Types.Extensions | undefined,
  expected: x402_Types.Extensions,
): boolean {
  if (!actual) return false
  return Object.entries(expected).every(([key, expectedExtension]) => {
    const actualExtension = actual[key]
    return (
      actualExtension !== undefined &&
      isDeepStrictEqual(actualExtension.schema, expectedExtension.schema) &&
      isDeepStrictEqual(stripClientNonce(actualExtension.info), expectedExtension.info)
    )
  })
}

function stripClientNonce(info: Record<string, unknown>): Record<string, unknown> {
  const { nonce, ...rest } = info
  if (nonce !== undefined && typeof nonce !== 'string') return info
  return rest
}

async function assertBodyDigest(challenge: Challenge.Challenge, input: Request): Promise<void> {
  if (input.body === null || challenge.digest === undefined) return
  let body: Uint8Array
  try {
    // Compare the request's own bytes: text() would replace invalid UTF-8 and drop a BOM.
    body = new Uint8Array(await input.clone().arrayBuffer())
  } catch {
    throw new VerificationFailedError({
      reason: 'x402 payment cannot bind streaming request body',
    })
  }
  if (!BodyDigest.verify(challenge.digest as BodyDigest.BodyDigest, body))
    throw new VerificationFailedError({
      reason: 'x402 payment body digest mismatch',
    })
}

function markPendingCredential<const credential extends Credential.Credential>(
  credential: credential,
): credential {
  Object.defineProperty(credential, pendingX402Credential, {
    enumerable: true,
    value: true,
  })
  return credential
}

/**
 * The resource as forwarded to the facilitator: the request URL without its query string or
 * fragment, which identify one request rather than the resource and stay on this server.
 */
function facilitatorResource(resource: x402_Types.ResourceInfo): x402_Types.ResourceInfo {
  const url = new URL(resource.url)
  url.search = ''
  url.hash = ''
  return { ...resource, url: url.toString() }
}

function markCredential<const credential extends Credential.Credential>(
  credential: credential,
  paymentPayload: x402_Types.PaymentPayload,
): credential {
  Object.defineProperty(credential, x402Credential, {
    enumerable: true,
    value: true,
  })
  Object.defineProperty(credential, x402PaymentPayload, {
    enumerable: true,
    value: paymentPayload,
  })
  return credential
}
