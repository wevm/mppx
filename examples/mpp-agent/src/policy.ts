import { type LookupAddress, type LookupAllOptions, lookup as dnsLookup } from 'node:dns'
import { lookup } from 'node:dns/promises'
import { BlockList, isIP, type LookupFunction } from 'node:net'

import { Agent, fetch as undiciFetch } from 'undici'

import { config } from './config.ts'

export type Kind = 'llm' | 'http'
export type Decision = { decision: 'allow' | 'deny'; reason: string }
export type Spend = { totalUsd: number; llm: number; http: number }
export type Quote = {
  quotedUsd: number
  chainId?: number
  currency: string
  host: string
  path?: string
  kind: Kind
}

const BLOCKED_SUFFIXES = ['.local', '.consul']
// Matched against host + path, so aggregator routes (e.g. mpp.orthogonal.com/agentmail) are caught too.
const SIDE_EFFECT = [
  'stableemail.dev',
  'agentmail',
  'postalform.com',
  'papercut.lol',
  'stableprint.dev',
  'stablemerch.dev',
  'stablephone.dev',
  'agentphone',
  'agentfax',
  'emboss',
  'zinc',
  'agentres',
  'ticketwallet',
  'wurk',
  'molty.cash',
  'grov',
  'billboard',
  'doma.xyz',
  'megapot',
  'laso.finance',
  'buildwithlocus',
  'top-up',
  'prepaid-tokens',
  'tempvpn',
  'codestorage',
  '/sms',
  '/send',
  '/push',
  'webhook',
]

// IPv4 special-use ranges that are not globally reachable (IANA special-purpose registry).
const SPECIAL_IPV4 = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // shared address space (carrier-grade NAT)
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved and broadcast
] as const)
  SPECIAL_IPV4.addSubnet(network, prefix, 'ipv4')

// IPv6: everything outside global unicast 2000::/3 (unspecified, loopback, unique local,
// link-local, multicast, ...) and the special-use blocks inside it.
const SPECIAL_IPV6 = new BlockList()
for (const [network, prefix] of [
  ['::', 3],
  ['4000::', 2],
  ['8000::', 1],
  ['2001::', 23], // protocol assignments, including Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['3fff::', 20], // documentation
] as const)
  SPECIAL_IPV6.addSubnet(network, prefix, 'ipv6')

/**
 * Whether an IP address is not globally reachable: private, loopback, link-local, shared,
 * documentation, multicast or reserved. IPv4-mapped (::ffff:0:0/96) and NAT64 (64:ff9b::/96)
 * addresses are judged by the IPv4 address they carry. Anything that isn't an IP counts as private.
 */
export function isPrivateIp(ip: string): boolean {
  ip = ip.toLowerCase().replace(/%.*$/, '') // drop an IPv6 zone id (fe80::1%eth0)
  if (isIP(ip) === 4) return SPECIAL_IPV4.check(ip, 'ipv4')
  if (isIP(ip) !== 6) return true
  // The URL parser prints the canonical form, with an embedded IPv4 address as two hex groups.
  const embedded = new URL(`http://[${ip}]`).hostname.match(
    /^\[(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/,
  )
  if (embedded)
    return isPrivateIp(
      [embedded[1]!, embedded[2]!]
        .flatMap((h) => [parseInt(h, 16) >> 8, parseInt(h, 16) & 255])
        .join('.'),
    )
  return SPECIAL_IPV6.check(ip, 'ipv6')
}

/** Returns a reason if the host must never be requested, else null. Resolves DNS to stop rebinding. */
export async function blockedHost(hostname: string): Promise<string | null> {
  const h = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
  if (
    h === 'localhost' ||
    h.endsWith('.localhost') ||
    BLOCKED_SUFFIXES.some((s) => h.endsWith(s) || h === s.slice(1))
  )
    return `blocked host ${h}`
  if (isIP(h)) return isPrivateIp(h) ? `blocked private address ${h}` : null
  const addrs = await lookup(h, { all: true }).catch(() => [])
  const bad = addrs.find((a) => isPrivateIp(a.address))
  return bad ? `blocked: ${h} resolves to private address ${bad.address}` : null
}

/** Resolves every address of a hostname, as `dns.lookup` with `all: true` does. */
export type Resolve = (
  hostname: string,
  options: LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
) => void

/**
 * A connection lookup that fails when the hostname resolves to any private address, so a
 * connection only uses an address that was checked, even if DNS answers differently than it did
 * for `blockedHost`.
 */
export function publicLookup(resolve: Resolve = dnsLookup): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) return callback(error, '')
      const bad = addresses.find((a) => isPrivateIp(a.address))
      if (bad)
        return callback(
          new Error(`blocked: ${hostname} resolves to private address ${bad.address}`),
          '',
        )
      if (options.all) return callback(null, addresses)
      const first = addresses[0]
      if (!first) return callback(new Error(`no address for ${hostname}`), '')
      callback(null, first.address, first.family)
    })
  }
}

/**
 * An undici dispatcher whose connections go only to public addresses (see `publicLookup`).
 * TLS still verifies the certificate against the hostname.
 */
export function publicDispatcher(resolve?: Resolve): Agent {
  return new Agent({ connect: { lookup: publicLookup(resolve) } })
}

let dispatcher: Agent | undefined
const publicFetch = ((input: URL, init?: RequestInit) =>
  undiciFetch(input, {
    ...(init as object),
    dispatcher: (dispatcher ??= publicDispatcher()),
  })) as unknown as typeof fetch

/**
 * GET a media URL from an untrusted source (such as an agent's answer): https only, never a host
 * `blockedHost` refuses, and every redirect hop is checked the same way. By default the
 * connection itself is refused for a private address. Throws with the reason.
 */
export async function fetchPublicMedia(
  url: string,
  {
    fetch: fetchImpl = publicFetch,
    blocked = blockedHost,
    maxRedirects = 5,
  }: {
    fetch?: typeof fetch
    blocked?: (hostname: string) => Promise<string | null>
    maxRedirects?: number
  } = {},
): Promise<Response> {
  let target = new URL(url)
  for (let hop = 0; ; hop++) {
    if (target.protocol !== 'https:')
      throw new Error(`refused non-https media URL ${target.origin}`)
    const reason = await blocked(target.hostname)
    if (reason) throw new Error(reason)
    const response = await fetchImpl(target, { redirect: 'manual' })
    const location = response.headers.get('location')
    if (response.status < 300 || response.status >= 400 || !location) return response
    if (hop >= maxRedirects) throw new Error('too many redirects')
    target = new URL(location, target)
  }
}

export function isSideEffectHost(host: string, path = ''): boolean {
  const h = host.toLowerCase(),
    target = h + path.toLowerCase()
  if (config.allowSideEffectHosts.some((a) => h === a || h.endsWith('.' + a))) return false
  return SIDE_EFFECT.some((s) => target.includes(s))
}

/** Decide whether to pay a quote, given what this run has spent so far. */
export function checkPayment(q: Quote, spent: Spend, budget = config.budget): Decision {
  const deny = (reason: string): Decision => ({ decision: 'deny', reason })
  const kindBudget = q.kind === 'llm' ? budget.inferenceUsd : budget.toolsUsd
  if (isSideEffectHost(q.host, q.path)) return deny('side effect')
  if (q.chainId !== config.chain.id || q.currency.toLowerCase() !== config.token.toLowerCase())
    return deny('unsupported payment method')
  if (!Number.isFinite(q.quotedUsd) || q.quotedUsd < 0) return deny('invalid payment quote')
  // Checked against the quote only: on non-fee-sponsored services the charged amount adds a little gas on top.
  if (q.quotedUsd > budget.perCallUsd)
    return deny(`quote $${q.quotedUsd} exceeds per-call cap $${budget.perCallUsd}`)
  if (spent.totalUsd + q.quotedUsd > budget.totalUsd + 1e-9)
    return deny('budget: total budget exhausted')
  if (spent[q.kind] + q.quotedUsd > kindBudget + 1e-9)
    return deny(`budget: ${q.kind} budget exhausted`)
  if (config.dryRun) return deny('dry run: payments disabled')
  return {
    decision: 'allow',
    reason: `within budget ($${(budget.totalUsd - spent.totalUsd).toFixed(4)} left)`,
  }
}

/** wait_for: how many polls one wait may make, given the run's polls so far (run-level cap) and the per-wait cap. */
export function pollsAllowed(runPolls: number, jobs = config.jobs): number {
  return Math.max(0, Math.min(jobs.maxPollsPerWait, jobs.maxPollsPerRun - runPolls))
}
