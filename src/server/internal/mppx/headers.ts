import { isDeepStrictEqual } from 'node:util'

import * as Challenge from '../../../Challenge.js'
import * as Constants from '../../../Constants.js'
import * as IdentityRequirements from '../../../identity/internal/Requirements.js'
import * as IdentityServer from '../../../identity/Server.js'
import type * as Identity from '../../../identity/Types.js'
import * as x402_Header from '../../../x402/internal/Header.js'
import * as x402_Siwx from '../../../x402/internal/Siwx.js'
import * as x402_Types from '../../../x402/internal/Types.js'
import * as Transport from '../../Transport.js'
import type { ConfiguredHandler, MethodFn } from './types.js'

export const paymentAuthChallengeHeader = Constants.Headers.wwwAuthenticate

/** Builds the result of an identity rejection: the rejection response on the non-200 branch. */
export function identityRejection(
  state: Extract<IdentityServer.State, { phase: 'rejected' }>,
  options: IdentityServer.toResponse.Options,
): MethodFn.Response {
  return {
    challenge: IdentityServer.toResponse(state, options),
    rejection: state.rejection,
    status: 402,
  } as MethodFn.Response
}

/** Returns a 402 with an `Identity-Required` header listing `requirements`. */
export function withIdentityRequirements(
  response: Response,
  requirements: readonly Identity.Requirement[],
): Response {
  return withHeaders(response, (headers) =>
    headers.set(IdentityRequirements.header, IdentityRequirements.serialize(requirements)),
  )
}

/** Adds the headers a payment check returns for a 402's Payment Challenges. */
export async function withPaymentCheckHeaders(
  response: Response,
  paymentCheck: Identity.PaymentCheck | undefined,
): Promise<Response> {
  if (!paymentCheck?.challenge || !response.headers.has(paymentAuthChallengeHeader)) return response
  const extra = await paymentCheck.challenge({
    challenges: Challenge.fromHeadersList(response.headers),
  })
  const result = extra
    ? withHeaders(response, (headers) => setPaymentCheckHeaders(headers, paymentCheck, extra))
    : response
  paymentChecked.add(result)
  return result
}

/** 402s whose Payment Challenges a payment check covers, so a composer covers them again. */
export const paymentChecked = new WeakSet<Response>()

/** Sets a payment check's 402 headers, each of which it must list in `headers.response`. */
export function setPaymentCheckHeaders(
  headers: Headers,
  paymentCheck: Identity.PaymentCheck,
  extra: HeadersInit | undefined,
): void {
  if (!extra) return
  const allowed = new Set(paymentCheck.headers?.response?.map((name) => name.toLowerCase()))
  new Headers(extra).forEach((value, name) => {
    if (!allowed.has(name))
      throw new TypeError(`Payment check header "${name}" must be listed in its headers.response.`)
    headers.set(name, value)
  })
}

/** Rebuilds a 402 with edited headers, keeping the x402 requirements it withholds. */
function withHeaders(response: Response, edit: (headers: Headers) => void): Response {
  const headers = new Headers(response.headers)
  edit(headers)
  const result = new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  })
  const withheld = withheldX402.get(response)
  if (withheld) withheldX402.set(result, withheld)
  if (paymentChecked.has(response)) paymentChecked.add(result)
  return result
}

/**
 * The x402 requirements a 402 withholds because its route has a payment check. A composer drops
 * the same requirements from every other offer's PAYMENT-REQUIRED: a Credential for them is
 * dispatched to the checked offer first, which rejects x402, so advertising them elsewhere would
 * offer a payment that always fails.
 */
export const withheldX402 = new WeakMap<Response, readonly unknown[]>()

/** Removes a 402's x402 offer, recording the requirements it withholds. */
export function withoutX402Offer(response: Response): Response {
  const value = response.headers.get(x402_Types.paymentRequiredHeader)
  const result = withHeaders(response, (headers) =>
    headers.delete(x402_Types.paymentRequiredHeader),
  )
  const accepts = (() => {
    try {
      return value ? x402_Header.decodePaymentRequiredEnvelope(value).accepts : []
    } catch {
      return []
    }
  })()
  withheldX402.set(result, [...(withheldX402.get(response) ?? []), ...accepts])
  return result
}

/** Records the requirements a composed 402 withholds, so an outer composer withholds them too. */
export function withWithheldX402(response: Response, withheld: readonly unknown[]): Response {
  if (withheld.length > 0) withheldX402.set(response, withheld)
  return response
}

/** Removes withheld requirements from an x402 PAYMENT-REQUIRED value; undefined when none remain. */
function withoutWithheldX402(value: string, withheld: readonly unknown[]): string | undefined {
  if (withheld.length === 0) return value
  const paymentRequired = x402_Header.decodePaymentRequired(value)
  const accepts = paymentRequired.accepts.filter(
    (accept) => !withheld.some((requirement) => isDeepStrictEqual(accept, requirement)),
  )
  if (accepts.length === paymentRequired.accepts.length) return value
  if (accepts.length === 0) return undefined
  return x402_Header.encodePaymentRequired({ ...paymentRequired, accepts })
}

export const challengeHeaderMerges = [
  {
    name: paymentAuthChallengeHeader,
    values: (context) =>
      context.challengeEntries
        .map((entry) =>
          (entry.result.challenge as Response).headers.get(paymentAuthChallengeHeader),
        )
        .filter((value): value is string => value !== null),
    merge: (values) => values,
  },
  {
    name: x402_Types.paymentRequiredHeader,
    values: (context) =>
      context.negotiatedChallengeResponses
        .map((response) => response.headers.get(x402_Types.paymentRequiredHeader))
        .filter((value): value is string => value !== null)
        .map((value) => withoutWithheldX402(value, context.withheldX402))
        .filter((value): value is string => value !== undefined),
    merge: mergeX402PaymentRequiredHeaders,
  },
] satisfies readonly ChallengeHeaderMerge[]

type ChallengeHeaderMerge = {
  name: string
  values(context: {
    challengeEntries: readonly {
      handler: ConfiguredHandler
      challenge: Challenge.Challenge
      result: Extract<MethodFn.Response<Transport.Http>, { status: 402 }>
    }[]
    challengeResponses: readonly Response[]
    negotiatedChallengeResponses: readonly Response[]
    withheldX402: readonly unknown[]
  }): readonly string[]
  merge(values: readonly string[]): readonly string[]
}

function mergeX402PaymentRequiredHeaders(values: readonly string[]): readonly string[] {
  if (values.length === 0) return []
  const [first, ...others] = values.map((value) => x402_Header.decodePaymentRequired(value))
  if (!first) throw new Error('Expected at least one x402 payment-required header.')
  const compatible = (value: x402_Types.PaymentRequired) =>
    isDeepStrictEqual(value.resource, first.resource) &&
    mergeExtensions([first, value]) !== undefined
  const advertised = [first, ...others.filter(compatible)].flatMap((value) => value.accepts)
  // A header whose requirements are all advertised already loses nothing when left out, such as a
  // same-terms twin that differs only in its route binding.
  const rest = others.filter(
    (value) =>
      compatible(value) ||
      !value.accepts.every((accepted) =>
        advertised.some((other) => isDeepStrictEqual(other, accepted)),
      ),
  )
  const incompatible = rest.filter((value) => !compatible(value))
  // One header carries one `extensions.mppx`, so offers that bind the request body cannot share it
  // with offers that do not. Keep the first offer and say why instead of failing the 402.
  const mixedDigest = incompatible.some(
    (value) => (bodyDigestOf(value) === undefined) !== (bodyDigestOf(first) === undefined),
  )
  const extensions = incompatible.length === 0 ? mergeExtensions([first, ...rest]) : undefined
  if (!extensions)
    return [
      x402_Header.encodePaymentRequired({
        ...first,
        error: [
          first.error,
          mixedDigest
            ? 'Cannot merge x402 payment requirements with different digest settings.'
            : 'Cannot merge x402 payment requirements with different resources.',
        ]
          .filter((value): value is string => value !== undefined && value.length > 0)
          .join('; '),
      }),
    ]
  const error = [first.error, ...rest.map((value) => value.error)]
    .filter((value): value is string => value !== undefined && value.length > 0)
    .join('; ')
  const siwx = mergeSiwx([first, ...rest])
  const merged = siwx ? { ...extensions, [x402_Siwx.extensionKey]: siwx } : extensions
  return [
    x402_Header.encodePaymentRequired({
      ...first,
      accepts: [first.accepts, ...rest.map((value) => value.accepts)].flat(),
      ...(Object.keys(merged).length > 0 ? { extensions: merged } : {}),
      ...(error ? { error } : {}),
    }),
  ]
}

/**
 * Each SIWX offer carries its own nonce, so offers differ only in that and their chains.
 * Nonces aren't tied to the offer that issued them, so one challenge listing every
 * offer's chains serves all of them.
 */
function mergeSiwx(
  values: readonly { extensions?: Record<string, unknown> | undefined }[],
): x402_Siwx.Extension | undefined {
  const extensions = values
    .map((value) => x402_Siwx.fromPaymentRequired(value))
    .filter((value): value is x402_Siwx.Extension => value !== undefined)
  const [first] = extensions
  if (!first) return undefined
  const chains = new Map<string, x402_Siwx.Chain>()
  for (const extension of extensions)
    for (const chain of extension.supportedChains)
      chains.set(`${chain.chainId}:${chain.type}`, chain)
  return { ...first, supportedChains: [...chains.values()] }
}

const x402RouteBindingKey = 'mppx'

/**
 * x402 extensions sit beside every offer, so composed offers share one map. Offers may declare
 * different extensions (one `evm()` declares `bazaar`, another none); they merge unless
 * two declare the same key differently, or the `mppx` route binding differs. SIWX merges apart.
 */
function mergeExtensions(
  values: readonly { extensions?: Record<string, unknown> | undefined }[],
): x402_Types.Extensions | undefined {
  const maps = values.map((value) => withoutSiwx(value.extensions) ?? {})
  const binding = maps[0]?.[x402RouteBindingKey]
  if (maps.some((map) => !isDeepStrictEqual(map[x402RouteBindingKey], binding))) return undefined
  const merged: Record<string, unknown> = {}
  for (const map of maps)
    for (const [key, value] of Object.entries(map)) {
      if (key in merged && !isDeepStrictEqual(merged[key], value)) return undefined
      merged[key] = value
    }
  return merged as x402_Types.Extensions
}

/** The body digest an x402 header's route binding (`extensions.mppx`) carries, if any. */
function bodyDigestOf(value: x402_Types.PaymentRequired): unknown {
  const binding = value.extensions?.mppx as { info?: { digest?: unknown } } | undefined
  return binding?.info?.digest
}

function withoutSiwx(extensions: Record<string, unknown> | undefined) {
  if (!extensions) return extensions
  const { [x402_Siwx.extensionKey]: _, ...rest } = extensions
  return rest
}
