import * as fs from 'node:fs'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

import * as Challenge from '../Challenge.js'
import * as AcceptPayment from '../internal/AcceptPayment.js'
import * as ChallengeMeta from '../internal/challengeMeta.js'
import type * as Method from '../Method.js'
import * as PaymentRequest from '../PaymentRequest.js'
import type { Config } from './config.js'
import type * as Extension from './Extension.js'
import {
  evm as evmPlugin,
  stripe as stripePlugin,
  tempo as tempoPlugin,
  x402 as x402Plugin,
} from './plugins/index.js'
import type { Plugin } from './plugins/plugin.js'

const builtinPlugins: Plugin[] = [tempoPlugin(), stripePlugin(), evmPlugin(), x402Plugin()]

/** Runs configured payment extensions in order and threads credential context between them. */
export async function preparePayment(
  challenge: Challenge.Challenge,
  extensions: readonly Extension.Extension[] | undefined,
  credentialContext?: unknown,
): Promise<unknown> {
  let current = credentialContext
  for (const extension of extensions ?? []) {
    const result = await extension.preparePayment?.({
      challenge,
      ...(current !== undefined ? { credentialContext: current } : {}),
    })
    if (result && 'credentialContext' in result) current = result.credentialContext
  }
  return current
}

/** Resolves explicit payment configuration before falling back to built-in plugins. */
export function resolvePlugin(
  challenge: Challenge.Challenge,
  config?: { plugins?: Plugin[] | undefined; methods?: any },
): { plugin?: Plugin | undefined; method?: Method.AnyClient | undefined } {
  const configPlugin = config?.plugins?.find((p) => supportsPlugin(p, challenge))
  if (configPlugin) return { plugin: configPlugin }

  const configMethods = flattenConfigMethods(config)
  const matching = configMethods?.filter(
    (m) => m.name === challenge.method && m.intent === challenge.intent,
  )
  const matched = matching?.find((m) => m.canHandleChallenge?.({ challenge }) ?? true)
  if (matched) return { method: matched }
  if (matching?.length) return {}

  const builtin = builtinPlugins.find((p) => supportsPlugin(p, challenge))
  if (builtin) return { plugin: builtin }

  return {}
}

export function selectChallenge(
  challenges: readonly Challenge.Challenge[],
  config?: Config | undefined,
):
  | ({ challenge: Challenge.Challenge } & {
      plugin?: Plugin | undefined
      method?: Method.AnyClient | undefined
    })
  | undefined {
  const configMethods = flattenConfigMethods(config)
  if (configMethods?.length) {
    const resolvedPreferences = AcceptPayment.resolve(
      configMethods,
      config?.paymentPreferences as AcceptPayment.Config<typeof configMethods> | undefined,
    )
    const selected = AcceptPayment.selectChallenge(
      challenges,
      configMethods,
      resolvedPreferences.entries,
    )
    if (selected) {
      const plugin = config?.plugins?.find((plugin) => supportsPlugin(plugin, selected.challenge))
      return {
        challenge: selected.challenge,
        ...(plugin ? { plugin } : { method: selected.method }),
      }
    }

    return undefined
  }

  for (const challenge of challenges) {
    const resolved = resolvePlugin(challenge, config)
    if (resolved.plugin || resolved.method) return { challenge, ...resolved }
  }

  return undefined
}

export function resolveAcceptPayment(config?: Config | undefined): string | undefined {
  const methods = flattenConfigMethods(config)
  if (!methods?.length) return undefined

  return AcceptPayment.resolve(
    methods,
    config?.paymentPreferences as AcceptPayment.Config<typeof methods> | undefined,
  ).header
}

export function flattenConfigMethods(
  config?: Pick<Config, 'methods'> | undefined,
): Method.AnyClient[] | undefined {
  return Array.isArray(config?.methods) ? (config.methods.flat() as Method.AnyClient[]) : undefined
}

function supportsPlugin(plugin: Plugin, challenge: Challenge.Challenge): boolean {
  return plugin.supports ? plugin.supports(challenge) : plugin.method === challenge.method
}

/** Loads CLI config only from explicit, user-selected paths. */
export async function loadConfig(
  configFile?: string | undefined,
): Promise<{ config: Config; path: string } | undefined> {
  const configPath = resolveConfigPath(configFile)
  if (!configPath) return undefined
  // A file URL keeps # and % in the filename instead of reading them as URL syntax.
  const mod = await import(pathToFileURL(configPath).href)
  return { config: (mod.default ?? mod) as Config, path: configPath }
}

function resolveConfigPath(configFile?: string | undefined): string | undefined {
  // 0. Explicit --config flag
  if (configFile) {
    const resolved = path.resolve(configFile)
    if (fs.existsSync(resolved)) return resolved
    return undefined
  }

  // 1. Explicit env var
  const envPath = process.env.MPPX_CONFIG?.trim()
  if (envPath) {
    const resolved = path.resolve(envPath)
    if (fs.existsSync(resolved)) return resolved
    return undefined
  }

  return undefined
}

/** Rejects retry challenges that change the payment the caller approved. */
export function assertSamePaymentRequest(
  approved: Challenge.Challenge,
  retry: Challenge.Challenge,
): void {
  function paymentTerms(challenge: Challenge.Challenge): string {
    const request = { ...challenge.request }
    if (challenge.method === 'tempo' && challenge.intent === 'session') {
      const methodDetails = { ...(request.methodDetails as Record<string, unknown> | undefined) }
      // Snapshots advance session state; the session method validates them against
      // the unchanged payment terms before authorizing the next credential.
      delete methodDetails.sessionSnapshot
      if (Object.keys(methodDetails).length) request.methodDetails = methodDetails
      else delete request.methodDetails
    }
    const { meta: _, opaque: __, ...rest } = challenge
    return JSON.stringify([
      Challenge.serialize({ ...rest, request, id: approved.id, expires: approved.expires }),
      stableOpaque(challenge),
    ])
  }
  if (paymentTerms(retry) !== paymentTerms(approved))
    throw new Error(
      'Payment request changed on retry. Run the command again to approve the new payment.',
    )
}

/**
 * Returns a Challenge's opaque value without the per-issuance nonces mppx servers add
 * (`_mpp_nonce` and the legacy `_mppx_nonce`, `_mppx_identity`), which differ on every Challenge for the same payment.
 */
function stableOpaque(challenge: Challenge.Challenge): string | undefined {
  const opaque =
    challenge.opaque ?? (challenge.meta ? PaymentRequest.serialize(challenge.meta) : undefined)
  if (opaque === undefined) return undefined
  let meta: unknown
  try {
    meta = PaymentRequest.deserialize(opaque)
  } catch {
    return opaque
  }
  // Only metadata objects carry the reserved nonces; keep any other opaque value as is.
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return opaque
  const stable = ChallengeMeta.routeMeta(meta as Record<string, string>)
  return stable ? PaymentRequest.serialize(stable) : undefined
}
