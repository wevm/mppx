import type { Address, Client } from 'viem'
import { Actions, TokenId } from 'viem/tempo'

import * as TempoAddress from './address.js'
import * as defaults from './defaults.js'
import * as MachineTokenCharge from './machine-token-charge.js'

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

async function getBalance(
  client: Client,
  account: Address,
  token: Address,
): Promise<bigint | undefined> {
  try {
    return (await Actions.token.getBalance(client as never, { account, token })).amount
  } catch {
    return undefined
  }
}

/** Attodollars (Tempo gas price units) per base unit of a 6-decimal TIP-20 stablecoin. */
const attodollarsPerUnit = 10n ** 12n

/**
 * Returns the most a transaction can charge for gas, in base units of a TIP-20 stablecoin:
 * `gas * maxFeePerGas`, rounded up from attodollars.
 */
export function feeBudget(parameters: {
  gas?: bigint | undefined
  maxFeePerGas?: bigint | undefined
}): bigint | undefined {
  const { gas, maxFeePerGas } = parameters
  if (gas === undefined || maxFeePerGas === undefined || gas <= 0n || maxFeePerGas <= 0n)
    return undefined
  return (gas * maxFeePerGas + attodollarsPerUnit - 1n) / attodollarsPerUnit
}

/**
 * Gas budget, in base units, assumed for a transaction mppx has not prepared yet: the default fee
 * payer policy's `maxTotalFee` (0.05 USD).
 */
export const defaultFeeBudget = 50_000n

/**
 * The fee token used when no candidate's balance can be confirmed. OUSD leads the default
 * candidates, but a sponsor that holds only pathUSD must keep paying in pathUSD when balance
 * reads fail, so pathUSD is preferred over a leading OUSD here.
 */
function fallbackFeeToken(tokens: readonly Address[]): Address | undefined {
  if (tokens[0] && TempoAddress.isEqual(tokens[0], defaults.tokens.ousd))
    return tokens.find((token) => TempoAddress.isEqual(token, defaults.tokens.pathUsd)) ?? tokens[0]
  return tokens[0]
}

function getChainFeeToken(client: Client): Address | undefined {
  const feeToken = (client.chain as { feeToken?: Address | bigint | undefined } | undefined)
    ?.feeToken
  if (feeToken) return TokenId.toAddress(feeToken)

  const chainId = client.chain?.id
  return chainId ? defaults.currency[chainId as keyof typeof defaults.currency] : undefined
}

/**
 * Returns the stablecoins mppx supports for Tempo transaction fees, in priority order: OUSD, the
 * chain's default currency (USDC.e on mainnet), then pathUSD.
 */
export function defaultFeeTokens(chainId: number | undefined): Address[] {
  const tokens: Address[] = []
  pushUnique(tokens, defaults.tokens.ousd)
  pushUnique(tokens, defaults.currency[chainId as keyof typeof defaults.currency])
  pushUnique(tokens, defaults.tokens.pathUsd)
  return tokens
}

/**
 * Whether a payee-side transaction's fee is paid by a Tempo access key: the fee payer when it is
 * a local account at another address, else the sending account. A fee payer at the account's own
 * address sponsors nothing: the account signs and pays the fee itself. A hosted fee payer
 * (`true`) pays its own fees.
 */
export function paysWithAccessKey(
  account: { address: Address } | undefined,
  feePayer: { address: Address } | true | undefined,
): boolean {
  if (feePayer === true) return false
  const selfSponsored =
    !!account && !!feePayer && TempoAddress.isEqual(account.address, feePayer.address)
  const payer = feePayer && !selfSponsored ? feePayer : account
  return !!payer && 'accessKeyAddress' in payer
}

/**
 * Returns the candidate fee tokens for a payee-side settle or close of a channel in `token`: the
 * channel token, except for the chain's machine token (MACH), which cannot pay fees, so its
 * channels pay in the fee tokens a machine-token charge uses: {@link defaultFeeTokens}, or
 * {@link accessKeyFeeTokens} when `accessKey` (an access key pays the fee, and its spending
 * limits may not cover OUSD).
 */
export function settlementFeeTokens(parameters: {
  accessKey?: boolean | undefined
  chainId: number | undefined
  token: Address
}): Address[] {
  const { accessKey, chainId, token } = parameters
  if (!MachineTokenCharge.isMachineToken({ chainId, currency: token })) return [token]
  return accessKey ? accessKeyFeeTokens(chainId) : defaultFeeTokens(chainId)
}

/**
 * Returns the fee tokens tried for an access key's machine-token charge: pathUSD, then the chain's
 * default currency. OUSD is left out because a key's spending limits may not cover it.
 */
export function accessKeyFeeTokens(chainId: number | undefined): Address[] {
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
  /** Amount of `currency` the transaction transfers, which the payer's balance must also cover. */
  amount?: bigint | undefined
  chainId: number | undefined
  client: Client
  currency: Address
}): Promise<Address | undefined> {
  const { account, amount, chainId, client, currency } = parameters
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
  const feeTokens = defaultFeeTokens(chainId)
  const currencyFeeToken = feeTokens.find((token) => TempoAddress.isEqual(token, currency))
  if (!currencyFeeToken || amount === undefined) return currencyFeeToken
  // Paying gas in the payment currency needs the amount plus gas. When the payer's balance does
  // not cover both, pay gas in the first supported fee token whose balance covers it.
  const balance = await getBalance(client, account, currencyFeeToken)
  if (balance === undefined || balance >= amount + defaultFeeBudget) return currencyFeeToken
  for (const token of feeTokens) {
    if (TempoAddress.isEqual(token, currencyFeeToken)) continue
    const tokenBalance = await getBalance(client, account, token)
    if (tokenBalance !== undefined && tokenBalance >= defaultFeeBudget) return token
  }
  return currencyFeeToken
}

/**
 * Resolves a funded fee token from account, chain, and caller-supplied preferences.
 *
 * `prioritizeCandidates` checks candidate tokens before account and chain
 * preferences. `allowedTokens` limits every preference to the caller's policy.
 *
 * With `minBalance` (the transaction's gas budget) it picks the first token whose balance covers
 * it, then the first with any balance. Without it, the first token with any balance.
 *
 * `minBalanceIsEstimate` marks `minBalance` as a fixed estimate made before gas estimation, not the
 * transaction's computed fee: a funded balance below it may still pay the fee, so the largest one is
 * kept over a token whose balance could not be read, unless that token is the fallback.
 *
 * With `requireMinBalance`, returns only a token whose balance was read as covering `minBalance`,
 * else `undefined`, leaving the choice to the chain rather than naming a token that may not pay.
 */
export async function resolveFeeToken(parameters: {
  account: Address
  allowedTokens?: readonly Address[] | undefined
  candidateTokens?: readonly Address[] | undefined
  client: Client
  minBalance?: bigint | undefined
  minBalanceIsEstimate?: boolean | undefined
  prioritizeCandidates?: boolean | undefined
  requireMinBalance?: boolean | undefined
}): Promise<Address | undefined> {
  const {
    account,
    allowedTokens,
    candidateTokens,
    client,
    minBalance,
    minBalanceIsEstimate,
    prioritizeCandidates,
    requireMinBalance,
  } = parameters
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

  let funded: Address | undefined
  // The funded token with the largest balance below an estimated `minBalance`: the likeliest to
  // cover the fee once it is computed.
  let largest: Address | undefined
  let largestBalance = 0n
  const unread: Address[] = []
  const empty: Address[] = []
  for (const token of tokens) {
    const balance = await getBalance(client, account, token)
    if (balance === undefined) unread.push(token)
    if (balance === 0n) empty.push(token)
    if (balance === undefined || balance === 0n) continue
    if (minBalance === undefined || balance >= minBalance) return token
    funded ??= token
    if (balance > largestBalance) {
      largest = token
      largestBalance = balance
    }
  }

  if (requireMinBalance) return undefined

  const fallback = fallbackFeeToken(tokens)
  const includes = (list: readonly Address[], token: Address | undefined) =>
    !!token && list.some((item) => TempoAddress.isEqual(item, token))

  // A balance known to be below the gas budget fails the preflight, so when
  // another balance could not be read, an unread token beats it: the fallback
  // when its own balance could not be read, else the first unread token. An
  // estimated budget does not show the balance is short, so it keeps the largest
  // funded balance over any unread token but the fallback.
  if (funded) {
    const best = minBalanceIsEstimate ? (largest ?? funded) : funded
    if (unread.length === 0) return best
    if (includes(unread, fallback)) return fallback
    return minBalanceIsEstimate ? best : unread[0]
  }
  // A fallback whose balance was read as 0 would fail the preflight, so an
  // unread token beats it.
  if (includes(empty, fallback)) return unread[0] ?? fallback
  return fallback ?? unread[0]
}
