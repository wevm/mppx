import type { Address, Client } from 'viem'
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
    return (await Actions.token.getBalance(client as never, { account, token })).amount > 0n
  } catch {
    return false
  }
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
 * Whether `token` can pay Tempo transaction fees: it is one of `feeTokens`, or the fee AMM
 * holds liquidity to convert it into one of them. A USD stablecoin without that liquidity, such
 * as OUSD or MACH, cannot pay fees.
 */
async function canPayFees(
  client: Client,
  token: Address,
  feeTokens: readonly Address[],
): Promise<boolean> {
  if (feeTokens.some((feeToken) => TempoAddress.isEqual(feeToken, token))) return true
  const pools = await Promise.all(
    feeTokens.map((validatorToken) =>
      Actions.amm
        .getPool(client as never, { userToken: token, validatorToken })
        .catch(() => undefined),
    ),
  )
  return pools.some((pool) => pool !== undefined && pool.reserveValidatorToken > 0n)
}

/**
 * Resolves the fee token for a transaction whose payer pays its own fees, which the Tempo charge
 * spec requires it to set.
 *
 * Follows the chain's own order (the payer's fee-token preference, then the payment currency),
 * then the stablecoins mppx supports for fees, and returns the first the payer holds that can pay
 * fees. A fee token configured on the client's chain wins. Returns `undefined` when none
 * qualifies, leaving the choice to the chain as before.
 */
export async function resolvePayerFeeToken(parameters: {
  account: Address
  chainId: number | undefined
  client: Client
  currency: Address
}): Promise<Address | undefined> {
  const { account, chainId, client, currency } = parameters
  const chainFeeToken = (client.chain as { feeToken?: Address | bigint | undefined } | undefined)
    ?.feeToken
  if (chainFeeToken) return TokenId.toAddress(chainFeeToken)

  const feeTokens = defaultFeeTokens(chainId)
  const candidates: Address[] = []
  pushUnique(candidates, currency)
  for (const token of feeTokens) pushUnique(candidates, token)
  const isUsable = async (token: Address) => {
    const [funded, payable] = await Promise.all([
      hasBalance(client, account, token),
      canPayFees(client, token, feeTokens),
    ])
    return funded && payable
  }

  // Read the payer's preference alongside the candidates, so the common case costs one round
  // trip. A read that fails counts as false, so the payment goes on without a fee token.
  const [userToken, usable] = await Promise.all([
    Actions.fee
      .getUserToken(client as never, { account })
      .then((token) => token?.address as Address | undefined)
      .catch(() => undefined),
    Promise.all(candidates.map(isUsable)),
  ])
  if (userToken) {
    const index = candidates.findIndex((token) => TempoAddress.isEqual(token, userToken))
    if (index === -1 ? await isUsable(userToken) : usable[index]) return userToken
  }
  return candidates[usable.indexOf(true)]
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
