import { Hash, Hex, Json, Secp256k1 } from 'ox'
import * as SignatureEnvelope from 'ox/tempo/SignatureEnvelope'
import * as SignaturePreAuthorized from 'ox/tempo/SignaturePreAuthorized'
import {
  type Address,
  type Client as viem_Client,
  decodeFunctionData,
  keccak256,
  parseEventLogs,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
} from 'viem'
import {
  getTransaction,
  getBlock,
  getTransactionReceipt,
  sendRawTransaction,
  sendRawTransactionSync,
  signTransaction,
  verifyTypedData,
  waitForTransactionReceipt,
  call as viem_call,
} from 'viem/actions'
import { Abis, Actions, Transaction } from 'viem/tempo'
import { tempo as tempo_chain } from 'viem/tempo/chains'

import * as Amount from '../../Amount.js'
import {
  BroadcastOutcomeUnknownError,
  CredentialReplayedError,
  InvalidChallengeError,
  PaymentError,
  PaymentExpiredError,
  VerificationFailedError,
} from '../../Errors.js'
import * as Expires from '../../Expires.js'
import * as ChallengeMeta from '../../internal/challengeMeta.js'
import * as CredentialExpiry from '../../internal/CredentialExpiry.js'
import * as Expiring from '../../internal/expiring.js'
import type * as Html from '../../internal/html/config.ts'
import * as PaymentReplay from '../../internal/PaymentReplay.js'
import * as PaymentStage from '../../internal/PaymentStage.js'
import * as ReplayLedger from '../../internal/ReplayLedger.js'
import { requireStore } from '../../internal/require-store.js'
import type { LooseOmit, NoExtraKeys } from '../../internal/types.js'
import * as Method from '../../Method.js'
import type * as Receipt from '../../Receipt.js'
import * as Store from '../../Store.js'
import * as Client from '../../viem/Client.js'
import type * as z from '../../zod.js'
import * as Attribution from '../Attribution.js'
import * as Account from '../internal/account.js'
import * as TempoAddress from '../internal/address.js'
import * as Charge_internal from '../internal/charge.js'
import * as defaults from '../internal/defaults.js'
import * as FeePayer from '../internal/fee-payer.js'
import { feeBudget, resolveFeeToken } from '../internal/fee-token.js'
import * as MachineTokenCharge from '../internal/machine-token-charge.js'
import * as Proof from '../internal/proof.js'
import * as Selectors from '../internal/selectors.js'
import type * as types from '../internal/types.js'
import * as Zone from '../internal/zone.js'
import * as Methods from '../Methods.js'
import * as Relay from './Relay.js'
import * as SponsorBudget from './SponsorBudget.js'

/**
 * Creates a Tempo charge method intent for usage on the server.
 *
 * Creates one method for one currency. Without `currency` it charges the chain's default
 * currency (USDC.e on mainnet, pathUSD on testnet). Use `tempo()` or `tempo.charge()`
 * from `mppx/server` for ordered offers that accept OUSD first.
 *
 * @example
 * ```ts
 * import { Store } from 'mppx'
 * import { tempo } from 'mppx/server'
 *
 * // One process; use a shared atomic store when several instances serve payments.
 * const charge = tempo.charge({ store: Store.memory() })
 * ```
 */
export function charge<const parameters extends charge.Parameters>(
  parameters: NoExtraKeys<parameters, charge.Parameters> = {} as NoExtraKeys<
    parameters,
    charge.Parameters
  >,
): Method.Server<typeof Methods.charge, charge.DeriveDefaults<parameters>> {
  Method.assertNoOnPaymentSuccess('tempo/charge', parameters)
  Method.assertNoRemovedOptions('tempo/charge', parameters, {
    zoneCredentialGraceMs: 'Use credentialGraceMs.',
  })
  Method.assertNoRemovedOptions('tempo/charge feePayerPolicy', parameters.feePayerPolicy, {
    maxInFlightReservations: 'Use sponsorBudget.',
    maxInFlightTotalFee: 'Use sponsorBudget.',
  })
  const {
    machineTokenEnabled,
    allowedFeeTokens: configuredAllowedFeeTokens,
    amount,
    confirmationTimeoutMs = 30_000,
    currency = defaults.resolveCurrency(parameters),
    decimals = defaults.decimals,
    description,
    externalId,
    feeToken: configuredFeeToken,
    feePayerPolicy,
    html,
    relay,
    sponsorBudget,
    splits,
    supportedModes,
    validateSender,
    waitForConfirmation = true,
    zones,
  } = parameters
  // Pre-broadcast simulations of a payer-funded transaction are skipped only where the confirmed
  // receipt still gates settlement. Sponsored transactions always simulate: the fee payer pays
  // gas for a revert.
  const simulateBeforeBroadcast =
    parameters.simulateBeforeBroadcast !== false || !waitForConfirmation
  const credentialGraceMs = parameters.credentialGraceMs ?? 0
  if (
    !Number.isFinite(credentialGraceMs) ||
    credentialGraceMs < 0 ||
    credentialGraceMs > Zone.redemptionGraceMs
  )
    throw new Error(
      `\`credentialGraceMs\` must be between 0 and ${Zone.redemptionGraceMs} milliseconds.`,
    )
  // A relay verifies credentials itself, without the local check that a late `hash` or `zone`
  // credential settled before its challenge expired, so it can't honor the grace safely.
  if (relay && credentialGraceMs > 0)
    throw new Error('`credentialGraceMs` is not supported with `relay`.')
  // A relay broadcasts credentials itself, so the local broadcast that runs these never does.
  if (relay && (parameters.prepareBroadcast || parameters.simulateBeforeBroadcast === false))
    throw new Error(
      '`prepareBroadcast` and `simulateBeforeBroadcast: false` are not supported with `relay`.',
    )
  /**
   * Grace for a credential presented after its challenge expired: only a `hash` or `zone`
   * credential gets one, and only for a challenge issued with the grace on. A challenge issued
   * without it (with no grace, or by an earlier release, whose replay claims end at the expiry)
   * gets none, and a `hash` credential gets none for a challenge whose marker an earlier
   * release issued, since that release claimed transaction hashes only until the expiry.
   */
  const graceMsFor = (credential: {
    challenge: Parameters<typeof ChallengeMeta.hasExpiryGrace>[0]
    payload: unknown
  }) => {
    if (credentialGraceMs <= 0) return undefined
    const { payload } = credential
    const type =
      typeof payload === 'object' && payload !== null && 'type' in payload
        ? payload.type
        : undefined
    if (type === 'zone' && ChallengeMeta.hasExpiryGrace(credential.challenge))
      return credentialGraceMs
    if (type === 'hash' && ChallengeMeta.hasHashExpiryGrace(credential.challenge))
      return credentialGraceMs
    return undefined
  }
  if (configuredAllowedFeeTokens?.length === 0)
    throw new Error('`allowedFeeTokens` must contain at least one token.')
  const storeKeyPrefix = parameters.storeKeyPrefix ?? ''
  // A relay validates and broadcasts credentials and enforces single use itself, so it never
  // reads the local replay store and needs no shared one.
  const rawStore = (parameters.store ??
    (relay
      ? Store.memory()
      : requireStore('tempo.charge'))) as Store.AtomicStore<charge.StoreItemMap>
  if (!relay && rawStore.tryClaim && !rawStore.releaseClaim)
    throw new Error(
      'Tempo charge requires a custom store with atomic releaseClaim support. Migrate the store before use.',
    )
  const store = Store.from(rawStore, { keyPrefix: storeKeyPrefix })
  const ledger = ReplayLedger.from(store)
  const transactionFeePayerPolicy = feePayerPolicy ?? {}
  const sponsorBudgetConfig = sponsorBudget === false ? undefined : (sponsorBudget ?? {})
  const maxInFlightReservations = sponsorBudgetConfig?.maxInFlightReservations ?? 100
  const configuredMaxInFlightTotalFee = sponsorBudgetConfig?.maxInFlightTotalFee
  // A policy that allows no sponsored fee derives a zero default, which only rules out sponsorship.
  const maxInFlightTotalFee =
    configuredMaxInFlightTotalFee ?? FeePayer.maxPolicyTotalFee(transactionFeePayerPolicy) * 10n
  if (sponsorBudgetConfig) {
    if (!Number.isSafeInteger(maxInFlightReservations) || maxInFlightReservations <= 0)
      throw new Error('`sponsorBudget.maxInFlightReservations` must be a positive safe integer.')
    if (configuredMaxInFlightTotalFee !== undefined && configuredMaxInFlightTotalFee <= 0n)
      throw new Error('`sponsorBudget.maxInFlightTotalFee` must be greater than zero.')
  }
  // Aggregate exposure belongs to the actual sponsor, not a caller-specific replay namespace.
  // Keep it unprefixed and shared across every tenant/process using the sponsor.
  const sponsorBudgetStore = sponsorBudgetConfig
    ? (Store.from(sponsorBudgetConfig.store ?? rawStore) as Store.AtomicStore<{
        [key: `mppx:charge:sponsor-budget:${string}`]: SponsorBudget.State
      }>)
    : undefined

  const { recipient, feePayer, remoteFeePayer } = Account.resolve(parameters)
  if (configuredFeeToken && remoteFeePayer)
    throw new Error('`feeToken` can only be configured for a local fee payer.')

  const getClient = Client.getResolver({
    chain: { ...tempo_chain, experimental_preconfirmationTime: 500 },
    remoteFeePayer,
    getClient: parameters.getClient,
    rpcUrl: defaults.rpcUrl,
  })

  function resolveRequest(request: Method.VerifyContext<typeof Methods.charge>['request']) {
    const parsed = Methods.charge.schema.request.safeParse(request)
    if (parsed.success) return parsed.data
    // Credential handlers receive the HMAC-bound request in canonical output
    // form, so it must not be transformed a second time.
    return request as unknown as z.output<typeof Methods.charge.schema.request>
  }

  async function resolveCredentialContext({
    credential,
    request,
  }: {
    credential: Method.VerifyContext<typeof Methods.charge>['credential']
    request: Method.VerifyContext<typeof Methods.charge>['request']
  }) {
    const { challenge, payload } = credential
    const resolvedRequest = resolveRequest(request)
    const chainId = resolvedRequest.methodDetails?.chainId ?? request.chainId
    const { amount, methodDetails } = resolvedRequest
    const supportedModes = methodDetails?.supportedModes as
      | readonly Methods.ChargeMode[]
      | undefined
    const currency = resolvedRequest.currency as `0x${string}`
    const recipient = resolvedRequest.recipient as `0x${string}`
    const machineTokenEnabled = methodDetails?.machineTokenEnabled === true
    const settlementSender = machineTokenEnabled
      ? MachineTokenCharge.getSettlementSender(chainId)
      : undefined
    const atomicAmount = Amount.fromAtomic(amount)
    const isZeroAmount = atomicAmount.atomic === 0n

    CredentialExpiry.assert(credential, graceMsFor(credential))

    if (isZeroAmount && payload.type !== 'proof')
      throw new MismatchError('Zero-amount challenges require a proof credential.', {})
    // Requests are issued with 1 to 10 splits; a credential for a request outside that bound
    // (built by hand, not by this server) is refused before any transfer is matched.
    const splits = methodDetails?.splits as readonly unknown[] | undefined
    if (splits !== undefined && (splits.length === 0 || splits.length > maxSplits))
      throw new MismatchError(
        `Challenges with splits must have 1 to ${maxSplits} splits, not ${splits.length}.`,
        {},
      )

    // Request-level local sponsorship takes precedence over the hosted provider.
    const localFeePayer = Account.is(request.feePayer) ? request.feePayer : feePayer
    const allowedFeeTokens =
      configuredAllowedFeeTokens ??
      (localFeePayer || !remoteFeePayer ? FeePayer.defaultAllowedFeeTokens(chainId) : undefined)

    return {
      allowedFeeTokens,
      amount,
      atomicAmount,
      machineTokenEnabled,
      chainId,
      challenge,
      client: await getClient({ chainId }),
      currency,
      isZeroAmount,
      methodDetails,
      payload,
      recipient,
      requestAllowsFeePayer: request.feePayer !== false,
      resolvedRequest,
      settlementSenders: settlementSender ? [settlementSender] : [],
      supportedModes,
    }
  }

  type CredentialContext = Awaited<ReturnType<typeof resolveCredentialContext>>

  // Only a mined retry of our own broadcast for this Challenge is a recovery conflict.
  // A concurrent attempt or an ordinary replay still gets invalid-challenge.
  async function transactionReplayError(
    { client, challenge }: CredentialContext,
    hash: `0x${string}`,
  ) {
    const reason = 'Transaction hash has already been used'
    // Hash payments claim a verified transfer without an owner. Transaction attempts
    // always claim with an owner, including retries of an earlier broadcast. Those
    // are Credential replays even if the old broadcast marker could not be deleted.
    const claim = await orElse(() => store.get(getHashStoreKey(hash)), null)
    if (
      typeof claim === 'object' &&
      claim !== null &&
      'type' in claim &&
      claim.type === 'mppx:replay' &&
      claim.owner === undefined &&
      claim.expires > Date.now() &&
      (await isOwnBroadcast(store, hash, challenge.id))
    ) {
      const receipt = await getTransactionReceipt(client, { hash }).catch(() => undefined)
      if (
        receipt?.status === 'success' &&
        receipt.transactionHash.toLowerCase() === hash.toLowerCase()
      )
        return new VerificationFailedError({ reason })
    }
    return new CredentialReplayedError({ reason })
  }

  type Credential = Method.VerifyContext<typeof Methods.charge>['credential']
  type HashPayload = Extract<Credential['payload'], { type: 'hash' }>
  type ProofPayload = Extract<Credential['payload'], { type: 'proof' }>
  type TransactionPayload = Extract<Credential['payload'], { type: 'transaction' }>
  type ZonePayload = Extract<Credential['payload'], { type: 'zone' }>

  /** Validates a recognized payment route and retains its funding metadata. */
  function validatePaymentRoute(
    calls: Parameters<typeof MachineTokenCharge.matchRoute>[0]['calls'],
    context: CredentialContext,
    transfers: readonly ExpectedTransfer[],
    isFeePayerTx = false,
    requireBoundMemo = !isFeePayerTx,
  ) {
    const { amount, currency, machineTokenEnabled, recipient } = context
    const machineRoute = machineTokenEnabled
      ? MachineTokenCharge.matchRoute({
          calls,
          chainId: context.chainId ?? context.client.chain?.id,
          currency,
          transfers,
        })
      : undefined
    const matchedCalls =
      machineRoute?.transfers ??
      assertTransferCalls(calls, {
        currency,
        exactCount: isFeePayerTx || transfers.length > 1,
        transfers,
      })
    assertChallengeBoundCallMemo(matchedCalls, {
      challengeId: context.challenge.id,
      realm: context.challenge.realm,
      required: requireBoundMemo,
    })

    if (machineRoute)
      return {
        settlementSenders: [machineRoute.settlementSender],
        fundingCurrency: machineRoute.calls[0].to,
      }

    try {
      const fundingCurrency = FeePayer.validateCalls(
        calls,
        { amount, currency, recipient },
        { currency, expectedTransfers: transfers },
      )
      return { settlementSenders: [], fundingCurrency }
    } catch (error) {
      if (isFeePayerTx) throw error
      // Unrecognized routes remain valid for unsponsored payments, without funding metadata.
      return { settlementSenders: [], fundingCurrency: undefined }
    }
  }

  async function validateHashCredential(
    credential: Credential,
    payload: HashPayload,
    context: CredentialContext,
  ) {
    const {
      amount,
      chainId,
      challenge,
      client,
      currency,
      methodDetails,
      recipient,
      settlementSenders,
      supportedModes,
    } = context
    if (supportedModes && !supportedModes.includes('push'))
      throw new MismatchError('Hash credentials are not supported for this challenge.', {})
    // Read from the signed Challenge, which can differ from the route's current request.
    const offered = credential.challenge.request.methodDetails as
      | { feePayer?: unknown; memo?: unknown }
      | undefined
    // A server memo is shared by every payer of a route, so it can't bind a pushed transfer
    // to the client that claims it.
    if (Charge_internal.getServerMemo(offered) !== undefined)
      throw new MismatchError('Hash credentials are not supported for a challenge with a memo.', {})
    // A sponsored charge is paid only with a transaction the server co-signs.
    if (offered?.feePayer === true)
      throw new MismatchError(
        'Hash credentials are not supported for a challenge with a fee payer.',
        {},
      )

    const source = parseHashCredentialSource({
      chainId: chainId ?? client.chain?.id,
      source: credential.source,
    })
    // Only a primary transfer carrying this challenge's attribution memo counts toward it.
    const isBound = boundMemoMatcher({ challengeId: challenge.id, realm: challenge.realm })
    const transfers = getExpectedTransfers({ amount, isBound, methodDetails, recipient })
    // A credential presented after its challenge expired needs a block lookup to accept: refuse
    // one whose transaction hash is already claimed before reading the chain.
    if (
      Date.parse(challenge.expires!) <= Date.now() &&
      (await isHashUsed(store, payload.hash as `0x${string}`))
    )
      throw new CredentialReplayedError({ reason: 'Transaction hash has already been used' })
    const receipt = await getTransactionReceipt(client, {
      hash: payload.hash as `0x${string}`,
    })
    const sender = source?.address ?? receipt.from
    const matchedLogs = await assertTransferLogs(receipt, {
      currency,
      sender,
      settlementSenders,
      source,
      transfers,
      validateSender,
    })
    // A push payment (hash credential) must carry the challenge-bound attribution memo.
    assertChallengeBoundMemo(matchedLogs, {
      challengeId: challenge.id,
      isBound,
      realm: challenge.realm,
      required: true,
    })
    // A counted transfer without this challenge's attribution memo (a plain split) isn't tied to
    // it, so another challenge paid in the same transaction could count it again once this hash
    // claim expires. Count such a transfer only when the transaction pays no other challenge.
    if (matchedLogs.some((log) => log.kind !== 'memo' || !isBound(log.args.memo)))
      assertNoOtherChallenge(receipt, { currency, isBound })
    await assertSettledBeforeExpiry(client, receipt, challenge.expires!)
    // The payer is the account the matched transfers debited, not the submitter.
    // Settlement-contract transfers are funded by the transaction sender.
    const payers = new Set(
      matchedLogs.map(({ args }) =>
        (settlementSenders.some((settlementSender) =>
          TempoAddress.isEqual(settlementSender, args.from),
        )
          ? receipt.from
          : args.from
        ).toLowerCase(),
      ),
    )
    const payer = payers.size === 1 ? [...payers][0] : undefined
    return { payer, receipt, sender, transfers }
  }

  /**
   * Validates a payment that a Zone withdrawal settled on Tempo: the portal's
   * `WithdrawalProcessed` event pays the recipient, and the withdrawal's memo in
   * the `processWithdrawals` calldata binds it to this challenge.
   */
  async function validateZoneCredential(payload: ZonePayload, context: CredentialContext) {
    const { atomicAmount, challenge, client, currency, methodDetails, recipient, supportedModes } =
      context
    if (supportedModes && !supportedModes.includes('push'))
      throw new MismatchError('Zone credentials are not supported for this challenge.', {})
    if (!Zone.isAccepted(methodDetails?.zones as Zone.Accepted | undefined, payload.zoneId))
      throw new MismatchError('Zone is not accepted for this challenge.', {
        zoneId: String(payload.zoneId),
      })
    if (methodDetails?.splits)
      throw new MismatchError('Zone credentials do not support split payments.', {})

    const portal = Zone.portalAddress(payload.zoneId)
    const senderTag = payload.senderTag as `0x${string}`
    const hash = payload.hash as `0x${string}`
    const receipt = await getTransactionReceipt(client, { hash })
    if (receipt.status !== 'success')
      throw new MismatchError('Payment verification failed: settlement transaction reverted.', {
        hash,
      })

    const event = Zone.findProcessedEvent(receipt, { portal, senderTag })
    if (!event)
      throw new MismatchError('Payment verification failed: Zone withdrawal not settled.', {
        senderTag,
      })
    if (!event.callbackSuccess)
      throw new MismatchError('Payment verification failed: Zone withdrawal bounced.', {
        senderTag,
      })

    // The event has no memo, so the calldata's withdrawal shows what was paid and for which challenge.

    const transaction = await getTransaction(client, { hash })
    const calls =
      (transaction as Transaction.Transaction).calls ??
      (transaction.to ? [{ to: transaction.to, data: transaction.input }] : [])
    const withdrawal = Zone.findWithdrawal(calls, { portal, senderTag })
    if (
      !withdrawal ||
      withdrawal.gasLimit !== 0n ||
      !TempoAddress.isEqual(withdrawal.to, recipient) ||
      !TempoAddress.isEqual(withdrawal.token, currency) ||
      withdrawal.amount !== atomicAmount.atomic
    )
      throw new MismatchError('Payment verification failed: Zone withdrawal not found.', {
        senderTag,
      })
    // A push payment (Zone withdrawal) must carry the challenge-bound attribution memo.
    if (
      !isChallengeBound([withdrawal.memo], {
        challengeId: challenge.id,
        realm: challenge.realm,
        required: true,
      })
    )
      throw new MismatchError(
        'Payment verification failed: memo is not bound to this challenge.',
        {},
      )

    await assertSettledBeforeExpiry(client, receipt, challenge.expires!)

    return { hash, portal, receipt, senderTag }
  }

  async function validateProofCredential(
    credential: Credential,
    payload: ProofPayload,
    context: CredentialContext,
  ) {
    const { chainId, challenge, client, isZeroAmount } = context
    if (!isZeroAmount)
      throw new MismatchError('Proof credentials are only valid for zero-amount challenges.', {})

    const expectedSource = credential.source
    if (!expectedSource) throw new MismatchError('Proof credential must include a source.', {})

    const resolvedChainId = challenge.request.methodDetails?.chainId ?? chainId!
    const source = Proof.parsePkhSource(expectedSource)
    if (!source || source.chainId !== resolvedChainId)
      throw new MismatchError('Proof credential source is invalid.', {})

    const valid = await verifyTypedData(client, {
      address: source.address,
      // A TIP-1165 pre-authorized signature bundles the root key's authorization of an access
      // key the chain may not have registered yet. Tempo's `verifyHash` accepts it only in
      // `allowAccessKey` mode, after it checks that the account's root key signed the
      // authorization for this chain, that it is unexpired, and that the key is not revoked.
      ...(SignaturePreAuthorized.validate(payload.signature as `0x${string}`)
        ? { mode: 'allowAccessKey' }
        : {}),
      ...Proof.typedData({
        account: source.address,
        chainId: resolvedChainId,
        challengeId: challenge.id,
        realm: challenge.realm,
      }),
      signature: payload.signature as `0x${string}`,
    })
    if (!valid) {
      const proofSigner = recoverAuthorizedProofSigner({
        chainId: resolvedChainId,
        challengeId: challenge.id,
        realm: challenge.realm,
        signature: payload.signature as `0x${string}`,
        sourceAddress: source.address,
      })
      const authorized = proofSigner
        ? await isActiveAccessKey(client, { accessKey: proofSigner, account: source.address })
        : false
      if (!authorized) throw new MismatchError('Proof signature does not match source.', {})
    }
    return { sender: source.address }
  }

  async function validateTransactionCredential(
    credential: Credential,
    payload: TransactionPayload,
    request: Method.VerifyContext<typeof Methods.charge>['request'],
    context: CredentialContext,
    /** Whether to simulate a payer-funded transaction. Only a broadcast may skip it. */
    simulate = true,
  ) {
    const {
      amount,
      atomicAmount,
      chainId,
      challenge,
      client,
      methodDetails,
      recipient,
      requestAllowsFeePayer,
      supportedModes,
    } = context
    if (supportedModes && !supportedModes.includes('pull'))
      throw new MismatchError('Transaction credentials are not supported for this challenge.', {})

    const serializedTransaction = payload.signature as Transaction.TransactionSerializedTempo
    if (!FeePayer.isTempoTransaction(serializedTransaction))
      throw new MismatchError('Only Tempo (0x76/0x78) transactions are supported.', {})

    const transaction = Transaction.deserialize(serializedTransaction)
    if (!transaction.signature || !transaction.from)
      throw new MismatchError(
        'Transaction must be signed by the sender before fee payer co-signing.',
        {},
      )

    if (credential.source) {
      const source = Proof.parsePkhSource(credential.source)
      const resolvedChainId =
        challenge.request.methodDetails?.chainId ?? chainId ?? client.chain?.id
      if (!source || source.chainId !== resolvedChainId)
        throw new MismatchError('Transaction credential source is invalid.', {})
      if (!TempoAddress.isEqual(source.address, transaction.from))
        throw new MismatchError('Transaction credential source does not match the sender.', {})
    }

    const isFeePayerTx =
      methodDetails?.feePayer === true &&
      requestAllowsFeePayer &&
      !!(Account.is(request.feePayer) ? request.feePayer : feePayer || remoteFeePayer)
    // Only a retry of this server's exact broadcast for this challenge can use the earlier
    // primary memo rules. A sponsored envelope does not yet have its final transaction hash.
    const ownBroadcast =
      !isFeePayerTx &&
      (await isOwnBroadcast(
        store,
        keccak256(await Transaction.serialize(Transaction.deserialize(serializedTransaction))),
        challenge.id,
      ))
    const boundMemoRequired = !isFeePayerTx && !ownBroadcast
    // A Challenge with a body digest binds the body only through a transaction that names it, so
    // the primary transfer must carry this challenge's attribution memo.
    const isBound =
      credential.challenge.digest === undefined
        ? undefined
        : boundMemoMatcher({ challengeId: challenge.id, realm: challenge.realm })
    // The route rebuilds its local request without the signed Challenge's primary memo.
    const offered = credential.challenge.request.methodDetails as { memo?: unknown } | undefined
    const transfers = getExpectedTransfers({
      amount,
      isBound,
      memo: ownBroadcast ? undefined : Charge_internal.getServerMemo(offered),
      methodDetails,
      recipient,
    })
    const { settlementSenders, fundingCurrency } = validatePaymentRoute(
      transaction.calls ?? [],
      context,
      transfers,
      isFeePayerTx,
      boundMemoRequired,
    )

    if (isFeePayerTx) {
      FeePayer.assertAllowedFeeToken(transaction, context.allowedFeeTokens)
    } else if (simulate) {
      await PaymentStage.run('simulateTempoTransaction', () =>
        viem_call(
          client,
          FeePayer.simulationTransaction(transaction, { feePayer: false }) as never,
        ),
      ).catch(async (error: unknown) => {
        // A settled transaction that is sent again fails simulation too: answer it as the
        // replay it is, before any MACH shortfall is read off the payer's spent balance.
        // The chain is checked too: replay-sharded stores keep markers that `get` can't read.
        // Settlement broadcasts the canonical envelope (below), so the chain knows that hash.
        const hash = keccak256(serializedTransaction)
        const canonicalHash = keccak256(
          await Transaction.serialize(Transaction.deserialize(serializedTransaction)),
        )
        if ((await isHashUsed(store, hash)) || (await isHashUsed(store, canonicalHash)))
          throw await transactionReplayError(context, canonicalHash)
        const landed = await getTransactionReceipt(client, { hash: canonicalHash }).catch(
          () => undefined,
        )
        if (landed) {
          if (landed.transactionHash.toLowerCase() !== canonicalHash.toLowerCase())
            throw new VerificationFailedError({
              reason: 'Receipt transaction hash does not match the signed transaction',
            })
          // This server's own earlier broadcast for this Challenge, whose outcome was unknown,
          // landed since: it can't simulate again now that its nonce is used. The broadcast
          // settles it from its receipt, after the same receipt and record checks. A failed
          // record read throws rather than refusing a retry it can't tell apart as a replay.
          if (await isOwnBroadcast(store, canonicalHash, challenge.id, { strict: true })) {
            if (landed.status === 'success') return
            // A reverted receipt is final, so no retry needs this server's record of it.
            await deleteQuietly(store, getBroadcastStoreKey(canonicalHash))
            throw new VerificationFailedError({
              details: { revertedTransaction: canonicalHash },
              reason: 'transaction reverted',
            })
          }
          throw new CredentialReplayedError({ reason: 'Transaction hash has already been used' })
        }
        throw await explainMachineTokenFailure(error, {
          amount: atomicAmount,
          chainId: chainId ?? client.chain?.id,
          client,
          fundingCurrency,
          payer: transaction.from as Address | undefined,
        })
      })
    }

    return {
      boundMemoRequired,
      fundingCurrency,
      isFeePayerTx,
      serializedTransaction,
      settlementSenders,
      transaction,
      transfers,
    }
  }

  async function validateCredential(
    credential: Credential,
    request: Method.VerifyContext<typeof Methods.charge>['request'],
    context: CredentialContext,
    /** Whether to simulate a payer-funded transaction. Only a broadcast may skip it. */
    simulate = true,
  ) {
    // Push and proof credentials are bound only to the Challenge ID. Without a per-issuance
    // nonce, every requester of the route can hold that ID and redeem someone else's payment.
    if (context.payload.type !== 'transaction' && !ChallengeMeta.hasNonce(credential.challenge))
      throw new InvalidChallengeError({
        id: credential.challenge.id,
        reason: `${context.payload.type} credentials need a challenge with a nonce`,
      })
    switch (context.payload.type) {
      case 'hash': {
        const { payer, receipt, sender, transfers } = await validateHashCredential(
          credential,
          context.payload,
          context,
        )
        return {
          details: { mode: 'push' as const, sender, transfers },
          hash: context.payload.hash as `0x${string}`,
          payer,
          receipt,
          type: 'hash' as const,
        }
      }

      case 'proof': {
        const { sender } = await validateProofCredential(credential, context.payload, context)
        return {
          details: { mode: 'proof' as const, sender },
          payer: sender,
          type: 'proof' as const,
        }
      }

      case 'zone': {
        const { hash, portal, receipt, senderTag } = await validateZoneCredential(
          context.payload,
          context,
        )
        return {
          details: { mode: 'push' as const },
          hash,
          payer: undefined,
          portal,
          receipt,
          senderTag,
          type: 'zone' as const,
        }
      }

      case 'transaction': {
        const {
          boundMemoRequired,
          fundingCurrency,
          isFeePayerTx,
          serializedTransaction,
          settlementSenders,
          transaction,
          transfers,
        } = await validateTransactionCredential(
          credential,
          context.payload,
          request,
          context,
          simulate,
        )
        return {
          details: {
            mode: 'pull' as const,
            sender: transaction.from as `0x${string}`,
            serializedTransaction,
            transfers,
          },
          boundMemoRequired,
          fundingCurrency,
          isFeePayerTx,
          payer: transaction.from as `0x${string}`,
          serializedTransaction,
          settlementSenders,
          transaction,
          transfers,
          type: 'transaction' as const,
        }
      }
    }
  }

  /**
   * Returns `receipt` after keeping it when the route's request may be recovered, so that the same
   * Credential sent again for the same request (such as after a lost response) recovers it once
   * instead of paying again.
   */
  async function settled<const receipt extends Receipt.Receipt>(
    credential: Credential,
    envelope: Method.VerifyContext<typeof Methods.charge>['envelope'],
    receipt: receipt,
  ): Promise<receipt> {
    if (envelope && PaymentReplay.isRecoverable(envelope))
      await saveSettled(store, {
        capturedRequest: envelope.capturedRequest,
        credential,
        receipt,
      })
    return receipt
  }

  type Defaults = charge.DeriveDefaults<parameters>
  const method = Method.toServer<typeof Methods.charge, Defaults>(Methods.charge, {
    canOffer: parameters.canOffer,
    defaults: {
      machineTokenEnabled,
      amount,
      currency,
      decimals,
      description,
      externalId,
      recipient,
      splits,
      supportedModes,
      zones,
    } as unknown as Defaults,

    stableBinding: chargeBinding,

    html: html
      ? {
          config: {},
          content: async () => (await import('./internal/html.gen.js')).html,
          formatAmount: async (request: z.output<typeof Methods.charge.schema.request>) => {
            try {
              const chainId = request.methodDetails?.chainId
              if (chainId === undefined) throw new Error('no chainId')
              const client = await getClient({ chainId })
              const metadata = await Actions.token.getMetadata(client, {
                token: request.currency as `0x${string}`,
              })
              const symbol =
                new Intl.NumberFormat('en', {
                  style: 'currency',
                  currency: metadata.currency,
                  currencyDisplay: 'narrowSymbol',
                })
                  .formatToParts(0)
                  .find((p) => p.type === 'currency')?.value ?? metadata.currency
              return `${symbol}${Amount.toDecimal(Amount.fromAtomic(request.amount, { decimals: metadata.decimals }))}`
            } catch {
              return `$${request.amount}`
            }
          },
          text: typeof html === 'object' ? html.text : undefined,
          theme: typeof html === 'object' ? html.theme : undefined,
        }
      : undefined,

    // TODO: dedupe `{charge,session}.request`
    async request({ credential, expires, request }) {
      const chainId = await (async () => {
        if (request.chainId) return request.chainId
        if (parameters.chainId !== undefined) return parameters.chainId
        if (parameters.testnet) return defaults.chainId.testnet
        return (await getClient({})).chain?.id
      })()

      const client = await (async () => {
        try {
          return await getClient({ chainId })
        } catch {
          throw new Error(`No client configured with chainId ${chainId}.`)
        }
      })()
      if (client.chain?.id !== chainId)
        throw new Error(`Client not configured with chainId ${chainId}.`)
      if (
        MachineTokenCharge.isMachineToken({
          chainId,
          currency: request.currency as `0x${string}`,
        })
      )
        throw new Error(
          'MACH cannot be advertised as a charge currency. Advertise the settlement currency with `machineTokenEnabled: true`.',
        )
      if (request.machineTokenEnabled && !MachineTokenCharge.isSupported(chainId))
        throw new Error(`Machine tokens are not supported on chainId ${chainId}.`)

      const resolvedFeePayer = (() => {
        if (request.feePayer === false) return credential ? false : undefined
        const account = Account.is(request.feePayer) ? request.feePayer : feePayer
        if (credential) return account ?? (remoteFeePayer ? true : undefined)
        return account || remoteFeePayer ? true : undefined
      })()

      // Issued sponsored challenges must leave room for the fee payer's
      // minimum remaining validity, or every credential for them is rejected.
      // Zero-amount proofs and push-only routes never use the fee payer.
      const modes = (request.supportedModes ?? supportedModes) as readonly string[] | undefined
      if (
        !credential &&
        resolvedFeePayer &&
        Number(request.amount) > 0 &&
        (modes === undefined || modes.includes('pull')) &&
        expires !== undefined &&
        !(Date.parse(expires) - Date.now() >= defaults.minRemainingValiditySeconds * 1000)
      )
        throw new Error(
          `Sponsored charge challenges must expire at least ${defaults.minRemainingValiditySeconds} seconds after issuance.`,
        )

      return {
        ...request,
        machineTokenEnabled: request.machineTokenEnabled || undefined,
        chainId,
        feePayer: resolvedFeePayer,
      }
    },

    async validate({ credential, operation, request }) {
      const context = await resolveCredentialContext({ credential, request })
      // Standalone validation always simulates; validation right before a broadcast whose
      // receipt gates settlement may skip it.
      const validated = await validateCredential(
        credential,
        request,
        context,
        operation !== 'broadcast' || simulateBeforeBroadcast,
      )

      return {
        challenge: context.challenge,
        credential,
        details: validated.details,
        intent: 'charge',
        method: 'tempo',
        payer: validated.payer,
        request: context.resolvedRequest,
        source: credential.source,
      }
    },

    async broadcast({ credential, envelope, request }) {
      const context = await resolveCredentialContext({ credential, request })
      const {
        amount,
        atomicAmount,
        chainId,
        challenge,
        client,
        currency,
        methodDetails,
        recipient,
        requestAllowsFeePayer,
      } = context
      const validated = await validateCredential(
        credential,
        request,
        context,
        simulateBeforeBroadcast,
      )
      const feePayerAccount =
        methodDetails?.feePayer === true && requestAllowsFeePayer
          ? Account.is(request.feePayer)
            ? request.feePayer
            : feePayer
          : undefined
      CredentialExpiry.assert(credential, graceMsFor(credential))
      const expires = challenge.expires!
      const replayExpires = Date.parse(expires)
      // A transaction that pays a challenge issued with the expiry grace stays claimed through the
      // longest grace any server may grant, so a `hash` credential presented after the expiry,
      // or a server with a longer grace on the same store, can't redeem it again.
      const hashReplayExpires =
        replayExpires + (ChallengeMeta.hasHashExpiryGrace(challenge) ? Zone.redemptionGraceMs : 0)
      // A server memo is shared by every challenge of a route, so a transfer that paid this one
      // would also satisfy a later one: its claim lasts as long as such a challenge can be accepted.
      const transactionReplayExpires =
        Charge_internal.getServerMemo(challenge.request.methodDetails) !== undefined
          ? Expiring.never
          : hashReplayExpires

      switch (validated.type) {
        case 'hash': {
          const { hash, receipt } = validated
          if (
            !(await PaymentStage.run('tryClaim', () =>
              tryClaimHash(ledger, hash, hashReplayExpires),
            ))
          ) {
            throw new CredentialReplayedError({
              reason: 'Transaction hash has already been used',
            })
          }
          // Only final hash receipts need this lookup; validation stays receipt-only.
          const transaction = await getTransaction(client, { hash }).catch(() => undefined)
          let fundingCurrency: string | undefined
          if (transaction && TempoAddress.isEqual(transaction.from, validated.details.sender)) {
            try {
              fundingCurrency = validatePaymentRoute(
                (transaction as Transaction.Transaction).calls ??
                  (transaction.to ? [{ to: transaction.to, data: transaction.input }] : []),
                context,
                validated.details.transfers,
              ).fundingCurrency
            } catch {
              // Unrecognized calls do not invalidate an already verified payment.
            }
          }
          return settled(credential, envelope, toReceipt(receipt.transactionHash, fundingCurrency))
        }

        case 'zone': {
          const { portal, receipt, senderTag } = validated
          // Held through the longest grace any server may grant, not only this one's, so an
          // instance with a longer grace on the same store can't redeem the credential again.
          if (
            !(await tryClaimZoneWithdrawal(
              ledger,
              portal,
              senderTag,
              replayExpires + Zone.redemptionGraceMs,
            ))
          ) {
            throw new CredentialReplayedError({
              reason: 'Zone withdrawal has already been used',
            })
          }
          return settled(credential, envelope, toReceipt(receipt.transactionHash))
        }

        case 'proof': {
          if (!(await tryClaimProof(ledger, challenge.id, replayExpires))) {
            // A claim also fails when the Challenge expired since the check above.
            Expires.assert(expires, challenge.id)
            throw new CredentialReplayedError({
              reason: 'Proof credential has already been used',
            })
          }

          Expires.assert(expires, challenge.id)
          return toReceipt(challenge.id)
        }

        case 'transaction': {
          const {
            boundMemoRequired,
            fundingCurrency,
            isFeePayerTx,
            serializedTransaction,
            settlementSenders,
            transaction,
            transfers,
          } = validated

          // Pre-broadcast dedup: catch exact byte-for-byte replays early.
          const hash = keccak256(serializedTransaction)
          const owner = Secp256k1.randomPrivateKey()
          if (
            !(await PaymentStage.run('tryClaim', () =>
              tryClaimHash(ledger, hash, transactionReplayExpires, owner),
            ))
          ) {
            throw await transactionReplayError(context, hash)
          }

          let broadcastAttempted = false
          // Set when the transaction was already included and reverted before this attempt.
          let revertedBeforeBroadcast = false
          // Set when this server's own earlier broadcast was already included, so it settles
          // from that receipt without sending again.
          let settlingIncluded = false
          // Set when the node definitively rejected this attempt's send: nothing of ours is pending.
          let sendRejected = false
          // Set when the node already held the transaction from someone else,
          // so an unknown outcome is not remembered as this server's own.
          let duplicateElsewhere = false
          // Whether an earlier attempt left this server's broadcast record for the final
          // hash, read before this attempt writes its own.
          let hadOwnRecord = false
          // Set once this attempt wrote its broadcast record.
          let recordWritten = false
          let finalHash: `0x${string}` | undefined
          let reservation: SponsorBudget.Handle | undefined
          // Set when the reservation is one an earlier broadcast of this transaction left pending
          // and this attempt took over.
          let reservationResumed = false

          // Checks that a receipt for the signed transaction pays this Challenge.
          const assertReceiptPays = async (receipt: TransactionReceipt) => {
            const matchedLogs = await assertTransferLogs(receipt, {
              currency,
              sender: transaction.from! as `0x${string}`,
              settlementSenders,
              transfers,
            })
            assertChallengeBoundMemo(matchedLogs, {
              challengeId: challenge.id,
              realm: challenge.realm,
              required: boundMemoRequired,
            })
            if (!isFeePayerTx && transfers.length > 1) {
              const bound = boundMemoMatcher({
                challengeId: challenge.id,
                realm: challenge.realm,
              })
              if (matchedLogs.some((log) => log.kind !== 'memo' || !bound(log.args.memo)))
                assertNoOtherChallenge(receipt, { currency, isBound: bound })
            }
          }

          try {
            const { allowedFeeTokens } = context
            // The caller may prepare the broadcast of the exact final bytes, such as by persisting
            // a durable fence, while the final envelope is simulated. Nothing is broadcast before
            // both finish.
            const prepareBroadcast = parameters.prepareBroadcast
            const prepare = prepareBroadcast
              ? async (signed: `0x${string}`) =>
                  prepareBroadcast(
                    await Transaction.serialize(Transaction.deserialize(signed as never)),
                  )
              : undefined

            const completedTransaction = await (async () => {
              if (feePayerAccount && methodDetails?.feePayer !== false) {
                const selectableFeeTokens =
                  allowedFeeTokens ?? FeePayer.defaultAllowedFeeTokens(chainId)
                const completed = await FeePayer.preflightSponsorship({
                  policy: transactionFeePayerPolicy,
                  prepare,
                  transaction,
                  simulate: (request) => viem_call(client, request as never),
                  async complete() {
                    const feeToken =
                      configuredFeeToken ??
                      (await resolveFeeToken({
                        account: feePayerAccount.address,
                        allowedTokens: selectableFeeTokens,
                        candidateTokens: selectableFeeTokens,
                        client,
                        // Pay in the first allowed token whose balance covers this transaction's
                        // gas budget, including the gas the sponsored preflight adds, so a dust
                        // balance of an earlier token is not chosen.
                        minBalance: feeBudget({
                          gas: FeePayer.sponsoredPreflightGas(
                            {
                              chainId: chainId ?? client.chain!.id,
                              gas: transaction.gas,
                              keyAuthorization: transaction.keyAuthorization,
                              maxFeePerGas: transaction.maxFeePerGas,
                            },
                            transactionFeePayerPolicy,
                          ),
                          maxFeePerGas: transaction.maxFeePerGas,
                        }),
                        prioritizeCandidates: true,
                      }))
                    const sponsored = PaymentStage.run('prepareSponsoredTransaction', () =>
                      FeePayer.prepareSponsoredTransaction({
                        account: feePayerAccount,
                        allowedFeeTokens: selectableFeeTokens,
                        challengeExpires: expires,
                        chainId: chainId ?? client.chain!.id,
                        details: { amount, currency, recipient },
                        policy: transactionFeePayerPolicy,
                        transaction: {
                          ...transaction,
                          ...(feeToken ? { feeToken } : {}),
                        },
                      }),
                    )
                    PaymentStage.run('assertTransactionPolicy', () =>
                      FeePayer.assertTransactionPolicy({
                        challengeExpires: expires,
                        chainId: chainId ?? client.chain!.id,
                        details: { amount, currency, recipient },
                        policy: transactionFeePayerPolicy,
                        transaction: sponsored as never,
                      }),
                    )
                    // Co-sign before the final simulation so the broadcast can be prepared
                    // beside it. Nothing is broadcast until that simulation passes.
                    return {
                      feePayer: feePayerAccount.address,
                      serializedTransaction: await FeePayer.signSponsoredTransaction(
                        sponsored,
                        (transaction) => signTransaction(client, transaction as never),
                      ),
                      transaction: sponsored,
                    }
                  },
                })
                return {
                  serializedTransaction: completed.serializedTransaction,
                  sponsor: completed.feePayer,
                }
              }
              if (remoteFeePayer && isFeePayerTx) {
                const completed = await FeePayer.preflightSponsorship({
                  prepare,
                  transaction,
                  simulate: (request) => viem_call(client, request as never),
                  async complete() {
                    const hosted = await PaymentStage.run('fillHostedFeePayerTransaction', () =>
                      FeePayer.fillHostedFeePayerTransaction({
                        allowedFeeTokens,
                        challengeExpires: expires,
                        chainId: chainId ?? client.chain!.id,
                        details: { amount, currency, recipient },
                        policy: transactionFeePayerPolicy,
                        request: (args) => client.request(args as never),
                        transaction,
                      }),
                    )
                    return { ...hosted, transaction }
                  },
                })
                return {
                  serializedTransaction: completed.serializedTransaction,
                  sponsor: completed.feePayer,
                }
              }
              return { serializedTransaction, sponsor: undefined }
            })()
            // Nodes normalize accepted signature encodings before deriving transaction hashes.
            // Broadcast the same canonical envelope so replay keys match the node reference.
            const serializedTransaction_final = await Transaction.serialize(
              Transaction.deserialize(completedTransaction.serializedTransaction),
            )
            finalHash = keccak256(serializedTransaction_final)

            if (finalHash.toLowerCase() !== hash.toLowerCase()) {
              if (
                !(await PaymentStage.run('tryClaim', () =>
                  tryClaimHash(ledger, finalHash!, transactionReplayExpires, owner),
                ))
              )
                throw await transactionReplayError(context, finalHash)
            }

            // A transaction already included onchain may have been counted by another server or
            // an earlier settlement, which an empty store can't rule out: it settles only as this
            // server's own earlier broadcast for this challenge. Only a receipt that is not found
            // allows a fresh broadcast; any other lookup or store failure aborts before sending.
            // It runs before any sponsor reservation, so a failure here leaves one untouched.
            const included = await getTransactionReceipt(client, { hash: finalHash }).catch(
              (error: unknown) => {
                if (error instanceof TransactionReceiptNotFoundError) return undefined
                throw error
              },
            )
            if (included) {
              if (included.transactionHash.toLowerCase() !== finalHash.toLowerCase())
                throw new VerificationFailedError({
                  reason: 'Receipt transaction hash does not match the signed transaction',
                })
              // A reverted transaction can never settle, whoever broadcast it.
              if (included.status !== 'success') {
                revertedBeforeBroadcast = true
                // A reverted receipt is final, so no retry needs this server's record of it.
                await deleteQuietly(store, getBroadcastStoreKey(finalHash))
                throw new VerificationFailedError({
                  details: { revertedTransaction: finalHash },
                  reason: 'transaction reverted',
                })
              }
              if (!(await isOwnBroadcast(store, finalHash, challenge.id, { strict: true })))
                throw new CredentialReplayedError({
                  reason:
                    'Transaction was already included onchain before this server broadcast it',
                })
              // This server's own earlier broadcast landed: settle from its receipt. Simulating
              // or sending it again would fail now that its nonce is used.
              settlingIncluded = true
              await assertReceiptPays(included)
              await deleteQuietly(store, getBroadcastStoreKey(finalHash))
              // Free the fee its earlier broadcast left reserved, now that its receipt is visible.
              if (isFeePayerTx && sponsorBudgetStore && completedTransaction.sponsor)
                await SponsorBudget.reconcile(sponsorBudgetStore, {
                  chainId: chainId ?? client.chain!.id,
                  getReceipt: (transactionHash) =>
                    getTransactionReceipt(client, { hash: transactionHash }),
                  sponsor: completedTransaction.sponsor,
                }).catch(() =>
                  // The reservation expires on its own. The store's error may carry backend
                  // details, so it is not logged.
                  console.error('mppx: sponsor budget cleanup error'),
                )
              const receipt = await settled(
                credential,
                envelope,
                toReceipt(included.transactionHash, fundingCurrency),
              )
              await ledger.commit(owner)
              return receipt
            }

            if (isFeePayerTx) {
              const sponsor = completedTransaction.sponsor
              if (!sponsor)
                throw new VerificationFailedError({
                  reason: 'Sponsored transaction has no configured fee payer',
                })
              const reservationChainId = chainId ?? client.chain!.id
              const { totalFee, validBeforeValue } = PaymentStage.run(
                'assertTransactionPolicy',
                () =>
                  FeePayer.assertTransactionPolicy({
                    challengeExpires: expires,
                    chainId: reservationChainId,
                    details: { amount, currency, recipient },
                    policy: transactionFeePayerPolicy,
                    transaction,
                  }),
              )
              const expiresAt = validBeforeValue * 1_000
              const waitUntil = Math.min(
                expiresAt,
                expires ? Date.parse(expires) : Number.MAX_SAFE_INTEGER,
              )
              if (sponsorBudgetStore) {
                const reserved = await SponsorBudget.reserve(sponsorBudgetStore, {
                  chainId: reservationChainId,
                  expiresAt,
                  fee: totalFee,
                  getReceipt: (transactionHash) =>
                    getTransactionReceipt(client, { hash: transactionHash }),
                  id: finalHash.toLowerCase(),
                  maxReservations: maxInFlightReservations,
                  maxTotalFee: maxInFlightTotalFee,
                  owner: globalThis.crypto.randomUUID(),
                  // The same Credential sent again after an unknown outcome takes over the
                  // reservation its earlier broadcast left pending.
                  resume: await isOwnBroadcast(store, finalHash, challenge.id),
                  sponsor,
                  transactionHash: finalHash,
                  waitUntil,
                })
                reservation = reserved
                reservationResumed = reserved.resumed
              }
              Expires.assert(challenge.expires, challenge.id)
            }

            // Pre-broadcast simulation for non-sponsored transactions, beside any preparation.
            if (!completedTransaction.sponsor) {
              const preparing = prepareBroadcast?.(serializedTransaction_final)
              preparing?.catch(() => {})
              try {
                if (!isFeePayerTx && simulateBeforeBroadcast)
                  await PaymentStage.run('simulateTempoTransaction', () =>
                    viem_call(
                      client,
                      FeePayer.simulationTransaction(transaction, { feePayer: false }) as never,
                    ),
                  )
              } catch (error) {
                // Let preparation settle first, so a caller cleaning up on failure never races it.
                await preparing?.catch(() => {})
                throw error
              }
              await preparing
            }

            if (
              reservation &&
              !(await SponsorBudget.transition(sponsorBudgetStore!, reservation, 'broadcasting'))
            )
              throw new VerificationFailedError({
                reason: 'Sponsor budget reservation ownership was lost before broadcast',
              })

            if (isFeePayerTx)
              PaymentStage.run('assertTransactionPolicy', () =>
                FeePayer.assertTransactionPolicy({
                  challengeExpires: expires,
                  chainId: chainId ?? client.chain!.id,
                  details: { amount, currency, recipient },
                  policy: transactionFeePayerPolicy,
                  transaction,
                }),
              )

            // Authorize before the irreversible send; expiry must not turn a paid
            // request into a fresh payment challenge while settlement completes.
            Expires.assert(expires, challenge.id)
            // Remember this server's broadcast for this challenge before sending it, so a retry
            // after an unknown outcome that finds it already included or held by the node
            // recovers it as this server's own. A record that can't be written aborts with
            // nothing sent.
            // A failed read aborts with nothing sent, so this attempt never mistakes an earlier
            // attempt's record for its own and removes it.
            hadOwnRecord = await isOwnBroadcast(store, finalHash, challenge.id, { strict: true })
            const recordExpires =
              Math.max(
                expires ? Date.parse(expires) : Date.now() + 3_600_000,
                (transaction.validBefore ?? 0) * 1_000,
              ) + 60_000
            // The record keeps its own expiry, which every reader checks: the store sets only its
            // backend's expiry, so it drops an abandoned record, and stores the record as is, so
            // servers that predate `ttlMs` still read it.
            const recordOptions: Expiring.OwnExpiryOptions = {
              [Expiring.ownExpiry]: true,
              ttlMs: Math.max(1, recordExpires - Date.now()),
            }
            await store.put(
              getBroadcastStoreKey(finalHash),
              { challengeId: challenge.id, expires: recordExpires, type: 'mppx:broadcast' },
              recordOptions,
            )
            recordWritten = true
            broadcastAttempted = true
            if (waitForConfirmation) {
              const start = Date.now()
              // The sync send gets at most 2/3 of the budget, reserving the rest for recovery.
              const sendTimeoutMs = Math.floor((confirmationTimeoutMs * 2) / 3)
              const deadline = start + confirmationTimeoutMs
              // An expiring transaction can no longer be included after this point.
              const validUntil =
                transaction.validBefore === undefined
                  ? Number.POSITIVE_INFINITY
                  : transaction.validBefore * 1_000 + 2_000
              let receipt: TransactionReceipt
              try {
                receipt = await PaymentStage.run('sendRawTransaction', () =>
                  withDeadline(
                    sendRawTransactionSync(client, {
                      serializedTransaction: serializedTransaction_final,
                      timeout: sendTimeoutMs,
                    }),
                    start + sendTimeoutMs,
                    new WaitForTransactionReceiptTimeoutError({ hash: finalHash! }),
                  ),
                )
              } catch (broadcastError) {
                if (!isAmbiguousBroadcastError(broadcastError)) {
                  sendRejected = true
                  throw broadcastError
                }
                // A duplicate of this server's own earlier broadcast for this
                // challenge, whose outcome was unknown, is not someone else's.
                duplicateElsewhere = isDuplicateBroadcastError(broadcastError) && !hadOwnRecord
                // The node may have accepted the transaction, so poll for its receipt.
                const timeout = Math.min(deadline, validUntil) - Date.now()
                let recovered: TransactionReceipt | undefined
                if (timeout > 0)
                  recovered = await waitForTransactionReceipt(client, {
                    checkReplacement: false,
                    hash: finalHash,
                    timeout,
                  }).catch(() => undefined)
                // When the validity cap ends polling, a transaction mined just before
                // `validBefore` may only now be visible, so look it up exactly once more.
                if (!recovered && validUntil < deadline)
                  recovered = await withDeadline(
                    getTransactionReceipt(client, { hash: finalHash }),
                    Math.max(deadline, Date.now() + client.pollingInterval),
                    broadcastError,
                  ).catch(() => undefined)
                if (!recovered)
                  throw new BroadcastOutcomeUnknownError({
                    cause: broadcastError,
                    transactionHash: finalHash,
                    validBefore: transaction.validBefore,
                  })
                receipt = recovered
              }
              if (reservation) await SponsorBudget.release(sponsorBudgetStore!, reservation)
              // A reverted receipt for the signed hash is final: the transaction can never
              // settle, so the caller may release what it held for this broadcast.
              if (
                receipt.status !== 'success' &&
                receipt.transactionHash.toLowerCase() === finalHash.toLowerCase()
              ) {
                // No retry can settle it either, so its broadcast record goes too.
                await deleteQuietly(store, getBroadcastStoreKey(finalHash))
                throw new VerificationFailedError({
                  details: { revertedTransaction: finalHash },
                  reason: 'transaction reverted',
                })
              }
              await assertReceiptPays(receipt)
              if (receipt.transactionHash.toLowerCase() !== finalHash.toLowerCase())
                throw new VerificationFailedError({
                  reason: 'Broadcast transaction hash does not match the signed transaction',
                })
              // The transfer has settled: a marker left behind expires on its own and
              // must not fail the payment.
              await deleteQuietly(store, getBroadcastStoreKey(finalHash))
              const settledReceipt = await settled(
                credential,
                envelope,
                toReceipt(receipt.transactionHash, fundingCurrency),
              )
              await ledger.commit(owner)
              return settledReceipt
            }

            // Optimistic path: broadcast without waiting for confirmation
            // (simulation above already ran). The returned receipt assumes
            // success — callers opt in via waitForConfirmation: false.
            const transactionHash = finalHash
            const reference = await PaymentStage.run('sendRawTransaction', () =>
              sendRawTransaction(client, { serializedTransaction: serializedTransaction_final }),
            ).catch(async (broadcastError: unknown) => {
              // Without a receipt wait, an ambiguous failure leaves the outcome to the caller.
              if (!isAmbiguousBroadcastError(broadcastError)) {
                sendRejected = true
                throw broadcastError
              }
              // A node already holding this server's own earlier broadcast for this challenge,
              // whose outcome was unknown, has accepted it: that is all this path waits for.
              if (isDuplicateBroadcastError(broadcastError)) {
                if (hadOwnRecord) return transactionHash
                duplicateElsewhere = true
              }
              throw new BroadcastOutcomeUnknownError({
                cause: broadcastError,
                transactionHash,
                validBefore: transaction.validBefore,
              })
            })
            if (reference.toLowerCase() !== finalHash.toLowerCase())
              throw new VerificationFailedError({
                reason: 'Broadcast transaction hash does not match the signed transaction',
              })
            if (
              reservation &&
              !(await SponsorBudget.transition(sponsorBudgetStore!, reservation, 'pending'))
            )
              throw new VerificationFailedError({
                reason: 'Sponsor budget reservation ownership was lost after broadcast',
              })
            await deleteQuietly(store, getBroadcastStoreKey(finalHash))
            const receipt = await settled(
              credential,
              envelope,
              toReceipt(reference, fundingCurrency),
            )
            await ledger.commit(owner)
            return receipt
          } catch (error) {
            if (reservation) {
              try {
                // A broadcast transaction may still land, so its fee stays reserved
                // until reconciliation observes a receipt or the reservation expires. That
                // includes an earlier attempt's broadcast whose reservation this one resumed.
                if (broadcastAttempted || reservationResumed)
                  await SponsorBudget.transition(sponsorBudgetStore!, reservation, 'pending')
                else await SponsorBudget.release(sponsorBudgetStore!, reservation)
              } catch (budgetError) {
                // The reservation expires on its own; the settlement error and
                // claim cleanup take precedence.
                console.error('mppx: sponsor budget cleanup error', budgetError)
              }
            }
            // This attempt's broadcast record stays while a transaction it sent may still land
            // without settling, so a retry that finds it already included or held by the node
            // recovers it as this server's own; it expires on its own. A send the node rejected,
            // or a duplicate of someone else's submission, leaves no record: this server has no
            // evidence it sent the transaction. A record an earlier attempt left is never removed
            // here. It is removed before the claims are released, so it never removes the record
            // of a retry that takes a released claim.
            if (recordWritten && !hadOwnRecord && (sendRejected || duplicateElsewhere) && finalHash)
              await deleteQuietly(store, getBroadcastStoreKey(finalHash))
            // Only a successful settlement consumes the credential. A signed
            // transaction can be mined at most once, so a retry re-broadcasts it
            // and recovers the receipt instead of being rejected as a replay.
            await ledger
              .release(owner)
              .catch(() =>
                console.error(
                  'mppx: replay claim cleanup failed; claims remain consumed until expiry',
                ),
              )
            if (broadcastAttempted || revertedBeforeBroadcast || settlingIncluded) throw error
            throw await explainMachineTokenFailure(error, {
              amount: atomicAmount,
              chainId: chainId ?? client.chain?.id,
              client,
              fundingCurrency,
              payer: transaction.from as Address | undefined,
            })
          }
        }
      }
    },
  })
  CredentialExpiry.register(method, graceMsFor, { issue: credentialGraceMs > 0 })
  if (!relay)
    PaymentReplay.register(method, async ({ capturedRequest, credential, take }) => {
      const payload = Methods.charge.schema.credential.payload.safeParse(credential.payload)
      if (!payload.success) return undefined
      return takeSettled(store, {
        capturedRequest,
        credential: { ...credential, payload: payload.data },
        take,
      })
    })
  return relay ? (Relay.configure(method, relay) as typeof method) : method
}

export declare namespace charge {
  type StoreItemMap = {
    [key: `mppx:charge:${string}`]:
      | number
      | SponsorBudget.State
      | Store.ReplayMarker
      | BroadcastMarker
      | SettledMarker
  }

  type Defaults = LooseOmit<Method.RequestDefaults<typeof Methods.charge>, 'feePayer' | 'recipient'>

  type ValidateSender = (parameters: ValidateSenderParameters) => boolean | Promise<boolean>

  type ValidationDetails = {
    mode: 'proof' | 'pull' | 'push'
    sender?: `0x${string}` | undefined
    serializedTransaction?: Transaction.TransactionSerializedTempo | undefined
    transfers?: readonly ExpectedTransfer[] | undefined
  }

  type ValidateSenderParameters = {
    /** Actual TIP-20 `Transfer.from` address. */
    sender: `0x${string}`
    /** Address that mppx would normally require as the sender. */
    expectedSender: `0x${string}`
    /** Parsed hash credential source when the credential includes one. */
    source?: { address: `0x${string}`; chainId: number } | undefined
  }

  type Parameters = {
    /**
     * Tokens permitted for sponsored charge transaction fees, including tokens
     * selected by a remote fee payer. Local sponsorship defaults to pathUSD and
     * USDC.e on mainnet, and pathUSD on other chains. Hosted sponsorship has no
     * token allowlist by default and trusts the configured provider's choice.
     * A custom list replaces the local defaults and restricts hosted sponsorship.
     * It must contain at least one token. Address validation and other sponsorship
     * checks still apply. This does not change the payment currency or sessions.
     */
    allowedFeeTokens?: readonly `0x${string}`[] | undefined
    /**
     * Milliseconds to wait for a charge transaction receipt when
     * `waitForConfirmation` is `true`. The synchronous broadcast may use at most
     * two thirds of this budget. If it fails with an unknown outcome (e.g. a
     * timeout, a lost connection, or "already known"), mppx polls for the
     * receipt until the deadline, or until 2 seconds after the transaction's
     * `validBefore` followed by one final lookup, before throwing
     * `Errors.BroadcastOutcomeUnknownError` with the transaction hash and
     * `validBefore`, and the broadcast error as `cause`. Definitive rejections
     * fail immediately with the RPC error.
     * @default 30_000
     */
    confirmationTimeoutMs?: number | undefined
    /** Enables first-party machine-token funding through the canonical swapper. */
    machineTokenEnabled?: boolean | undefined
    /** Render payment page when Accept header is text/html (e.g. in browsers) */
    html?: boolean | Html.Config | undefined
    /**
     * Override the fee-sponsor policy used when co-signing Tempo charge
     * transactions. Defaults resolve per chain, including a higher
     * priority-fee ceiling on Moderato. Aggregate in-flight exposure is
     * configured separately with `sponsorBudget`.
     */
    feePayerPolicy?: FeePayerPolicy | undefined
    /**
     * Token a local fee payer uses to pay gas. If omitted, mppx selects a
     * funded allowed token in `allowedFeeTokens` order (OUSD, then USDC.e on mainnet, then pathUSD by default).
     * An explicit token must also be in the allowed list.
     *
     * This option is not supported with a remote fee-payer URL, which selects
     * its own token.
     */
    feeToken?: `0x${string}` | undefined
    /** Testnet mode. */
    testnet?: boolean | undefined
    /**
     * Store for charge replay protection.
     *
     * Replay protection requires a {@link Store.AtomicStore} so replay markers
     * can be written atomically. Use a shared store, such as `Store.redis()`,
     * `Store.upstash()`, `Store.postgres()` or `Store.durableObject()`, so
     * consumed hashes and proofs are visible across all server instances.
     *
     * Required, except with `relay`: without it the method throws. Pass
     * `Store.memory()` explicitly to accept replay protection scoped to one
     * instance, such as in tests and local development.
     *
     * Zero-dollar proof credentials are single use per Challenge, claimed in
     * this store until the Challenge expires.
     *
     * It also keeps the Receipt of each payment settled through a route for a
     * `GET` or `HEAD` request, or a request whose Challenge binds its body
     * digest, so the same Credential sent again for the same request recovers
     * it once. A record is deleted when that replay uses it or when it is read
     * after it expired; in a store without expiry of its own, one that is never
     * read again stays stored.
     */
    store?: Store.AtomicStore | undefined
    /**
     * Validates a TIP-20 transfer sender when it differs from the credential
     * source. Core verification still validates amount, currency, recipient,
     * memo binding, transaction success, and replay protection.
     */
    validateSender?: ValidateSender | undefined
    /**
     * Prefix prepended to charge replay-protection store keys.
     *
     * By default, no prefix is applied.
     */
    storeKeyPrefix?: string | undefined
    /**
     * Delegates Tempo charge credential validation and broadcast to Tempo API
     * or a compatible MPP relay.
     *
     * The adapter delegates finalization to the relay for both modes. The
     * relay broadcasts pull credentials, while it recognizes a push
     * credential as already broadcast and returns its receipt without sending
     * it again.
     *
     */
    relay?: RelayOptions | undefined
    /**
     * Configures aggregate in-flight fee exposure for sponsored transactions.
     *
     * Set to `false` only when aggregate exposure is enforced outside mppx.
     * The configured store must be shared by every process using the sponsor.
     * @default `{}`
     */
    sponsorBudget?: SponsorBudgetConfig | false | undefined
    /**
     * Whether to wait for the charge transaction to confirm on-chain before
     * responding. @default true
     *
     * When `false`, the transaction is simulated via `eth_estimateGas` and
     * broadcast without waiting for inclusion. The receipt will optimistically
     * report `status: 'success'` based on simulation alone — if the
     * transaction reverts on-chain after broadcast (e.g. due to a state
     * change between simulation and inclusion), the receipt will not reflect
     * the failure. An ambiguous broadcast failure (a timeout, a lost
     * connection, a 5xx) throws `Errors.BroadcastOutcomeUnknownError` without
     * polling for a receipt.
     */
    waitForConfirmation?: boolean | undefined
    /**
     * Receives a `transaction` credential's exact final bytes before broadcast, for example to
     * persist a broadcast fence. It runs beside the final pre-broadcast simulation and must not
     * broadcast; the broadcast waits for it, and a rejection stops the payment before broadcast.
     * Not supported with `relay`, which broadcasts credentials itself.
     */
    prepareBroadcast?: ((serializedTransaction: `0x${string}`) => Promise<void>) | undefined
    /**
     * `false` skips the pre-broadcast simulations of transactions the payer funds itself, for
     * payers whose sender state the caller has already proven. Sponsored transactions are always
     * simulated, since the fee payer pays gas for a revert. Applies only with
     * `waitForConfirmation`: the confirmed receipt gates settlement, and a reverted receipt throws
     * a `VerificationFailedError` whose `details.revertedTransaction` is the final hash. Not
     * supported with `relay`.
     * @default true
     */
    simulateBeforeBroadcast?: boolean | undefined
    /**
     * How long, in milliseconds, after its challenge expires a `hash` or `zone` credential is
     * still accepted, for a transaction or withdrawal that settled on Tempo before the challenge
     * expired. Lets a payer whose payment settled late in the challenge's lifetime redeem it on
     * retry instead of paying again. At most 5 minutes (`300_000`).
     *
     * Only a Challenge issued while the grace is on gets it: issuance marks the Challenge in its
     * HMAC-bound `opaque` metadata (`_mppx_expiry_grace`). A Challenge issued without the mark,
     * by an earlier release or with no grace, is rejected at its expiry as before, since an
     * earlier release records a redeemed payment only until then.
     *
     * Enable it once no instance of an earlier release verifies credentials from the same store:
     * such an instance could redeem a marked Challenge and record it only until its expiry.
     *
     * Not supported with `relay`, which verifies credentials without the settled-before-expiry check.
     *
     * @default 0
     */
    credentialGraceMs?: number | undefined
  } & Client.getResolver.Parameters &
    Account.resolve.Parameters &
    Defaults &
    Method.ComposableHooks<typeof Methods.charge>

  type DeriveDefaults<parameters extends Parameters> = types.DeriveDefaults<
    parameters,
    Defaults,
    {
      currency: string
      decimals: number
    }
  >

  type FeePayerPolicy = Partial<FeePayer.Policy>

  type SponsorBudgetConfig = {
    /** Maximum number of sponsored transactions awaiting a terminal receipt. @default 100 */
    maxInFlightReservations?: number | undefined
    /** Maximum aggregate declared fee exposure. @default 10 times the largest per-transaction `maxTotalFee` the fee payer policy allows */
    maxInFlightTotalFee?: bigint | undefined
    /** Atomic store shared by every process using the sponsor. Defaults to `store`, under the same production rule. */
    store?: Store.AtomicStore | undefined
  }

  /** Tempo API relay configuration for server-side charges. */
  type RelayOptions = Relay.configure.Options
}

type ChargeRequest = z.output<typeof Methods.charge.schema.request>

/**
 * Explains why a MACH-route payment failed before broadcast. When the payer holds too little MACH,
 * returns a `VerificationFailedError` that links to the MACH onramp (on Tempo mainnet); otherwise
 * returns `error` unchanged. Typed payment errors are kept as they are.
 */
async function explainMachineTokenFailure(
  error: unknown,
  parameters: {
    amount: Amount.Amount
    chainId: number | undefined
    client: viem_Client
    fundingCurrency: string | undefined
    payer: Address | undefined
  },
): Promise<unknown> {
  const { amount, chainId, client, fundingCurrency, payer } = parameters
  if (error instanceof PaymentError || !payer || !fundingCurrency) return error
  if (!MachineTokenCharge.isMachineToken({ chainId, currency: fundingCurrency as Address }))
    return error
  const shortfall = await MachineTokenCharge.getShortfall(client, {
    account: payer,
    amount: amount.atomic,
    chainId,
  })
  if (!shortfall) return error
  return new VerificationFailedError({
    fundingUrl: shortfall.fundingUrl,
    reason: `insufficient MACH balance (${shortfall.reason})`,
  })
}

function chargeBinding(request: ChargeRequest) {
  // Exhaustively destructure so new charge request fields require an explicit binding decision.
  const { amount, currency, description, externalId, methodDetails, recipient, ...requestRest } =
    request
  requestRest satisfies Record<string, never>

  const {
    chainId,
    feePayer,
    machineTokenEnabled,
    splits,
    supportedModes,
    zones,
    ...methodDetailsRest
  } = methodDetails ?? {}
  methodDetailsRest satisfies Record<string, never>
  void feePayer

  return {
    machineTokenEnabled,
    amount,
    chainId,
    currency,
    description,
    externalId,
    recipient,
    splits,
    supportedModes,
    zones,
  }
}

type ExpectedTransfer = {
  amount: Amount.Amount
  allowAnyMemo?: boolean | undefined
  /**
   * Push payments: whether a memo is this challenge's attribution memo. Matching prefers such a
   * transfer and skips one carrying another challenge's attribution memo.
   */
  isBound?: ((memo: `0x${string}`) => boolean) | undefined
  /** The transfer must carry this challenge's attribution memo (the primary of a push payment). */
  requireBound?: boolean | undefined
  memo?: `0x${string}` | undefined
  recipient: `0x${string}`
}

/**
 * The transfers a charge expects. With isBound (push payments), the primary transfer must carry
 * this challenge's attribution memo, and no transfer counts one carrying another challenge's,
 * so transfers for other challenges in the same transaction are skipped rather than matched.
 */
function getExpectedTransfers(parameters: {
  amount: string
  isBound?: ((memo: `0x${string}`) => boolean) | undefined
  memo?: unknown
  methodDetails: { splits?: readonly Charge_internal.Split[] | undefined } | undefined
  recipient: `0x${string}`
}): ExpectedTransfer[] {
  const { memo } = parameters
  if (memo !== undefined && (typeof memo !== 'string' || !Hash.validate(memo)))
    throw new MismatchError('Invalid primary transfer memo.', {})
  if (memo && parameters.isBound && !parameters.isBound(memo))
    throw new MismatchError('Payment verification failed: memo is not bound to this challenge.', {})
  return Charge_internal.getTransfers({
    amount: parameters.amount,
    methodDetails: { memo, splits: parameters.methodDetails?.splits },
    recipient: parameters.recipient,
  }).map((transfer, index) => {
    const { isBound } = parameters
    // Matching checks requireBound first; allowAnyMemo keeps the fee-payer route check accepting it.
    if (index === 0 && isBound && !transfer.memo)
      return { ...transfer, allowAnyMemo: true, isBound, requireBound: true }
    return {
      ...transfer,
      ...(!transfer.memo ? { allowAnyMemo: true } : {}),
      ...(isBound ? { isBound } : {}),
    }
  }) as ExpectedTransfer[]
}

function assertTransferCalls(
  calls: readonly { data?: `0x${string}` | undefined; to?: `0x${string}` | undefined }[],
  parameters: {
    currency: `0x${string}`
    exactCount?: boolean | undefined
    transfers: readonly ExpectedTransfer[]
  },
) {
  const transferCalls = getTransferCalls(calls)

  if (parameters.exactCount && transferCalls.length !== parameters.transfers.length)
    throw new MismatchError('Invalid transaction: no matching payment call found', {
      expectedCalls: String(parameters.transfers.length),
      actualCalls: String(transferCalls.length),
    })

  // Match memo-specific transfers before wildcards to avoid greedy
  // consumption of memo-bearing calls by allowAnyMemo entries.
  const sorted = [...parameters.transfers].sort((a, b) => {
    const aSpecific = !!(a.memo || a.requireBound)
    const bSpecific = !!(b.memo || b.requireBound)
    if (aSpecific && !bSpecific) return -1
    if (!aSpecific && bSpecific) return 1
    return 0
  })

  const used = new Set<number>()
  const matched: NonNullable<ReturnType<typeof decodeTransferCall>>[] = []
  for (const expected of sorted) {
    const matchIndex = transferCalls.findIndex((call, index) => {
      if (used.has(index)) return false
      const decoded = decodeTransferCall(call, parameters.currency)
      if (!decoded) return false

      if (!TempoAddress.isEqual(decoded.recipient, expected.recipient)) return false
      if (decoded.amount !== expected.amount.atomic) return false
      if (expected.requireBound)
        return !!decoded.memo && !!expected.isBound?.(decoded.memo as `0x${string}`)
      if (expected.memo) {
        return decoded.memo?.toLowerCase() === expected.memo.toLowerCase()
      }
      if (expected.allowAnyMemo) return true
      return decoded.memo === undefined
    })

    if (matchIndex === -1) {
      throw new MismatchError('Invalid transaction: no matching payment call found', {
        amount: Amount.toString(expected.amount),
        currency: parameters.currency,
        recipient: expected.recipient,
      })
    }

    used.add(matchIndex)
    matched.push(decodeTransferCall(transferCalls[matchIndex]!, parameters.currency)!)
  }

  return matched
}

function getTransferCalls(
  calls: readonly { data?: `0x${string}` | undefined; to?: `0x${string}` | undefined }[],
) {
  const selectors = calls.map((call) => call.data?.slice(0, 10))
  const offset =
    selectors[0] === Selectors.approve && selectors[1] === Selectors.swapExactAmountOut ? 2 : 0
  const transferCalls = calls.slice(offset)

  if (
    transferCalls.length === 0 ||
    selectors
      .slice(offset)
      .some(
        (selector) => selector !== Selectors.transfer && selector !== Selectors.transferWithMemo,
      )
  ) {
    throw new MismatchError('Invalid transaction: no matching payment call found', {})
  }

  return transferCalls
}

function decodeTransferCall(
  call: { data?: `0x${string}` | undefined; to?: `0x${string}` | undefined },
  currency: `0x${string}`,
) {
  if (!call.to || !TempoAddress.isEqual(call.to, currency) || !call.data) return null

  try {
    const selector = call.data.slice(0, 10)
    if (selector === Selectors.transfer) {
      const { args } = decodeFunctionData({ abi: Abis.tip20, data: call.data })
      const [recipient, amount] = args as [`0x${string}`, bigint]
      return { amount, recipient }
    }

    if (selector === Selectors.transferWithMemo) {
      const { args } = decodeFunctionData({ abi: Abis.tip20, data: call.data })
      const [recipient, amount, memo] = args as [`0x${string}`, bigint, `0x${string}`]
      return { amount, memo, recipient }
    }
  } catch {
    return null
  }

  return null
}

type TransferLog =
  | {
      kind: 'transfer'
      args: { from: `0x${string}`; to: `0x${string}`; amount: bigint }
      address: `0x${string}`
    }
  | {
      kind: 'memo'
      args: { from: `0x${string}`; to: `0x${string}`; amount: bigint; memo: `0x${string}` }
      address: `0x${string}`
    }

async function assertTransferLogs(
  receipt: TransactionReceipt,
  parameters: {
    currency: `0x${string}`
    sender: `0x${string}`
    settlementSenders?: readonly `0x${string}`[] | undefined
    source?: { address: `0x${string}`; chainId: number } | undefined
    transfers: readonly ExpectedTransfer[]
    validateSender?: charge.ValidateSender | undefined
  },
): Promise<TransferLog[]> {
  if (receipt.status !== 'success')
    throw new Error(`Transaction reverted: ${receipt.transactionHash}`)

  const logs = getTransferLogEffects(receipt)
  const used = new Set<number>()
  const matched: TransferLog[] = []

  // Match memo-specific transfers before wildcards to avoid greedy
  // consumption of memo-bearing logs by allowAnyMemo entries.
  const sorted = [...parameters.transfers].sort((a, b) => {
    const aSpecific = !!(a.memo || a.requireBound)
    const bSpecific = !!(b.memo || b.requireBound)
    if (aSpecific && !bSpecific) return -1
    if (!aSpecific && bSpecific) return 1
    return 0
  })

  for (const transfer of sorted) {
    let matchIndex = -1
    // An eligible transfer without this challenge's attribution memo, used when none carries it.
    let fallbackIndex = -1
    // A transfer with the right amount and recipient whose memo isn't bound to this challenge.
    let unboundIndex = -1
    for (const [index, log] of logs.entries()) {
      if (used.has(index)) continue
      if (!TempoAddress.isEqual(log.address, parameters.currency)) continue
      if (!TempoAddress.isEqual(log.args.to, transfer.recipient)) continue
      if (log.args.amount !== transfer.amount.atomic) continue
      const memo = log.kind === 'memo' ? log.args.memo : undefined
      const bound = !!memo && !!transfer.isBound?.(memo)
      const memoMatches = (() => {
        if (transfer.requireBound) return bound
        if (transfer.memo) return !!memo && memo.toLowerCase() === transfer.memo.toLowerCase()
        // Another challenge's attribution memo never counts toward this one.
        if (transfer.isBound && memo && Attribution.isMppMemo(memo) && !bound) return false
        if (transfer.allowAnyMemo) return true
        return log.kind === 'transfer'
      })()
      if (!memoMatches) {
        if (transfer.isBound && !transfer.memo && unboundIndex === -1) unboundIndex = index
        continue
      }
      // A Zone portal's payout settles a Zone withdrawal, which pays only through its `zone`
      // credential, so the same settlement can't also be redeemed by transaction hash.
      if (Zone.isPortalAddress(log.args.from)) continue
      // A wildcard prefers a transfer carrying this challenge's attribution memo: keep the first
      // usable one without it as a fallback, and don't check the sender of any later one.
      const fallback = !!transfer.isBound && !transfer.requireBound && !transfer.memo && !bound
      if (fallback && fallbackIndex !== -1) continue
      if (
        !(await isValidTransferSender({
          expectedSender: parameters.sender,
          sender: log.args.from,
          settlementSenders: parameters.settlementSenders,
          source: parameters.source,
          transactionSender: receipt.from,
          validateSender: parameters.validateSender,
        }))
      )
        continue
      if (fallback) {
        fallbackIndex = index
        continue
      }
      matchIndex = index
      break
    }
    if (matchIndex === -1) matchIndex = fallbackIndex

    if (matchIndex === -1) {
      if (unboundIndex !== -1)
        throw new MismatchError(
          'Payment verification failed: memo is not bound to this challenge.',
          {},
        )
      throw new MismatchError('Payment verification failed: no matching transfer found.', {
        amount: Amount.toString(transfer.amount),
        currency: parameters.currency,
        recipient: transfer.recipient,
      })
    }

    used.add(matchIndex)
    matched.push(logs[matchIndex]! as TransferLog)
  }

  return matched
}

type ParsedTransferLog =
  | {
      kind: 'transfer'
      args: { from: `0x${string}`; to: `0x${string}`; amount: bigint }
      address: `0x${string}`
      logIndex: number
    }
  | {
      kind: 'memo'
      args: { from: `0x${string}`; to: `0x${string}`; amount: bigint; memo: `0x${string}` }
      address: `0x${string}`
      logIndex: number
    }

/**
 * Returns whether a memo is an attribution memo bound to this challenge's realm and ID, whatever
 * its client. The expected segments are hashed once, not per transfer.
 */
function boundMemoMatcher(binding: { challengeId: string; realm: string }) {
  const expected = Attribution.encode({
    challengeId: binding.challengeId,
    serverId: binding.realm,
  }).toLowerCase()
  const server = expected.slice(12, 32)
  const nonce = expected.slice(52)
  return (memo: `0x${string}`) => {
    if (!Attribution.isMppMemo(memo)) return false
    const lower = memo.toLowerCase()
    return lower.slice(12, 32) === server && lower.slice(52) === nonce
  }
}

/**
 * Rejects a transaction that carries an attribution memo for any other challenge, in any realm.
 * @internal
 */
function assertNoOtherChallenge(
  receipt: TransactionReceipt,
  parameters: { currency: `0x${string}`; isBound: (memo: `0x${string}`) => boolean },
) {
  for (const log of getTransferLogEffects(receipt)) {
    if (log.kind !== 'memo' || !TempoAddress.isEqual(log.address, parameters.currency)) continue
    if (Attribution.isMppMemo(log.args.memo) && !parameters.isBound(log.args.memo))
      throw new MismatchError(
        'Payment verification failed: memo is not bound to this challenge.',
        {},
      )
  }
}

function getTransferLogEffects(receipt: TransactionReceipt): TransferLog[] {
  const transferLogs = parseEventLogs({
    abi: Abis.tip20,
    eventName: 'Transfer',
    logs: receipt.logs,
  }).map(
    (log) =>
      ({
        address: log.address,
        args: log.args,
        kind: 'transfer',
        logIndex: log.logIndex,
      }) as ParsedTransferLog,
  )

  const memoLogs = parseEventLogs({
    abi: Abis.tip20,
    eventName: 'TransferWithMemo',
    logs: receipt.logs,
  }).map(
    (log) =>
      ({
        address: log.address,
        args: log.args,
        kind: 'memo',
        logIndex: log.logIndex,
      }) as ParsedTransferLog,
  )

  const logs = [...transferLogs, ...memoLogs].sort((a, b) => a.logIndex - b.logIndex)
  const effects: TransferLog[] = []

  for (let index = 0; index < logs.length; index++) {
    const log = logs[index]!
    const next = logs[index + 1]
    if (next && log.kind !== next.kind && isSameTransferLog(log, next)) {
      const memoLog = log.kind === 'memo' ? log : next.kind === 'memo' ? next : undefined
      if (!memoLog) continue
      effects.push({
        address: memoLog.address,
        args: memoLog.args,
        kind: 'memo',
      })
      index++
      continue
    }

    effects.push({
      address: log.address,
      args: log.args,
      kind: log.kind,
    } as TransferLog)
  }

  return effects
}

function isSameTransferLog(a: ParsedTransferLog, b: ParsedTransferLog): boolean {
  return (
    TempoAddress.isEqual(a.address, b.address) &&
    TempoAddress.isEqual(a.args.from, b.args.from) &&
    TempoAddress.isEqual(a.args.to, b.args.to) &&
    a.args.amount === b.args.amount &&
    Math.abs(a.logIndex - b.logIndex) === 1
  )
}

async function isValidTransferSender(parameters: {
  expectedSender: `0x${string}`
  sender: `0x${string}`
  settlementSenders?: readonly `0x${string}`[] | undefined
  source?: { address: `0x${string}`; chainId: number } | undefined
  transactionSender: `0x${string}`
  validateSender?: charge.ValidateSender | undefined
}): Promise<boolean> {
  if (TempoAddress.isEqual(parameters.sender, parameters.expectedSender)) return true
  if (
    TempoAddress.isEqual(parameters.transactionSender, parameters.expectedSender) &&
    parameters.settlementSenders?.some((sender) => TempoAddress.isEqual(parameters.sender, sender))
  )
    return true
  if (!parameters.validateSender) return false
  return parameters.validateSender({
    expectedSender: parameters.expectedSender,
    sender: parameters.sender,
    source: parameters.source,
  })
}

/** Replay markers of transaction hashes, stored at `mppx:charge:<hash>`. */
const hashNamespace = ReplayLedger.marker('mppx:charge:')

/** Replay markers of proof credentials, stored at `mppx:charge:proof:<challenge id>`. */
const proofNamespace = ReplayLedger.marker('mppx:charge:proof:')

/** Replay markers of zone withdrawals, stored at `mppx:charge:zone:<portal>:<sender tag>`. */
const zoneNamespace = ReplayLedger.marker('mppx:charge:zone:')

/** @internal */
function getHashStoreKey(hash: `0x${string}`): `mppx:charge:${string}` {
  return ReplayLedger.storeKey(hashNamespace, hash.toLowerCase()) as `mppx:charge:${string}`
}

/**
 * Rejects a credential presented after its challenge expired unless the transaction that pays it
 * was mined before then; see `credentialGraceMs`.
 */
async function assertSettledBeforeExpiry(
  client: viem_Client,
  receipt: { blockNumber: bigint },
  expires: string,
): Promise<void> {
  const expiresAt = Date.parse(expires)
  if (expiresAt > Date.now()) return
  const block = await getBlock(client, { blockNumber: receipt.blockNumber })
  if (Number(block.timestamp) * 1000 >= expiresAt) throw new PaymentExpiredError({ expires })
}

async function tryClaimZoneWithdrawal(
  ledger: ReplayLedger.Ledger,
  portal: `0x${string}`,
  senderTag: `0x${string}`,
  expiresAt: number,
): Promise<boolean> {
  const { status } = await ledger.claim({
    expiresAt,
    key: `${portal.toLowerCase()}:${senderTag.toLowerCase()}`,
    namespace: zoneNamespace,
  })
  return status === 'claimed'
}

async function tryClaimHash(
  ledger: ReplayLedger.Ledger,
  hash: `0x${string}`,
  expiresAt: number,
  owner?: string,
): Promise<boolean> {
  const { status } = await ledger.claim({
    expiresAt,
    key: hash.toLowerCase(),
    namespace: hashNamespace,
    owner,
  })
  return status === 'claimed'
}

/** A broadcast this server sent for a challenge whose outcome was unknown. */
type BroadcastMarker = {
  challengeId: string
  expires: number
  type: 'mppx:broadcast'
}

function getBroadcastStoreKey(hash: `0x${string}`): `mppx:charge:${string}` {
  return `mppx:charge:broadcast:${hash.toLowerCase()}`
}

/** Deletes `key`, ignoring a failure whether the store throws synchronously or rejects. */
async function deleteQuietly(
  store: Store.AtomicStore<charge.StoreItemMap>,
  key: ReturnType<typeof getBroadcastStoreKey>,
): Promise<void> {
  await orElse(() => store.delete(key), undefined)
}

/**
 * Runs a store call and resolves `fallback` if it fails, whether the store throws
 * synchronously or returns a rejected promise.
 */
async function orElse<value, fallback>(
  run: () => value | PromiseLike<value>,
  fallback: fallback,
): Promise<Awaited<value> | fallback> {
  try {
    return await run()
  } catch {
    return fallback
  }
}

/** Whether this server broadcast `hash` for `challengeId` on an earlier attempt. */
async function isOwnBroadcast(
  store: Store.AtomicStore<charge.StoreItemMap>,
  hash: `0x${string}`,
  challengeId: string,
  options: { strict?: boolean | undefined } = {},
): Promise<boolean> {
  // With `strict`, a failed read throws rather than counting as no record.
  const read = () => store.get(getBroadcastStoreKey(hash))
  const marker: unknown = options.strict ? await read() : await orElse(read, null)
  if (typeof marker !== 'object' || marker === null) return false
  const { challengeId: recorded, expires, type } = marker as Partial<BroadcastMarker>
  return (
    type === 'mppx:broadcast' &&
    recorded === challengeId &&
    typeof expires === 'number' &&
    expires > Date.now()
  )
}

/**
 * The Receipt of a settled payment, kept through its challenge's expiry plus the longest grace
 * any server grants, so that the same Credential sent again for the same request recovers it once.
 * It is written with that expiry as its `ttlMs`, so the store reclaims it where it can, but in its
 * own shape (see {@link Expiring.ownExpiry}), and is deleted when that replay uses it or when it
 * is read after it expired.
 */
type SettledMarker = {
  challengeId: string
  expires: number
  receipt: Receipt.Receipt
  /** Digest of the request's method and URL. The Challenge binds its body digest, if any. */
  request: `0x${string}`
  type: 'mppx:settled'
}

/**
 * Store key of the payment a Credential settled: one per Challenge, payload and source, so one
 * transaction paying several Challenges keeps a record for each.
 */
function getSettledStoreKey(credential: {
  challenge: { id: string }
  payload: unknown
  source?: string | undefined
}): `mppx:charge:${string}` {
  const id = Json.stringify([
    credential.challenge.id,
    credential.payload,
    credential.source ?? null,
  ])
  return `mppx:charge:settled:${Hash.sha256(Hex.fromString(id))}`
}

/** Digest of a request's method and URL, to recover a payment only for the request it paid. */
function getRequestDigest(request: Method.CapturedRequest): `0x${string}` {
  return Hash.sha256(Hex.fromString(`${request.method.toUpperCase()} ${request.url.href}`))
}

/** Whether `value` is a {@link SettledMarker}. */
function isSettledMarker(value: unknown): value is SettledMarker {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Partial<SettledMarker>).type === 'mppx:settled' &&
    typeof (value as Partial<SettledMarker>).expires === 'number'
  )
}

/** Records the `receipt` of a settled payment, for one replay. A failed write does not fail the payment. */
async function saveSettled(
  store: Store.AtomicStore<charge.StoreItemMap>,
  parameters: {
    capturedRequest: Method.CapturedRequest
    credential: {
      challenge: { expires?: string | undefined; id: string }
      payload: unknown
      source?: string | undefined
    }
    receipt: Receipt.Receipt
  },
): Promise<void> {
  // Runs after the transfer settled: no error here, even one a store throws synchronously, may
  // reach the caller's release path.
  try {
    await writeSettled(store, parameters)
  } catch {}
}

async function writeSettled(
  store: Store.AtomicStore<charge.StoreItemMap>,
  parameters: Parameters<typeof saveSettled>[1],
): Promise<void> {
  const { capturedRequest, credential, receipt } = parameters
  const value: SettledMarker = {
    challengeId: credential.challenge.id,
    expires: Date.parse(credential.challenge.expires!) + Zone.redemptionGraceMs,
    receipt,
    request: getRequestDigest(capturedRequest),
    type: 'mppx:settled',
  }
  const ttlMs = value.expires - Date.now()
  // Past its expiry the record could never be used.
  if (!(ttlMs > 0)) return
  // The record keeps its own expiry, which every reader checks: the store sets only its backend's
  // expiry and stores the record as is, so servers that predate `ttlMs` still read it.
  const options: Expiring.OwnExpiryOptions = { [Expiring.ownExpiry]: true, ttlMs }
  await store.put(getSettledStoreKey(credential), value, options)
}

/**
 * Returns the Receipt of the payment `credential` settled for this request; with `take`, uses its
 * one replay and deletes the record. A record read after it expired is deleted.
 */
async function takeSettled(
  store: Store.AtomicStore<charge.StoreItemMap>,
  parameters: {
    capturedRequest: Method.CapturedRequest
    credential: { challenge: { id: string }; payload: unknown; source?: string | undefined }
    take: boolean
  },
): Promise<Receipt.Receipt | undefined> {
  const { capturedRequest, credential, take } = parameters
  const key = getSettledStoreKey(credential)
  const request = getRequestDigest(capturedRequest)
  return store.update<typeof key, Receipt.Receipt | undefined>(key, (current) => {
    if (!isSettledMarker(current)) return { op: 'noop', result: undefined }
    if (current.expires <= Date.now()) return { op: 'delete', result: undefined }
    if (current.challengeId !== credential.challenge.id || current.request !== request)
      return { op: 'noop', result: undefined }
    return { op: take ? 'delete' : 'noop', result: current.receipt }
  })
}

/** Whether a live replay marker holds `hash`, read without claiming it. */
async function isHashUsed(
  store: Store.AtomicStore<charge.StoreItemMap>,
  hash: `0x${string}`,
): Promise<boolean> {
  const current: unknown = await store.get(getHashStoreKey(hash))
  if (current === null || current === undefined) return false
  const expires = typeof current === 'object' && 'expires' in current ? current.expires : undefined
  return typeof expires !== 'number' || expires > Date.now()
}

function parseHashCredentialSource(parameters: {
  chainId: number | undefined
  source: string | undefined
}): { address: `0x${string}`; chainId: number } | undefined {
  const { chainId, source } = parameters
  if (!source) return undefined

  const parsed = Proof.parsePkhSource(source)
  if (!parsed || (chainId !== undefined && parsed.chainId !== chainId)) {
    throw new MismatchError('Hash credential source is invalid.', {})
  }

  return parsed
}

/** @internal */
async function tryClaimProof(
  ledger: ReplayLedger.Ledger,
  challengeId: string,
  expiresAt: number,
): Promise<boolean> {
  const { status } = await ledger.claim({ expiresAt, key: challengeId, namespace: proofNamespace })
  return status === 'claimed'
}

function recoverAuthorizedProofSigner(parameters: {
  chainId: number
  challengeId: string
  realm: string
  signature: `0x${string}`
  sourceAddress: `0x${string}`
}): `0x${string}` | null {
  const { chainId, challengeId, realm, signature, sourceAddress } = parameters

  try {
    const envelope = SignatureEnvelope.from(signature)
    const proofHash = Proof.hash({ account: sourceAddress, chainId, challengeId, realm })

    if (envelope.type === 'keychain') {
      if (!TempoAddress.isEqual(envelope.userAddress, sourceAddress)) return null

      const keychainPayload =
        envelope.version === 'v2'
          ? keccak256(`0x04${proofHash.slice(2)}${sourceAddress.slice(2)}` as `0x${string}`)
          : proofHash

      const signer = SignatureEnvelope.extractAddress({
        payload: keychainPayload,
        signature: envelope.inner,
      })
      const valid = SignatureEnvelope.verify(envelope.inner, {
        address: signer,
        payload: keychainPayload,
      })
      if (!valid) return null

      return signer
    }

    const signer = SignatureEnvelope.extractAddress({
      payload: proofHash,
      signature: envelope,
    })
    const valid = SignatureEnvelope.verify(envelope, {
      address: signer,
      payload: proofHash,
    })
    if (!valid) return null

    return signer
  } catch {
    return null
  }
}

async function isActiveAccessKey(
  client: Awaited<ReturnType<ReturnType<typeof Client.getResolver>>>,
  parameters: { account: `0x${string}`; accessKey: `0x${string}` },
): Promise<boolean> {
  try {
    const metadata = await Actions.accessKey.getMetadata(client, parameters)
    const nowSeconds = BigInt(Math.floor(Date.now() / 1000))
    return !metadata.isRevoked && metadata.expiry > nowSeconds
  } catch {
    return false
  }
}

/** The most splits a charge request may carry (`req-tempo-charge-042`). */
const maxSplits = 10

const ambiguousErrorNames = new Set([
  'AbortError',
  'SocketClosedError',
  'TimeoutError',
  'WaitForTransactionReceiptTimeoutError',
])

/**
 * Whether a failed synchronous broadcast may still have reached the mempool,
 * so its receipt is worth polling for. Every other error is a definitive
 * rejection (e.g. method not found, invalid params, insufficient funds).
 *
 * Ambiguous outcomes, matched anywhere in the `cause` chain:
 * - Timeouts and aborts: errors named `TimeoutError` or `AbortError`, or the
 *   local confirmation deadline (`WaitForTransactionReceiptTimeoutError`).
 * - Lost connections: `SocketClosedError`, or an `HttpRequestError` with no
 *   status (network failure) or a 5xx status.
 * - JSON-RPC code `4`: the EIP-7966 timeout for a pooled, unconfirmed transaction.
 * - Messages containing the words "already known" or "known transaction": already
 *   pooled ("unknown transaction type" does not match).
 * - Tempo's `ExpiringNonceReplay`: an expiring-nonce transaction with this hash was
 *   already accepted, such as when a transport retries a send the node took.
 */
function isAmbiguousBroadcastError(error: unknown): boolean {
  for (let cause = error; cause; cause = (cause as { cause?: unknown }).cause) {
    if (typeof cause !== 'object') return false
    const { code, message, name, status } = cause as Record<string, unknown>
    if (name === 'HttpRequestError') return status === undefined || Number(status) >= 500
    if (ambiguousErrorNames.has(name as string)) return true
    if (code === 4) return true
    if (
      typeof message === 'string' &&
      /\balready ?known\b|\bknown transaction\b|\bExpiringNonceReplay\b/i.test(message)
    )
      return true
  }
  return false
}

/**
 * Whether a failed synchronous broadcast says the node already holds the
 * transaction ("already known", "known transaction" or Tempo's
 * `ExpiringNonceReplay`), matched anywhere in the `cause` chain.
 */
function isDuplicateBroadcastError(error: unknown): boolean {
  for (let cause = error; cause; cause = (cause as { cause?: unknown }).cause) {
    if (typeof cause !== 'object') return false
    const { message } = cause as Record<string, unknown>
    if (
      typeof message === 'string' &&
      /\balready ?known\b|\bknown transaction\b|\bExpiringNonceReplay\b/i.test(message)
    )
      return true
  }
  return false
}

/** Rejects with `error` if `promise` has not settled by `deadline` (epoch ms). */
async function withDeadline<value>(
  promise: Promise<value>,
  deadline: number,
  error: unknown,
): Promise<value> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(error), deadline - Date.now())
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** @internal */
function toReceipt(reference: string, fundingCurrency?: string) {
  return {
    ...(fundingCurrency ? { fundingCurrency } : {}),
    method: 'tempo',
    status: 'success',
    timestamp: new Date().toISOString(),
    reference,
  } as const
}

function assertChallengeBoundMemo(
  matchedLogs: readonly TransferLog[],
  parameters: ChallengeBinding,
) {
  const memos = matchedLogs.map((log) => (log.kind === 'memo' ? log.args.memo : undefined))
  if (!isChallengeBound(memos, parameters))
    throw new MismatchError('Payment verification failed: memo is not bound to this challenge.', {})
}

function assertChallengeBoundCallMemo(
  matchedCalls: readonly { memo?: string | undefined }[],
  parameters: ChallengeBinding,
) {
  const memos = matchedCalls.map((call) => call.memo as `0x${string}` | undefined)
  if (!isChallengeBound(memos, parameters))
    throw new MismatchError('Payment verification failed: memo is not bound to this challenge.', {})
}

/** The challenge a payment's attribution memo binds to. */
type ChallengeBinding = {
  challengeId: string
  /** Matches this binding's memos, when the caller already built it with `boundMemoMatcher`. */
  isBound?: ((memo: `0x${string}`) => boolean) | undefined
  realm: string
  /**
   * Whether the payment must carry an attribution memo bound to this challenge. Push payments
   * (hash and Zone credentials) are already settled, so only the memo ties them to one
   * challenge: without it, the same settlement could pay for another challenge. Pull
   * payments (transaction credentials) need it too unless the server co-signs them as fee
   * payer: anyone holding the client's signed transaction can submit it, so only the memo
   * ties its settlement to this challenge.
   */
  required?: boolean | undefined
}

/**
 * Whether the matched payment transfers are bound to this challenge. Any attribution memo
 * that is not for this challenge's realm and ID is rejected, whatever the credential type:
 * a pull payment carrying another realm's attribution memo could later be presented to that
 * realm as a push payment, and that realm keeps no record of it. With required (push
 * payments and unsponsored pull payments), at least one matched transfer must also carry an
 * attribution memo bound to this challenge. Otherwise (sponsored pull payments) plain
 * transfers and memos not in attribution format are accepted.
 * @internal
 */
function isChallengeBound(
  memos: readonly (`0x${string}` | undefined)[],
  parameters: ChallengeBinding,
): boolean {
  // Hashes the expected realm and challenge ID once, on the first attribution memo.
  let isBound = parameters.isBound
  let bound = false
  for (const memo of memos) {
    if (!memo || !Attribution.isMppMemo(memo)) continue
    isBound ??= boundMemoMatcher(parameters)
    if (!isBound(memo)) return false
    bound = true
  }
  return bound || !parameters.required
}

/** @internal */
class MismatchError extends PaymentError {
  override readonly name = 'MismatchError'
  readonly title = 'Verification Failed'
  readonly type = 'https://paymentauth.org/problems/verification-failed'

  constructor(reason: string, details: Record<string, string>) {
    super(
      [
        reason.startsWith('Payment verification failed')
          ? reason
          : `Payment verification failed: ${reason}`,
        ...Object.entries(details).map(([k, v]) => `  - ${k}: ${v}`),
      ].join('\n'),
      { details },
    )
  }
}
