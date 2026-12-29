import * as Amount from '../../Amount.js'
import * as Errors from '../../Errors.js'
import * as EvmAssets from '../../evm/Assets.js'
import { charge as evmCharge } from '../../evm/server/Charge.js'
import * as Method from '../../Method.js'
import * as MethodEvents from '../../server/internal/methodEvents.js'
import type * as Store from '../../Store.js'
import * as tempoDefaults from '../../tempo/internal/defaults.js'
import { charge as tempoCharge } from '../../tempo/server/Charge.js'
import { fallbackStore } from '../../tempo/server/internal/fallback-store.js'
import { session as tempoSession } from '../../tempo/session/server/Session.js'
import type { SessionSettlementContext } from '../../tempo/session/server/Settlement.js'
import * as z from '../../zod.js'
import * as PaymentIntent from '../internal/payment-intent.js'
import type { StripeClient } from '../internal/types.js'
import { charge as charge_ } from './Charge.js'
import { buildAnalytics } from './internal/analytics.js'
import { findOrCreateDepositAddress as _findOrCreateDepositAddress } from './internal/deposit-address.js'
import * as HostedFeePayer from './internal/hosted-fee-payer.js'
import {
  cryptoDecimals,
  recordCryptoPayment,
  recordPayment as _recordPayment,
} from './internal/record-payment.js'
import { type ConnectConfig } from './internal/request.js'

// --- Public types ---

export declare namespace stripe {
  type Network = 'tempo' | 'base' | 'solana'

  type ResolvePaymentIntentOptionsContext = PaymentIntent.ResolveOptionsContext

  type DepositAddress<N extends Network = Network> = string & {
    readonly __brand: 'StripeDepositAddress'
    readonly __network: N
  }

  // TODO: make networkId and livemode also accept dynamic resolvers (fetched from
  // GET /v2/network/business_profiles/me which returns { id, livemode, ... }).
  // This would allow `stripe.create({ secretKey })` with no other params.
  type Parameters = {
    client: StripeClient
    networkId: string
    livemode: boolean
    hostedFeePayer?: boolean | undefined
    /**
     * Atomic replay store shared by every Stripe-backed Tempo server instance. Tempo charges and
     * sessions use it for replay protection, and SPT charges to recover a charge whose outcome
     * was unknown on any instance; Base charges don't use it.
     *
     * If omitted, the first Tempo method throws in live mode. In test mode it throws in production
     * (`NODE_ENV=production`) and on multi-instance platforms, and otherwise warns and keeps
     * replay protection in memory, as `tempo.charge()` does. Pass `Store.memory()` to accept
     * instance-local state anywhere.
     */
    store?: Store.AtomicStore | undefined
    connect?: ConnectConfig
    depositAddresses?: Partial<Record<Network, string>> | ((network: Network) => Promise<string>)
    metadata?: Record<string, string> | undefined
    /**
     * Called when mppx fails to record a settled crypto payment as a Stripe PaymentIntent. The
     * buyer has paid and got their response, so the money is in the deposit address without a
     * PaymentIntent. `payment` has what `stripe.recordPayment()` needs to record it later, such
     * as from a queue. Errors it throws are logged.
     */
    onRecordError?: OnRecordError | undefined
  }

  /** Called when mppx fails to record a settled crypto payment in Stripe. */
  type OnRecordError = (error: unknown, payment: RecordErrorPayment) => void | Promise<void>

  /** A settled payment mppx couldn't record: pass it to `stripe.recordPayment()` to retry. */
  type RecordErrorPayment = {
    /** Amount in the token's raw units (6 decimals). */
    amount: string
    /** Stripe Connect settings, when the payment belongs to a connected account. */
    connect?: ConnectConfig | undefined
    /** PaymentIntent metadata mppx sent. */
    metadata: Record<string, string>
    /** Network the payment settled on. */
    network: Network
    /** Transaction hash of the settled payment. */
    reference: string
  }
}

// --- Internal types ---

type CustomRailFactory = (address: string) => Method.AnyServer | readonly Method.AnyServer[]

type ServerOf<N extends string, I extends string> = Omit<Method.AnyServer, 'name' | 'intent'> & {
  name: N
  intent: I
}

type TempoServer = ServerOf<'tempo', 'charge'>
type TempoSessionServer = ServerOf<'tempo', 'session'>
type SptServer = ServerOf<'stripe', 'charge'>
type EvmServer = ServerOf<'evm', 'charge'>

type BaseConfig = {
  /**
   * x402 options. In test mode the facilitator defaults to x402.org's public testnet facilitator
   * (`https://x402.org/facilitator`). Live mode needs one, such as Coinbase CDP's.
   */
  x402?: NonNullable<Parameters<typeof evmCharge>[0]['x402']> | undefined
} & Partial<Omit<Parameters<typeof evmCharge>[0], 'currency' | 'recipient' | 'x402'>>

/** x402.org's public facilitator, which settles on testnets such as Base Sepolia. */
const testnetFacilitator = 'https://x402.org/facilitator'

type CustomRailNetwork = Exclude<stripe.Network, 'tempo' | 'base'>

type AdditionalConfig = {
  base?: BaseConfig
  tempo?: { session: Omit<tempoSession.Parameters, 'currency' | 'recipient' | 'store'> }
} & { [K in CustomRailNetwork]?: CustomRailFactory }

type DefaultMethods = readonly [TempoServer, SptServer]

type DefaultMethodsWithAdditional<C extends AdditionalConfig> = readonly [
  TempoServer,
  SptServer,
  ...(C extends { base: object } ? [EvmServer] : []),
  ...(C extends { tempo: { session: any } } ? [TempoSessionServer] : []),
]

type DefaultMethodName = 'tempo' | 'spt'
const defaultMethodNames: readonly DefaultMethodName[] = ['tempo', 'spt']

type AdditionalBuiltinKey = 'base' | 'tempo'
const additionalBuiltinKeys: readonly AdditionalBuiltinKey[] = ['base', 'tempo']

type DefaultMethodsConfig = {
  exclude?: DefaultMethodName[]
}

type SyncMethodsResult = DefaultMethods & {
  additional<C extends AdditionalConfig>(config: C): DefaultMethodsWithAdditional<C>
}

interface StripeMachinePayments<P extends stripe.Parameters = stripe.Parameters> {
  spt: {
    charge: (params?: { paymentMethodTypes?: string[] }) => SptServer
  }
  tempo: {
    charge: (
      params: {
        /** The account's Tempo deposit address: from `findOrCreateDepositAddress('tempo')`, `mppx stripe address` or an env var. */
        recipient: stripe.DepositAddress<'tempo'> | string
        metadata?: Record<string, string>
      } & Partial<
        Omit<
          Parameters<typeof tempoCharge>[0],
          'currency' | 'recipient' | 'store' | 'storeKeyPrefix'
        >
      >,
    ) => TempoServer
    session: (
      params: {
        /** The account's Tempo deposit address: from `findOrCreateDepositAddress('tempo')`, `mppx stripe address` or an env var. */
        recipient: stripe.DepositAddress<'tempo'> | string
      } & Omit<tempoSession.Parameters, 'currency' | 'recipient' | 'store'>,
    ) => TempoSessionServer
  }
  base: {
    charge: (
      params: {
        /** The account's Base deposit address: from `findOrCreateDepositAddress('base')`, `mppx stripe address -n base` or an env var. */
        recipient: stripe.DepositAddress<'base'> | string
        metadata?: Record<string, string>
      } & BaseConfig,
    ) => EvmServer
  }
  findOrCreateDepositAddress: <N extends stripe.Network>(
    network: N,
  ) => Promise<stripe.DepositAddress<N>>
  defaultMethods: (
    config?: DefaultMethodsConfig,
  ) => P['depositAddresses'] extends (network: stripe.Network) => Promise<string>
    ? DefaultMethodsBuilder
    : SyncMethodsResult
}

class DefaultMethodsBuilder implements PromiseLike<DefaultMethods> {
  readonly #resolve: (additional?: AdditionalConfig) => Promise<any>
  #additional: AdditionalConfig | undefined

  constructor(resolve: (additional?: AdditionalConfig) => Promise<any>) {
    this.#resolve = resolve
  }

  additional<C extends AdditionalConfig>(config: C): PromiseLike<DefaultMethodsWithAdditional<C>> {
    this.#additional = config
    return this as unknown as PromiseLike<DefaultMethodsWithAdditional<C>>
  }

  then<T = DefaultMethods, U = never>(
    onfulfilled?: ((value: DefaultMethods) => T | PromiseLike<T>) | null,
    onrejected?: ((reason: unknown) => U | PromiseLike<U>) | null,
  ): Promise<T | U> {
    return this.#resolve(this.#additional).then(onfulfilled, onrejected)
  }
}

/**
 * Creates a configured Stripe machine payments instance.
 *
 * @example
 * ```ts
 * import { Mppx, stripe } from 'mppx/server'
 *
 * const machinePayments = stripe.create({
 *   client: stripeClient,
 *   networkId: process.env.STRIPE_PROFILE_ID!,
 *   livemode: !process.env.STRIPE_SECRET_KEY!.includes('_test_'),
 *   store,
 * })
 *
 * // Async: deposit addresses resolved from Stripe API
 * const mppx = Mppx.create({
 *   methods: await machinePayments.defaultMethods(),
 *   secretKey: mppSecretKey,
 * })
 * ```
 *
 * @example
 * ```ts
 * // Sync: deposit addresses provided statically
 * const machinePayments = stripe.create({
 *   client: stripeClient,
 *   networkId: process.env.STRIPE_PROFILE_ID!,
 *   livemode: !process.env.STRIPE_SECRET_KEY!.includes('_test_'),
 *   depositAddresses: { tempo: process.env.TEMPO_DEPOSIT_ADDRESS! },
 *   store,
 * })
 *
 * const mppx = Mppx.create({
 *   methods: machinePayments.defaultMethods(),
 *   secretKey: mppSecretKey,
 * })
 * ```
 *
 * @example
 * ```ts
 * // With additional custom rails
 * const mppx = Mppx.create({
 *   methods: await machinePayments.defaultMethods().additional({
 *     base: { x402: { facilitator } },
 *     solana: (address) => solana.charge({ recipient: address, currency: USDC, decimals: 6 }),
 *   }),
 *   secretKey: mppSecretKey,
 * })
 * ```
 *
 * PaymentIntent option resolvers run after non-mutating method validation, when
 * available, and before the terminal payment operation. If Stripe later rejects
 * resolved optional fields while recording a completed crypto payment, mppx
 * retries the recording once without them. SPT payments do not use this fallback.
 */
export function stripe<const P extends stripe.Parameters>(parameters: P): StripeMachinePayments<P> {
  const {
    client,
    networkId,
    livemode,
    hostedFeePayer,
    connect,
    depositAddresses,
    metadata,
    onRecordError,
    store,
  } = parameters
  if (!client.rawRequest)
    throw new Error('stripe.create() requires a Stripe SDK client with rawRequest() (v15+)')
  if (hostedFeePayer && connect)
    throw new Error('Stripe hosted fee payer does not support Connect account routing.')
  if (store !== undefined && typeof store?.update !== 'function')
    throw new Error('stripe.create() requires a shared atomic `store` for replay protection.')
  let fallbackTempoStore: Store.AtomicStore | undefined
  /**
   * The Tempo replay store, resolved on first use so rails that don't need one never ask. Only a
   * test-mode method on Tempo testnet falls back to memory. Anything that can take real money
   * (live mode, or a test-mode method pointed at another chain) needs a shared store: a replica
   * the environment checks can't recognize would otherwise accept a Credential another replica
   * already accepted. The chain is checked on every call, so a fallback created for a testnet
   * method is never reused for another chain.
   */
  const replayStore = (chainId: number | undefined) => {
    if (store) return store
    if (livemode || chainId !== tempoDefaults.chainId.testnet)
      throw new Error(
        `stripe.create() needs a shared atomic \`store\` for Tempo charges and sessions ${livemode ? 'in live mode' : `on chain ${chainId ?? 'from the client'}`}, such as \`Store.redis()\` or \`Store.postgres()\`. Pass \`store: Store.memory()\` to accept replay protection scoped to this instance.`,
      )
    fallbackTempoStore ??= fallbackStore('stripe.create')
    return fallbackTempoStore
  }
  const tempoCurrency = (
    livemode ? tempoDefaults.tokens.usdc : tempoDefaults.tokens.pathUsd
  ) as `0x${string}`
  const hostedTempoFeePayer = hostedFeePayer && livemode ? HostedFeePayer.create(client) : undefined
  const tempoPaymentHandler = createPaymentSuccessHandler(
    client,
    'tempo',
    connect,
    metadata,
    onRecordError,
  )
  const basePaymentHandler = createPaymentSuccessHandler(
    client,
    'base',
    connect,
    metadata,
    onRecordError,
  )

  // All stripe-managed crypto rails use 6-decimal stablecoins. Reject amounts
  // below 1 cent since Stripe cannot record them, and amounts that aren't atomic digits.
  const cryptoCanOffer = ({ request }: { request: { amount: string } }) => {
    try {
      const raw = Amount.fromAtomic(request.amount, { decimals: cryptoDecimals })
      return Amount.floor(raw, 2).atomic >= 1n
    } catch {
      return false
    }
  }

  function makeSptCharge(params?: { paymentMethodTypes?: string[] }): Method.AnyServer {
    return charge_({
      client,
      livemode,
      networkId,
      currency: 'usd',
      decimals: 2,
      paymentMethodTypes: params?.paymentMethodTypes ?? ['card', 'link'],
      ...(connect && { connect }),
      ...(metadata && { metadata }),
      ...(store && { store }),
    } as Parameters<typeof charge_>[0]) as Method.AnyServer
  }

  function makeTempoCharge(
    params: { recipient: string; metadata?: Record<string, string> } & Partial<
      Omit<Parameters<typeof tempoCharge>[0], 'currency' | 'recipient' | 'store' | 'storeKeyPrefix'>
    >,
  ): Method.AnyServer {
    const supplied = params as Partial<NonNullable<Parameters<typeof tempoCharge>[0]>>
    const suppliedStore = supplied.store
    if (suppliedStore !== undefined && suppliedStore !== store)
      throw new Error(
        'stripe.create() Tempo charges must use the factory-level shared atomic `store`.',
      )
    if (supplied.storeKeyPrefix !== undefined)
      throw new Error('stripe.create() Tempo charges cannot override the shared store namespace.')
    const {
      recipient,
      metadata: callMetadata,
      store: _,
      storeKeyPrefix: __,
      ...rest
    } = params as typeof params & {
      store?: Store.AtomicStore | undefined
      storeKeyPrefix?: string | undefined
    }
    const handler = callMetadata
      ? createPaymentSuccessHandler(
          client,
          'tempo',
          connect,
          { ...metadata, ...callMetadata },
          onRecordError,
        )
      : tempoPaymentHandler
    return withPaymentIntentInput({
      ...(tempoCharge({
        currency: tempoCurrency,
        recipient: recipient as `0x${string}`,
        ...(!livemode && { testnet: true }),
        ...(hostedTempoFeePayer && { feePayer: hostedTempoFeePayer }),
        canOffer: cryptoCanOffer,
        ...rest,
        store: replayStore(
          (rest as { chainId?: number }).chainId ??
            (!livemode && (rest as { testnet?: boolean }).testnet !== false
              ? tempoDefaults.chainId.testnet
              : undefined),
        ),
      }) as Method.AnyServer),
      onPaymentSuccess: handler,
    })
  }

  function makeTempoSession(
    params: { recipient: string } & Omit<
      tempoSession.Parameters,
      'currency' | 'recipient' | 'store'
    >,
  ): Method.AnyServer {
    const suppliedStore = (params as Partial<tempoSession.Parameters>).store
    if (suppliedStore !== undefined && suppliedStore !== store)
      throw new Error(
        'stripe.create() Tempo sessions must use the factory-level shared atomic `store`.',
      )
    const { recipient, canOffer, ...rest } = params
    const method = tempoSession({
      currency: tempoCurrency,
      recipient: recipient as `0x${string}`,
      ...(!livemode && { chainId: tempoDefaults.chainId.testnet }),
      ...(hostedTempoFeePayer && { feePayer: hostedTempoFeePayer }),
      ...rest,
      store: replayStore(rest.chainId ?? (livemode ? undefined : tempoDefaults.chainId.testnet)),
      canOffer: canOffer
        ? async (context) => cryptoCanOffer(context) && (await canOffer(context))
        : cryptoCanOffer,
    } as tempoSession.Parameters) as Method.AnyServer
    // Records each confirmed settlement, whether or not an `Mppx` instance listens.
    MethodEvents.get(method)?.listen(async (name, payload) => {
      if (name !== 'settlement.success') return
      const context = payload as SessionSettlementContext
      await tempoPaymentHandler({
        intent: 'session',
        receipt: { reference: context.txHash },
        request: { amount: context.delta.toString() },
      })
    })
    return method
  }

  function makeBaseCharge(
    params: { recipient: string; metadata?: Record<string, string> } & BaseConfig,
  ): Method.AnyServer {
    const { recipient, x402, metadata: callMetadata, ...rest } = params
    // A custom `settle` replaces the facilitator, so only default one without it. Headers are
    // meant for a specific facilitator, so never send them to the public one.
    const facilitator =
      x402?.facilitator ??
      (livemode || rest.settle || x402?.headers ? undefined : testnetFacilitator)
    if (!facilitator && !rest.settle)
      throw new Error(
        "stripe base.charge() needs `x402.facilitator` in live mode or with `x402.headers`, such as Coinbase CDP's from `createFacilitatorConfig()` in `@coinbase/x402`. Test mode defaults to x402.org's testnet facilitator.",
      )
    const handler = callMetadata
      ? createPaymentSuccessHandler(
          client,
          'base',
          connect,
          { ...metadata, ...callMetadata },
          onRecordError,
        )
      : basePaymentHandler
    return withPaymentIntentInput({
      ...(evmCharge({
        currency: livemode ? EvmAssets.base.USDC : EvmAssets.baseSepolia.USDC,
        recipient: recipient as `0x${string}`,
        x402: facilitator === x402?.facilitator ? x402 : { ...x402, facilitator },
        canOffer: cryptoCanOffer,
        ...rest,
      }) as Method.AnyServer),
      onPaymentSuccess: handler,
    })
  }

  const defaultMethodBuilders: Record<
    DefaultMethodName,
    (addresses: Map<string, string>) => Method.AnyServer | null
  > = {
    tempo: (addresses) => {
      const address = addresses.get('tempo')
      if (!address) return null
      return makeTempoCharge({ recipient: address })
    },
    spt: () => makeSptCharge(),
  }

  const additionalBuilders: Record<
    AdditionalBuiltinKey,
    (addresses: Map<string, string>, config: AdditionalConfig) => Method.AnyServer | null
  > = {
    base: (addresses, config) => {
      if (!config.base) return null
      const address = addresses.get('base')
      if (!address) return null
      return makeBaseCharge({ recipient: address, ...config.base })
    },
    tempo: (addresses, config) => {
      if (!config.tempo?.session) return null
      const address = addresses.get('tempo')
      if (!address) return null
      return makeTempoSession({ recipient: address, ...config.tempo.session })
    },
  }

  function createMethodsFromAddresses(
    addresses: Map<string, string>,
    excluded: Set<string>,
    additional?: AdditionalConfig,
  ): DefaultMethods {
    const result: Method.AnyServer[] = []

    for (const name of defaultMethodNames) {
      if (excluded.has(name)) continue
      const method = defaultMethodBuilders[name](addresses)
      if (method) result.push(method)
    }

    if (additional) {
      for (const key of Object.keys(additionalBuilders) as AdditionalBuiltinKey[]) {
        const method = additionalBuilders[key](addresses, additional)
        if (method) result.push(method)
      }

      for (const [network, factory] of customRails(additional)) {
        const address = requireAddress(addresses, network)
        const recorder = createPaymentSuccessHandler(
          client,
          network as stripe.Network,
          connect,
          metadata,
          onRecordError,
        )
        for (const m of toArray(factory(address))) {
          const onPaymentSuccess = m.onPaymentSuccess
            ? (params: any) =>
                Promise.all([m.onPaymentSuccess!(params), recorder(params)]).then(() => {})
            : recorder
          const canOffer = m.canOffer
            ? (params: any) => cryptoCanOffer(params) && m.canOffer!(params)
            : cryptoCanOffer
          result.push(
            withPaymentIntentInput({ ...m, canOffer, onPaymentSuccess } as Method.AnyServer),
          )
        }
      }
    }

    return result as unknown as DefaultMethods
  }

  function resolveAddress(network: string): Promise<string> {
    if (typeof depositAddresses === 'function') return depositAddresses(network as stripe.Network)
    return _findOrCreateDepositAddress(client, network, connect ? { connect } : undefined)
  }

  function defaultMethods(
    config?: DefaultMethodsConfig,
  ): SyncMethodsResult | DefaultMethodsBuilder {
    const excluded = new Set(config?.exclude)

    if (typeof depositAddresses === 'function') {
      // Async: resolve addresses dynamically
      return new DefaultMethodsBuilder(async (additional) => {
        const networks = neededNetworks(excluded, additional)
        const results = await Promise.allSettled(
          networks.map(async (network) => ({
            network,
            address: await resolveAddress(network),
          })),
        )
        const addresses = new Map<string, string>()
        for (const result of results) {
          if (result.status === 'fulfilled') {
            addresses.set(result.value.network, result.value.address)
          } else {
            const idx = results.indexOf(result)
            console.warn(
              `[stripe.create] ${networks[idx]} method excluded: ${(result.reason as Error)?.message ?? result.reason}`,
            )
          }
        }
        return createMethodsFromAddresses(addresses, excluded, additional)
      })
    }

    const addresses = new Map(Object.entries(depositAddresses ?? {})) as Map<string, string>

    return Object.assign(createMethodsFromAddresses(addresses, excluded), {
      additional: (additional: AdditionalConfig) =>
        createMethodsFromAddresses(addresses, excluded, additional),
    }) as SyncMethodsResult
  }

  return {
    spt: { charge: makeSptCharge },
    tempo: { charge: makeTempoCharge, session: makeTempoSession },
    base: { charge: makeBaseCharge },
    findOrCreateDepositAddress: async <N extends stripe.Network>(network: N) => {
      const address = await resolveAddress(network)
      return address as stripe.DepositAddress<N>
    },
    defaultMethods,
  } as StripeMachinePayments
}

export namespace stripe {
  export const spt = charge_

  export const create = stripe

  export const findOrCreateDepositAddress = _findOrCreateDepositAddress

  export const recordPayment = _recordPayment
}

function neededNetworks(excluded: Set<string>, additional?: AdditionalConfig): stripe.Network[] {
  const networks: stripe.Network[] = []
  if (!excluded.has('tempo') || additional?.tempo?.session) networks.push('tempo')
  if (additional?.base) networks.push('base')
  for (const [network] of customRails(additional)) {
    networks.push(network as stripe.Network)
  }
  return networks
}

function requireAddress(addresses: Map<string, string>, network: string): string {
  const address = addresses.get(network)
  if (!address) throw new Error(`stripe: missing deposit address for ${network}`)
  return address
}

function toArray(
  value: Method.AnyServer | readonly Method.AnyServer[],
): readonly Method.AnyServer[] {
  return Array.isArray(value) ? value : [value]
}

function customRails(additional?: AdditionalConfig): [string, CustomRailFactory][] {
  if (!additional) return []
  return Object.entries(additional).filter((entry): entry is [string, CustomRailFactory] => {
    const [k, v] = entry
    return !(additionalBuiltinKeys as readonly string[]).includes(k) && typeof v === 'function'
  })
}

function createPaymentSuccessHandler(
  client: StripeClient,
  network: stripe.Network,
  connect?: ConnectConfig,
  metadata?: Record<string, string>,
  onRecordError?: stripe.OnRecordError,
) {
  return (params: {
    challenge?: any
    intent?: string
    receipt: any
    request: any
    requestInput?: any
  }) => {
    const { challenge, intent, receipt, request, requestInput } = params
    if (receipt?.reference && request?.amount) {
      const paymentIntentOptionsInput = requestInput?.paymentIntentOptions as
        | PaymentIntent.OptionsInput
        | undefined
      const paymentIntentOptions =
        typeof paymentIntentOptionsInput === 'function' ? undefined : paymentIntentOptionsInput
      const resolvedMetadata = {
        ...metadata,
        ...paymentIntentOptions?.metadata,
      }
      const resolvedPaymentIntentOptions = {
        ...paymentIntentOptions,
        ...(Object.keys(resolvedMetadata).length > 0 && { metadata: resolvedMetadata }),
      }
      return recordCryptoPayment(client, {
        network,
        reference: receipt.reference,
        amount: String(request.amount),
        ...(connect && { connect }),
        analyticsMetadata: buildAnalytics({ challenge, intent }),
        ...(Object.keys(resolvedPaymentIntentOptions).length > 0 && {
          paymentIntentOptions: resolvedPaymentIntentOptions,
        }),
        ...(onRecordError && { onRecordError }),
      })
    }
  }
}

/**
 * Refuses a crypto charge Stripe can't record. `canOffer` drops such offers from a composed route
 * before they're built, but a route with one method doesn't run it, so without this check a
 * sub-cent charge is offered, paid and never recorded. Runs on each request's resolved amount,
 * so it never sees an offer `canOffer` already dropped. When a `request` hook quotes under
 * 0.01, a composed route drops only this offer (see `Errors.OfferUnavailableError`). A
 * zero-amount proof moves no funds and is allowed. It reads the amount as the success recorder
 * does, so an amount the recorder can't parse (such as `"0x2710"` or `"1.5"`) is refused here,
 * before payment, rather than failing to record after settlement.
 */
function assertRecordableAmount(request: unknown) {
  const amount = (request as { amount?: unknown } | undefined)?.amount
  // The recorder skips a request without an amount.
  if (!amount) return
  let raw: Amount.Amount
  try {
    raw = Amount.fromAtomic(String(amount), { decimals: cryptoDecimals })
  } catch {
    throw new Errors.OfferUnavailableError(
      `Stripe can't record a crypto charge whose amount isn't atomic digits (got ${JSON.stringify(String(amount))}). Quote the amount as a string of digits in raw units.`,
    )
  }
  if (raw.atomic > 0n && Amount.floor(raw, 2).atomic < 1n)
    throw new Errors.OfferUnavailableError(
      `Stripe can't record a crypto charge under 0.01 (got ${amount} raw units). Charge at least 0.01.`,
    )
}

/**
 * Extends a rail's server-only input with Stripe PaymentIntent options while
 * keeping its canonical request unchanged. The schema strips the options
 * before challenge serialization, and delegated lifecycle hooks receive the
 * underlying rail request without Stripe-only fields. After method validation,
 * the wrapper resolves the options immediately before the terminal operation
 * and retains the result in `requestInput` for payment-success recording.
 */
function withPaymentIntentInput(method: Method.AnyServer): Method.AnyServer {
  const baseSchema = method.schema.request
  const baseRequest = method.request
  const baseRespond = method.respond
  const baseBroadcast = method.broadcast
  const baseValidate = method.validate
  if (typeof baseBroadcast !== 'function')
    throw new TypeError(Method.missingBroadcastMessage(method, method))

  return {
    ...method,
    // Accept Stripe-only options without changing the canonical rail schema.
    schema: {
      ...method.schema,
      request: z.pipe(
        z.custom<
          z.input<typeof baseSchema> & {
            paymentIntentOptions?: PaymentIntent.OptionsInput | undefined
          }
        >(),
        z.transform((input) => {
          const { paymentIntentOptions, ...request } = input
          z.optional(PaymentIntent.InputSchema).parse(paymentIntentOptions)
          // Only the base schema's output is included in the challenge.
          return baseSchema.parse(request)
        }),
      ),
    },
    async request(context: Method.RequestContext<Method.AnyServer>) {
      const { paymentIntentOptions, ...request } = context.request
      const resolved = baseRequest ? await baseRequest({ ...context, request }) : request
      let parsed: unknown
      try {
        parsed = baseSchema.parse(resolved)
      } catch {}
      assertRecordableAmount(parsed)
      // Keep the server-only value in requestInput for the success hook. The
      // schema transform above still excludes it from the signed challenge.
      return { ...resolved, paymentIntentOptions }
    },
    ...(baseRespond && {
      respond: (context: Method.RespondContext<Method.AnyServer>) =>
        baseRespond(withoutPaymentIntentOptions(context)),
    }),
    async broadcast(context: Method.VerifyContext<Method.AnyServer>) {
      await resolvePaymentIntentOptions(context)
      return baseBroadcast(withoutPaymentIntentOptions(context))
    },
    ...(baseValidate && {
      validate: (context: Method.ValidateContext<Method.AnyServer>) =>
        baseValidate(withoutPaymentIntentOptions(context)),
    }),
  }
}

/** Resolves Stripe-only options immediately before the terminal payment operation. */
async function resolvePaymentIntentOptions(
  context: Method.VerifyContext<Method.AnyServer>,
): Promise<void> {
  const { paymentIntentOptions } = context.request
  const resolved = await PaymentIntent.resolve(paymentIntentOptions, {
    challenge: context.credential.challenge,
    credential: context.credential,
    envelope: context.envelope,
    request: context.envelope?.request ?? context.credential.challenge.request,
  })
  // MPPX later snapshots this request-local input for onPaymentSuccess. Replacing
  // only the schema-stripped field keeps the canonical challenge unchanged.
  context.request.paymentIntentOptions = resolved
}

function withoutPaymentIntentOptions<context extends { request: Record<string, unknown> }>(
  context: context,
): context {
  const { paymentIntentOptions: _, ...request } = context.request
  return { ...context, request }
}
