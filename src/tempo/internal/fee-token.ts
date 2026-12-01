import type { Address, Client } from 'viem'
import { estimateFeesPerGas } from 'viem/actions'
import { Actions, TokenId } from 'viem/tempo'

import * as TempoAddress from './address.js'
import * as defaults from './defaults.js'

function pushUnique(
  tokens: Address[],
  token: Address | undefined,
  allowedTokens?: readonly Address[] | undefined,
) {
  if (!token) return
  if (
    allowedTokens &&
    !allowedTokens.some((allowedToken) => TempoAddress.isEqual(allowedToken, token))
  )
    return
  if (tokens.some((t) => TempoAddress.isEqual(t, token))) return
  tokens.push(token)
}

async function hasBalance(client: Client, account: Address, token: Address): Promise<boolean> {
  try {
    return (await getBalance(client, account, token)) > 0n
  } catch {
    return false
  }
}

async function getBalance(client: Client, account: Address, token: Address): Promise<bigint> {
  return (await Actions.token.getBalance(client as never, { account, token })).amount
}

function getChainFeeToken(client: Client): Address | undefined {
  const feeToken = (client.chain as { feeToken?: Address | bigint | undefined } | undefined)
    ?.feeToken
  if (feeToken) return TokenId.toAddress(feeToken)

  const chainId = client.chain?.id
  return chainId ? defaults.currency[chainId as keyof typeof defaults.currency] : undefined
}

/** Returns the stablecoins mppx supports for Tempo transaction fees. */
export function defaultFeeTokens(chainId: number | undefined): Address[] {
  const tokens: Address[] = []
  pushUnique(tokens, defaults.tokens.pathUsd)
  pushUnique(tokens, defaults.currency[chainId as keyof typeof defaults.currency])
  return tokens
}

/**
 * Gas budget the payer's fee-token balance and the fee AMM's liquidity must cover before a token
 * is chosen to pay a charge transaction's fees. It covers a charge's transfers, including ones that
 * create new balances, with room to spare.
 */
export const payerFeeGasBudget = 1_000_000n

/** Tempo fees are quoted in attodollars per gas; TIP-20 stablecoins have 6 decimals. */
const attodollarsPerTokenUnit = 1_000_000_000_000n

/** Returns the most a transaction within `gas` can pay in fees at `maxFeePerGas`, in token units. */
export function maxFee(parameters: { gas: bigint; maxFeePerGas: bigint }): bigint {
  const { gas, maxFeePerGas } = parameters
  return (gas * maxFeePerGas + attodollarsPerTokenUnit - 1n) / attodollarsPerTokenUnit
}

/**
 * Whether `token` can pay `fee` in Tempo transaction fees: it is one of `feeTokens`, or a fee AMM
 * pool into one of them holds at least `fee`. A USD stablecoin without that liquidity, such as OUSD
 * or MACH, cannot pay fees.
 */
async function canPayFees(
  client: Client,
  token: Address,
  feeTokens: readonly Address[],
  fee: bigint,
): Promise<boolean> {
  if (feeTokens.some((feeToken) => TempoAddress.isEqual(feeToken, token))) return true
  const pools = await Promise.all(
    feeTokens.map((validatorToken) =>
      Actions.amm
        .getPool(client as never, { userToken: token, validatorToken })
        .catch(() => undefined),
    ),
  )
  return pools.some((pool) => pool !== undefined && pool.reserveValidatorToken >= fee)
}

/**
 * Resolves the fee token for a transaction whose payer pays its own fees, which the Tempo charge
 * spec requires it to set.
 *
 * Follows the chain's own order (the payer's fee-token preference, then the payment currency),
 * then the stablecoins mppx supports for fees, and returns the first that can pay the fee of a
 * transaction within `gas` ({@link payerFeeGasBudget} by default): the payer holds that fee (on top of `amount` for
 * the payment currency), and the token is a fee token or the fee AMM holds that much liquidity
 * for it. A fee token configured on the client's chain wins. Returns `undefined` when none
 * qualifies or a lookup the choice depends on fails, leaving the choice to the chain as before.
 */
export async function resolvePayerFeeToken(parameters: {
  account: Address
  amount?: bigint | undefined
  chainId: number | undefined
  client: Client
  currency: Address
  gas?: bigint | undefined
}): Promise<Address | undefined> {
  const { account, amount = 0n, chainId, client, currency, gas = payerFeeGasBudget } = parameters
  const chainFeeToken = (client.chain as { feeToken?: Address | bigint | undefined } | undefined)
    ?.feeToken
  if (chainFeeToken) return TokenId.toAddress(chainFeeToken)

  const feeTokens = defaultFeeTokens(chainId)
  const candidates: Address[] = []
  pushUnique(candidates, currency)
  for (const token of feeTokens) pushUnique(candidates, token)

  // Without the fee estimate or the payer's preference, mppx cannot tell which token the chain
  // would charge or whether a candidate covers the fee, so it leaves the choice to the chain.
  // Both are read alongside the balances, so the common case costs one round trip.
  const feePromise = estimateFeesPerGas(client as never).then(({ maxFeePerGas }) =>
    maxFee({ gas, maxFeePerGas }),
  )
  const isUsable = async (token: Address) => {
    const [balance, fee] = await Promise.all([getBalance(client, account, token), feePromise])
    const required = fee + (TempoAddress.isEqual(token, currency) ? amount : 0n)
    if (balance < required) return false
    return canPayFees(client, token, feeTokens, fee)
  }

  try {
    const [userToken, usable] = await Promise.all([
      Actions.fee
        .getUserToken(client as never, { account })
        .then((token) => token?.address as Address | undefined),
      Promise.all(candidates.map((token) => isUsable(token).catch(() => false))),
      feePromise,
    ])
    if (userToken) {
      const index = candidates.findIndex((token) => TempoAddress.isEqual(token, userToken))
      if (index === -1 ? await isUsable(userToken).catch(() => false) : usable[index])
        return userToken
    }
    return candidates[usable.indexOf(true)]
  } catch {
    return undefined
  }
}

/**
 * Resolves a funded fee token from account, chain, and caller-supplied preferences.
 *
 * `prioritizeCandidates` checks candidate tokens before account and chain
 * preferences. `allowedTokens` limits every preference to the caller's policy.
 */
export async function resolveFeeToken(parameters: {
  account: Address
  allowedTokens?: readonly Address[] | undefined
  candidateTokens?: readonly Address[] | undefined
  client: Client
  prioritizeCandidates?: boolean | undefined
}): Promise<Address | undefined> {
  const { account, allowedTokens, candidateTokens, client, prioritizeCandidates } = parameters
  const tokens: Address[] = []

  if (prioritizeCandidates)
    for (const token of candidateTokens ?? []) pushUnique(tokens, token, allowedTokens)

  const userToken = await Actions.fee
    .getUserToken(client as never, { account })
    .then((token) => token?.address as Address | undefined)
    .catch(() => undefined)
  pushUnique(tokens, userToken, allowedTokens)
  pushUnique(tokens, getChainFeeToken(client), allowedTokens)
  if (!prioritizeCandidates)
    for (const token of candidateTokens ?? []) pushUnique(tokens, token, allowedTokens)

  for (const token of tokens) {
    if (await hasBalance(client, account, token)) return token
  }

  return tokens[0]
}
