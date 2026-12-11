import type { Address, Client } from 'viem'
import { Actions, TokenId } from 'viem/tempo'

import * as TempoAddress from './address.js'
import * as defaults from './defaults.js'

function pushUnique(
  tokens: Address[],
  token: Address | undefined,
  allowedTokens?: readonly Address[] | undefined,
  excludedTokens?: readonly Address[] | undefined,
) {
  if (!token) return
  if (excludedTokens?.some((excluded) => TempoAddress.isEqual(excluded, token))) return
  if (
    allowedTokens &&
    !allowedTokens.some((allowedToken) => TempoAddress.isEqual(allowedToken, token))
  )
    return
  if (tokens.some((t) => TempoAddress.isEqual(t, token))) return
  tokens.push(token)
}

export async function hasBalance(
  client: Client,
  account: Address,
  token: Address,
): Promise<boolean> {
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
 * Returns the fee token for a transaction whose payer pays its own fees, which the Tempo charge
 * spec requires it to set. Picks the token the chain would charge without one: a fee token
 * configured on the client's chain, else the payer's fee-token preference, else the payment
 * currency when it is one of {@link defaultFeeTokens}. Returns `undefined` for any other
 * currency, or when the preference cannot be read, leaving the choice to the chain as before.
 */
export async function payerFeeToken(parameters: {
  account: Address
  chainId: number | undefined
  client: Client
  currency: Address
}): Promise<Address | undefined> {
  const { account, chainId, client, currency } = parameters
  const chainFeeToken = (client.chain as { feeToken?: Address | bigint | undefined } | undefined)
    ?.feeToken
  if (chainFeeToken) return TokenId.toAddress(chainFeeToken)
  const userToken = await Actions.fee
    .getUserToken(client as never, { account })
    // `null` when the payer has no preference; `undefined` when it could not be read.
    .then((token): Address | null => (token ? (token.address as Address) : null))
    .catch(() => undefined)
  if (userToken === undefined) return undefined
  if (userToken) return userToken
  return defaultFeeTokens(chainId).find((token) => TempoAddress.isEqual(token, currency))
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
  /** Tokens never returned, such as MACH for a MACH payment's fees. */
  excludedTokens?: readonly Address[] | undefined
  prioritizeCandidates?: boolean | undefined
  /** Return `undefined` instead of the first token when the account holds none of them. */
  funded?: boolean | undefined
}): Promise<Address | undefined> {
  const {
    account,
    allowedTokens,
    candidateTokens,
    client,
    excludedTokens,
    funded,
    prioritizeCandidates,
  } = parameters
  const tokens: Address[] = []
  const push = (token: Address | undefined) =>
    pushUnique(tokens, token, allowedTokens, excludedTokens)

  if (prioritizeCandidates) for (const token of candidateTokens ?? []) push(token)

  const userToken = await Actions.fee
    .getUserToken(client as never, { account })
    .then((token) => token?.address as Address | undefined)
    .catch(() => undefined)
  push(userToken)
  push(getChainFeeToken(client))
  if (!prioritizeCandidates) for (const token of candidateTokens ?? []) push(token)

  for (const token of tokens) {
    if (await hasBalance(client, account, token)) return token
  }

  return funded ? undefined : tokens[0]
}

/**
 * Stablecoins a MACH payment can pay its fees in: MACH itself can't. The server's or caller's fee
 * token comes first, then the payer's own fee token and the chain's, then Tempo's stablecoins.
 */
export function machineTokenFeeTokens(
  chainId: number | undefined,
  preferred?: Address | undefined,
): Address[] {
  const tokens: Address[] = []
  pushUnique(tokens, preferred)
  for (const token of defaultFeeTokens(chainId)) pushUnique(tokens, token)
  pushUnique(tokens, defaults.tokens.ousd)
  pushUnique(tokens, defaults.tokens.usdc)
  return tokens
}

/**
 * Resolves the stablecoin a MACH payment pays its fees in: the payer's or chain's fee token, then
 * {@link machineTokenFeeTokens}, never MACH itself, which can't pay fees.
 */
export function resolveMachineTokenFeeToken(parameters: {
  account: Address
  chainId: number
  client: Client
  funded?: boolean | undefined
  preferred?: Address | undefined
}): Promise<Address | undefined> {
  const { account, chainId, client, funded, preferred } = parameters
  const machineToken = defaults.machineToken[chainId as keyof typeof defaults.machineToken]?.token
  return resolveFeeToken({
    account,
    candidateTokens: machineTokenFeeTokens(chainId, preferred),
    client,
    excludedTokens: machineToken ? [machineToken] : undefined,
    funded,
    prioritizeCandidates: preferred !== undefined,
  })
}
