/**
 * Server-side TIP-1034 precompile session payment method for request/response flows.
 *
 * Handles the full TIP20EscrowChannel lifecycle (open, voucher, top-up, close)
 * and one-shot settlement. Each incoming request carries a session credential
 * with a cumulative voucher that the server validates and records.
 */
import { isAddress, type Address, type Hex } from 'viem'
import { tempo as tempo_chain } from 'viem/chains'
import { Actions } from 'viem/tempo'

import * as Challenge from '../../../Challenge.js'
import * as Constants from '../../../Constants.js'
import * as Credential from '../../../Credential.js'
import * as Errors from '../../../Errors.js'
import * as Expires from '../../../Expires.js'
import * as ChallengeMeta from '../../../internal/challengeMeta.js'
import type { MaybePromise } from '../../../internal/types.js'
import type { LooseOmit, NoExtraKeys } from '../../../internal/types.js'
import * as Method from '../../../Method.js'
import * as MethodEvents from '../../../server/internal/methodEvents.js'
import * as Store from '../../../Store.js'
import * as Client from '../../../viem/Client.js'
import * as Account from '../../internal/account.js'
import * as defaults from '../../internal/defaults.js'
import * as FeePayer from '../../internal/fee-payer.js'
import type * as types from '../../internal/types.js'
import * as Methods from '../../Methods.js'
import * as ChargeServer from '../../server/Charge.js'
import { fallbackStore } from '../../server/internal/fallback-store.js'
import * as Transport from '../../server/internal/transport.js'
import * as Chain from '../precompile/Chain.js'
import { tip20ChannelEscrow } from '../precompile/Protocol.js'
import {
  deserializeSnapshot as deserializeSessionSnapshot,
  serializeSnapshot as serializeSessionSnapshot,
} from '../Snapshot.js'
import * as ChannelStore from './ChannelStore.js'
import { broadcastCredentialPayload, validateCredentialPayload } from './CredentialVerification.js'
import { requireSessionCredentialPayload, validateChannelState } from './CredentialVerification.js'
import {
  type ResolveSessionChannelId,
  resolveCredentialVerificationContext,
  resolveSessionChannelId,
  resolveSessionSnapshot,
  resolveSessionPaymentRequest,
  type SessionPaymentRequestInput,
} from './RequestState.js'
import { respondToSessionCredential } from './RequestState.js'
import {
  applyVerifiedHttpAccounting,
  chargeSessionChannel,
  resolveChannelStore,
  type SessionStoreInput,
  shouldApplyVerifiedHttpAccounting,
  shouldChargeVoucherOnAcceptance,
  type SettleChargedSessionChannel,
} from './Settlement.js'
import {
  ignoreRetryableSettlementFailure,
  isSettlementDue,
  maybeSettleScheduled,
  reportSessionSettlementFailure,
} from './Settlement.js'
import {
  resolveSettlementSchedule,
  type OnSessionSettlement,
  type OnSessionSettlementFailure,
  type SettlementSchedule,
} from './Settlement.js'
import * as SponsorshipLimit from './SponsorshipLimit.js'
import * as Ws from './Ws.js'

const streamVerifiers = new WeakMap<object, (channelId: Hex) => Promise<void>>()

/** @internal Reuses a method's escrow verifier when composing shared currency helpers. */
export function verifyStream(method: object, channelId: Hex): Promise<void> {
  const verify = streamVerifiers.get(method)
  if (!verify) throw new Error('Session stream verifier is not configured')
  return verify(channelId)
}

/** Server-side automatic settlement schedule. */
export type { SettlementSchedule } from './Settlement.js'
/** Server-side settlement event hook types. */
export type {
  OnSessionSettlement,
  OnSessionSettlementFailure,
  SessionSettlementContext,
  SessionSettlementFailureContext,
} from './Settlement.js'
/** Server-side hook types for request-identity channel bootstrap. */
export type {
  ResolveSessionChannelId,
  ResolveSessionChannelIdParameters,
  SessionChannelIdRequest,
} from './RequestState.js'
export { settle, settleBatch } from './Settlement.js'

type SessionDefaultValues = {
  amount: session.Parameters['amount']
  currency: session.Parameters['currency']
  decimals: number
  operator: session.Parameters['operator']
  recipient: Address | undefined
  suggestedDeposit: session.Parameters['suggestedDeposit']
  unitType: session.Parameters['unitType']
}

function deriveServerDefaults<const parameters extends session.Parameters>(
  values: SessionDefaultValues,
): session.DeriveDefaults<parameters> {
  // `Method.toServer()` models defaults from request input fields. Tempo session
  // defaults are assembled after account/currency resolution, so keep the
  // unavoidable generic bridge in one place instead of the control-flow body.
  return values as unknown as session.DeriveDefaults<parameters>
}

function deriveTransport<const parameters extends session.Parameters>(
  transport: Transport.Sse | undefined,
): parameters['sse'] extends false | undefined ? undefined : Transport.Sse {
  return transport as parameters['sse'] extends false | undefined ? undefined : Transport.Sse
}

type BootstrapCharge = ReturnType<typeof ChargeServer.charge>

type BootstrapPreflightParameters = {
  capturedRequest?: Method.CapturedRequest | undefined
  charge: BootstrapCharge
  credential: Credential.Credential | null
  decimals: number
  defaultRecipient?: Address | undefined
  expires?: string | undefined
  getClient(parameters: {
    chainId?: number | undefined
  }): MaybePromise<{ chain?: { id?: number | undefined } | undefined }>
  input: Request
  parameterChainId?: number | undefined
  parameterEscrowContract?: Address | undefined
  paymentRequest: SessionPaymentRequestInput
  realm: string
  resolveChannelId?: ResolveSessionChannelId | undefined
  secretKey: string
  secretKeys: readonly string[]
  store: ChannelStore.ChannelStore
}

type BootstrapChargeRequest = {
  amount: '0'
  chainId?: number | undefined
  currency: string
  decimals: number
  recipient?: string | undefined
}

async function resolveBootstrapChargeRequest(
  parameters: Pick<
    BootstrapPreflightParameters,
    'decimals' | 'defaultRecipient' | 'getClient' | 'parameterChainId' | 'paymentRequest'
  >,
): Promise<BootstrapChargeRequest> {
  const { decimals, defaultRecipient, getClient, parameterChainId, paymentRequest } = parameters
  const chainId = paymentRequest.chainId ?? parameterChainId ?? (await getClient({})).chain?.id
  return {
    amount: '0',
    ...(chainId !== undefined ? { chainId } : {}),
    currency: paymentRequest.currency,
    decimals,
    recipient: paymentRequest.recipient ?? defaultRecipient,
  }
}

/** Returns an EVM address in lowercase hex; any other value is returned unchanged. */
function lowercaseAddress<value>(value: value): value {
  return (
    typeof value === 'string' && /^0x[0-9a-fA-F]{40}$/.test(value) ? value.toLowerCase() : value
  ) as value
}

function isBootstrapChargeCredential(credential: Credential.Credential | null) {
  return (
    credential?.challenge.method === Constants.Methods.tempo &&
    credential.challenge.intent === Constants.Intents.charge
  )
}

function createBootstrapChallenge(parameters: {
  expires?: string | undefined
  realm: string
  request: BootstrapChargeRequest
  secretKey: string
}) {
  return Challenge.fromMethod(Methods.charge, {
    expires: parameters.expires,
    meta: ChallengeMeta.withNonce(undefined),
    realm: parameters.realm,
    request: parameters.request,
    secretKey: parameters.secretKey,
  })
}

function respondBootstrapChallenge(challenge: Challenge.Challenge, error?: Errors.PaymentError) {
  const headers = new Headers({ 'Cache-Control': 'no-store' })
  // A 403 is final: omit the challenge, as `Transport.http()` does.
  if (error?.status !== 403)
    headers.set(Constants.Headers.wwwAuthenticate, Challenge.serialize(challenge))
  if (!error) return new Response(null, { status: 402, headers })
  headers.set('Content-Type', 'application/problem+json')
  return new Response(
    JSON.stringify(error.toProblemDetails(error.status === 403 ? undefined : challenge.id)),
    { status: error.status, headers },
  )
}

function assertBootstrapChallengeMatches(
  expected: Challenge.Challenge,
  actual: Challenge.Challenge,
) {
  if (actual.method !== Constants.Methods.tempo || actual.intent !== Constants.Intents.charge)
    throw new Errors.InvalidChallengeError({ id: actual.id, reason: 'not a bootstrap challenge' })
  if (!sameRequestValue(expected.request.amount, actual.request.amount))
    throw new Errors.InvalidChallengeError({ id: actual.id, reason: 'bootstrap amount mismatch' })
  if (!sameRequestValue(expected.request.currency, actual.request.currency))
    throw new Errors.InvalidChallengeError({ id: actual.id, reason: 'bootstrap currency mismatch' })
  if (!sameRequestValue(expected.request.recipient, actual.request.recipient))
    throw new Errors.InvalidChallengeError({
      id: actual.id,
      reason: 'bootstrap recipient mismatch',
    })
  const expectedChainId = readMethodDetail(expected.request, 'chainId')
  const actualChainId = readMethodDetail(actual.request, 'chainId')
  if (!sameRequestValue(expectedChainId, actualChainId))
    throw new Errors.InvalidChallengeError({ id: actual.id, reason: 'bootstrap chain mismatch' })
}

function readMethodDetail(request: unknown, key: string) {
  if (!request || typeof request !== 'object') return undefined
  const methodDetails = (request as { methodDetails?: unknown }).methodDetails
  if (!methodDetails || typeof methodDetails !== 'object') return undefined
  return (methodDetails as Record<string, unknown>)[key]
}

function sameRequestValue(a: unknown, b: unknown) {
  return a === b || (a === undefined && b === undefined)
}

function readBootstrapAddress(value: unknown, label: string): Address {
  if (typeof value === 'string' && isAddress(value, { strict: false })) return value
  throw new Errors.VerificationFailedError({ reason: `missing bootstrap ${label}` })
}

function resolveBootstrapEscrowContract(
  paymentRequest: SessionPaymentRequestInput,
  parameterEscrowContract?: Address | undefined,
): Address {
  const requestEscrow = (paymentRequest as { escrowContract?: unknown }).escrowContract
  if (requestEscrow === undefined) return parameterEscrowContract ?? tip20ChannelEscrow
  return readBootstrapAddress(requestEscrow, 'escrowContract')
}

function readBootstrapChainId(value: unknown): number {
  if (typeof value === 'number') return value
  throw new Errors.VerificationFailedError({ reason: 'missing bootstrap chainId' })
}

async function verifyBootstrapCredential(parameters: {
  challenge: Challenge.Challenge
  charge: BootstrapCharge
  credential: Credential.Credential
  rawRequest: BootstrapChargeRequest
  secretKeys: readonly string[]
}) {
  const { challenge, charge, credential, rawRequest, secretKeys } = parameters
  if (!Challenge.verify(credential.challenge, { secretKey: secretKeys }))
    throw new Errors.InvalidChallengeError({
      id: credential.challenge.id,
      reason: 'challenge was not issued by this server',
    })
  Expires.assert(credential.challenge.expires, credential.challenge.id)
  assertBootstrapChallengeMatches(challenge, credential.challenge)
  const payload = Methods.charge.schema.credential.payload.safeParse(credential.payload)
  if (!payload.success) throw new Errors.InvalidPayloadError()
  const context = { credential: { ...credential, payload: payload.data }, request: rawRequest }
  await charge.validate?.({ ...context, operation: 'broadcast' } as never)
  return charge.broadcast(context as never)
}

async function handleBootstrapPreflight(
  parameters: BootstrapPreflightParameters,
): Promise<Response | undefined> {
  const request = await resolveBootstrapChargeRequest(parameters)
  const challenge = createBootstrapChallenge({
    expires: parameters.expires,
    realm: parameters.realm,
    request,
    secretKey: parameters.secretKey,
  })

  if (!parameters.credential) return respondBootstrapChallenge(challenge)
  if (!isBootstrapChargeCredential(parameters.credential)) return undefined

  try {
    await verifyBootstrapCredential({
      challenge,
      charge: parameters.charge,
      credential: parameters.credential,
      rawRequest: request,
      secretKeys: parameters.secretKeys,
    })
  } catch (error) {
    return respondBootstrapChallenge(
      challenge,
      error instanceof Errors.PaymentError
        ? error
        : new Errors.InternalPaymentError({ cause: error }),
    )
  }

  const channelId = await resolveSessionChannelId({
    capturedRequest: parameters.capturedRequest,
    credential: parameters.credential,
    request: parameters.paymentRequest,
    resolveChannelId: parameters.resolveChannelId,
    source: parameters.credential.source,
    store: parameters.store,
  })
  const snapshot = await resolveSessionSnapshot({
    amount: 0n,
    channelId,
    expected: {
      chainId: readBootstrapChainId(request.chainId),
      currency: readBootstrapAddress(request.currency, 'currency'),
      escrowContract: resolveBootstrapEscrowContract(
        parameters.paymentRequest,
        parameters.parameterEscrowContract,
      ),
      recipient: readBootstrapAddress(request.recipient, 'recipient'),
    },
    store: parameters.store,
  })
  const headers = new Headers({ 'Cache-Control': 'no-store' })
  if (snapshot) {
    headers.set(Constants.Headers.paymentSession, snapshot.channelId)
    headers.set(Constants.Headers.paymentSessionSnapshot, serializeSessionSnapshot(snapshot))
  }
  return new Response(null, { status: 204, headers })
}

/** Binds a reusable session challenge to its route and channel terms but not to its quoted amount. */
const reusableSessionBinding: Method.StableBindingFn<typeof Methods.session> = (request) => {
  const { methodDetails } = request
  return {
    chainId: methodDetails.chainId,
    currency: request.currency,
    escrowContract: methodDetails.escrowContract,
    operator: methodDetails.operator,
    recipient: request.recipient,
    sessionProtocol: methodDetails[Constants.MethodDetailKeys.sessionProtocol],
    unitType: request.unitType,
  }
}

/**
 * Creates a server-side TIP20EscrowChannel precompile session payment method.
 *
 * Creates one method for one currency. Without `currency` it accepts the chain's default
 * currency (USDC.e on mainnet, pathUSD on testnet). Use `tempo()` or `tempo.session()`
 * from `mppx/server` for ordered offers that accept OUSD first.
 */
export function session<const parameters extends session.Parameters>(
  p?: NoExtraKeys<parameters, session.Parameters>,
) {
  const parameters = p as parameters
  Method.assertNoOnPaymentSuccess('tempo/session', parameters)
  Method.assertNoRemovedOptions('tempo/session', parameters, {
    onSessionSettlement: "Listen with mppx.on('settlement.success', handler).",
    onSessionSettlementFailure: "Listen with mppx.on('settlement.failed', handler).",
  })
  const {
    amount,
    channelStateTtl = 5_000,
    currency = defaults.resolveCurrency(parameters),
    decimals = defaults.decimals,
    operator,
    store: rawStore = fallbackStore('tempo.session'),
    suggestedDeposit,
    unitType,
  } = parameters
  const settlementSchedule = resolveSettlementSchedule(parameters.settlementSchedule, decimals)
  SponsorshipLimit.assertParameters(parameters.sponsorshipLimit)
  const sponsorshipLimit = SponsorshipLimit.resolve(parameters.sponsorshipLimit, rawStore)
  // Settlements reach `mppx.on('settlement.success' | 'settlement.failed')` on every `Mppx`
  // this method is configured on.
  const events = MethodEvents.create()
  const onSessionSettlement: OnSessionSettlement = async (context) => {
    await events.emit('settlement.success', context)
  }
  const onSessionSettlementFailure: OnSessionSettlementFailure = async (context) => {
    await events.emit('settlement.failed', context)
  }

  const store = ChannelStore.fromStore(rawStore)
  // Charges and credits need writes serialized across processes. Rejecting other stores here,
  // instead of on the first charge, keeps a paid open from being funded and then refused.
  if (store.atomic === false)
    throw new Error(
      'tempo.session() requires a store with an atomic `update` method, such as `Store.memory()`, `Store.redis()` or `Store.cloudflare()` with `update`.',
    )
  const lastOnChainVerified = new Map<Hex, number>()
  const { account, feePayer, remoteFeePayer, recipient } = Account.resolve(parameters)
  const configuredFeePayer =
    feePayer ?? (remoteFeePayer || parameters.feePayer === true ? true : undefined)
  const getClient = Client.getResolver({
    chain: tempo_chain,
    remoteFeePayer,
    getClient: parameters.getClient,
    rpcUrl: defaults.rpcUrl,
  })
  const settleScheduled: SettleChargedSessionChannel = async (channel) => {
    if (!isSettlementDue(channel, settlementSchedule)) return undefined
    const client = await (async () => getClient({ chainId: channel.chainId }))().catch(
      async (error) => {
        await reportSessionSettlementFailure(onSessionSettlementFailure, {
          chainId: channel.chainId,
          channelId: channel.channelId,
          error,
          trigger: 'scheduled',
        })
        throw error
      },
    )
    return maybeSettleScheduled({
      account,
      channel,
      client,
      ...(configuredFeePayer ? { feePayer: configuredFeePayer } : {}),
      feePayerPolicy: parameters.feePayerPolicy,
      feeToken: parameters.feeToken,
      onSessionSettlement,
      onSessionSettlementFailure,
      schedule: settlementSchedule,
      store,
    })
  }
  // A failed scheduled settlement is reported and retried by the next one; the charged request
  // stays served because the payer's voucher already covers the charge.
  const settleCharged: SettleChargedSessionChannel = (channel) =>
    settleScheduled(channel).catch(ignoreRetryableSettlementFailure)
  // Stream checks have a bounded TTL even when callers disable validation caching.
  // Cache only successful reads; RPC failures must stop delivery.
  const beforeStreamCharge = async (channelId: Hex) => {
    channelId = ChannelStore.normalizeChannelId(channelId)
    const channel = await store.getChannel(channelId)
    if (!channel || channel.finalized || channel.closeRequestedAt !== 0n)
      throw new Errors.ChannelClosedError({ reason: 'stream channel is closed' })
    const now = Date.now()
    const ttl = Math.min(Math.max(channelStateTtl, 0), 5_000)
    const lastVerified = lastOnChainVerified.get(channelId)
    if (lastVerified !== undefined && now >= lastVerified && now - lastVerified < ttl) return
    let state: Chain.ChannelState
    try {
      const client = await getClient({ chainId: channel.chainId })
      state = await Chain.getChannelState(client, channelId, channel.escrowContract)
    } catch {
      // Transport errors can include private RPC URLs or authentication details.
      throw new Error('Unable to verify stream escrow')
    }
    validateChannelState(state)
    lastOnChainVerified.set(channelId, now)
  }
  const serveWebSocket: session.Extensions['serveWebSocket'] = (options) =>
    Ws.serve({
      ...options,
      beforeCharge: beforeStreamCharge,
      onChargeCommitted: settleCharged,
      store,
    })
  const bootstrapCharge = ChargeServer.charge({
    account,
    chainId: parameters.chainId,
    currency,
    decimals,
    feePayer: parameters.feePayer,
    getClient: parameters.getClient,
    recipient,
    store: rawStore,
  })

  type SessionTransport = parameters['sse'] extends false | undefined ? undefined : Transport.Sse
  const transport = parameters.sse
    ? Transport.sse({
        ...(typeof parameters.sse === 'object' ? parameters.sse : {}),
        beforeCharge: beforeStreamCharge,
        reusableChallenges: parameters.reusableChallenges,
        settleCharged,
        store,
      })
    : undefined

  const validateCredential: Method.ValidateFn<typeof Methods.session> = async ({
    credential,
    operation,
    request,
  }) => {
    const payload = requireSessionCredentialPayload(credential.payload)
    const context = await resolveCredentialVerificationContext({
      decimals,
      feePayer: configuredFeePayer,
      getClient,
      minVoucherDelta: parameters.minVoucherDelta,
      request,
    })

    // A broadcast voucher is checked against the stored channel by the update that accepts it.
    const details =
      operation === 'broadcast' && payload.action === 'voucher'
        ? {
            action: payload.action,
            channelId: ChannelStore.normalizeChannelId(payload.channelId),
          }
        : await validateCredentialPayload({
            account,
            allowPendingClose: operation === 'broadcast',
            challenge: credential.challenge,
            channelStateTtl,
            chainId: context.chainId,
            client: context.client,
            configurableVouchers: parameters.configurableVouchers,
            credentialSource: credential.source,
            escrow: context.escrow,
            expectedOperator: context.methodDetails.operator,
            feePayer: context.feePayer,
            feePayerPolicy: parameters.feePayerPolicy,
            feeToken: context.methodDetails.feeToken,
            lastOnChainVerified,
            minVoucherDelta: context.minVoucherDelta,
            payload,
            store,
            voucherStateMaxAge: parameters.voucherStateMaxAge,
          })

    return {
      challenge: credential.challenge,
      credential: { ...credential, payload },
      details,
      intent: 'session' as const,
      method: 'tempo' as const,
      request: context.request,
      source: credential.source,
    }
  }

  const broadcastCredential: Method.BroadcastFn<typeof Methods.session> = async ({
    credential,
    envelope,
    request,
  }) => {
    const { challenge } = credential
    const payload = requireSessionCredentialPayload(credential.payload)
    const context = await resolveCredentialVerificationContext({
      decimals,
      feePayer: configuredFeePayer,
      getClient,
      minVoucherDelta: parameters.minVoucherDelta,
      request,
    })

    const prepaidRefundKey = parameters.sse ? `stream:${globalThis.crypto.randomUUID()}` : undefined
    const markPrepaidReceipt = (receipt: Parameters<typeof Transport.markPrepaidSessionTick>[0]) =>
      Transport.markPrepaidSessionTick(receipt, prepaidRefundKey)
    const chargeAmount =
      (parameters.chargeOnAcceptance || parameters.sse) &&
      shouldChargeVoucherOnAcceptance({
        capturedRequest: envelope?.capturedRequest,
        payloadAction: payload.action,
        unitType: context.request.unitType,
      })
        ? BigInt(context.request.amount ?? challenge.request.amount)
        : undefined
    const acceptance: { charged?: ChannelStore.State } = {}
    const settleAcceptedCharge: SettleChargedSessionChannel = (channel) =>
      maybeSettleScheduled({
        account,
        client: context.client,
        ...(context.feePayer ? { feePayer: context.feePayer } : {}),
        feePayerPolicy: parameters.feePayerPolicy,
        feeToken: parameters.feeToken,
        onSessionSettlement,
        onSessionSettlementFailure,
        schedule: settlementSchedule,
        store,
        channel,
      }).catch(ignoreRetryableSettlementFailure)
    const sessionReceipt = await broadcastCredentialPayload({
      account,
      challenge,
      chargeAmount,
      prepaidRefundKey,
      onCharged: (channel) => {
        acceptance.charged = channel
      },
      channelStateTtl,
      chainId: context.chainId,
      client: context.client,
      configurableVouchers: parameters.configurableVouchers,
      credentialSource: credential.source,
      escrow: context.escrow,
      expectedOperator: context.methodDetails.operator,
      feePayer: await SponsorshipLimit.limitFeePayer({
        chainId: context.chainId,
        feePayer: context.feePayer,
        limit: sponsorshipLimit,
        payload,
        readConfigCommitment: (account) =>
          Actions.accounts.getConfigCommitment(context.client, { account }),
      }),
      sponsorshipLimit,
      feePayerPolicy: parameters.feePayerPolicy,
      feeToken: context.methodDetails.feeToken,
      lastOnChainVerified,
      minVoucherDelta: context.minVoucherDelta,
      onSessionSettlement,
      onSessionSettlementFailure,
      payload,
      requireVoucherAdvance: shouldApplyVerifiedHttpAccounting({
        capturedRequest: envelope?.capturedRequest,
        payloadAction: payload.action,
        sseEnabled: Boolean(parameters.sse),
        unitType: context.request.unitType,
      }),
      store,
      voucherStateMaxAge: parameters.voucherStateMaxAge,
    })

    if (acceptance.charged) {
      const settlementTxHash = await settleAcceptedCharge(acceptance.charged)
      const receipt = {
        ...sessionReceipt,
        ...(settlementTxHash ? { txHash: settlementTxHash } : {}),
      }
      return parameters.sse ? markPrepaidReceipt(receipt) : receipt
    }
    return applyVerifiedHttpAccounting({
      capturedRequest: envelope?.capturedRequest,
      payloadAction: payload.action,
      receipt: sessionReceipt,
      getRequestAmount: () => BigInt(context.request.amount ?? challenge.request.amount),
      sseEnabled: Boolean(parameters.sse),
      markPrepaidReceipt,
      unitType: context.request.unitType,
      charge: (channelId, requestAmount) =>
        chargeSessionChannel({ store, channelId, amount: requestAmount, prepaidRefundKey }),
      settleCharged: settleAcceptedCharge,
    })
  }

  type Defaults = session.DeriveDefaults<parameters>
  const method = Method.toServer<
    typeof Methods.session,
    Defaults,
    SessionTransport,
    session.Extensions
  >(Methods.session, {
    canOffer: parameters.canOffer,
    defaults: deriveServerDefaults<parameters>({
      amount,
      currency,
      decimals,
      operator,
      recipient,
      suggestedDeposit,
      unitType,
    }),

    extensions: { serveWebSocket, settleScheduled },

    ...(parameters.reusableChallenges ? { stableBinding: reusableSessionBinding } : {}),

    transport: deriveTransport<parameters>(transport),

    preflight: parameters.bootstrap
      ? async ({
          capturedRequest,
          credential,
          expires,
          input,
          options,
          realm,
          secretKey,
          secretKeys,
        }) => {
          if (input.method !== 'HEAD') return undefined
          return handleBootstrapPreflight({
            capturedRequest,
            credential,
            input,
            charge: bootstrapCharge,
            decimals,
            defaultRecipient: recipient,
            expires,
            getClient,
            parameterChainId: parameters.chainId,
            parameterEscrowContract: parameters.escrowContract,
            paymentRequest: options,
            realm,
            resolveChannelId: parameters.resolveChannelId,
            secretKey,
            secretKeys,
            store,
          })
        }
      : undefined,

    async request({ capturedRequest, credential, request }) {
      const resolvedRequest = await resolveSessionPaymentRequest({
        capturedRequest,
        credential,
        decimals,
        defaultFeePayer: feePayer,
        getClient,
        minVoucherDelta: parameters.minVoucherDelta,
        parameterChainId: parameters.chainId,
        parameterEscrowContract: parameters.escrowContract,
        parameterFeePayer: configuredFeePayer,
        request,
        resolveChannelId: parameters.resolveChannelId,
        sseEnabled: Boolean(parameters.sse),
        store,
      })
      // Verification honors only the server option, so a route cannot advertise TIP-1166
      // vouchers the server would reject.
      const { configurableVouchers: _routeConfigurableVouchers, ...routeRequest } =
        resolvedRequest as typeof resolvedRequest & { configurableVouchers?: boolean | undefined }
      // The session spec requires lowercase hex for every address a Challenge carries.
      return {
        ...routeRequest,
        currency: lowercaseAddress(routeRequest.currency),
        ...('recipient' in routeRequest && { recipient: lowercaseAddress(routeRequest.recipient) }),
        ...('escrowContract' in routeRequest && {
          escrowContract: lowercaseAddress(routeRequest.escrowContract),
        }),
        ...('operator' in routeRequest && { operator: lowercaseAddress(routeRequest.operator) }),
        ...(parameters.configurableVouchers ? { configurableVouchers: true } : {}),
        feeToken: lowercaseAddress(parameters.feeToken),
        sessionProtocol: Constants.SessionProtocols.v2,
      }
    },

    validate: validateCredential,
    broadcast: broadcastCredential,

    // This hook acts as a gate: when it returns a Response, `withReceipt()`
    // in Mppx.ts short-circuits and returns that response directly without
    // invoking the user's route handler. When it returns undefined, the
    // user's handler runs normally and serves content.
    //
    // close and topUp are always gated (204) — they are pure management.
    //
    // open and voucher share the same captured-request classifier used
    // during verification. Non-billable requests are treated as management
    // updates; billable requests fall through to the application handler.
    respond({ credential, envelope, input }) {
      return respondToSessionCredential({
        capturedRequest: envelope?.capturedRequest,
        input,
        payload: credential.payload,
      })
    },
  })
  streamVerifiers.set(method, beforeStreamCharge)
  MethodEvents.attach(method, events)
  return method
}

export namespace session {
  export const serializeSnapshot = serializeSessionSnapshot
  export const deserializeSnapshot = deserializeSessionSnapshot

  /** Extensions attached to the Tempo session method handler. */
  export type Extensions = {
    /** Applies the configured automatic settlement policy to a committed channel charge. */
    settleScheduled: SettleChargedSessionChannel
    /** Serves a WebSocket route from this handler using its configured store and settlement policy. */
    serveWebSocket: (options: ServeWebSocketOptions) => Promise<void>
  }

  /** WebSocket server options supplied after the session binds shared dependencies. */
  export type ServeWebSocketOptions = Omit<
    Ws.serve.Options,
    'beforeCharge' | 'onChargeCommitted' | 'settleScheduled' | 'store'
  >

  /** Request defaults inferred from the Tempo session method schema. */
  export type Defaults = LooseOmit<
    Method.RequestDefaults<typeof Methods.session>,
    'escrowContract' | 'feePayer' | 'recipient'
  >

  /** Partial fee-sponsor policy used for server-submitted session transactions. */
  export type FeePayerPolicy = Partial<FeePayer.Policy>

  /** Parameters accepted by the TIP-1034 server session payment method. */
  export type Parameters = {
    /** TTL in milliseconds for cached on-chain channel state during non-mutating validation, and before a voucher accepted under `voucherStateMaxAge` starts a fresh read. @default 5_000 */
    channelStateTtl?: number | undefined
    /**
     * Maximum age in milliseconds of verified on-chain channel state that a voucher may be validated
     * and accepted against without waiting for a fresh read. The fresh read then finishes in the background and
     * records a pending close, so later vouchers are rejected. `0` reads on-chain state before every
     * acceptance.
     *
     * A payer can withdraw only after the escrow's `CLOSE_GRACE_PERIOD` (900 s on Tempo) following a
     * close request, so vouchers accepted this way stay settleable as long as the payee settles them
     * within the grace period minus this age. Keep it well below that bound.
     * @default 0
     */
    voucherStateMaxAge?: number | undefined
    /** Override the fee-sponsor policy used for sponsored open/topUp transactions and server-driven close transactions. */
    feePayerPolicy?: FeePayerPolicy | undefined
    /** Minimum voucher delta to accept (numeric string, default: "0"). */
    minVoucherDelta?: string | undefined
    /**
     * Accepts TIP-1166 configurable account (`0x05`) vouchers and close authorizations, and
     * advertises `methodDetails.configurableVouchers` in the challenge so configurable account
     * clients may open channels. Each voucher is checked against the signer config commitment the
     * escrow recorded at open (`OpeningCommitmentRecorded`). Enable once the chain runs T15.
     * @default false
     */
    configurableVouchers?: boolean | undefined
    /**
     * Maps authenticated application identity and payment scope to an existing channel ID.
     * Called only when the request does not already supply a channel ID. MPPx then loads that
     * ID from `store` and validates the channel before including its snapshot in a challenge or
     * bootstrap response. The store is not searched automatically and does not need to implement
     * a secondary-index format.
     */
    resolveChannelId?: ResolveSessionChannelId | undefined
    /**
     * Enables same-route `HEAD` recovery before a paid request. The server issues a zero-amount
     * identity challenge, verifies the returned proof, passes its authenticated `source` to
     * `resolveChannelId`, validates the loaded channel's payment scope, and returns a snapshot
     * containing the signed highest voucher for client rehydration.
     */
    bootstrap?: boolean | undefined
    /**
     * Lets a session challenge pay for later requests to the same route until it expires. The
     * challenge is bound to its route, currency, recipient and channel terms but not to the amount
     * it quoted, and every request is charged its own price from the channel's accepted balance.
     * A client can then send a voucher with a request instead of waiting for a `402`.
     */
    reusableChallenges?: boolean | undefined
    /**
     * Charges request-priced content (`unitType: 'request'`) in the same store update that accepts
     * its voucher, before the response, instead of in a second update when the response is
     * delivered. Always enabled for SSE request-priced content, including POST requests that
     * return plain responses. The server must refund requests it cannot serve.
     */
    chargeOnAcceptance?: boolean | undefined
    /**
     * Atomic store backend for channel state.
     *
     * Session mutations must be linearizable across instances so spent,
     * highest-voucher, top-up, and close/finalization updates cannot race.
     *
     * If omitted, this throws in production (`NODE_ENV=production`), on
     * multi-instance platforms and on Cloudflare Workers, and otherwise warns
     * and falls back to an in-memory store. Pass `Store.memory()` explicitly
     * for tests or local single-process usage.
     */
    store?: Store.AtomicStore | undefined
    /** Enable SSE streaming. Pass `true` for defaults or an options object to configure SSE. */
    sse?: boolean | Transport.sse.Options | undefined
    /** Tempo chain ID used for TIP-1034 channel escrow challenges. Defaults to the resolved client chain ID. */
    chainId?: number | undefined
    /** Escrow contract advertised to clients. Defaults to the canonical TIP20EscrowChannel address. */
    escrowContract?: Address | undefined
    /** Server-owned automatic settlement cadence. Clients do not receive or control this schedule. */
    settlementSchedule?: SettlementSchedule | undefined

    /** Optional fee token for management and server-driven settle/close transactions. */
    feeToken?: Address | undefined
    /**
     * Limits the transactions a fee payer sponsors for each payer to `perDay` per UTC day (default
     * 10), counted in `store` (default: the session's `store`). On whenever fee sponsorship is
     * enabled; `false` turns it off. Opens, top-ups and closes that capture nothing new share one count
     * across all of a payer's channels, so closing a channel and opening another does not reset it.
     *
     * The payer is the verified signer of the transaction, never the credential's client-supplied
     * `source`. An open or top-up over the limit, or one whose signatures prove no payer, is
     * broadcast unsponsored, so it lands only if the payer pays its own fees. A zero-capture close
     * over the limit is rejected, and the payer closes the channel on chain.
     * @default { perDay: 10 }
     */
    sponsorshipLimit?: SponsorshipLimit.Parameters | false | undefined
  } & Account.resolve.Parameters &
    Client.getResolver.Parameters &
    Defaults &
    Method.ComposableHooks<typeof Methods.session>

  /** Defaults derived from `session()` parameters for handler type inference. */
  export type DeriveDefaults<parameters extends Parameters> = types.DeriveDefaults<
    parameters,
    Defaults,
    {
      currency: string
      decimals: number
    }
  >
}

/**
 * Charge against a precompile-backed channel's balance.
 *
 * Exported so consumers can deduct from a channel outside the `session()`
 * handler.
 *
 * Delegates to the shared `deductFromChannel` atomic helper and translates
 * failure modes into typed errors (`InsufficientBalanceError`, `ChannelClosedError`).
 *
 * With `options.idempotencyKey` the channel is charged at most once per key: a retry with the same
 * key and amount returns the channel without charging again, and the same key with a different
 * amount throws `IdempotencyKeyConflictError`.
 *
 * @example
 * ```ts
 * // One durable job per voucher, retried under its operation ID.
 * const channel = await Session.Server.charge(store, channelId, jobCost, {
 *   idempotencyKey: operationId,
 * })
 * ```
 */
export async function charge(
  store: SessionStoreInput,
  channelId: Hex,
  amount: bigint,
  options?: ChannelStore.ChargeOptions,
): Promise<ChannelStore.State> {
  return chargeSessionChannel({ ...options, store: resolveChannelStore(store), channelId, amount })
}

/**
 * Returns an unused amount to a channel's `spent` at most once per idempotency key.
 *
 * The first outcome for a key is final. A credit is `declined` when the channel is closing or
 * finalized, or when it would take `spent` below zero or below what settled, or may still settle,
 * on-chain, because a close captures `max(spent, settled)`; the caller then refunds another way.
 * `unknown` reports a store write that failed and may have committed; retrying with the same key
 * returns the outcome that was recorded.
 *
 * @example
 * ```ts
 * const result = await Session.Server.credit(store, channelId, unused, {
 *   idempotencyKey: `refund:${flowId}`,
 * })
 * if (result.status === 'declined') await refundAnotherWay()
 * ```
 */
export async function credit(
  store: SessionStoreInput,
  channelId: Hex,
  amount: bigint,
  options: ChannelStore.CreditOptions,
): Promise<ChannelStore.CreditResult> {
  const channelStore = resolveChannelStore(store)
  // Recording each key's outcome once needs the store to serialize writes across processes.
  if (channelStore.atomic === false) throw new Error('session credits require an atomic store')
  return ChannelStore.creditChannel(channelStore, channelId, amount, options)
}
