import type { NoExtraKeys } from '../../internal/types.js'
import * as Store from '../../Store.js'
import * as Currencies from '../internal/currencies.js'
import * as MachineTokenOffer from '../internal/machine-token-offer.js'
import * as ChannelStore from '../session/server/ChannelStore.js'
import { superviseCloses as superviseCloses_ } from '../session/server/CloseSupervisor.js'
import {
  charge as sessionCharge_,
  credit as sessionCredit_,
  session as session_,
  settle as settle_,
  settleBatch as settleBatch_,
  verifyStream as verifyStream_,
} from '../session/server/Session.js'
import * as Settlement from '../session/server/Settlement.js'
import type { SessionController as SessionController_ } from '../session/server/Sse.js'
import * as Ws_ from '../session/server/Ws.js'
import { charge as charge_ } from './Charge.js'
import { fallbackStore } from './internal/fallback-store.js'
import type * as Relay_ from './Relay.js'
import { renew as renewSubscription_, subscription as subscription_ } from './Subscription.js'

const sessionServer = Object.assign(session_, {
  charge: sessionCharge_,
  credit: sessionCredit_,
  settle: settle_,
  settleBatch: settleBatch_,
  superviseCloses: superviseCloses_,
})

function createChargeMethod<const parameters extends SharedParameters>(
  parameters: parameters | undefined,
) {
  const { acceptMachineToken: _acceptMachineToken, ...chargeParameters } = parameters ?? {}
  // `tempo()` accepts the intersection of charge/session parameters, then
  // forwards only the fields each method understands. Preserve the inferred
  // parameter type so configured request defaults remain visible to handlers.
  return charge_(chargeParameters as NoExtraKeys<parameters, charge_.Parameters> | undefined)
}

function createSessionMethod<const parameters extends SharedParameters>(
  parameters: parameters | undefined,
) {
  // These options apply only to charge, even when configured at the family level.
  const {
    acceptMachineToken: _acceptMachineToken,
    allowedFeeTokens: _allowedFeeTokens,
    machineTokenEnabled: _machineTokenEnabled,
    ...sessionParameters
  } = parameters ?? {}
  return sessionServer(
    sessionParameters as NoExtraKeys<parameters, session_.Parameters> | undefined,
  )
}

/**
 * Creates the common Tempo `charge` and `session` methods from shared parameters.
 *
 * Mainnet accepts OUSD first, then USDC.e. Testnet accepts OUSD first, then pathUSD.
 * Use `currencies`
 * for an ordered list of addresses/token definitions, including a one-element
 * list for a single asset. Each currency creates charge and session offers; list
 * order is presentation order, not a requirement on the client's choice.
 * Chain-indexed definitions (including `tokens.tempo` from `viem/tokens`) are
 * filtered to USD tokens deployed on `chainId`. Duplicates are removed by address.
 * Explicit lists replace the defaults; an empty resolved list throws.
 *
 * The chain defaults to Tempo mainnet (Moderato with `testnet: true`). Set
 * `chainId` explicitly when using a custom client for another network.
 *
 * When configured, `relay` applies to the `charge` method. Session vouchers
 * remain local state transitions and session relay delegation will be added
 * with its action-specific lifecycle support.
 *
 * @example
 * ```ts
 * import { Mppx, tempo } from 'mppx/server'
 *
 * const mppx = Mppx.create({
 *   methods: [tempo.common({ recipient: '0x...' })],
 * })
 * ```
 */
export function tempo<const parameters extends tempo.Parameters>(
  parameters?: NoExtraKeys<parameters, tempo.Parameters>,
) {
  if (parameters?.currency !== undefined && parameters.currencies !== undefined)
    throw new Error('Specify either `currency` or `currencies`, not both.')
  if (parameters?.currency !== undefined && !parameters.acceptMachineToken)
    return [createChargeMethod(parameters), createSessionMethod(parameters)] as const
  const { currencies: _currencies, ...shared } = parameters ?? {}
  const [first, ...rest] = resolveCurrencies(parameters ?? {})
  const store = sharedStore(parameters)
  const sponsorBudget = sharedSponsorBudget({ ...parameters, store })
  const sessions = sessionOffers(
    parameters as NoExtraKeys<parameters, CurrencyParameters<session_.Parameters>> | undefined,
  )
  function createMethods(currency: typeof first, index: number) {
    const configured = { ...shared, ...currency, sponsorBudget, store } as unknown as Omit<
      parameters,
      'currency' | 'currencies' | 'decimals' | 'chainId'
    > &
      typeof currency
    return [createChargeMethod(configured), sessions[index]!] as const
  }
  return [
    ...createMethods(first, 0),
    ...rest.flatMap((currency, index) => createMethods(currency, index + 1)),
  ] as const
}

type SharedParameters = Omit<charge_.Parameters, 'machineTokenEnabled'> &
  session_.Parameters &
  MachineTokenOffer.Parameters & {
    /** Enables MACH funding for compatible Tempo methods. Currently applies to `charge`. */
    machineTokenEnabled?: boolean | undefined
  }

export namespace tempo {
  /** An accepted address or USD token from `viem/tokens`, chain-indexed or resolved to one chain. */
  export type Currency = Currencies.Currency
  /** Shared charge/session configuration with mutually exclusive currency options. */
  export type Parameters = Omit<SharedParameters, 'currency'> &
    (
      | {
          /** @deprecated Use `currencies: [currency]` instead. */
          currency?: string | undefined
          currencies?: undefined
        }
      | {
          currency?: undefined
          /** Ordered accepted currencies. Replaces defaults; filters token definitions by chain and USD denomination. */
          currencies: readonly Currency[]
        }
    )
  /** Tempo API relay configuration for server-side charges. */
  export type RelayOptions = charge_.RelayOptions
  /** Stable failure codes returned by Tempo API's MPP relay. */
  export type RelayErrorCode = Relay_.configure.ErrorCode
  /** Safe relay failure details exposed by the Tempo API relay. */
  export type RelayErrorDetails = Relay_.configure.ErrorDetails

  /** Creates ordered Tempo charge offers: OUSD first, then the network fallback. */
  export const charge = chargeOffers
  /** Creates the common Tempo `charge` and `session` methods from shared parameters. */
  export const common = tempo
  /** Creates ordered TIP-1034 session offers with shared storage and settlement helpers. */
  export const session = Object.assign(sessionOffers, {
    charge: sessionCharge_,
    credit: sessionCredit_,
    settle: settle_,
    settleBatch: settleBatch_,
    superviseCloses: superviseCloses_,
  })
  /** Creates ordered subscription offers. Existing subscriptions retain their authorized currency. */
  export const subscription = subscriptionOffers
  /** Renews an overdue Tempo subscription outside of the HTTP request path. */
  export const renewSubscription = renewSubscription_
  /** One-shot settle: reads the largest voucher within spend from storage and submits it on-chain. */
  export const settle = settle_
  /** Batch-settle precompile-backed session channels. */
  export const settleBatch = settleBatch_
  /** Answers payer close requests on supervised session channels; call it from a scheduled job. */
  export const superviseCloses = superviseCloses_
  /** Raised by `settle` when its transaction confirmed but the channel store could not record it. */
  export const SettlementCheckpointError = Settlement.SettlementCheckpointError
  /** Raised by `settle` when its transaction confirmed but the channel store could not record it. */
  export type SettlementCheckpointError = Settlement.SettlementCheckpointError
  /** Types for Tempo session streams. */
  export namespace Sse {
    /** Controller passed to manual-charge SSE generators. */
    export type SessionController = SessionController_
  }
  /** Experimental websocket helpers for Tempo sessions. */
  export const Ws = Ws_
}

/** Currency selection shared by the public Tempo intent factories. */
type CurrencyParameters<parameters> = Omit<parameters, 'currency'> &
  (
    | {
        /** @deprecated Use `currencies: [currency]` instead. */
        currency?: string | undefined
        currencies?: undefined
      }
    | { currency?: undefined; currencies: readonly Currencies.Currency[] }
  )

/** Resolves the public factory configuration while preserving explicit legacy currencies. */
function resolveCurrencies(
  parameters: {
    currency?: string | undefined
    currencies?: readonly Currencies.Currency[] | undefined
    chainId?: number | undefined
    testnet?: boolean | undefined
    decimals?: number | undefined
  } & MachineTokenOffer.Parameters,
) {
  if (parameters.currency !== undefined && parameters.currencies !== undefined)
    throw new Error('Specify either `currency` or `currencies`, not both.')
  // MACH can't be listed: `acceptMachineToken` adds it after every configured currency.
  return MachineTokenOffer.append(
    Currencies.resolve({
      ...parameters,
      ...(parameters.currency === undefined ? {} : { currencies: [parameters.currency] }),
    }),
    parameters.acceptMachineToken,
  )
}

/**
 * Shares one charge store across sibling offers, so a credential is accepted once across them.
 * A relay finalizes credentials itself, so it needs no shared local store.
 */
function sharedStore(parameters: Pick<charge_.Parameters, 'relay' | 'store'> = {}) {
  return parameters.store ?? (parameters.relay ? undefined : fallbackStore('tempo.charge'))
}

/** Shares sponsor exposure across sibling offers without changing replay-store policy. */
function sharedSponsorBudget(
  parameters: Pick<charge_.Parameters, 'relay' | 'store' | 'sponsorBudget'> = {},
) {
  if (parameters.sponsorBudget === false) return false
  return {
    ...parameters.sponsorBudget,
    store: parameters.sponsorBudget?.store ?? parameters.store ?? Store.memory(),
  }
}

/** Creates OUSD-first charge offers, with explicit currency lists replacing the defaults. */
function chargeOffers<
  const parameters extends CurrencyParameters<charge_.Parameters> & MachineTokenOffer.Parameters,
>(
  parameters?: NoExtraKeys<
    parameters,
    CurrencyParameters<charge_.Parameters> & MachineTokenOffer.Parameters
  >,
) {
  const {
    acceptMachineToken: _acceptMachineToken,
    currencies: _currencies,
    ...shared
  } = parameters ?? {}
  const [first, ...rest] = resolveCurrencies(parameters ?? {})
  const store = sharedStore(parameters)
  const sponsorBudget = sharedSponsorBudget({ ...parameters, store })
  function create(currency: typeof first) {
    const configured = { ...shared, ...currency, sponsorBudget, store } as unknown as Omit<
      parameters,
      'currencies' | 'currency' | 'decimals' | 'chainId'
    > &
      typeof currency
    return charge_(configured as NoExtraKeys<typeof configured, charge_.Parameters>)
  }
  return [create(first), ...rest.map(create)] as const
}

/** Creates OUSD-first session offers with shared storage and currency-aware settlement helpers. */
function sessionOffers<
  const parameters extends CurrencyParameters<session_.Parameters> & MachineTokenOffer.Parameters,
>(
  parameters?: NoExtraKeys<
    parameters,
    CurrencyParameters<session_.Parameters> & MachineTokenOffer.Parameters
  >,
) {
  const {
    acceptMachineToken: _acceptMachineToken,
    currencies: _currencies,
    ...shared
  } = parameters ?? {}
  const [first, ...rest] = resolveCurrencies(parameters ?? {})
  const store = parameters?.store ?? fallbackStore('tempo.session')
  const settlements = new Map<string, session_.Extensions['settleScheduled']>()
  const verifiers = new Map<string, (channelId: `0x${string}`) => Promise<void>>()
  const key = (chainId: number, currency: string) => `${chainId}:${currency.toLowerCase()}`
  const settleScheduled: session_.Extensions['settleScheduled'] = (channel) => {
    const settle = settlements.get(key(channel.chainId, channel.token))
    if (!settle) throw new Error('Channel currency is not configured for this session handler.')
    return settle(channel)
  }
  const extensions: session_.Extensions = {
    settleScheduled,
    serveWebSocket: (options) =>
      Ws_.serve({
        ...options,
        store: ChannelStore.fromStore(store),
        beforeCharge: async (channelId) => {
          const channel = await ChannelStore.fromStore(store).getChannel(channelId)
          if (!channel) throw new Error('stream channel not found')
          const verify = verifiers.get(key(channel.chainId, channel.token))
          if (!verify)
            throw new Error('Channel currency is not configured for this session handler.')
          await verify(channelId)
        },
        // Failed settlements are reported by the session handler; the charged request stays served.
        onChargeCommitted: (channel) =>
          settleScheduled(channel).catch(Settlement.ignoreRetryableSettlementFailure),
      }),
  }
  function create(currency: typeof first) {
    const configured = { ...shared, ...currency, store } as unknown as Omit<
      parameters,
      'currencies' | 'currency' | 'decimals' | 'chainId'
    > &
      typeof currency & { store: typeof store }
    const method = session_(configured as NoExtraKeys<typeof configured, session_.Parameters>)
    settlements.set(key(currency.chainId, currency.currency), method.extensions!.settleScheduled)
    verifiers.set(key(currency.chainId, currency.currency), (channelId) =>
      verifyStream_(method, channelId),
    )
    return { ...method, extensions }
  }
  return [create(first), ...rest.map(create)] as const
}

/** Offers currencies for new subscriptions; stored subscriptions retain their authorized currency. */
function subscriptionOffers<const parameters extends CurrencyParameters<subscription_.Parameters>>(
  parameters: NoExtraKeys<parameters, CurrencyParameters<subscription_.Parameters>>,
) {
  const { currencies: _currencies, ...shared } = parameters
  const [first, ...rest] = resolveCurrencies(parameters)
  const store = parameters.store ?? fallbackStore('tempo.subscription')
  function create(currency: typeof first) {
    const configured = { ...shared, ...currency, store } as unknown as Omit<
      parameters,
      'currencies' | 'currency' | 'decimals' | 'chainId'
    > &
      typeof currency & { store: typeof store }
    return subscription_(
      configured as NoExtraKeys<
        typeof configured & subscription_.Parameters,
        subscription_.Parameters
      >,
    )
  }
  return [create(first), ...rest.map(create)] as const
}
