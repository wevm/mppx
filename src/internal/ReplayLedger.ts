/**
 * Server-side replay and settlement ledger.
 *
 * Every payment method records "this Credential was used" in a {@link Store}. The ledger owns
 * that record's life cycle so each method follows the same rules:
 *
 * - `claim` takes a key for one attempt, once, through its expiry.
 * - `commit` makes the claim final: the Credential is consumed.
 * - `release` frees every claim an attempt still holds after a definite failure.
 * - `unknown` keeps the claim after an attempt whose outcome can't be told (a send that timed
 *   out, a provider 5xx), so a retry recovers the result instead of paying twice.
 *
 * Keys are `namespace.prefix + key`. A namespace is one of two kinds:
 *
 * - **marker** claims are the store's replay marker, written through {@link Store.tryClaim} so
 *   optimized stores (such as sharded Durable Objects) keep their single-operation claim. A marker
 *   is its own committed state, so it has no `unknown` state: `unknown` keeps it as it is.
 * - **leased** claims are state records written with {@link Store.AtomicStore.update}, for
 *   attempts that outlive one request. A claim stands for its owner until its lease runs out; the
 *   next claim after that finds the outcome `unknown`. Their record tags and extra fields are
 *   the namespace's own, so records written by earlier versions stay readable.
 *
 * @internal
 */
import * as Store from '../Store.js'
import * as Expiring from './expiring.js'

/** A set of record keys sharing a prefix and a storage kind. */
export type Namespace = Marker | Leased

/** Claims stored as replay markers: held through their expiry unless released by their owner. */
export type Marker = {
  kind: 'marker'
  /** Prefix prepended to every key of the namespace. */
  prefix: string
}

/** Claims stored as lease records with their own record tags. */
export type Leased = {
  kind: 'leased'
  /** How long a claim stands for its attempt, in milliseconds, before its outcome counts as unknown. */
  leaseMs: number
  /** Prefix prepended to every key of the namespace. */
  prefix: string
  /** The `type` tag of each state's record. */
  types: Types
}

/** The `type` tag of a leased namespace's records. */
export type Types = {
  claimed: string
  committed: string
  unknown: string
}

/** Extra fields a leased record carries beside its type, expiry and ownership. `undefined` removes a field. */
export type Data = Record<string, unknown>

/** Declares a namespace of replay markers. */
export function marker(prefix: string): Marker {
  return { kind: 'marker', prefix }
}

/** Declares a namespace of lease records. */
export function leased(parameters: { leaseMs: number; prefix: string; types: Types }): Leased {
  return { kind: 'leased', ...parameters }
}

/** The store key of `key` in `namespace`. */
export function storeKey(namespace: Namespace, key: string): string {
  return `${namespace.prefix}${key}`
}

/** What a ledger operation acts on. */
export type Target = {
  /** When the claim stops counting, in Unix milliseconds. */
  expiresAt: number
  key: string
  namespace: Namespace
  /** The attempt that holds the claim, when it has one. */
  owner?: string | undefined
}

/** A claim this ledger granted. */
export type Claim = Target & {
  /** When its lease runs out, for a leased claim. */
  lease?: number | undefined
  /** Where the claim stands in this process: it only ever moves out of `claimed`. */
  state: 'claimed' | 'committed' | 'released' | 'unknown'
}

/** The record found where a claim was refused or whose outcome is unknown. */
export type Live = {
  data: Data
  expires: number
  state: 'claimed' | 'unknown'
}

/** The answer to {@link Ledger.claim}. */
export type Result =
  /** This attempt now holds the claim. */
  | { status: 'claimed'; claim: Claim }
  /** The key is held or consumed. `state` says which when the store can tell (leased namespaces). */
  | { status: 'already'; state?: 'claimed' | 'committed' | undefined }
  /** An earlier attempt left its outcome unknown: `data` is what it recorded, for recovery. */
  | { status: 'unknown'; data: Data; expires: number }

/** A replay ledger over one store. */
export type Ledger = {
  /**
   * Records `data` on this attempt's own claim, replacing what it recorded before (`undefined`
   * removes a field). Returns `false` when the claim is no longer this attempt's.
   */
  amend(claim: Claim, data: Data): Promise<boolean>
  /**
   * Takes `key` through `expiresAt`. An attempt that may release or amend its claim passes an
   * `owner`; leased claims always need one. Rejects when the store can't be written, so nothing
   * is sent for an unrecorded claim.
   */
  claim(parameters: {
    /** Fields a leased record carries beside its type, expiry and ownership. */
    data?: Data | undefined
    expiresAt: number
    key: string
    namespace: Namespace
    owner?: string | undefined
  }): Promise<Result>
  /**
   * Removes an `unknown` record once its outcome is known to be no charge, so the key can be
   * claimed again. Leased namespaces only; a marker has no unknown state.
   */
  clearUnknown(target: Pick<Target, 'key' | 'namespace'>): Promise<void>
  /**
   * Makes a claim final. With an `owner` string, commits every open claim that attempt holds,
   * attempting each before it rejects with the failures.
   * Returns `false` when a leased key was already committed: another attempt used the Credential.
   * A marker claim is committed by being held, so this only ends its owner's right to release it.
   * A leased record also gets its expiry in the store's backend, so the store can reclaim it.
   */
  commit(target: Target | string): Promise<boolean>
  /**
   * Releases every claim `owner` still holds: those not committed or left unknown. Attempts every
   * claim, then rejects with the failures; a claim that can't be freed stays until its expiry.
   */
  release(owner: string): Promise<void>
  /**
   * Keeps the claim because the attempt's outcome can't be told, so a retry finds it instead of
   * claiming again. A leased claim becomes an `unknown` record carrying `data` (or what `data`
   * returns for the record found, `undefined` when there is none), and keeps the expiry of the
   * record found. Returns its expiry, or `undefined` when the key was already committed.
   * A marker claim stays as it is.
   */
  unknown(
    target: Target,
    data?: Data | ((live: Live | undefined) => Data) | undefined,
  ): Promise<number | undefined>
}

/** Creates a ledger over `store`. A ledger tracks the claims its own attempts hold, so share one per store. */
export function from(store: Store.AtomicStore<any>): Ledger {
  /** Claims granted to an owner that are still open, by store key. */
  const open = new Map<string, Map<string, Claim>>()
  const timers = Store.isMemory(store)
  /**
   * Pending sweeps by store key: one timer per key, set for the latest expiry seen. Shared by every
   * ledger over the same store, so a method rebuilt per request doesn't add timers for one key.
   */
  const sweeps = timers ? sweepsOf(store) : new Map<string, Sweep>()

  /**
   * Drops claims whose expiry passed from `open`, so an owner that never commits or releases is
   * not kept. Each call visits more owners than a claim can add, so every owner is reached.
   */
  const forgetExpired = () => {
    const now = Date.now()
    const batch = [...take(open, openSweepSize)]
    for (const [owner, claims] of batch) {
      open.delete(owner)
      for (const [key, claim] of claims) if (claim.expiresAt <= now) claims.delete(key)
      if (claims.size > 0) open.set(owner, claims)
    }
  }

  /** Ends the open claim `target` names, if this ledger granted it. */
  const close = (target: Target, state: 'committed' | 'released' | 'unknown') => {
    if (target.owner === undefined) return
    const claims = open.get(target.owner)
    const key = storeKey(target.namespace, target.key)
    const claim = claims?.get(key)
    if (claim) claim.state = state
    claims?.delete(key)
    if (claims?.size === 0) open.delete(target.owner)
  }

  /**
   * With the in-memory store, deletes a record left unsettled once it expires: other stores keep
   * it until the key is written again or their own cleanup runs.
   */
  const sweep = (target: Target, expires: number) => {
    const { namespace } = target
    if (!timers || namespace.kind !== 'leased') return
    const key = storeKey(namespace, target.key)
    const pending = sweeps.get(key)
    // A record rewritten with the same expiry (or an earlier one) is already covered.
    if (pending && pending.expires >= expires) return
    if (pending) clearTimeout(pending.timer)
    const timer = setTimeout(
      () => {
        if (sweeps.get(key)?.timer === timer) sweeps.delete(key)
        // A timer can't wait longer than about 24.8 days; wait again until the record expires.
        if (Date.now() <= expires) return sweep(target, expires)
        // A custom store may throw synchronously or reject: either way the record expires.
        void (async () => {
          try {
            await store.update(key, (current) =>
              current && !isLive(current, namespace.types)
                ? { op: 'delete', result: undefined }
                : { op: 'noop', result: undefined },
            )
          } catch {}
        })()
      },
      Math.min(Math.max(0, expires - Date.now()) + 1, maxTimerMs),
    )
    ;(timer as { unref?: () => void }).unref?.()
    sweeps.set(key, { expires, timer })
  }

  async function commit(target: Target | string): Promise<boolean> {
    if (typeof target === 'string') {
      const results = await Promise.allSettled(
        [...(open.get(target)?.values() ?? [])].map((claim) => commit(claim)),
      )
      const failed = results.filter((result) => result.status === 'rejected')
      if (failed.length > 0)
        throw new AggregateError(
          failed.map((result) => result.reason),
          'Replay claims could not be committed.',
        )
      return results.every((result) => result.status === 'fulfilled' && result.value)
    }
    const { namespace } = target
    close(target, 'committed')
    // A marker is its own committed record.
    if (namespace.kind === 'marker') return true
    const { types } = namespace
    const key = storeKey(namespace, target.key)
    let committed: boolean
    try {
      // A custom store may return its result directly rather than as a promise.
      committed = await store.update(key, (current) =>
        isLive(current, types) && current.type === types.committed
          ? { op: 'noop', result: false }
          : {
              op: 'set',
              value: { expires: target.expiresAt, type: types.committed },
              result: true,
            },
      )
    } catch (error) {
      sweep(target, target.expiresAt)
      throw error
    }
    if (!committed) return false
    // Committed is final (nothing moves a record out of it), so writing it again can't undo a transition.
    const ttlMs = target.expiresAt - Date.now()
    if (ttlMs > 0) {
      const options: Expiring.OwnExpiryOptions = { [Expiring.ownExpiry]: true, ttlMs }
      // The commit above is authoritative: a failed expiry write (thrown or rejected) must not
      // report the payment as uncommitted.
      try {
        await store.put(key, { expires: target.expiresAt, type: types.committed }, options)
      } catch (error) {
        console.error('mppx: replay ledger record failed', error)
      }
    }
    return true
  }

  return {
    async amend(claim, data) {
      const { namespace } = claim
      if (namespace.kind !== 'leased' || claim.owner === undefined) return false
      return store.update(storeKey(namespace, claim.key), (current) => {
        if (
          !isLive(current, namespace.types) ||
          current.type !== namespace.types.claimed ||
          current.owner !== claim.owner
        )
          return { op: 'noop', result: false }
        const next: Data = { ...current, ...data }
        for (const key of Object.keys(data)) if (data[key] === undefined) delete next[key]
        return { op: 'set', value: next, result: true }
      })
    },

    async claim({ data, expiresAt, key, namespace, owner }) {
      const target = { expiresAt, key, namespace, owner }
      const track = (claim: Claim) => {
        if (owner === undefined) return
        forgetExpired()
        const claims = open.get(owner) ?? new Map<string, Claim>()
        claims.set(storeKey(namespace, key), claim)
        open.set(owner, claims)
      }
      if (namespace.kind === 'marker') {
        if (!(await Store.tryClaim(store, storeKey(namespace, key), expiresAt, owner)))
          return { status: 'already' }
        const claim: Claim = { ...target, state: 'claimed' }
        track(claim)
        return { status: 'claimed', claim }
      }

      if (owner === undefined) throw new Error('A leased replay claim needs an owner.')
      const { types } = namespace
      const lease = Date.now() + namespace.leaseMs
      const outcome = await store.update<
        string,
        | { status: 'claimed' }
        | { status: 'already'; state?: 'claimed' | 'committed' | undefined }
        | { status: 'unknown'; data: Data; expires: number }
      >(storeKey(namespace, key), (current) => {
        if (!isLive(current, types)) {
          // Like a marker claim, a deadline that passed before the write grants nothing.
          if (!(expiresAt > Date.now())) return { op: 'noop', result: { status: 'already' } }
          return {
            op: 'set',
            value: {
              ...definedOnly(data),
              expires: expiresAt,
              lease,
              owner,
              type: types.claimed,
            },
            result: { status: 'claimed' },
          }
        }
        const found = { data: dataOf(current), expires: current.expires }
        // A claim whose lease ran out stood for an attempt that never settled it: its outcome is unknown.
        if (current.type === types.claimed && (current.lease as number) <= Date.now())
          return {
            op: 'set',
            value: { ...found.data, expires: current.expires, type: types.unknown },
            result: { status: 'unknown', ...found },
          }
        if (current.type === types.unknown)
          return { op: 'noop', result: { status: 'unknown', ...found } }
        return {
          op: 'noop',
          result: {
            status: 'already',
            state: current.type === types.committed ? 'committed' : 'claimed',
          },
        }
      })
      // A record turned unknown here is removed at its expiry, like one `unknown()` writes.
      if (outcome.status === 'unknown') sweep(target, outcome.expires)
      if (outcome.status !== 'claimed') return outcome
      const claim: Claim = { ...target, lease, state: 'claimed' }
      track(claim)
      return { status: 'claimed', claim }
    },

    async clearUnknown(target) {
      const { namespace } = target
      if (namespace.kind !== 'leased') return
      await store.update(storeKey(namespace, target.key), (current) =>
        isLive(current, namespace.types) && current.type === namespace.types.unknown
          ? { op: 'delete', result: undefined }
          : { op: 'noop', result: undefined },
      )
    },

    commit,

    async release(owner) {
      const claims = [...(open.get(owner)?.values() ?? [])]
      open.delete(owner)
      const results = await Promise.allSettled(
        claims.map(async (claim) => {
          claim.state = 'released'
          const { namespace } = claim
          if (namespace.kind === 'marker')
            return Store.releaseClaim(store, storeKey(namespace, claim.key), owner)
          await store.update(storeKey(namespace, claim.key), (current) =>
            isLive(current, namespace.types) &&
            current.type === namespace.types.claimed &&
            current.owner === owner
              ? { op: 'delete', result: undefined }
              : { op: 'noop', result: undefined },
          )
        }),
      )
      const failed = results.filter((result) => result.status === 'rejected')
      if (failed.length > 0)
        throw new AggregateError(
          failed.map((result) => result.reason),
          'Replay claims could not be released.',
        )
    },

    async unknown(target, data) {
      const { namespace } = target
      close(target, 'unknown')
      if (namespace.kind === 'marker') return target.expiresAt
      const { types } = namespace
      const expires = await store.update<string, number | undefined>(
        storeKey(namespace, target.key),
        (current) => {
          const live = isLive(current, types) ? current : undefined
          if (live?.type === types.committed) return { op: 'noop', result: undefined }
          const kept = live ? live.expires : target.expiresAt
          const fields =
            typeof data === 'function'
              ? data(
                  live && {
                    data: dataOf(live),
                    expires: live.expires,
                    state: live.type === types.unknown ? 'unknown' : 'claimed',
                  },
                )
              : data
          return {
            op: 'set',
            value: { ...definedOnly(fields), expires: kept, type: types.unknown },
            result: kept,
          }
        },
      )
      if (expires !== undefined) sweep(target, expires)
      return expires
    },
  }
}

/** A scheduled deletion of an unsettled record once it expires. */
type Sweep = { expires: number; timer: ReturnType<typeof setTimeout> }

/** Pending sweeps of each in-memory store, by store key. */
const sweepsByStore = new WeakMap<object, Map<string, Sweep>>()

/** The pending sweeps of `store`, shared by every ledger over it. */
function sweepsOf(store: object): Map<string, Sweep> {
  let sweeps = sweepsByStore.get(store)
  if (!sweeps) sweepsByStore.set(store, (sweeps = new Map()))
  return sweeps
}

/** Owners {@link from}'s ledger checks for expired open claims on each claim. */
const openSweepSize = 8

/** The first `count` entries of `map`, in insertion order. */
function* take<key, value>(map: Map<key, value>, count: number) {
  let taken = 0
  for (const entry of map) {
    if (taken++ === count) return
    yield entry
  }
}

/** The longest delay `setTimeout` keeps: 2^31 - 1 milliseconds. */
const maxTimerMs = 2_147_483_647

type Stored = { expires: number; lease?: unknown; owner?: unknown; type: string } & Data

/** Whether a stored value is an unexpired record of `types`. */
function isLive(value: unknown, types: Types): value is Stored {
  if (typeof value !== 'object' || value === null) return false
  const record = value as Partial<Stored>
  // Written so a `NaN` expiry counts as expired.
  if (typeof record.expires !== 'number' || !(record.expires > Date.now())) return false
  if (record.type === types.claimed)
    return typeof record.lease === 'number' && typeof record.owner === 'string'
  return record.type === types.committed || record.type === types.unknown
}

/** A record's extra fields: everything but its type, expiry and ownership. */
function dataOf(record: Stored): Data {
  const { expires: _, lease: __, owner: ___, type: ____, ...data } = record
  return data
}

/** The fields of `data` that are not `undefined`. */
function definedOnly(data: Data | undefined): Data {
  return Object.fromEntries(Object.entries(data ?? {}).filter(([, value]) => value !== undefined))
}
