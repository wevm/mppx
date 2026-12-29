import { getAddress, recoverTypedDataAddress } from 'viem'

import type * as Credential from '../../Credential.js'
import * as Currency from '../../Currency.js'
import { VerificationFailedError } from '../../Errors.js'
import * as Method from '../../Method.js'
import * as Receipt from '../../Receipt.js'
import * as ServerTransport from '../../server/Transport.js'
import type * as Store from '../../Store.js'
import * as Siwx from '../../x402/internal/Siwx.js'
import * as X402 from '../../x402/server/EvmCharge.js'
import * as Assets from '../Assets.js'
import * as Methods from '../Methods.js'
import * as Types from '../Types.js'

/**
 * Creates an EVM charge server method.
 *
 * Speaks the native Payment-auth `evm/charge` wire format.
 * Supports non-mutating `validateCredential` checks before settlement through
 * `broadcastCredential`. Validation checks the signature and payment terms, and
 * checks the facilitator when using facilitator-backed settlement. Custom
 * settlers remain responsible for chain-state checks and replay protection.
 */
export function charge(
  parameters: charge.NativeConfig,
): Method.Server<typeof Methods.charge, charge.Defaults, ServerTransport.Http>
export function charge(parameters: charge.NativeConfig): Method.AnyServer {
  Method.assertNoOnPaymentSuccess('evm/charge', parameters)
  const config = resolveConfig(parameters)
  const paths = createPaths(config)
  const transport = httpTransport(paths)

  const server = Method.toServer<typeof Methods.charge, charge.Defaults, typeof transport>(
    Methods.charge,
    {
      ...(config.x402.siwx ? { authorize: siwxAuthorize(config.x402.siwx) } : {}),
      canOffer: parameters.canOffer,
      defaults: {
        chainId: config.chainId,
        currency: config.currency,
        credentialTypes: ['authorization'],
        decimals: config.decimals,
        recipient: config.recipient,
      },
      transport,
      async validate({ credential, envelope }) {
        const payload = credential.payload as Types.AuthorizationPayload
        const request = routeRequest(credential, envelope)
        const chainId = request.methodDetails.chainId
        const isX402Credential = X402.isCredential(credential)

        if (!request.methodDetails.credentialTypes?.includes('authorization')) {
          throw new VerificationFailedError({
            reason: 'EVM authorization credentials are not supported for this challenge',
          })
        }

        if (request.methodDetails.splits?.length) {
          throw new VerificationFailedError({
            reason: 'EVM authorization credentials do not support splits',
          })
        }

        assertAddressEqual(payload.to, request.recipient, 'EVM authorization recipient mismatch')
        if (payload.value !== request.amount)
          throw new VerificationFailedError({ reason: 'EVM authorization amount mismatch' })
        if (!isX402Credential && payload.nonce !== Types.challengeHash(credential.challenge))
          throw new VerificationFailedError({ reason: 'EVM authorization challenge hash mismatch' })
        const now = BigInt(Math.floor(Date.now() / 1000))
        if (BigInt(payload.validAfter) > now)
          throw new VerificationFailedError({ reason: 'EVM authorization is not valid yet' })
        if (BigInt(payload.validBefore) <= now)
          throw new VerificationFailedError({ reason: 'EVM authorization has expired' })

        const signer = await recoverTypedDataAddress({
          domain: Types.authorizationDomain({
            authorization: config.authorization,
            chainId,
            currency: request.currency as `0x${string}`,
          }),
          message: {
            from: getAddress(payload.from),
            nonce: payload.nonce as `0x${string}`,
            to: getAddress(payload.to),
            validAfter: BigInt(payload.validAfter),
            validBefore: BigInt(payload.validBefore),
            value: BigInt(payload.value),
          },
          primaryType: 'TransferWithAuthorization',
          signature: payload.signature as `0x${string}`,
          types: Types.authorizationTypes,
        })
        assertAddressEqual(signer, payload.from, 'EVM authorization signature mismatch')

        const source = Types.toSource({ address: getAddress(payload.from), chainId })
        if (credential.source && credential.source !== source) {
          throw new VerificationFailedError({ reason: 'EVM authorization source mismatch' })
        }

        const authorization = {
          credential,
          payload,
          request,
          source,
        }
        await config.validate?.(authorization)

        const payer = getAddress(payload.from)
        return {
          challenge: credential.challenge,
          credential,
          details: { payer },
          intent: Methods.charge.intent,
          method: Methods.charge.name,
          payer,
          request: request as never,
          source,
        }
      },
      async broadcast({ credential, envelope }) {
        const payload = credential.payload as Types.AuthorizationPayload
        const request = routeRequest(credential, envelope)
        const settled = await config.settle({
          credential,
          payload,
          request,
          source: Types.toSource({
            address: getAddress(payload.from),
            chainId: request.methodDetails.chainId,
          }),
        })

        const extensions = toJsonExtensions(settled.extensions)
        return Receipt.from({
          ...(extensions ? { extensions } : {}),
          method: Types.paymentMethod,
          reference: settled.reference,
          status: 'success',
          timestamp: settled.timestamp ?? new Date().toISOString(),
        })
      },
    },
  )
  // `settle: 'after-handler'` runs the handler before settling, so it needs the facilitator's
  // `/verify` (balance, nonce) first: a custom `settle` has no check that the payer can pay.
  if (config.validate)
    Object.assign(server, {
      _verifiesBeforeSettle: true,
      _maxTimeoutSeconds: config.x402.maxTimeoutSeconds,
    })
  return server
}

export declare namespace charge {
  type Parameters = NativeConfig
  type Native = Method.Server<typeof Methods.charge, Defaults, ServerTransport.Http>

  type NativeConfig = BaseConfig &
    CurrencyConfig &
    RecipientConfig &
    Method.ComposableHooks<typeof Methods.charge>

  type BaseConfig = {
    /** EIP-3009 token domain metadata. Required for raw addresses and viem tokens; inferred for known assets. */
    authorization?: Types.AuthorizationConfig | undefined
    /** EVM chain ID. Required for raw addresses and viem tokens; inferred for known assets. */
    chainId?: number | undefined
    /** Token decimal places. Required for raw addresses; inferred for known assets and viem tokens. */
    decimals?: number | undefined
    /** Custom settlement override. If omitted, `x402.facilitator` is used. */
    settle?: SettleAuthorization | undefined
    /** x402 compatibility options. */
    x402?: X402.Options | undefined
  }

  type CurrencyConfig = {
    /** Token contract address, known EVM asset metadata, or viem token definition. */
    currency: Assets.Currency
  }

  type RecipientConfig = {
    /** Recipient wallet address. */
    recipient: `0x${string}`
  }

  type RouteOptions = {
    /** Required display-unit token amount. */
    amount: string
    /** Optional human-readable payment description. */
    description?: string | undefined
    /** Optional external correlation ID. */
    externalId?: string | undefined
  }

  type SettleAuthorization = (parameters: {
    credential: Credential.Credential<Types.AuthorizationPayload>
    payload: Types.AuthorizationPayload
    request: Types.ChargeRequest
    source: ReturnType<typeof Types.toSource>
  }) => Promise<{
    /**
     * Settlement data to pass through on the Receipt and the x402 `PAYMENT-RESPONSE`, such as
     * an x402 facilitator's `SettleResponse.extensions`.
     */
    extensions?: Record<string, unknown> | undefined
    reference: string
    timestamp?: string | undefined
  }>

  type Defaults = {
    chainId: number
    currency: `0x${string}`
    credentialTypes: ['authorization']
    decimals: number
    recipient: `0x${string}`
  }
}

type ResolvedConfig = {
  authorization: Types.AuthorizationConfig
  chainId: number
  currency: `0x${string}`
  decimals: number
  recipient: `0x${string}`
  settle: charge.SettleAuthorization
  validate?: ((parameters: Parameters<charge.SettleAuthorization>[0]) => Promise<void>) | undefined
  x402: X402.ResolvedOptions
}

type HttpPath = {
  credentialHeaders: readonly string[]
  bindCredential: NonNullable<ServerTransport.Http['bindCredential']>
  captureRequest?: ServerTransport.Http['captureRequest'] | undefined
  getCredential: ServerTransport.Http['getCredential']
  matchCredential?: ServerTransport.Http['matchCredential'] | undefined
  respondChallenge: (
    options: Parameters<ServerTransport.Http['respondChallenge']>[0],
    response?: Response | undefined,
  ) => Response | Promise<Response>
  respondReceipt: (
    options: Parameters<ServerTransport.Http['respondReceipt']>[0],
    response: Response,
  ) => Response
}

type HttpPaths = {
  mpp: HttpPath
  x402: HttpPath
}

function resolveConfig(config: charge.NativeConfig): ResolvedConfig {
  const { currency, recipient } = config
  let address: `0x${string}`
  let authorization = config.authorization
  let chainId = config.chainId
  let decimals = config.decimals

  chainId ??= Currency.chainIdOf(currency)

  if (chainId !== undefined) {
    const resolved = Assets.resolve(currency, Types.networkOf(chainId))
    if (!resolved) throw new Error(`EVM currency is not available on chain ID ${chainId}.`)
    address = resolved.address
    decimals ??= resolved.decimals
    if (resolved.transfer?.type === Types.eip3009) {
      authorization ??= {
        name: resolved.transfer.name,
        version: resolved.transfer.version,
      }
    }
  } else if (Assets.isRawAddress(currency)) {
    address = currency
  } else {
    throw new Error('EVM authorization requires `chainId`.')
  }

  if (!authorization) throw new Error('EVM authorization requires `authorization` metadata.')
  if (chainId === undefined) throw new Error('EVM authorization requires `chainId`.')
  if (decimals === undefined) throw new Error('EVM authorization requires `decimals`.')

  const x402 = X402.resolveOptions({
    authorization,
    options: config.x402,
  })
  const settle = config.settle ?? (x402?.facilitator ? X402.settleWithFacilitator(x402) : undefined)
  if (!settle) throw new Error('EVM authorization requires `settle` or `x402.facilitator`.')

  return {
    authorization,
    chainId,
    currency: getAddress(address),
    decimals,
    recipient: getAddress(recipient),
    settle,
    validate:
      !config.settle && x402.facilitator
        ? (parameters) => X402.verifyWithFacilitator(x402, parameters)
        : undefined,
    x402,
  }
}

/**
 * The request a Credential is verified against: the route's own, which the server bound the
 * Credential to before this ran, rather than the Credential's echo of it. A standalone call
 * without route context has only the echoed Challenge, whose `id` was already authenticated.
 */
function routeRequest(
  credential: Credential.Credential,
  envelope: Method.VerifiedChallengeEnvelope | undefined,
): Types.ChargeRequest {
  return (envelope?.request ?? credential.challenge.request) as Types.ChargeRequest
}

function createPaths(config: ResolvedConfig): HttpPaths {
  return {
    mpp: createMppPath(),
    x402: X402.createPath(config.x402, { facilitatorSettles: config.validate !== undefined }),
  }
}

function createMppPath(): HttpPath {
  const transport = ServerTransport.http()
  return {
    credentialHeaders: transport.credentialHeaders ?? [],
    bindCredential: (options) => transport.bindCredential?.(options) ?? options.credential,
    captureRequest: transport.captureRequest,
    getCredential: transport.getCredential,
    respondChallenge: (options) => transport.respondChallenge(options),
    respondReceipt: (options, response) => transport.respondReceipt({ ...options, response }),
  }
}

function httpTransport(paths: HttpPaths): ServerTransport.Http {
  return ServerTransport.from<Request, Response>({
    name: 'evm-http',
    credentialHeaders: [
      ...new Set([...paths.mpp.credentialHeaders, ...paths.x402.credentialHeaders]),
    ],

    captureRequest: paths.mpp.captureRequest,

    getCredential(input) {
      return paths.mpp.getCredential(input) ?? paths.x402.getCredential(input)
    },

    matchCredential: paths.x402.matchCredential,

    bindCredential(options) {
      if (X402.isPendingCredential(options.credential)) return paths.x402.bindCredential(options)
      return paths.mpp.bindCredential?.(options) ?? options.credential
    },

    async respondChallenge(options) {
      const response = await paths.mpp.respondChallenge(options)
      return paths.x402.respondChallenge(options, response)
    },

    respondReceipt(options) {
      const response = paths.mpp.respondReceipt(options, options.response)
      return paths.x402.respondReceipt(options, response)
    },
  })
}

/**
 * SIWX nonces each request has claimed, per replay store, shared by the offers of a
 * composed route. Offers with their own stores each record the nonce in theirs.
 */
const siwxClaims = new WeakMap<Request, WeakMap<Store.AtomicStore, Set<string>>>()

/**
 * SIWX nonces an offer of each request found already used. Later offers of a composed
 * route refuse them too, so an offer whose store never saw the nonce can't accept a replay.
 */
const siwxReplays = new WeakMap<Request, Set<string>>()

/**
 * Grants a request that carries a valid x402 SIWX proof without payment, when the
 * server's `grant` approves the wallet. A request without a proof, or one `grant`
 * refuses, gets the route's 402; an invalid proof gets it with the spec's error code.
 */
function siwxAuthorize(siwx: Siwx.ServerOptions): Method.AuthorizeFn<typeof Methods.charge> {
  return async ({ input, request }) => {
    const value = input.headers.get(Siwx.header)
    if (!value) return undefined
    try {
      const payload = Siwx.decode(value)
      const proof = await Siwx.verify({
        chainId: request.methodDetails.chainId,
        options: siwx,
        payload,
      })
      // A copy, as canOffer and selectOffers get, so a grant that reads the body leaves it
      // for the route handler. Taken before the claim, so a body already read can't spend the
      // nonce: grant then gets the request without its body.
      const copy = cloneGrantInput(input)
      // The copy's body tees the request's, so it is cancelled once grant returns: an unread
      // copy would otherwise buffer everything the route handler later streams from the request.
      let granted: boolean
      try {
        // Reserve the nonce before grant, so a replayed proof never reaches grant. A claim this
        // request already made (a composed offer before this one declined) is shared, so a later
        // offer can still grant the wallet; a proof every offer declined stays spent, so it can't
        // be replayed once grant would approve the wallet. Clients sign a fresh proof each time.
        const stores = siwxClaims.get(input) ?? new WeakMap<Store.AtomicStore, Set<string>>()
        siwxClaims.set(input, stores)
        const claimed = stores.get(siwx.store) ?? new Set<string>()
        stores.set(siwx.store, claimed)
        const key = `${payload.nonce}:${payload.issuedAt}`
        const replays = siwxReplays.get(input) ?? new Set<string>()
        siwxReplays.set(input, replays)
        if (replays.has(key)) throw new Siwx.InvalidProofError('invalid_siwx_nonce')
        if (!claimed.has(key)) {
          try {
            await Siwx.claim({ payload, store: siwx.store })
          } catch (error) {
            if (error instanceof Siwx.InvalidProofError) replays.add(key)
            throw error
          }
          claimed.add(key)
        }
        granted = Boolean(await siwx.grant({ ...proof, request: copy }))
      } finally {
        releaseGrantInput(copy)
      }
      if (!granted) return undefined
      return {
        receipt: {
          method: Methods.charge.name,
          reference: Types.toSource({ address: proof.address, chainId: proof.chainId }),
          status: 'success',
          timestamp: new Date().toISOString(),
        },
      }
    } catch (error) {
      if (error instanceof Siwx.InvalidProofError)
        throw new VerificationFailedError({ reason: error.code })
      throw error
    }
  }
}

/** Clones a request for `grant`, falling back to a bodyless copy when its body was read. */
function cloneGrantInput(input: Request): Request {
  try {
    return input.clone()
  } catch {
    return new globalThis.Request(input.url, {
      headers: new Headers(input.headers),
      method: input.method,
      signal: input.signal,
    })
  }
}

/** Cancels a grant copy's body, so its tee branch stops buffering the request's body. */
function releaseGrantInput(copy: Request): void {
  if (!copy.body || copy.bodyUsed) return
  // Not awaited: a tee branch's cancel settles only once the other branch is done too.
  void copy.body.cancel().catch(() => {})
}

function assertAddressEqual(actual: string, expected: string, reason: string) {
  if (getAddress(actual) === getAddress(expected)) return
  throw new VerificationFailedError({ reason })
}

/** Largest serialized settle extensions a receipt carries; larger ones are dropped. */
const maxExtensionsBytes = 4096
/** Deepest nesting settle extensions may have; deeper ones are dropped. */
const maxExtensionsDepth = 8

/**
 * Normalizes settler extensions to the JSON the receipt header carries. A value that isn't a
 * plain JSON object, nests deeper than 8 levels or serializes past 4 KiB is dropped, so a settled
 * payment never fails on its receipt or overflows a client's header limit.
 */
function toJsonExtensions(extensions: unknown): Record<string, unknown> | undefined {
  if (!extensions || typeof extensions !== 'object' || Array.isArray(extensions)) return undefined
  if (!withinDepth(extensions, maxExtensionsDepth)) return undefined
  try {
    const serialized = JSON.stringify(extensions)
    if (new TextEncoder().encode(serialized).byteLength > maxExtensionsBytes) return undefined
    const json = JSON.parse(serialized) as unknown
    if (!json || typeof json !== 'object' || Array.isArray(json)) return undefined
    return Object.keys(json).length ? (json as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** Checks nesting without recursion, so hostile depth can't overflow the stack. */
function withinDepth(value: unknown, limit: number): boolean {
  const stack: [unknown, number][] = [[value, 1]]
  let visited = 0
  while (stack.length) {
    const [node, depth] = stack.pop()!
    if (!node || typeof node !== 'object') continue
    if (depth > limit || ++visited > 10_000) return false
    for (const child of Object.values(node)) stack.push([child, depth + 1])
  }
  return true
}
