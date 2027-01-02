import type * as Hex from 'ox/Hex'
import { TxEnvelopeTempo } from 'ox/tempo'
import {
  type Address,
  type Client as viem_Client,
  formatUnits,
  keccak256,
  parseEventLogs,
} from 'viem'
import {
  prepareTransactionRequest,
  readContract,
  sendCallsSync,
  sendRawTransactionSync,
  sendTransactionSync,
  signTypedData,
  signTransaction,
  getTransactionReceipt,
  waitForTransactionReceipt,
} from 'viem/actions'
import { Abis, Actions, Addresses } from 'viem/tempo'
import { tempo as tempo_chain } from 'viem/tempo/chains'

import * as Amount from '../../Amount.js'
import * as FundsMoved from '../../client/internal/FundsMoved.js'
import * as MethodResponse from '../../client/internal/MethodResponse.js'
import * as SpendHooks from '../../client/internal/SpendHooks.js'
import * as Credential from '../../Credential.js'
import * as Currency from '../../Currency.js'
import * as Errors from '../../Errors.js'
import * as Expires from '../../Expires.js'
import * as AcceptPayment from '../../internal/AcceptPayment.js'
import * as ChallengeMeta from '../../internal/challengeMeta.js'
import * as Method from '../../Method.js'
import * as PaymentRequest from '../../PaymentRequest.js'
import * as Account from '../../viem/Account.js'
import * as Client from '../../viem/Client.js'
import * as z from '../../zod.js'
import * as Attribution from '../Attribution.js'
import * as TempoCharge from '../Charge.js'
import * as TempoAccount from '../internal/account.js'
import * as TempoAddress from '../internal/address.js'
import * as AutoSwap from '../internal/auto-swap.js'
import * as Charge_internal from '../internal/charge.js'
import * as defaults from '../internal/defaults.js'
import {
  accessKeyFeeTokens,
  defaultFeeBudget,
  defaultFeeTokens,
  feeBudget,
  payerFeeToken,
  resolveFeeToken,
} from '../internal/fee-token.js'
import * as MachineTokenCharge from '../internal/machine-token-charge.js'
import * as Proof from '../internal/proof.js'
import * as Simulation from '../internal/simulation.js'
import * as Zone from '../internal/zone.js'
import * as Methods from '../Methods.js'
import type * as AccountResolution from './ResolveAccount.js'

/**
 * Seconds from now the client sets as the expiring-nonce `validBefore`,
 * capped at the challenge expiry.
 *
 * Fee payers require at least `defaults.minRemainingValiditySeconds` (15s) of
 * remaining validity when they co-sign, so a 25s window leaves about 10s for
 * clock skew between client and server, signing and round trips. It stays inside
 * the server's default 30s confirmation timeout and within sponsor policies whose
 * `maxValidityWindowSeconds` is 25 or more.
 */
export const validityWindowSeconds = 25

/** Runtime context accepted by the Tempo charge client method. */
export type ChargeContext = {
  account?: Account.getResolver.Parameters['account'] | undefined
  autoSwap?: AutoSwap.resolve.Value | undefined
  feeToken?: Address | undefined
  mode?: Methods.ChargeMode | undefined
}

const chargeContextSchema = z.object({
  account: z.optional(z.custom<ChargeContext['account']>()),
  autoSwap: z.optional(z.custom<ChargeContext['autoSwap']>()),
  feeToken: z.optional(z.custom<ChargeContext['feeToken']>()),
  mode: z.optional(z.enum(Methods.chargeModes)),
})

/**
 * Creates a Tempo charge method intent for usage on the client.
 *
 * @example
 * ```ts
 * import { tempo } from 'mppx/client'
 * import { privateKeyToAccount } from 'viem/accounts'
 *
 * const charge = tempo.charge({
 *   account: privateKeyToAccount('0x...'),
 * })
 * ```
 */
export function charge(parameters: charge.Parameters = {}) {
  const { clientId } = parameters
  // Caps are denominated in the challenge currency, so they require a currency pin.
  if (
    (parameters.maxAmount !== undefined || parameters.maxAtomicAmount !== undefined) &&
    parameters.currencies === undefined
  )
    throw new Error('Tempo charge maxAmount and maxAtomicAmount require currencies.')
  // Fail at construction for any accepted currency whose decimals cannot parse `maxAmount`.
  for (const currency of parameters.currencies ?? [])
    parseMaxAmount(
      parameters.maxAmount,
      typeof currency === 'string' ? parameters.decimals : currency.decimals,
    )
  const caps = {
    maxAmount: parameters.maxAmount,
    maxAtomicAmount:
      parameters.maxAtomicAmount === undefined
        ? undefined
        : Amount.fromAtomic(parameters.maxAtomicAmount).atomic,
  }
  const maxFee =
    parameters.maxFee === undefined
      ? undefined
      : Amount.fromDecimal(parameters.maxFee, defaults.decimals, { exact: true }).atomic
  // A Zone payment is a withdrawal, whose own fee `maxAmount` bounds.
  if (maxFee !== undefined && parameters.zone)
    throw new Error("Tempo charge maxFee can't bound a payment from a Zone.")
  // The wallet picks the fee as it broadcasts a push payment, so it can't be checked first.
  if (maxFee !== undefined && parameters.mode === 'push')
    throw new Error("Tempo charge maxFee requires `mode: 'pull'`.")
  const configuredMode = maxFee === undefined ? parameters.mode : 'pull'
  const getClient = Client.getResolver({
    chain: tempo_chain,
    getClient: parameters.getClient,
    rpcUrl: defaults.rpcUrl,
  })
  const getAccount = Account.getResolver({ account: parameters.account })
  assertZone(parameters.zone)
  const zoneChain = parameters.zone?.client.chain
  const zoneId = parameters.zone
    ? (parameters.zone.zoneId ?? Zone.idFromChainId(zoneChain?.id ?? 0))
    : undefined
  // A Zone ID is only unique per parent chain, so the Zone must settle on the challenge's chain.
  const zoneParentChainId =
    (zoneChain as { sourceId?: number } | undefined)?.sourceId ??
    (zoneChain ? Zone.parentChainIdFromChainId(zoneChain.id) : undefined)
  // Zone withdrawals still settling, by challenge, so a retry resumes waiting instead of paying again.
  const pendingZoneWithdrawals = new Map<string, PendingZoneWithdrawal>()
  const settledZoneWithdrawalFees = new Map<string, bigint>()
  const isZonePayment = (
    request: ChargeRequest,
    chainId: number | undefined,
    explicitMode: Methods.ChargeMode | undefined,
  ) => {
    const { amount, methodDetails } = request
    const requiredMemo = Charge_internal.getServerMemo(methodDetails)
    const supportedModes = (
      (methodDetails?.supportedModes as readonly Methods.ChargeMode[] | undefined) ?? [
        'pull',
        'push',
      ]
    ).filter((mode) => !(requiredMemo && mode === 'push'))
    return (
      Amount.fromAtomic(amount).atomic > 0n &&
      parameters.zone !== undefined &&
      zoneId !== undefined &&
      zoneParentChainId === chainId &&
      supportedModes.includes('push') &&
      (explicitMode === undefined || explicitMode === 'push') &&
      Zone.isAccepted(methodDetails?.zones as Zone.Accepted | undefined, zoneId) &&
      !methodDetails?.splits
    )
  }

  // Why client policy skips an offer, so an acceptable offer can be chosen and the error for an
  // unpayable Response can say why. `undefined` when the client can pay the offer. Selection
  // passes `describe: false`, so a policy error's reason is only built for a diagnostic.
  const checkChallenge = (
    { challenge, context }: Parameters<Method.RejectionReasonFn>[0],
    describe: boolean,
  ): string | undefined => {
    try {
      assertChallengePolicy(parameters, caps, challenge.request as ChargeRequest)
      // A challenge with a server memo or a fee payer can't be paid by push, so one that takes
      // only push can't be paid at all: leave it for another offer. A Zone withdrawal is a push
      // payment that uses no fee payer, so a sponsored challenge the client pays from its Zone
      // stays payable.
      const { amount, methodDetails } = challenge.request as ChargeRequest
      const modes = methodDetails?.supportedModes as readonly string[] | undefined
      const challengeChainId = methodDetails?.chainId
      const explicitMode =
        (context !== undefined && typeof context === 'object' && context !== null
          ? chargeContextSchema.safeParse(context).data?.mode
          : undefined) ?? configuredMode
      const paysFromZone =
        zoneId !== undefined &&
        (challengeChainId === undefined || zoneParentChainId === challengeChainId) &&
        (explicitMode === undefined || explicitMode === 'push') &&
        Zone.isAccepted(methodDetails?.zones as Zone.Accepted | undefined, zoneId) &&
        !methodDetails?.splits
      if (
        (Charge_internal.getServerMemo(methodDetails) !== undefined ||
          (methodDetails?.feePayer === true && !paysFromZone)) &&
        modes &&
        !modes.includes('pull') &&
        Amount.fromAtomic(amount).atomic > 0n
      )
        return 'a challenge with a memo or fee payer must support pull mode'
      if (
        maxFee !== undefined &&
        modes &&
        !modes.includes('pull') &&
        Amount.fromAtomic(amount).atomic > 0n
      )
        return 'maxFee requires pull mode'
      return undefined
    } catch (error) {
      if (!describe) return 'the challenge violates the client policy'
      const { message, reason } = (error ?? {}) as { message?: string; reason?: string }
      return reason ?? message ?? 'the challenge violates the client policy'
    }
  }
  const rejectionReason: Method.RejectionReasonFn = (options) => checkChallenge(options, true)

  const method = Method.toClient(Methods.charge, {
    canHandleChallenge: (options) => checkChallenge(options, false) === undefined,
    rejectionReason,
    context: chargeContextSchema,

    async createCredential(credentialParameters) {
      const { challenge, context } = credentialParameters
      // Set when the client's spending options checked this payment.
      const spend = SpendHooks.of(credentialParameters)
      // Spending checks were skipped to resume an outstanding withdrawal: never pay anew.
      const notResumable = () =>
        new Error(
          'The Zone withdrawal this challenge resumes is no longer outstanding. Retry the request to pay it.',
        )
      assertChallengePolicy(parameters, caps, challenge.request)
      // Sign on the pinned chain when the challenge omits a chain ID (absent or null).
      const challengeChainId = challenge.request.methodDetails?.chainId ?? undefined
      const resolvedChainId =
        challengeChainId ??
        parameters.expectedChainId ??
        (parameters.allowedChainIds?.length === 1 ? parameters.allowedChainIds[0] : undefined)
      const client = await getClient({ chainId: resolvedChainId })
      Client.assertChainId(client, resolvedChainId)
      const chainId = resolvedChainId ?? client.chain?.id
      Client.assertAllowedChainId(parameters.allowedChainIds, chainId)
      if (chainId === undefined)
        throw new Error('No `chainId` provided. Pass a chain ID in the challenge or client.')
      // A challenge without a chain ID was checked without one: check its currency on this chain.
      if (challengeChainId === undefined)
        assertChallengePolicy(parameters, caps, challenge.request, chainId)

      const { request } = challenge
      const { methodDetails } = request
      const amount = Amount.fromAtomic(request.amount)
      // A memo the server sets is shared by every payer of the route, so it can't bind a transfer
      // the client broadcasts to this challenge: never push (hash or Zone) for such a challenge.
      const requiredMemo = Charge_internal.getServerMemo(methodDetails)
      const supportedModes = (
        (methodDetails?.supportedModes as readonly Methods.ChargeMode[] | undefined) ?? [
          'pull',
          'push',
        ]
      ).filter((mode) => !(requiredMemo && mode === 'push'))
      const explicitMode = context?.mode ?? configuredMode
      // Pay from a Zone balance when the challenge accepts the configured Zone.
      // Zone payments are push payments, so they follow the challenge's and client's modes.
      if (parameters.zone && zoneId !== undefined) {
        // Errors from the Zone RPC name its URL, which may hold an API key.
        const zoneClient = parameters.zone.client
        const redactRpcUrl = (error: unknown): never => {
          throw Zone.redactRpcUrl(error, zoneClient)
        }
        const options: ZoneCredentialOptions = {
          // The withdrawal fee is paid on top of the amount, so both must fit the caps.
          assertFee: (fee: bigint) => {
            assertChallengePolicy(parameters, caps, request, chainId, fee)
            // Under global spending options, refuse any fee above what was checked and authorized.
            if (spend && fee > (spend.fee ?? 0n))
              throw new Errors.PaymentLimitExceededError({
                limit: spend.limit,
                reason: 'amount',
              })
            spend?.setFee?.(fee)
          },
          chainId,
          challenge,
          clientId,
          client,
          origin: httpOrigin(MethodResponse.getOrigin(credentialParameters)),
          resource: MethodResponse.getResource(credentialParameters),
          pending: pendingZoneWithdrawals,
          settledFees: settledZoneWithdrawalFees,
          spend,
          zone: parameters.zone,
          zoneId,
        }
        // A withdrawal can't be undone, so one still outstanding for these terms is recognized
        // before starting any new payment (including a pull fallback), even under a new challenge.
        let outstanding = findZoneWithdrawal(options)
        // An earlier challenge's withdrawal that no server redeems any more may still have paid:
        // its outcome is looked up on Tempo before this challenge pays anything. The last lookup
        // runs without an await before the payment starts, so concurrent calls see its withdrawal.
        while (outstanding && isUnredeemableForeign(options, outstanding)) {
          await reconcileZoneWithdrawal(options, outstanding).catch(redactRpcUrl)
          outstanding = findZoneWithdrawal(options)
        }
        if (outstanding) {
          if (explicitMode === 'pull')
            throw FundsMoved.markNotMoved(
              new Errors.ZoneSettlementPendingError({
                challengeId: outstanding.challenge.id,
                senderTags: outstanding.senderTags,
                zoneId,
              }),
            )
          return resumeZoneCredential(options, outstanding).catch(redactRpcUrl)
        }
        if (spend?.resume) throw notResumable()
        if (isZonePayment(request, chainId, explicitMode)) {
          // With nothing outstanding, an expired challenge can't be paid: its server refuses any
          // credential for it, so a payment on Tempo would be lost.
          if (challenge.expires) Expires.assert(challenge.expires, challenge.id)
          if (settlesBeforeExpiry(challenge.expires, parameters.zone.settlementTimeoutMs)) {
            assertCredentialFits({
              challenge,
              payload: {
                hash: placeholderHash,
                senderTag: placeholderHash,
                type: 'zone',
                zoneId,
              },
            })
            return createZoneCredential(options).catch(redactRpcUrl)
          }
        }
      }
      if (spend?.resume) throw notResumable()
      // Signing on L1 pays the principal alone, so release any quoted Zone withdrawal fee.
      spend?.setFee?.(0n)

      const defaultAccount = getAccount(client, context)
      const resolveAccount = async (operation: AccountResolution.ResolveAccountOperation) =>
        (await parameters.resolveAccount?.({
          account: defaultAccount,
          chainId,
          operation,
        })) ?? defaultAccount

      // Zero-amount: sign EIP-712 typed data instead of creating a transaction.
      if (amount.atomic === 0n) {
        const account = await resolveAccount({ kind: 'signPaymentProof' })
        const signature = await signTypedData(client, {
          account,
          // `account` here is the signing account; the proof's bound payer is
          // `account.address` (echoed in the credential `source` below).
          ...Proof.typedData({
            account: account.address,
            chainId,
            challengeId: challenge.id,
            realm: challenge.realm,
          }),
        })
        return Credential.serialize({
          challenge,
          payload: { signature, type: 'proof' },
          source: Proof.proofSource({ address: account.address, chainId }),
        })
      }

      const currency = request.currency as Address
      const isMachineTokenCurrency = MachineTokenCharge.isMachineToken({ chainId, currency })
      // A memo the server requires (`methodDetails.memo`, which other MPP servers may set)
      // goes on the primary transfer as is; otherwise the optional attribution memo does.
      const memo =
        (requiredMemo as Hex.Hex | undefined) ??
        Attribution.encode({
          challengeId: challenge.id,
          clientId,
          serverId: challenge.realm,
        })
      const transfers = Charge_internal.getTransfers({
        amount: request.amount,
        methodDetails: {
          ...methodDetails,
          memo,
        },
        recipient: request.recipient as Address,
      })
      const transferCalls = transfers.map((transfer): AccountResolution.ResolveAccountCall =>
        Actions.token.transfer.call(client, {
          amount: transfer.amount.atomic,
          ...(transfer.memo && { memo: transfer.memo as Hex.Hex }),
          to: transfer.recipient,
          token: currency,
        }),
      )

      const autoSwap = AutoSwap.resolve(
        context?.autoSwap ?? parameters.autoSwap,
        AutoSwap.defaultCurrencies,
      )
      // Spending options checked the charge currency, so under them the payment debits only that
      // currency, never MACH.
      const machineTokenEnabled = methodDetails?.machineTokenEnabled === true && !spend

      const machineTokenCandidate = machineTokenEnabled
        ? MachineTokenCharge.getRoute({ chainId, currency, transfers })
        : undefined
      let account = defaultAccount
      let machineTokenRoute: typeof machineTokenCandidate
      // Whether the account could run the MACH route but lacked the MACH or the route reverted.
      let machineTokenUnpayable = false
      if (machineTokenCandidate) {
        const machineTokenAccount = await (async () => {
          try {
            return await resolveAccount({
              calls: machineTokenCandidate.calls,
              kind: 'executeCalls',
            })
          } catch {
            // A machine-token route is optional. A scoped account that cannot
            // execute it may still be able to satisfy the direct payment.
            return undefined
          }
        })()
        if (machineTokenAccount) {
          machineTokenRoute = await MachineTokenCharge.findRoute(client, {
            account: machineTokenAccount.address,
            chainId,
            currency,
            transfers,
          })
          if (machineTokenRoute) account = machineTokenAccount
          else machineTokenUnpayable = true
        }
      }

      let swapCalls: Awaited<ReturnType<typeof AutoSwap.findCalls>>
      if (!machineTokenRoute) {
        account = await resolveAccount({
          kind: 'executeCalls',
          ...(autoSwap ? {} : { calls: transferCalls }),
        })
        swapCalls = autoSwap
          ? await AutoSwap.findCalls(client, {
              account: account.address,
              amountOut: amount.atomic,
              tokenOut: currency,
              tokenIn: autoSwap.tokenIn,
              slippage: autoSwap.slippage,
              maxAmountIn: autoSwap.maxAmountIn,
            })
          : undefined
        // A swap debits another token, by up to its slippage, which spending options never
        // checked: refuse it. A funder can swap into the charge currency beforehand.
        if (spend && swapCalls)
          throw new Errors.PaymentLimitExceededError({
            limit: spend.limit,
            reason: 'asset',
          })

        // Without MACH or the charge currency the payment can only revert, so say where to buy MACH.
        if (machineTokenUnpayable && !autoSwap) {
          const error = await getMachineTokenFundingError(client, {
            account: account.address,
            amount: amount.atomic,
            chainId,
            currency,
          })
          if (error) throw error
        }
      }

      const calls = machineTokenRoute?.calls ?? [...(swapCalls ?? []), ...transferCalls]

      const mode = (() => {
        const explicitMode = context?.mode ?? configuredMode
        // A server memo is shared by every payer of a route, so the server refuses a pushed payment
        // that carries it: pay such a challenge with a transaction.
        const serverMemo = Charge_internal.getServerMemo(methodDetails) !== undefined
        // A sponsored charge is paid only with a transaction the server co-signs, never by push
        // (`req-tempo-charge-031`).
        const sponsored = methodDetails?.feePayer === true
        if (explicitMode) {
          if (serverMemo && explicitMode === 'push')
            throw new Error('Push mode is not supported for a challenge with a memo.')
          if (sponsored && explicitMode === 'push')
            throw new Error('Push mode is not supported for a challenge with a fee payer.')
          if (!supportedModes.includes(explicitMode))
            throw new Error(`Challenge does not support ${explicitMode} mode.`)
          return explicitMode
        }

        if (serverMemo) {
          if (!supportedModes.includes('pull'))
            throw new Error('Challenge has a memo but does not support pull mode.')
          return 'pull'
        }
        if (sponsored) {
          if (!supportedModes.includes('pull'))
            throw new Error('Challenge has a fee payer but does not support pull mode.')
          return 'pull'
        }
        const preferredMode = account.type === 'json-rpc' ? 'push' : 'pull'
        if (supportedModes.includes(preferredMode)) return preferredMode
        if (!supportedModes[0]) throw new Error('Challenge supports no payment mode.')
        return supportedModes[0]
      })()

      const feeToken = await (async () => {
        const explicitFeeToken = context?.feeToken ?? parameters.feeToken
        if (explicitFeeToken) return explicitFeeToken
        if (machineTokenRoute || isMachineTokenCurrency) {
          // An access key's spending limits may not cover OUSD, so it keeps the earlier order.
          const allowedFeeTokens = TempoAccount.isAccessKeyAccount(account)
            ? accessKeyFeeTokens(chainId)
            : defaultFeeTokens(chainId)
          return resolveFeeToken({
            account: account.address,
            allowedTokens: allowedFeeTokens,
            candidateTokens: allowedFeeTokens,
            client,
            minBalance: defaultFeeBudget,
            minBalanceIsEstimate: true,
            prioritizeCandidates: true,
          })
        }
        // A wallet that sends the calls builds the transaction itself and sets its fee token,
        // knowing the account's preference and key limits. A local account that pushes broadcasts
        // its own transaction and pays its fee; the fee payer picks the fee token of a sponsored
        // transaction.
        if (mode === 'push' && account.type !== 'local') return undefined
        if (mode !== 'push' && methodDetails?.feePayer === true) return undefined
        // An access key's spending limits may not cover another token, so leave the choice to the
        // chain (the payer's preference, then the payment currency), as before. The `feeToken`
        // option sets one the key can spend.
        if (TempoAccount.isAccessKeyAccount(account)) return undefined
        // An auto-swap pays with another token the payer holds, so it may not hold the payment
        // currency: leave the choice to the chain, as before.
        if (autoSwap) return undefined
        // Without one the chain picks the payer's preference, then the payment currency.
        return payerFeeToken({
          account: account.address,
          amount: amount.atomic,
          chainId,
          client,
          currency,
        })
      })()

      const validBefore = (() => {
        const defaultExpiry = Math.floor(Date.now() / 1000) + validityWindowSeconds
        if (!challenge.expires) return defaultExpiry
        // `validBefore` is an exclusive whole-second bound, so cap at the second
        // after a (possibly fractional) expiry to stay valid as long as the challenge.
        const challengeExpiry = Math.floor(new Date(challenge.expires).getTime() / 1000) + 1
        return Math.min(defaultExpiry, challengeExpiry)
      })()

      // The client's spending checks can outlast the challenge, and its server refuses a credential
      // for an expired one: under them, never broadcast or sign for it.
      const assertUnexpired = () => {
        if (spend && challenge.expires) Expires.assert(challenge.expires, challenge.id)
      }

      if (mode === 'push') {
        // Only a context asks for push with maxFee: see `configuredMode`.
        if (maxFee !== undefined) throw new Error("Tempo charge maxFee requires `mode: 'pull'`.")
        assertUnexpired()
        assertCredentialFits({
          challenge,
          payload: { hash: placeholderHash, type: 'hash' },
          source: Proof.proofSource({ address: account.address, chainId }),
        })
        const { receipts } =
          account.type === 'local'
            ? {
                receipts: [
                  await Simulation.run({ account }, () =>
                    sendTransactionSync(client, {
                      account,
                      calls,
                      ...(feeToken ? { feeToken } : {}),
                      nonceKey: 'expiring',
                      validBefore,
                    } as never),
                  ),
                ],
              }
            : await sendCallsSync(client, {
                account,
                ...(feeToken ? { capabilities: { feeToken } } : {}),
                calls: calls as never,
                experimental_fallback: calls.length === 1,
                forceAtomic: calls.length > 1,
              })
        const hash = receipts?.[0]?.transactionHash
        // The calls were sent and may have paid, so spending limits keep counting them.
        if (!hash) throw FundsMoved.mark(new Error('No transaction receipt returned.'))
        // A reverted transaction moved nothing, so no server can accept it and the challenge may
        // be retried.
        if (receipts?.some((receipt) => receipt.status === 'reverted'))
          throw new Error(`Payment transaction ${hash} reverted.`)
        return Credential.serialize({
          challenge,
          payload: { hash, type: 'hash' },
          source: Proof.proofSource({ address: account.address, chainId }),
        })
      }

      // The fee payer rejects a sponsored transaction with under the minimum remaining validity,
      // so refuse before signing rather than produce a credential the server must reject.
      // The fee payer checks the signed `validBefore`, which is fixed before preparation, so the
      // re-check measures both it and the challenge expiry against the current time.
      const assertSponsorable = () => {
        if (methodDetails?.feePayer !== true) return
        const minimumMs = defaults.minRemainingValiditySeconds * 1000
        const expiresMs = challenge.expires ? new Date(challenge.expires).getTime() : Infinity
        const now = Date.now()
        if (!(expiresMs - now >= minimumMs))
          throw new Error(
            `Sponsored challenge expires in less than ${defaults.minRemainingValiditySeconds} seconds; the fee payer would reject the transaction. Request a new challenge.`,
          )
        if (!(validBefore * 1000 - now >= minimumMs))
          throw new Error(
            `Sponsored transaction preparation took too long: less than ${defaults.minRemainingValiditySeconds} seconds of its validity window remain, so the fee payer would reject it.`,
          )
      }
      assertSponsorable()
      // Preparation estimates gas, which simulates the calls as the signing key. A spending-limit
      // or balance revert there would also revert on chain, at the fee payer's cost, so stop here.
      const prepared = await Simulation.run({ account }, () =>
        prepareTransactionRequest(client, {
          account,
          calls,
          ...(feeToken ? { feeToken } : {}),
          nonceKey: 'expiring',
          validBefore,
        } as never),
      )
      // Estimate before enabling fee-payer mode so Tempo includes sender
      // signature and access-key verification costs in the gas budget.
      prepared.gas = (prepared.gas ?? 0n) + 5_000n
      if (methodDetails?.feePayer) {
        const sponsored = prepared as Record<string, unknown>
        delete sponsored.feePayerSignature
        delete sponsored.feeToken
        sponsored.feePayer = true
      }
      // The fee comes from the RPC's gas price and estimate: refuse it before asking for a signature.
      if (maxFee !== undefined && !methodDetails?.feePayer) {
        const fee = feeBudget(prepared as { gas?: bigint; maxFeePerGas?: bigint })
        if (fee === undefined || fee > maxFee)
          throw new Error(
            fee === undefined
              ? "Tempo charge network fee can't be checked against maxFee."
              : `Tempo charge network fee of up to ${formatUnits(fee, defaults.decimals)} exceeds maxFee.`,
          )
      }
      // Preparation is asynchronous: check again immediately before signing.
      assertSponsorable()
      assertUnexpired()
      const signature = await signTransaction(client, prepared as never)
      TempoCharge.assertSigned(signature, {
        account: account.address,
        calls,
        chainId,
        feePayer: methodDetails?.feePayer === true,
        maxFee,
        validBefore,
      })

      return Credential.serialize({
        challenge,
        payload: { signature, type: 'transaction' },
        source: Proof.proofSource({ address: account.address, chainId }),
      })
    },
  })

  // Share an in-flight signing so concurrent calls for one challenge cannot yield
  // two independently settleable transactions. Settled signings are not reused.
  const signing = new Map<
    string,
    { constraints: SpendHooks.Constraints | undefined; promise: Promise<string> }
  >()
  const createCredential: typeof method.createCredential = async (options) => {
    // Enforce client policy on every call, including ones joining a signing.
    assertChallengePolicy(parameters, caps, options.challenge.request)
    const account = options.context?.account ?? parameters.account
    const signer = (typeof account === 'string' ? account : account?.address)?.toLowerCase()
    const key = `${signer ?? ''}:${options.challenge.id}`
    const constraints = SpendHooks.of(options)
    const shared = signing.get(key)
    // One signing is one payment: the client's spending options count it for the call that
    // started it, not again for each call that joins it. A retry that starts its own signing,
    // such as one resuming a Zone payment, is counted for itself.
    if (constraints) SpendHooks.join(constraints, shared?.constraints)
    if (shared) return shared.promise
    const promise = method.createCredential(options).finally(() => signing.delete(key))
    signing.set(key, { constraints, promise })
    return promise
  }
  return SpendHooks.register(
    MethodResponse.registerBroadcastHash(
      MethodResponse.registerTransactionHash({ ...method, createCredential }, transactionHash),
      pushedHash,
      (credential) => pushedHashFromPayload(credential.payload),
    ),
    {
      // The client's spending options refuse what this policy refuses before any funder runs.
      assert: (challenge) =>
        assertChallengePolicy(parameters, caps, challenge.request as ChargeRequest),
      // Only the effective route ('zone' vs 'l1') affects Zone fee calculation when Zone is configured.
      contextKey: (challenge, context) => {
        if (!parameters.zone || zoneId === undefined) return 'l1'
        const explicitMode =
          (context === undefined ? undefined : chargeContextSchema.parse(context).mode) ??
          parameters.mode
        if (explicitMode === 'pull') return 'l1'
        const request = challenge.request as ChargeRequest
        const chainId =
          request.methodDetails?.chainId ??
          parameters.expectedChainId ??
          (parameters.allowedChainIds?.length === 1 ? parameters.allowedChainIds[0] : undefined)
        if (chainId === undefined) return 'push'
        return isZonePayment(request, chainId, explicitMode) ? 'zone' : 'l1'
      },
      matchesCredential: (credential, challenge) => {
        if (!parameters.zone || zoneId === undefined) return false
        const payload = parseChargePayload(credential)
        if (payload?.type !== 'zone' || payload.zoneId !== zoneId) return false
        const request = challenge.request as ChargeRequest
        const challengeChainId =
          request.methodDetails?.chainId ??
          parameters.expectedChainId ??
          (parameters.allowedChainIds?.length === 1 ? parameters.allowedChainIds[0] : undefined)
        if (
          challengeChainId !== undefined &&
          zoneParentChainId !== undefined &&
          zoneParentChainId !== challengeChainId
        )
          return false
        if (
          challengeChainId !== undefined &&
          parameters.expectedChainId !== undefined &&
          challengeChainId !== parameters.expectedChainId
        )
          return false
        if (
          challengeChainId !== undefined &&
          parameters.allowedChainIds !== undefined &&
          !parameters.allowedChainIds.includes(challengeChainId)
        )
          return false
        const effectiveChainId = challengeChainId ?? zoneParentChainId
        if (effectiveChainId !== undefined)
          return settledZoneWithdrawalFees.has(
            settledZoneFeeKey(effectiveChainId, payload.zoneId, payload.hash, payload.senderTag),
          )
        const suffix = `:${payload.zoneId}:${payload.hash.toLowerCase()}:${payload.senderTag.toLowerCase()}`
        for (const key of settledZoneWithdrawalFees.keys()) if (key.endsWith(suffix)) return true
        return false
      },
      // Include the Zone withdrawal fee in global spending checks before authorizing or funding.
      fee: async (challenge, context, credential) => {
        const request = challenge.request as ChargeRequest
        const resolvedChainId =
          request.methodDetails?.chainId ??
          parameters.expectedChainId ??
          (parameters.allowedChainIds?.length === 1 ? parameters.allowedChainIds[0] : undefined)
        if (credential !== undefined) {
          const payload = parseChargePayload(credential)
          if (payload?.type === 'zone') {
            let chainId = resolvedChainId
            if (chainId === undefined) {
              const client = await getClient({ chainId: undefined })
              chainId = client.chain?.id
            }
            const paidFee =
              parameters.zone !== undefined &&
              zoneId !== undefined &&
              payload.zoneId === zoneId &&
              chainId !== undefined &&
              (zoneParentChainId === undefined || zoneParentChainId === chainId)
                ? settledZoneWithdrawalFees.get(
                    settledZoneFeeKey(chainId, payload.zoneId, payload.hash, payload.senderTag),
                  )
                : undefined
            if (paidFee === undefined)
              throw new Error(
                'Cannot check spending limits: the Zone withdrawal fee paid by a replacement credential cannot be verified.',
              )
            assertChallengePolicy(parameters, caps, request, chainId, paidFee)
            return paidFee
          }
          if (isUnverifiedZoneCredential(credential))
            throw new Error(
              'Cannot check spending limits: the Zone withdrawal fee paid by a replacement credential cannot be verified.',
            )
          return 0n
        }
        if (!parameters.zone || zoneId === undefined) return 0n
        let chainId = resolvedChainId
        if (chainId === undefined) {
          const client = await getClient({ chainId: undefined })
          chainId = client.chain?.id
        }
        const explicitMode =
          (context === undefined ? undefined : chargeContextSchema.parse(context).mode) ??
          parameters.mode
        if (
          !isZonePayment(request, chainId, explicitMode) ||
          !settlesBeforeExpiry(challenge.expires, parameters.zone.settlementTimeoutMs)
        )
          return 0n
        if (!parameters.zone.client.account) throw new Error('`zone.client` requires an account.')
        const zoneClient = parameters.zone.client
        const fee = await Actions.zone.getWithdrawalFee(zoneClient).catch((error) => {
          throw Zone.redactRpcUrl(error, zoneClient)
        })
        assertChallengePolicy(parameters, caps, request, chainId, fee)
        return fee
      },
      // A withdrawal already sent for this challenge was counted when it started, regardless of
      // whether a retry asks for pull mode.
      resumes: (challenge) =>
        hasZoneWithdrawal(
          pendingZoneWithdrawals,
          challenge as ZoneCredentialOptions['challenge'],
          parameters.zone &&
            (parameters.zone.zoneId ?? Zone.idFromChainId(parameters.zone.client.chain?.id ?? 0)),
        ),
    },
  )
}

/**
 * Returns an error that links to the MACH onramp when a machine-token-enabled charge can't be paid:
 * the account holds less than `amount` of both the charge currency and MACH.
 */
async function getMachineTokenFundingError(
  client: viem_Client,
  parameters: { account: Address; amount: bigint; chainId: number; currency: Address },
): Promise<Errors.InsufficientBalanceError | undefined> {
  const { account, amount, chainId, currency } = parameters
  const balance = await readContract(
    client,
    Actions.token.getBalance.call(client, { account, token: currency }) as never,
  ).catch(() => undefined)
  if (typeof balance !== 'bigint' || balance >= amount) return undefined
  return MachineTokenCharge.getInsufficientBalanceError(client, { account, amount, chainId })
}

/**
 * Returns the hash of the Tempo transaction a push (`hash`) or Zone (`zone`) credential names,
 * which moved funds before the credential was sent.
 */
function pushedHashFromPayload(payload: unknown): Hex.Hex | undefined {
  const { hash, type } = (payload ?? {}) as { hash?: unknown; type?: unknown }
  return (type === 'hash' || type === 'zone') && typeof hash === 'string' && hash.length > 0
    ? (hash as Hex.Hex)
    : undefined
}

function pushedHash(credential: string): Hex.Hex | undefined {
  const { payload } = Credential.deserializeReceived<{ hash?: Hex.Hex; type?: string }>(credential)
  return pushedHashFromPayload(payload)
}

/**
 * Returns the final transaction hash of a credential, when known before settlement.
 *
 * Push credentials carry the broadcast hash; pull credentials hash a canonical,
 * sender-signed 0x76 transaction. Sponsored transactions (0x78 envelopes or 0x76
 * awaiting a fee payer) return `undefined` because the fee payer's co-signature
 * changes the final hash.
 */
function transactionHash(credential: string): Hex.Hex | undefined {
  const parsed = Methods.charge.schema.credential.payload.safeParse(
    Credential.deserializeReceived(credential).payload,
  )
  if (!parsed.success) return undefined
  const payload = parsed.data
  if (payload.type === 'hash') return payload.hash as Hex.Hex
  if (payload.type === 'zone') return payload.hash as Hex.Hex
  const serialized = payload.signature as TxEnvelopeTempo.Serialized
  if (payload.type !== 'transaction' || !serialized.startsWith(TxEnvelopeTempo.serializedType))
    return undefined
  const transaction = TxEnvelopeTempo.deserialize(serialized)
  if (!transaction.signature || transaction.feePayerSignature === null) return undefined
  // Reject trailing or non-canonical bytes, which never identify an on-chain transaction.
  if (TxEnvelopeTempo.serialize(transaction) !== serialized) return undefined
  return keccak256(serialized)
}

/** Maximum number of settled Zone withdrawal fees retained per method instance. */
const maxSettledZoneWithdrawalFees = 1024

function settledZoneFeeKey(parentChainId: number, zoneId: number, hash: string, senderTag: string) {
  return `${parentChainId}:${zoneId}:${hash.toLowerCase()}:${senderTag.toLowerCase()}`
}

function recordSettledZoneFee(settledFees: Map<string, bigint>, key: string, fee: bigint) {
  if (settledFees.size >= maxSettledZoneWithdrawalFees && !settledFees.has(key)) {
    const oldest = settledFees.keys().next().value
    if (oldest !== undefined) settledFees.delete(oldest)
  }
  settledFees.set(key, fee)
}

function isUnverifiedZoneCredential(credential: string): boolean {
  try {
    const payload = Credential.deserializeReceived(credential).payload as
      | { type?: unknown }
      | undefined
    return payload?.type === 'zone'
  } catch {
    return false
  }
}

/** Inputs for paying a challenge from a Zone balance. */
type ZoneCredentialOptions = {
  /** Rejects a withdrawal fee that would take the payment past the client policy. */
  assertFee: (fee: bigint) => void
  chainId: number
  challenge: Parameters<typeof Credential.serialize>[0]['challenge']
  client: viem_Client
  clientId: string | undefined
  /** HTTP origin the challenge came from, when the caller verified it. */
  origin: string | undefined
  /** Resource (origin, path and query) the challenge came from, when the caller named it. */
  resource?: string | undefined
  pending: Map<string, PendingZoneWithdrawal>
  settledFees: Map<string, bigint>
  /** Spending constraints of the current call, when global spending options apply. */
  spend?: SpendHooks.Constraints | undefined
  zone: charge.Zone
  zoneId: number
}

/** A Zone withdrawal that was sent, or is being sent, and has not yet produced a credential. */
type PendingZoneWithdrawal = {
  /** Challenge the withdrawal pays, bound to it by its memo. */
  challenge: ZoneCredentialOptions['challenge']
  /** Spending constraints of the call that started this withdrawal, when any. */
  constraints?: SpendHooks.Constraints | undefined
  /** HTTP origin that issued the challenge, when known. */
  origin: string | undefined
  /** Resource (origin, path and query) that issued the challenge, when known. */
  resource?: string | undefined
  /**
   * Metadata its challenge is bound to (its route, `_mppx_scope`, and data such as an order ID),
   * read once from its challenge.
   */
  meta: string | null | undefined
  /**
   * Whether its credential was returned after its challenge expired. Only a retry of that
   * challenge may get the credential again; until its redemption window ends, a challenge with
   * the same terms fails closed, since the server may have redeemed or refused it.
   */
  redeemedLate?: boolean | undefined
  /** Sender tags of a withdrawal whose credential was returned after its challenge expired. */
  senderTags?: readonly Hex.Hex[] | undefined
  /**
   * When a lookup found it could not tell whether the withdrawal was sent, after its challenge
   * could no longer be redeemed. It blocks new payments for `Zone.redemptionGraceMs` from then,
   * and is forgotten after that.
   */
  heldSince?: number | undefined
  /**
   * When a challenge with other terms first found it unresolved after its own challenge could
   * no longer be redeemed, or at all when its own challenge never expires. Other terms are held
   * back for `Zone.redemptionGraceMs` from then; its own terms keep failing closed until its
   * outcome is known.
   */
  otherTermsSince?: number | undefined
  /** The lookup of its outcome on Tempo in progress, shared by concurrent calls. */
  reconciliation?: Promise<Zone.SettledWithdrawal | undefined> | undefined
  /** Tempo blocks already searched for its settlement, so later searches resume from there. */
  search: Zone.SettlementSearch
  /** Whether its transaction may have been sent, and its hash once signed. */
  state: ZoneSendState
  /** Tempo chain its challenge is on, and the client its settlement is looked up with. */
  chainId: number
  client: viem_Client
  /** Payment terms: what another challenge must ask for to be paid by this withdrawal. */
  terms: string | undefined
  /** Calls waiting on this withdrawal for a credential right now. */
  waiters: number
  withdrawal: Promise<ZoneWithdrawal>
}

/** A 32-byte value standing in for a transaction hash or sender tag not known yet. */
const placeholderHash = `0x${'00'.repeat(32)}` as const

/**
 * Throws before a payment the client sends itself when the credential naming it would be too
 * large for a server to read. Its server could not redeem it, and a 402 for it could not be told
 * apart from one for an unpaid request, so paying would only move funds no server accepts.
 */
function assertCredentialFits(credential: Parameters<typeof Credential.serialize>[0]) {
  try {
    Credential.deserializeReceived(Credential.serialize(credential))
  } catch (error) {
    if (!(error instanceof Credential.InvalidCredentialEncodingError)) return
    throw new Error(
      `Credential for challenge ${credential.challenge.id} would be too large to send, so it was not paid.`,
    )
  }
}

/**
 * Pays a challenge from a Zone balance: requests a withdrawal to the recipient
 * with the challenge-bound memo, and returns a `zone` credential that names it
 * by sender tag and the Tempo transaction hash that settled it.
 */
function createZoneCredential(options: ZoneCredentialOptions) {
  const { challenge, origin, pending, resource, spend, zoneId } = options
  // Stored before it is sent, so concurrent and later calls for one challenge or its terms share it.
  const state: ZoneSendState = { sent: false }
  const entry: PendingZoneWithdrawal = {
    chainId: options.chainId,
    challenge,
    client: options.client,
    constraints: spend,
    origin,
    resource,
    meta: zoneMeta(challenge),
    search: { since: Date.now() },
    state,
    terms: zoneTermsKey(challenge, zoneId),
    waiters: 0,
    withdrawal: requestZoneWithdrawal(options, state),
  }
  const key = zoneWithdrawalKey(challenge)
  pending.set(key, entry)
  // Only a failure before the transaction was sent is safe to retry. After that, the
  // withdrawal may have gone through, so retries of this challenge keep failing.
  entry.withdrawal.catch(() => {
    if (!state.sent && pending.get(key) === entry) pending.delete(key)
  })
  return resumeZoneCredential(options, entry)
}

/**
 * Returns the outstanding withdrawal that pays this challenge: its own, or, for a new
 * challenge with the same terms, one an earlier challenge started and no call is still
 * waiting on. A withdrawal stays outstanding until it produces a credential, even after its
 * challenge expires: it may have settled, so paying its terms again could pay twice. Once its
 * own challenge can no longer be redeemed, it stops paying other challenges: one sent with an
 * outcome still unknown is returned so {@link reconcileZoneWithdrawal} looks it up on Tempo
 * before anything is paid again, and any other is forgotten.
 *
 * Failing those, a sent withdrawal for other terms to the same recipient, from the same server
 * and route, holds this challenge back ({@link findOtherTermsZoneWithdrawal}).
 */
function findZoneWithdrawal(options: ZoneCredentialOptions): PendingZoneWithdrawal | undefined {
  const { challenge, pending, zoneId } = options
  const own = pending.get(zoneWithdrawalKey(challenge))
  if (own) return own
  const terms = zoneTermsKey(challenge, zoneId)
  if (terms !== undefined)
    for (const [key, entry] of pending) {
      if (entry.terms !== terms) continue
      if (!isRedeemable(entry.challenge)) {
        // A call still waiting on it may yet find its settlement: fail closed until it is done.
        if (entry.waiters > 0) throw pendingError(options, entry)
        // Never sent, or its credential was returned, or its outcome could not be read for
        // its whole hold: no server accepts its credential any more, so it can't pay this
        // challenge, and nothing is left to look up.
        if (!entry.state.sent || entry.redeemedLate || isHeldOver(entry)) {
          pending.delete(key)
          continue
        }
        // Sent with its outcome unknown: it may have paid, so it is looked up first.
        return entry
      }
      // Its credential was sent after its challenge expired, and its server may still accept or
      // refuse it. Sending it again for this challenge could redeem it twice, and a new payment
      // could pay twice if it was refused, so fail closed until its redemption window ends.
      // The error names the challenge the withdrawal paid, whose retry gets its credential.
      if (entry.redeemedLate) {
        throw FundsMoved.markNotMoved(
          new Errors.ZoneSettlementPendingError({
            challengeId: entry.challenge.id,
            senderTags: entry.senderTags,
            zoneId,
          }),
        )
      }
      // A call still waiting on it is another payment in flight, not one this challenge retries:
      // sharing its credential would leave one of the two payments unpaid.
      if (entry.waiters > 0) continue
      return entry
    }
  return findOtherTermsZoneWithdrawal(options, terms)
}

/**
 * Throws when a sent withdrawal for other terms may already pay this challenge, and returns one
 * whose outcome must be looked up first. A retry whose challenge changed its terms (amount,
 * splits) is still the same payment to the same recipient, so it never withdraws while
 * an earlier withdrawal to that recipient may have paid.
 *
 * Only a withdrawal to the same recipient on the same chain, issued by the same verified origin
 * and server (realm) for the same route (`_mppx_scope`) and metadata, and for the same request URL (path and
 * query), request body (`digest`) and order (`externalId`) when both are known, counts: any
 * other is another payment. Without a verified origin on both, as for MCP, a server can't be
 * told from another naming its realm, so nothing is held back. So is one a call still waits on, a concurrent payment, and one never sent moved nothing.
 * While its own challenge can still be redeemed, retrying that challenge gets its credential, so
 * this challenge fails closed (for `Zone.redemptionGraceMs` from the first time other terms find it
 * when that challenge never expires). After that, it is returned so its outcome is looked up, for
 * `Zone.redemptionGraceMs` from the first time other terms find it: its own terms keep failing
 * closed until its outcome is known, but other terms pay again after that.
 */
function findOtherTermsZoneWithdrawal(
  options: ZoneCredentialOptions,
  terms: string | undefined,
): PendingZoneWithdrawal | undefined {
  const { challenge, origin, pending, resource } = options
  if (origin === undefined) return undefined
  const request = challenge.request as Partial<ChargeRequest>
  if (typeof request.recipient !== 'string' || !isPositiveAmount(request.amount)) return undefined
  const recipient = request.recipient.toLowerCase()
  const meta = zoneMeta(challenge)
  for (const entry of pending.values()) {
    // One never sent moved nothing, and one from another origin is another payment.
    if (!entry.state.sent || entry.origin !== origin) continue
    if (terms !== undefined && entry.terms === terms) continue
    const earlier = entry.challenge
    const earlierRecipient = (earlier.request as Partial<ChargeRequest>).recipient
    if (typeof earlierRecipient !== 'string' || earlierRecipient.toLowerCase() !== recipient)
      continue
    // Another server, route or order the server names in its metadata is another payment. A
    // withdrawal settles on one chain only, so a challenge on another chain is another payment.
    if (entry.chainId !== options.chainId) continue
    if (earlier.realm !== challenge.realm || entry.meta !== meta) continue
    // A request body bound to each challenge (its digest) that differs is another purchase.
    if (
      earlier.digest !== undefined &&
      challenge.digest !== undefined &&
      earlier.digest !== challenge.digest
    )
      continue
    // So is another order the server names (its external ID).
    const earlierExternalId = (earlier.request as Partial<ChargeRequest>).externalId
    if (
      typeof earlierExternalId === 'string' &&
      typeof request.externalId === 'string' &&
      earlierExternalId !== request.externalId
    )
      continue
    // Another request URL of the same server or route (another item of a route template, or
    // another query) is another purchase.
    if (resource !== undefined && entry.resource !== undefined && resource !== entry.resource)
      continue
    const redeemable = isRedeemable(earlier)
    if (entry.redeemedLate) {
      // Its server may still accept or refuse its late credential, as for its own terms.
      if (!redeemable) continue
      throw pendingError(options, entry)
    }
    if (entry.waiters > 0) continue
    const now = Date.now()
    if (redeemable) {
      // A challenge that never expires stays redeemable: other terms are held back for a while,
      // not for good. Its own terms still get its withdrawal.
      if (earlier.expires === undefined) {
        entry.otherTermsSince ??= now
        if (now >= entry.otherTermsSince + Zone.redemptionGraceMs) continue
      }
      throw pendingError(options, entry)
    }
    if (isHeldOver(entry)) continue
    entry.otherTermsSince ??= now
    if (now >= entry.otherTermsSince + Zone.redemptionGraceMs) continue
    return entry
  }
  return undefined
}

/**
 * The settlement-pending error for a withdrawal that holds this challenge back, which moved
 * nothing for it. Only the origin that issued the withdrawal's challenge learns its sender tags.
 */
function pendingError(options: ZoneCredentialOptions, entry: PendingZoneWithdrawal) {
  const trusted = options.origin !== undefined && options.origin === entry.origin
  return FundsMoved.markNotMoved(
    new Errors.ZoneSettlementPendingError({
      challengeId: entry.challenge.id,
      senderTags: trusted ? entry.senderTags : undefined,
      zoneId: options.zoneId,
    }),
  )
}

/** Whether a withdrawal is another challenge's, and that challenge can no longer be redeemed. */
function isUnredeemableForeign(options: ZoneCredentialOptions, entry: PendingZoneWithdrawal) {
  return (
    zoneWithdrawalKey(entry.challenge) !== zoneWithdrawalKey(options.challenge) &&
    !isRedeemable(entry.challenge)
  )
}

/** Whether a withdrawal's hold ({@link PendingZoneWithdrawal.heldSince}) is over. */
function isHeldOver(entry: PendingZoneWithdrawal) {
  return entry.heldSince !== undefined && Date.now() >= entry.heldSince + Zone.redemptionGraceMs
}

/**
 * Looks up on Tempo whether a withdrawal for another challenge, which no server redeems any
 * more, paid, and returns once it paid nothing, so this challenge pays afresh. It throws
 * {@link Errors.ZoneSettlementPendingError}, marked as moving nothing for this challenge:
 *
 * - once, with `settled`, when the withdrawal settled: it paid the recipient, so the payment
 *   is reported for reconciliation rather than paid again. The withdrawal is then forgotten.
 * - when its outcome can't be read. A send whose outcome is unknown is held for
 *   `Zone.redemptionGraceMs` from then, and forgotten after that.
 *
 * Concurrent calls share one lookup. One that finds the settlement already reported to another
 * call pays afresh.
 */
async function reconcileZoneWithdrawal(
  options: ZoneCredentialOptions,
  entry: PendingZoneWithdrawal,
): Promise<void> {
  const { origin, pending, zoneId } = options
  const key = zoneWithdrawalKey(entry.challenge)
  const lookup: Promise<Zone.SettledWithdrawal | undefined> =
    entry.reconciliation ??
    lookUpZoneWithdrawal(options, entry).finally(() => {
      if (entry.reconciliation === lookup) entry.reconciliation = undefined
    })
  entry.reconciliation = lookup
  let settled: Zone.SettledWithdrawal | undefined
  try {
    settled = await lookup
  } catch (cause) {
    // The lookup's error names the withdrawal's sender tags, so only its own origin sees it.
    const trusted = origin !== undefined && origin === entry.origin
    throw FundsMoved.markNotMoved(
      new Errors.ZoneSettlementPendingError({
        cause: trusted ? cause : undefined,
        challengeId: entry.challenge.id,
        senderTags: trusted ? entry.senderTags : undefined,
        zoneId,
      }),
    )
  }
  const current = pending.get(key) === entry
  if (current) pending.delete(key)
  // Never sent, or bounced back to the payer: it paid nothing.
  if (!settled || settled.bounced || !current) return
  throw FundsMoved.markNotMoved(
    new Errors.ZoneSettlementPendingError({
      challengeId: entry.challenge.id,
      senderTag: origin !== undefined && origin === entry.origin ? settled.senderTag : undefined,
      settled: true,
      zoneId,
    }),
  )
}

/** {@link reconcileZoneWithdrawal}'s lookup: `undefined` when the withdrawal was never sent. */
async function lookUpZoneWithdrawal(
  options: ZoneCredentialOptions,
  entry: PendingZoneWithdrawal,
): Promise<Zone.SettledWithdrawal | undefined> {
  const { zone, zoneId } = options
  let withdrawal: ZoneWithdrawal
  try {
    withdrawal = await entry.withdrawal
  } catch (cause) {
    if (!entry.state.sent) return undefined
    // Its send's outcome was unknown: the Zone may have mined it since.
    const recovered = await recoverZoneWithdrawal(zone, entry.state)
    if (recovered === null) return undefined
    if (!recovered) {
      // Its transaction may or may not have been sent, and no lookup can tell yet: hold its terms
      // back for a while, then let them pay again rather than block them for good.
      entry.heldSince ??= Date.now()
      throw cause
    }
    withdrawal = recovered
  }
  const senderTags =
    withdrawal.senderTags ?? (await Zone.senderTagCandidates(zone.client, withdrawal))
  // Looks once: the withdrawal was sent before its challenge expired, long enough ago to settle.
  // Its settlement is on the chain of its own challenge.
  return Zone.waitForSettledWithdrawal(entry.client, {
    portal: Zone.portalAddress(zoneId),
    search: entry.search,
    senderTags,
    timeoutMs: 0,
    to: TempoAddress.from((entry.challenge.request as ChargeRequest).recipient as string),
  })
}

/**
 * Reads the Zone receipt of a withdrawal whose send outcome was unknown: the withdrawal when it
 * was mined, `null` when it reverted (it moved nothing), and `undefined` when it is not found.
 */
async function recoverZoneWithdrawal(
  zone: charge.Zone,
  state: ZoneSendState,
): Promise<ZoneWithdrawal | null | undefined> {
  if (!state.hash || !state.request) return undefined
  const receipt = await getTransactionReceipt(zone.client, { hash: state.hash }).catch(
    () => undefined,
  )
  if (!receipt) return undefined
  if (receipt.status === 'reverted') {
    state.sent = false
    return null
  }
  // Its sender tag comes from the receipt's outbox event when the Zone RPC returns it. Its fee is
  // not needed: a withdrawal found this way is only looked up, never redeemed.
  return zoneWithdrawalFromReceipt(receipt, state.request, 0n)
}

/**
 * Metadata a challenge is bound to, without what each issuance adds (such as its nonce): its route
 * (`_mppx_scope`) and any data the server names, such as an order ID. `null` when unreadable.
 */
function zoneMeta(challenge: ZoneCredentialOptions['challenge']) {
  try {
    const meta = ChallengeMeta.routeMeta(
      challenge.opaque !== undefined
        ? (PaymentRequest.deserialize(challenge.opaque) as Record<string, string>)
        : challenge.meta,
    )
    if (!meta) return undefined
    return JSON.stringify(Object.entries(meta).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
  } catch {
    return null
  }
}

/** Whether a challenge amount is a positive integer. */
function isPositiveAmount(amount: unknown) {
  try {
    return typeof amount === 'string' && Amount.fromAtomic(amount).atomic > 0n
  } catch {
    return false
  }
}

/**
 * Whether creating this challenge's credential resumes a withdrawal already started, as
 * {@link findZoneWithdrawal} would find, rather than paying: its own, or one with the same terms
 * that can still be redeemed and no call is waiting on. It only reads `pending`.
 */
function hasZoneWithdrawal(
  pending: Map<string, PendingZoneWithdrawal>,
  challenge: ZoneCredentialOptions['challenge'],
  zoneId: number | undefined,
): boolean {
  if (zoneId === undefined || pending.size === 0) return false
  if (pending.has(zoneWithdrawalKey(challenge))) return true
  const terms = zoneTermsKey(challenge, zoneId)
  if (terms === undefined) return false
  for (const entry of pending.values())
    if (
      entry.terms === terms &&
      isRedeemable(entry.challenge) &&
      (entry.redeemedLate || entry.waiters === 0)
    )
      return true
  return false
}

/**
 * Waits for an outstanding withdrawal to settle and returns a `zone` credential for the
 * challenge it pays. A withdrawal started for an earlier challenge pays only that challenge,
 * so its credential is sent only back to the origin that issued it; under any other origin,
 * or one the caller did not verify, this throws the settlement-pending error instead.
 */
async function resumeZoneCredential(options: ZoneCredentialOptions, entry: PendingZoneWithdrawal) {
  // Counted from the call itself, before any await, so a concurrent call sees it.
  entry.waiters++
  try {
    return await waitForZoneCredential(options, entry)
  } finally {
    entry.waiters--
  }
}

/** Waits for {@link resumeZoneCredential}'s withdrawal to settle and serializes its credential. */
async function waitForZoneCredential(options: ZoneCredentialOptions, entry: PendingZoneWithdrawal) {
  const { client, origin, pending, zone, zoneId } = options
  const { challenge } = entry
  const recipient = TempoAddress.from((challenge.request as ChargeRequest).recipient as string)
  const key = zoneWithdrawalKey(challenge)
  const foreign = key !== zoneWithdrawalKey(options.challenge)
  if (
    foreign
      ? !origin || origin !== entry.origin
      : origin !== undefined && entry.origin !== undefined && origin !== entry.origin
  )
    throw FundsMoved.markNotMoved(
      new Errors.ZoneSettlementPendingError({ challengeId: challenge.id, zoneId }),
    )
  // Past its redemption window, the server refuses the challenge's credential, but the
  // withdrawal may still have paid it: fail closed rather than withdraw again.
  if (!isRedeemable(challenge))
    throw FundsMoved.markNotMoved(
      new Errors.ZoneSettlementPendingError({ challengeId: challenge.id, zoneId }),
    )

  if (options.spend && entry.constraints) SpendHooks.join(options.spend, entry.constraints)

  const withdrawal = await entry.withdrawal
  // Derived on every attempt, so a failed read on the Zone is retried without withdrawing again.
  const senderTags =
    withdrawal.senderTags ??
    (await Zone.senderTagCandidates(zone.client, withdrawal).catch((cause) => {
      const error = new Error(
        `Zone withdrawal transaction ${withdrawal.transactionHash} was sent, but its sender tag could not be read from the Zone. Retry the challenge to resume without withdrawing again.`,
      )
      // Defined manually (non-enumerable, like native `cause`) so consumers on pre-ES2022 libs still typecheck.
      Object.defineProperty(error, 'cause', { configurable: true, value: cause, writable: true })
      // The withdrawal was mined, so spending limits keep counting it.
      throw FundsMoved.mark(error)
    }))

  let settled: { bounced: boolean; hash: Hex.Hex; senderTag: Hex.Hex }
  try {
    settled = await Zone.waitForSettledWithdrawal(client, {
      portal: Zone.portalAddress(zoneId),
      search: entry.search,
      senderTags,
      timeoutMs: settlementTimeoutMs(challenge.expires, zone.settlementTimeoutMs),
      to: recipient,
    })
  } catch (cause) {
    throw new Errors.ZoneSettlementPendingError({
      cause,
      challengeId: challenge.id,
      senderTags,
      zoneId,
    })
  }
  // The credential pays once: a later challenge with the same terms is a new payment. One
  // made after its challenge expired is accepted only by a server that grants a grace period
  // (`credentialGraceMs`), so it stays for a retry of its own challenge, which would
  // otherwise pay again on Tempo, and blocks other challenges until its window ends. One that
  // bounced back to the payer paid nothing, so it blocks nothing.
  if (pending.get(key) === entry) {
    if (isExpired(challenge.expires) && !settled.bounced) {
      entry.redeemedLate = true
      entry.senderTags = [settled.senderTag]
    } else pending.delete(key)
  }
  const { hash, senderTag } = settled
  if (withdrawal.feeVerified)
    recordSettledZoneFee(
      options.settledFees,
      settledZoneFeeKey(options.chainId, zoneId, hash, senderTag),
      withdrawal.fee,
    )

  return Credential.serialize({
    challenge,
    payload: { hash, senderTag, type: 'zone', zoneId },
  })
}

/**
 * Returns the origin of an HTTP(S) URL, or `undefined` for anything else. Every other scheme
 * has the opaque origin `"null"`, which can't tell two servers apart, so it never counts as
 * a verified origin.
 */
function httpOrigin(origin: string | undefined) {
  if (!origin) return undefined
  try {
    const url = new URL(origin)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.origin
  } catch {
    return undefined
  }
}

/**
 * Throws on Zone options that would fail only after an irreversible withdrawal:
 * a `settlementTimeoutMs` that is not a finite, non-negative number, or a
 * `zoneId` that names a different Zone from the one `zone.client` serves.
 */
function assertZone(zone: charge.Zone | undefined) {
  const timeoutMs = zone?.settlementTimeoutMs
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0))
    throw new Error('`zone.settlementTimeoutMs` must be a finite, non-negative number.')
  const chainId = zone?.client.chain?.id
  if (zone?.zoneId === undefined || chainId === undefined) return
  // Only chain IDs that follow a known Zone scheme name their Zone.
  if (Zone.parentChainIdFromChainId(chainId) === undefined) return
  const derived = Zone.idFromChainId(chainId)
  if (derived !== zone.zoneId)
    throw new Error(
      `zone.zoneId ${zone.zoneId} does not match Zone ${derived} of the zone.client chain ${chainId}.`,
    )
}

/** Time the client allows for sending a Zone withdrawal before it waits for settlement. */
const zoneSubmissionMarginMs = 15_000

/**
 * Returns whether a Zone withdrawal can be sent and waited on for up to
 * `settlementTimeoutMs` before `expires`.
 */
function settlesBeforeExpiry(expires: string | undefined, settlementTimeoutMs: number | undefined) {
  if (!expires) return true
  const timeoutMs = settlementTimeoutMs ?? Zone.defaultSettlementTimeoutMs
  return new Date(expires).getTime() - Date.now() > timeoutMs + zoneSubmissionMarginMs
}

/**
 * Returns how long to wait for settlement: `settlementTimeoutMs`, cut short at `expires`. After
 * `expires`, it looks once: only a settlement from before then can still be redeemed.
 */
function settlementTimeoutMs(expires: string | undefined, settlementTimeoutMs: number | undefined) {
  const timeoutMs = settlementTimeoutMs ?? Zone.defaultSettlementTimeoutMs
  if (!expires) return timeoutMs
  return Math.max(0, Math.min(timeoutMs, new Date(expires).getTime() - Date.now()))
}

/** Keys a Zone withdrawal by its whole Challenge. Unlike `Challenge.serialize`, it accepts any field value. */
function zoneWithdrawalKey(challenge: unknown) {
  return JSON.stringify(challenge)
}

/**
 * Keys what a challenge asks a Zone withdrawal to pay: its realm, request, digest and route
 * metadata, everything a server compares when it accepts another challenge's credential,
 * but not its ID, expiry or issuance nonce. `undefined` when its metadata can't be read.
 */
function zoneTermsKey(challenge: ZoneCredentialOptions['challenge'], zoneId: number) {
  let meta: Record<string, string> | undefined
  try {
    meta =
      challenge.opaque !== undefined
        ? (PaymentRequest.deserialize(challenge.opaque) as Record<string, string>)
        : challenge.meta
  } catch {
    return undefined
  }
  const { digest, intent, method, realm, request } = challenge
  return PaymentRequest.serialize({
    digest,
    intent,
    meta: ChallengeMeta.routeMeta(meta),
    method,
    realm,
    request,
    zoneId,
  })
}

/** Whether a challenge expiring at `expires` has expired. */
function isExpired(expires: string | undefined) {
  if (!expires) return false
  const expiresAt = new Date(expires).getTime()
  return !Number.isNaN(expiresAt) && Date.now() >= expiresAt
}

/**
 * Whether a credential for a challenge may still be redeemed: until it expires, or until
 * `Zone.redemptionGraceMs`, the longest server grace, after that when its server marked it as
 * accepting credentials after it expires (bound by its HMAC). A server refuses any other after it
 * expires.
 */
function isRedeemable(challenge: ZoneCredentialOptions['challenge']) {
  const { expires } = challenge
  if (!expires) return true
  const expiresAt = new Date(expires).getTime()
  if (Number.isNaN(expiresAt)) return true
  const grace = ChallengeMeta.hasExpiryGrace(challenge) ? Zone.redemptionGraceMs : 0
  return Date.now() < expiresAt + grace
}

/** How long to look for a withdrawal's receipt on the Zone after its send response fails. */
const zoneReceiptRecoveryTimeoutMs = 15_000

/**
 * Whether a withdrawal's transaction may have been sent, its hash once signed, and the withdrawal it
 * requests.
 */
type ZoneSendState = {
  hash?: Hex.Hex | undefined
  request?: ZoneWithdrawalRequest | undefined
  sent: boolean
}

/** The outbox withdrawal a Zone transaction requests. */
type ZoneWithdrawalRequest = {
  amount: bigint
  currency: Address
  memo: Hex.Hex
  recipient: Address
  sender: Address
}

/** A sent Zone withdrawal: its sender tag when the receipt carried it, and what derives it otherwise. */

type ZoneWithdrawal = {
  blockNumber: bigint
  fee: bigint
  feeVerified: boolean
  sender: Address
  senderTags: readonly Hex.Hex[] | undefined
  transactionHash: Hex.Hex
}

/**
 * Requests a Zone withdrawal of the challenge amount to its recipient, bound to the challenge by its memo.
 * Returns its sender tag, or leaves it to be derived when the Zone RPC hides it from the receipt.
 */
async function requestZoneWithdrawal(
  options: Pick<ZoneCredentialOptions, 'assertFee' | 'challenge' | 'clientId' | 'spend' | 'zone'>,
  state: ZoneSendState,
): Promise<ZoneWithdrawal> {
  const { assertFee, challenge, clientId, spend, zone } = options
  const request = challenge.request as ChargeRequest
  const account = zone.client.account
  if (!account) throw new Error('`zone.client` requires an account.')
  const amount = Amount.fromAtomic(request.amount).atomic
  const currency = request.currency as Address
  // The withdrawal encodes a hex address, so a Tempo-formatted recipient is resolved first.
  const recipient = TempoAddress.from(request.recipient as string)
  const memo = Attribution.encode({
    challengeId: challenge.id,
    clientId,
    serverId: challenge.realm,
  })

  // The outbox pulls the amount plus its withdrawal fee.
  const fee = await Actions.zone.getWithdrawalFee(zone.client)
  assertFee(fee)
  const [, withdrawal] = Actions.zone.requestWithdrawal.calls({
    amount,
    // A bounced payout refunds the payer, not the payee's Zone address.
    fallbackRecipient: account.address,
    memo,
    to: recipient,
    token: currency,
  })
  // Prepare and sign first: a failure there sent nothing, so the challenge may be retried.
  const prepared = await prepareTransactionRequest(zone.client, {
    account,
    calls: [
      Actions.token.approve.call({
        amount: amount + fee,
        spender: Addresses.zoneOutbox,
        token: currency,
      }),
      withdrawal,
    ],
  } as never)
  const serializedTransaction = await signTransaction(zone.client, prepared as never)
  const expected = { amount, currency, memo, recipient, sender: account.address }
  state.sent = true
  // The signed transaction fixes its hash, so a lost send response can still be recovered from the Zone.
  const hash = keccak256(serializedTransaction)
  state.hash = hash
  state.request = expected
  const receipt = await sendRawTransactionSync(zone.client, { serializedTransaction }).catch(
    (cause) =>
      waitForTransactionReceipt(zone.client, {
        hash,
        timeout: zoneReceiptRecoveryTimeoutMs,
      }).catch(() => {
        // Typed so spending limits keep counting a payment that may have moved funds.
        const error = new Errors.BroadcastOutcomeUnknownError({ cause, transactionHash: hash })
        error.message = `Zone withdrawal outcome is unknown: transaction ${hash} may have been sent. Retrying this challenge does not withdraw again.`
        throw error
      }),
  )
  // A reverted withdrawal moved nothing, so the challenge may be retried.
  if (receipt.status === 'reverted') {
    state.sent = false
    throw new Error(`Zone withdrawal transaction ${receipt.transactionHash} reverted.`)
  }
  const requested = zoneWithdrawalFromReceipt(receipt, expected, fee)
  if (requested.fee !== fee) spend?.setFee?.(requested.fee)
  return requested
}

/**
 * Reads a mined withdrawal from its Zone receipt: its sender tag and fee from the outbox's
 * `WithdrawalRequested` event, or `fee` (unverified) and no sender tag when the Zone RPC redacts it.
 */
function zoneWithdrawalFromReceipt(
  receipt: {
    blockNumber: bigint
    logs: readonly { address: Address; data: Hex.Hex; topics: readonly Hex.Hex[] }[]
    transactionHash: Hex.Hex
  },
  expected: ZoneWithdrawalRequest,
  fee: bigint,
): ZoneWithdrawal {
  const requested = parseEventLogs({
    abi: Abis.zoneOutbox,
    eventName: 'WithdrawalRequested',
    logs: receipt.logs.filter(
      (log) => log.address.toLowerCase() === Addresses.zoneOutbox.toLowerCase(),
    ) as never,
  }).find(
    (log) =>
      log.args.sender.toLowerCase() === expected.sender.toLowerCase() &&
      log.args.token.toLowerCase() === expected.currency.toLowerCase() &&
      log.args.to.toLowerCase() === expected.recipient.toLowerCase() &&
      log.args.amount === expected.amount &&
      log.args.memo.toLowerCase() === expected.memo.toLowerCase(),
  )
  return {
    blockNumber: receipt.blockNumber,
    fee: requested?.args.fee ?? fee,
    feeVerified: requested !== undefined,
    sender: expected.sender,
    // A Zone RPC that redacts logs leaves the outbox's event out of the payer's receipt.
    senderTags: requested
      ? [
          Zone.senderTag({
            fallbackNonce: requested.args.fallbackNonce,
            sender: requested.args.sender,
            transactionHash: receipt.transactionHash,
          }),
        ]
      : undefined,
    transactionHash: receipt.transactionHash,
  }
}

/** Parses `maxAmount` to base units, rejecting values that cannot be represented exactly. */
function parseMaxAmount(maxAmount: string | undefined, decimals: number | undefined) {
  if (maxAmount === undefined) return undefined
  if (decimals === undefined) throw new Error('Tempo charge maxAmount requires currency decimals.')
  try {
    // Rounding excess fractional digits could loosen the cap.
    return Amount.fromDecimal(maxAmount, decimals, { exact: true }).atomic
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    const wrapped = new Error(
      `Tempo charge maxAmount ${maxAmount} has more fractional digits than ${decimals} decimals allow.`,
    )
    // Defined manually so consumers on pre-ES2022 libs still typecheck.
    Object.defineProperty(wrapped, 'cause', { configurable: true, value: error, writable: true })
    throw wrapped
  }
}

type ChargeRequest = z.output<typeof Methods.charge.schema.request>

/** Parses a serialized Tempo charge credential payload, or returns `undefined` if unrecognized. */
function parseChargePayload(credential: string) {
  try {
    const parsed = Credential.deserializeReceived(credential)
    const payload = Methods.charge.schema.credential.payload.safeParse(parsed.payload)
    return payload.success ? payload.data : undefined
  } catch {
    return undefined
  }
}

/** A currency for error messages: its address followed by its symbol when it is a known token. */
function tokenLabel(currency: Currency.Currency | string): string {
  if (typeof currency === 'string') {
    const symbol = knownTokenSymbols[currency.toLowerCase()]
    const address = AcceptPayment.printable(currency, 66)
    return symbol ? `${address} (${symbol})` : address
  }
  if (Currency.isToken(currency))
    return currency.symbol ?? Object.values(currency.addresses).join(' or ')
  const { address, symbol } = currency as { address: string; symbol?: string | undefined }
  return symbol ? `${address} (${symbol})` : address
}

const knownTokenSymbols: Record<string, string> = {
  [defaults.tokens.ousd.toLowerCase()]: 'OUSD',
  [defaults.tokens.pathUsd.toLowerCase()]: 'pathUSD',
  [defaults.tokens.usdc.toLowerCase()]: 'USDC.e',
}

/**
 * Rejects a challenge whose chain, currency, recipients, or amount violate the client policy.
 * Runs during challenge selection and again before any client, account, or signing work.
 */
function assertChallengePolicy(
  parameters: charge.Parameters,
  caps: { maxAmount: string | undefined; maxAtomicAmount: bigint | undefined },
  request: ChargeRequest,
  /** Chain the client signs on, once resolved, for a challenge that names none. */
  signingChainId?: number | undefined,
  /** Zone withdrawal fee paid on top of the amount, which the caps cover too. */
  fee?: bigint | undefined,
) {
  const { methodDetails, recipient } = request

  // Only a TIP-20 currency may be paid, as the Tempo charge spec requires.
  if (!Charge_internal.isPayableCurrency(request)) {
    // Selection discards this message, so only the start of the currency is read.
    const currency =
      typeof request.currency === 'string'
        ? `: ${AcceptPayment.printable(request.currency.slice(0, 67), 66)}`
        : ''
    throw new Error(`Tempo charge currency is not a TIP-20 token address${currency}.`)
  }

  // Chain pinning: reject a challenge whose chain ID conflicts with the pinned one.
  const challengeChainId = methodDetails?.chainId
  if (
    parameters.expectedChainId !== undefined &&
    challengeChainId !== undefined &&
    challengeChainId !== parameters.expectedChainId
  )
    throw new Error(
      `Chain ID mismatch: expected ${parameters.expectedChainId}, got ${challengeChainId}.`,
    )
  if (challengeChainId !== undefined || parameters.allowedChainIds?.length === 0)
    Client.assertAllowedChainId(parameters.allowedChainIds, challengeChainId)

  // Tokens match on the chain the client signs on: the challenge's, else the pinned or resolved
  // one. Only selection, before a client is resolved, may match a token on any chain it lists,
  // and `createCredential` checks the currency again on the resolved chain before signing.
  const currency = parameters.currencies
    ? Currency.find(parameters.currencies, request.currency, {
        chainId:
          challengeChainId ??
          signingChainId ??
          parameters.expectedChainId ??
          (parameters.allowedChainIds?.length === 1 ? parameters.allowedChainIds[0] : undefined),
        decimals: parameters.decimals,
      })
    : undefined
  if (parameters.currencies && !currency) {
    const currencies = parameters.currencies
    // Built only when read, since it lists every currency the client allows.
    throw Object.defineProperty(
      new Error(`Tempo charge currency is not allowed: ${request.currency}.`),
      'reason',
      {
        enumerable: true,
        get: () =>
          `currency ${tokenLabel(request.currency)} is not one of the client's currencies: ${currencies.map(tokenLabel).join(', ')}`,
      },
    )
  }

  if (parameters.expectedRecipients) {
    // Resolved once, so each recipient is a set lookup however many splits the challenge has.
    const allowed = new Set(parameters.expectedRecipients.map((a) => TempoAddress.from(a)))
    const isAllowed = (value: string) => allowed.has(TempoAddress.from(value))
    if (!recipient || !isAllowed(recipient))
      throw new Error(`Unexpected primary recipient: ${recipient}`)
    const splits = methodDetails?.splits as readonly { recipient: string }[] | undefined
    if (splits) {
      for (const split of splits) {
        if (!isAllowed(split.recipient))
          throw new Error(`Unexpected split recipient: ${split.recipient}`)
      }
    }
  }

  if (caps.maxAtomicAmount === undefined && caps.maxAmount === undefined) return
  // Parsed only after the checks above pass, and only when a cap needs it.
  const amount = Amount.fromAtomic(request.amount).atomic + (fee ?? 0n)
  const exceeds = fee === undefined ? 'amount exceeds' : 'amount plus Zone withdrawal fee exceeds'
  if (caps.maxAtomicAmount !== undefined && amount > caps.maxAtomicAmount)
    throw new Error(`Tempo charge ${exceeds} maxAtomicAmount.`)
  if (caps.maxAmount !== undefined && amount > parseMaxAmount(caps.maxAmount, currency?.decimals)!)
    throw new Error(`Tempo charge ${exceeds} maxAmount.`)
}

export declare namespace charge {
  type AutoSwap = AutoSwap.resolve.Value
  type Context = ChargeContext
  type ResolveAccount = AccountResolution.ResolveAccount
  type ResolveAccountInfo = AccountResolution.ResolveAccountInfo

  /** Pays from a Zone balance when a challenge accepts that Zone. */
  type Zone = {
    /** Client for the Zone chain, with the paying account and Zone RPC authorization. */
    client: viem_Client
    /** Zone ID. Derived from `client.chain.id` when omitted. */
    zoneId?: number | undefined
    /** Milliseconds to wait for the withdrawal to settle on Tempo. @default 60_000 */
    settlementTimeoutMs?: number | undefined
  }

  type Parameters = {
    /**
     * Automatically swap from a fallback currency (OUSD, USDC.e, then pathUSD) via the
     * Tempo DEX when the user lacks sufficient balance of the target currency.
     *
     * @default false
     */
    autoSwap?: AutoSwap | undefined
    /** Client identifier used to derive the client fingerprint in attribution memos. */
    clientId?: string | undefined
    /**
     * Token the payer pays its transaction fee in, when the challenge is not fee-sponsored.
     * Set it for an access key whose spending limits do not cover the default fee token,
     * such as a key limited to OUSD paying a USDC.e charge.
     */
    feeToken?: Address | undefined
    /**
     * Chain ID this client is willing to pay on. When set, the client rejects
     * any challenge whose `methodDetails.chainId` differs, and signs on this
     * chain when the challenge omits a chain ID.
     */
    expectedChainId?: number | undefined
    /**
     * Chains permitted for payment credentials. Omitted allows any chain; empty rejects all.
     * A single entry supplies an omitted challenge chain unless `expectedChainId` is set.
     * When both policies are set, the selected chain must satisfy both.
     */
    allowedChainIds?: readonly number[] | undefined
    /**
     * Allowlist of payment recipient addresses. When set, both the primary
     * recipient and every split recipient must be included in this list.
     */
    expectedRecipients?: readonly Address[] | undefined
    /**
     * Allowlist of currencies this client will pay in: TIP-20 addresses, compared
     * case-insensitively, or `viem/tokens` tokens, matched on the challenge's chain.
     * Offers in other currencies are skipped during selection and rejected before
     * signing; an empty list rejects all. Required with `maxAmount` or
     * `maxAtomicAmount`, which are denominated in the challenge currency.
     */
    currencies?: readonly Currency.Currency[] | undefined
    /**
     * Decimals of address `currencies`, used to parse `maxAmount`. Tokens carry their
     * own. Required with `maxAmount` for addresses, because challenges do not carry
     * currency decimals.
     */
    decimals?: number | undefined
    /**
     * Maximum display-unit amount (e.g. `'1.5'`) the client is willing to pay per
     * charge, parsed with the matched currency's decimals. Values with more fractional digits than
     * `decimals` are rejected rather than rounded. Compared against the challenge
     * amount, which includes splits; larger offers are skipped during selection and
     * rejected before signing. A payment from a Zone balance also pays the Zone's
     * withdrawal fee, so the amount plus that fee must fit, checked before withdrawing.
     * Applies per credential, not cumulatively across payment retries. Requires `currencies`.
     */
    maxAmount?: string | undefined
    /**
     * Maximum amount the client is willing to pay per charge, in raw base units of
     * the challenge currency (compared directly with the challenge `amount`, plus the
     * withdrawal fee for a Zone payment). Checked like `maxAmount`. Requires `currencies`.
     */
    maxAtomicAmount?: string | undefined
    /**
     * Most the payer may be charged for the transaction's network fee, in display units of a
     * stablecoin (such as `'0.01'`). Checked before signing, against the gas limit times the highest
     * gas price. Doesn't apply when the server pays the fee. Requires pull mode, and can't be used
     * with `zone`.
     */
    maxFee?: string | undefined
    /**
     * Controls how the charge transaction is submitted.
     *
     * - `'push'`: Client broadcasts the transaction and sends the tx hash to the server.
     * - `'pull'`: Client signs the transaction and sends the serialized tx to the server for broadcast.
     *
     * If the server advertises `supportedModes`, this setting must be one of
     * the supported values for the challenge.
     *
     * @default `'push'` for JSON-RPC accounts, `'pull'` for local accounts.
     */
    mode?: Methods.ChargeMode | undefined
    /** Selects the account that signs this charge after the challenge and chain are known. */
    resolveAccount?: ResolveAccount | undefined
    /**
     * Pays from a Zone balance instead of the account's Tempo balance when the
     * challenge accepts this Zone (`methodDetails.zones`). Other challenges,
     * and split payments, are paid on Tempo as usual.
     */
    zone?: Zone | undefined
  } & Account.getResolver.Parameters &
    Client.getResolver.Parameters
}
