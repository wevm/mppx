import { AbiParameters, Hash } from 'ox'
import {
  type Address,
  type Client,
  decodeFunctionData,
  getAbiItem,
  type Hex,
  parseEventLogs,
  type TransactionReceipt,
} from 'viem'
import { getBlock, getBlockNumber, getLogs, readContract } from 'viem/actions'
import { Abis, Addresses } from 'viem/tempo'

import * as TempoAddress from './address.js'

/** Default time a payer waits for a Zone withdrawal to settle on Tempo. */
export const defaultSettlementTimeoutMs = 60_000

/**
 * The longest a server accepts a `zone` or `hash` credential after its challenge expires (its
 * `credentialGraceMs`), for a payment that settled before then. A payer keeps resuming
 * a withdrawal it has not redeemed for as long.
 */
export const redemptionGraceMs = 5 * 60_000

/** Number of Tempo blocks searched back for a settled Zone withdrawal. */
const lookbackBlocks = 7_200n

/**
 * How long after a withdrawal was requested a first search for its settlement still only looks
 * back {@link lookbackBlocks}. A later first search reads back to a block from before it.
 */
const lookbackMs = 10 * 60_000

/** Allowance for a Tempo block's timestamp running ahead of the payer's clock. */
const clockSkewMs = 5 * 60_000

/**
 * Latest blocks searched again by every later search for a withdrawal's settlement: an RPC node
 * lagging the head it reported may not have indexed their logs when they were first searched.
 */
const rescanBlocks = 128n

/**
 * Most sender tags derived for one withdrawal: the withdrawals its Zone block may hold.
 * Each candidate is a topic in every settlement poll's `eth_getLogs` filter.
 */
const maxSenderTagCandidates = 64n

/** Time between polls for a settled Zone withdrawal. */
const pollingIntervalMs = 500

const withdrawalProcessed = getAbiItem({ abi: Abis.zonePortal, name: 'WithdrawalProcessed' })

/** A withdrawal as `ZonePortal.processWithdrawals` receives it on Tempo. */
export type Withdrawal = {
  token: Address
  senderTag: Hex
  to: Address
  amount: bigint
  memo: Hex
  gasLimit: bigint
  fallbackNonce: bigint
  callbackData: Hex
  encryptedSender: Hex
}

/** A `ZonePortal.WithdrawalProcessed` event. */
export type ProcessedEvent = {
  to: Address
  senderTag: Hex
  token: Address
  amount: bigint
  callbackSuccess: boolean
}

/** Zones a challenge accepts: a list of Zone IDs, or `true` for any Zone. */
export type Accepted = readonly number[] | true

/**
 * Zone IDs from here up read as Zone chain IDs in viem's portal lookup, which
 * would map them to another Zone's portal.
 */
const maxIdExclusive = 421_700_000

/** Returns whether a value is a valid Zone ID: a positive integer below the Zone chain ID ranges. */
export function isId(zoneId: number): boolean {
  return Number.isInteger(zoneId) && zoneId > 0 && zoneId < maxIdExclusive
}

/** Returns whether a challenge's `zones` accepts withdrawals from a Zone. */
export function isAccepted(zones: Accepted | undefined, zoneId: number): boolean {
  if (!isId(zoneId)) return false
  return zones === true || (zones?.includes(zoneId) ?? false)
}

/** Returns the Tempo portal address of a Zone. */
export function portalAddress(zoneId: number): Address {
  return Addresses.zonePortal(zoneId) as Address
}

/** Prefix of every Zone portal address but the legacy ones: the Zone ID fills the last 8 bytes. */
const portalAddressPrefix = portalAddress(0).slice(0, -16).toLowerCase()

/** Zone IDs whose portals predate the prefixed addresses. */
const legacyPortalZoneIds = [6, 7] as const

/** Whether `address` is the Tempo portal of some Zone. */
export function isPortalAddress(address: Address): boolean {
  return (
    address.toLowerCase().startsWith(portalAddressPrefix) ||
    legacyPortalZoneIds.some((zoneId) => TempoAddress.isEqual(address, portalAddress(zoneId)))
  )
}

/**
 * Derives a Zone ID from a Zone chain ID.
 *
 * Zones on Tempo mainnet and Moderato use reserved bases (`421700000` and
 * `1424310000`). Zones on any other parent chain use `(parentChainId << 32) | zoneId`.
 */
export function idFromChainId(chainId: number): number {
  if (chainId >= 2 ** 32) return chainId % 2 ** 32
  if (chainId > 1_424_310_000 && chainId < 1_424_320_000) return chainId - 1_424_310_000
  if (chainId > 421_700_000 && chainId < 421_710_000) return chainId - 421_700_000
  throw new Error(`Cannot derive a Zone ID from chain ID ${chainId}. Pass \`zoneId\`.`)
}

/**
 * Derives the parent Tempo chain ID of a Zone chain ID, or `undefined` when
 * the chain ID doesn't follow a known Zone scheme.
 */
export function parentChainIdFromChainId(chainId: number): number | undefined {
  if (chainId >= 2 ** 32) return Math.floor(chainId / 2 ** 32)
  if (chainId > 1_424_310_000 && chainId < 1_424_320_000) return 42_431
  if (chainId > 421_700_000 && chainId < 421_710_000) return 4_217
  return undefined
}

/**
 * Derives a withdrawal's sender tag, which identifies it in the
 * `WithdrawalProcessed` event on Tempo.
 */
export function senderTag(parameters: {
  fallbackNonce: bigint
  sender: Address
  transactionHash: Hex
}): Hex {
  return Hash.keccak256(
    AbiParameters.encodePacked(
      ['address', 'bytes32', 'uint64'],
      [parameters.sender, parameters.transactionHash, parameters.fallbackNonce],
    ),
  )
}

/** Returns the `WithdrawalProcessed` event a portal emitted for a sender tag. */
export function findProcessedEvent(
  receipt: Pick<TransactionReceipt, 'logs'>,
  parameters: { portal: Address; senderTag: Hex },
): ProcessedEvent | undefined {
  const logs = parseEventLogs({ abi: [withdrawalProcessed], logs: receipt.logs })
  const log = logs.find(
    (log) =>
      TempoAddress.isEqual(log.address, parameters.portal) &&
      log.args.senderTag.toLowerCase() === parameters.senderTag.toLowerCase(),
  )
  return log?.args as ProcessedEvent | undefined
}

/**
 * Finds the withdrawal for a sender tag in the calldata of a settlement
 * transaction's top-level `processWithdrawals` calls to the portal.
 */
export function findWithdrawal(
  calls: readonly { to?: Address | null | undefined; data?: Hex | undefined }[],
  parameters: { portal: Address; senderTag: Hex },
): Withdrawal | undefined {
  for (const call of calls) {
    if (!call.to || !call.data || !TempoAddress.isEqual(call.to, parameters.portal)) continue
    let decoded
    try {
      decoded = decodeFunctionData({ abi: Abis.zonePortal, data: call.data })
    } catch {
      continue
    }
    if (decoded.functionName !== 'processWithdrawals') continue
    const [withdrawals] = decoded.args as unknown as [readonly Withdrawal[]]
    const withdrawal = withdrawals.find(
      (withdrawal) => withdrawal.senderTag.toLowerCase() === parameters.senderTag.toLowerCase(),
    )
    if (withdrawal) return withdrawal
  }
  return undefined
}

/**
 * Derives the sender tags a withdrawal transaction may carry when its receipt
 * has no `WithdrawalRequested` event, as on a Zone RPC that redacts logs.
 *
 * The outbox numbers each withdrawal with the next `lastFallbackNonce`, so the
 * transaction's withdrawal took one of the nonces its block added. Every
 * candidate hashes the payer's address and transaction, so only the payer's
 * withdrawal can match one.
 */
export async function senderTagCandidates(
  client: Client,
  parameters: { blockNumber: bigint; sender: Address; transactionHash: Hex },
): Promise<readonly Hex[]> {
  const { blockNumber, sender, transactionHash } = parameters
  const lastFallbackNonce = (blockNumber: bigint) =>
    readContract(client, {
      abi: Abis.zoneOutbox,
      address: Addresses.zoneOutbox,
      blockNumber,
      functionName: 'lastFallbackNonce',
    }) as Promise<bigint>
  const [before, after] = await Promise.all([
    lastFallbackNonce(blockNumber - 1n),
    lastFallbackNonce(blockNumber),
  ])
  if (after <= before)
    throw new Error(
      `Zone withdrawal transaction ${transactionHash} did not request a withdrawal from the outbox.`,
    )
  // The nonces come from the Zone RPC, so a range no block could hold is refused rather than hashed.
  if (after - before > maxSenderTagCandidates)
    throw new Error(
      `Zone withdrawal transaction ${transactionHash} has ${after - before} candidate sender tags, more than ${maxSenderTagCandidates}.`,
    )
  const tags: Hex[] = []
  for (let fallbackNonce = before + 1n; fallbackNonce <= after; fallbackNonce++)
    tags.push(senderTag({ fallbackNonce, sender, transactionHash }))
  return tags
}

/**
 * Waits until a portal emits `WithdrawalProcessed` for a sender tag and
 * returns the Tempo transaction hash that settled it.
 */
export async function waitForSettlement(
  client: Client,
  parameters: {
    portal: Address
    senderTag: Hex
    to?: Address | undefined
    timeoutMs?: number | undefined
  },
): Promise<Hex> {
  const { senderTag, ...rest } = parameters
  const { hash } = await waitForSettledWithdrawal(client, { ...rest, senderTags: [senderTag] })
  return hash
}

/** A settled Zone withdrawal: the tag it settled with and the Tempo transaction that settled it. */
export type SettledWithdrawal = {
  /** Whether its payout bounced back to the payer (`callbackSuccess` false), paying nothing. */
  bounced: boolean
  hash: Hex
  senderTag: Hex
}

/**
 * Tempo blocks already searched for one withdrawal's settlement, shared by every search for it,
 * so a later search resumes where the first began instead of only looking back from the latest
 * block.
 */
export type SettlementSearch = {
  /** First block not searched yet. Set by the first search. */
  fromBlock?: bigint | undefined
  /**
   * When the withdrawal was requested (ms since epoch). A first search made long after that
   * reads back to a block from before it, rather than only a lookback window.
   */
  since?: number | undefined
}

/**
 * Waits until a portal emits `WithdrawalProcessed` for any of several sender
 * tags, and returns the tag and the Tempo transaction hash that settled it.
 */
export async function waitForSettledWithdrawal(
  client: Client,
  parameters: {
    portal: Address
    /** Blocks already searched for this withdrawal: the search resumes there, and records its progress. */
    search?: SettlementSearch | undefined
    senderTags: readonly Hex[]
    to?: Address | undefined
    timeoutMs?: number | undefined
  },
): Promise<SettledWithdrawal> {
  const { search = {}, senderTags, timeoutMs = defaultSettlementTimeoutMs } = parameters
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
    throw new Error('Zone settlement timeout must be a finite, non-negative number.')
  if (senderTags.length === 0) throw new Error('Zone settlement needs at least one sender tag.')
  let latest = await getBlockNumber(client, { cacheTime: 0 })
  // Scan back to where the withdrawal could first settle once, then only blocks added since.
  if (search.fromBlock === undefined) {
    const start = await searchStart(client, latest, search.since)
    search.fromBlock ??= start
  }
  const deadline = Date.now() + timeoutMs
  while (true) {
    // Each pass reads from the first block not yet searched, which trails the head it last read.
    let fromBlock: bigint = search.fromBlock ?? 0n
    // The first error reading a range: later ranges are still read, but none counts as searched.
    let failure: { error: unknown } | undefined
    while (fromBlock <= latest) {
      // A search resumed from long ago reads at most a lookback window per request.
      const toBlock = fromBlock + lookbackBlocks < latest ? fromBlock + lookbackBlocks : latest
      const logs = await getLogs(client, {
        address: parameters.portal,
        event: withdrawalProcessed,
        args: {
          senderTag: [...senderTags],
          ...(parameters.to ? { to: parameters.to } : {}),
        },
        fromBlock,
        toBlock,
      }).catch((error: unknown) => {
        failure ??= { error }
        return undefined
      })
      const log = logs?.[0]
      if (log?.transactionHash && log.args.senderTag)
        return {
          bounced: log.args.callbackSuccess === false,
          hash: log.transactionHash,
          senderTag: log.args.senderTag,
        }
      fromBlock = toBlock + 1n
      // Only blocks some way behind the head count as searched, so later searches read the latest
      // ones again. Concurrent searches only move it forward: every block before it was searched.
      const trailing = latest + 1n > rescanBlocks ? latest + 1n - rescanBlocks : 0n
      const searched: bigint = fromBlock < trailing ? fromBlock : trailing
      if (!failure && searched > (search.fromBlock ?? 0n)) search.fromBlock = searched
    }
    if (Date.now() + pollingIntervalMs > deadline) {
      if (failure) throw failure.error
      throw new Error(
        `Zone withdrawal ${senderTags.join(' or ')} did not settle on Tempo within ${timeoutMs}ms.`,
      )
    }
    await new Promise((resolve) => setTimeout(resolve, pollingIntervalMs))
    latest = await getBlockNumber(client, { cacheTime: 0 })
  }
}

/**
 * Block a first search for a withdrawal's settlement starts from: a lookback window before
 * `latest`, or, when the withdrawal was requested longer ago than that window may cover, the
 * first lookback step back whose block is older than the request.
 */
async function searchStart(client: Client, latest: bigint, since: number | undefined) {
  const back = (block: bigint) => (block > lookbackBlocks ? block - lookbackBlocks : 0n)
  let start = back(latest)
  if (since === undefined || Date.now() - since < lookbackMs) return start
  const before = BigInt(Math.floor((since - clockSkewMs) / 1000))
  while (start > 0n) {
    const { timestamp } = await getBlock(client, { blockNumber: start })
    if (timestamp <= before) break
    start = back(start)
  }
  return start
}

/**
 * Takes the Zone RPC URL out of `error` and its causes, in place, and returns `error`. viem
 * names the request URL in transport errors (their message, details and `url`), and a Zone RPC
 * URL may hold an API key in its path or query. Error classes and causes are kept.
 */
export function redactRpcUrl<error>(error: error, client: Client): error {
  const urls = rpcUrls(client)
  if (urls.length === 0) return error
  const redact = (value: string) =>
    urls.reduce((value, url) => value.split(url).join('the Zone RPC'), value)
  // Fields viem and runtime fetch errors name the request URL in.
  const keys = ['message', 'shortMessage', 'details', 'url', 'stack', 'path', 'input']
  const seen = new Set<unknown>()
  let current: unknown = error
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current)
    const fields = current as unknown as Record<string, unknown>
    for (const key of keys) {
      const value = fields[key]
      if (typeof value !== 'string') continue
      const redacted = redact(value)
      // Writes only a changed field: some, such as a DOMException's message, are read-only,
      // and redacting must not replace the error it is given.
      if (redacted !== value)
        try {
          fields[key] = redacted
        } catch {}
    }
    if (Array.isArray(fields.metaMessages))
      try {
        fields.metaMessages = fields.metaMessages.map((value) =>
          typeof value === 'string' ? redact(value) : value,
        )
      } catch {}
    current = fields.cause
  }
  return error
}

/**
 * The URLs a client's transport, and the transports of any fallback in it, send requests to,
 * longest first, each as given and as viem names it in errors, without basic-auth credentials.
 */
function rpcUrls(client: Client): string[] {
  const urls = new Set<string>()
  const seen = new Set<unknown>()
  const visit = (transport: unknown) => {
    if (typeof transport !== 'object' || transport === null || seen.has(transport)) return
    seen.add(transport)
    const { transports, url } = transport as { transports?: unknown; url?: unknown }
    if (typeof url === 'string' && url !== '') {
      urls.add(url)
      try {
        const parsed = new URL(url)
        parsed.username = ''
        parsed.password = ''
        urls.add(parsed.toString())
      } catch {}
    }
    if (Array.isArray(transports))
      for (const entry of transports)
        visit((entry as { value?: unknown } | undefined)?.value ?? entry)
  }
  visit(client.transport)
  return [...urls].sort((a, b) => b.length - a.length)
}
