import * as Challenge from '../../Challenge.js'
import * as Constants from '../../Constants.js'
import * as Credential from '../../Credential.js'
import type { MaybePromise } from '../../internal/types.js'
import type * as Method from '../../Method.js'
import * as PaymentRequest from '../../PaymentRequest.js'
import * as SpendGate from './SpendGate.js'

const handlers = new WeakMap<Method.AnyClient, Handler>()
const attempts = new WeakMap<object, Attempt>()
const origins = new WeakMap<object, string>()
const resources = new WeakMap<object, string>()
const transactionHashes = new WeakMap<Method.AnyClient, TransactionHash>()
const broadcastHashes = new WeakMap<Method.AnyClient, TransactionHash>()
const decodedBroadcastHashes = new WeakMap<Method.AnyClient, DecodedTransactionHash>()

export type AttemptOutcome = {
  challenges?: readonly Challenge.Challenge[] | undefined
  /** Set when the client sends another Credential next in place of the one this attempt sent. */
  replaced?: boolean | undefined
  response?: Response | undefined
  status: 'accepted' | 'pending' | 'rejected'
}

export type Attempt = {
  /** Authorized HTTP origin, checked before any credential is signed. */
  origin?: string | undefined
  /** Re-runs method preparation when serialized state changed before signing. */
  prepare: () => Promise<void>
  /** Settles state created for one credential attempt. */
  settle?: ((outcome: AttemptOutcome) => MaybePromise<boolean>) | undefined
}

/** Inputs available when a client method handles a successful paid response. */
export type HandlerParameters = {
  /** Original request policy for automatic follow-up payments. */
  context?: unknown
  challenge: Challenge.Challenge
  credential: string
  fetch: typeof globalThis.fetch
  headers: Headers
  input: RequestInfo | URL
  refetch?: (() => Promise<Response>) | undefined
  response: Response
  signal?: AbortSignal | undefined
}

/** Derives the on-chain hash a credential's payment will have, when it is final before settlement. */
export type TransactionHash = (credential: string) => string | undefined

/** Derives the on-chain hash from an already-decoded credential object. */
export type DecodedTransactionHash = (credential: Credential.Credential) => string | undefined

/** Broadcast payment metadata extracted from a caller-attached credential. */
export type AttachedBroadcastPayment = {
  challenge: Challenge.Challenge
  credential: string
  transactionHash: string
}

/** Internal client-method response adapter. */
export type Handler = (parameters: HandlerParameters) => MaybePromise<Response>

/** Registers an internal response adapter without changing the public method shape. */
export function register<const method extends Method.AnyClient>(
  method: method,
  handler: Handler,
): method {
  handlers.set(method, handler)
  return method
}

/** Removes response handling from a method whose caller owns the response lifecycle. */
export function unregister(method: Method.AnyClient): void {
  handlers.delete(method)
}

/** Adds response lifecycle state to internal credential parameters. */
export function attachAttempt(
  method: Method.AnyClient,
  parameters: object,
  attempt: Attempt,
): void {
  if (handlers.has(method)) attempts.set(parameters, attempt)
}

/** Reads response lifecycle state when Fetch owns this credential. */
export function getAttempt(parameters: object): Attempt | undefined {
  return attempts.get(parameters)
}

/** Lets the selected client method handle a successful paid response. */
export function handle(method: Method.AnyClient, parameters: HandlerParameters): Promise<Response> {
  return Promise.resolve(handlers.get(method)?.(parameters) ?? parameters.response)
}

/**
 * Returns the Challenge a serialized credential pays: the selected one, or the earlier
 * Challenge a method resumed a payment for (keeping the selected one's credential header).
 * With `exact`, an echo keeps the selected Challenge only when it repeats all of its terms,
 * not just its ID.
 */
export function credentialChallenge(
  credential: string,
  selected: Challenge.Challenge,
  options: { exact?: boolean | undefined } = {},
): Challenge.Challenge {
  try {
    const { challenge } = Credential.deserializeReceived(credential)
    if (
      challenge.id === selected.id &&
      (!options.exact || SpendGate.identity(challenge) === SpendGate.identity(selected))
    )
      return selected
    return { ...challenge, ...(selected.header !== undefined && { header: selected.header }) }
  } catch {
    return selected
  }
}

/** Registers credential hash derivation without changing the public method shape. */
export function registerTransactionHash<const method extends Method.AnyClient>(
  method: method,
  derive: TransactionHash,
): method {
  transactionHashes.set(method, derive)
  return method
}

/** Returns the credential's on-chain hash when its method can derive it. */
export function getTransactionHash(
  method: Method.AnyClient,
  credential: string,
): string | undefined {
  try {
    return transactionHashes.get(method)?.(credential)
  } catch {
    // Reconciliation metadata must never mask the payment outcome itself.
    return undefined
  }
}

/**
 * Registers how to read the hash of a payment the client broadcast itself before sending the
 * credential (a push payment), without changing the public method shape.
 */
export function registerBroadcastHash<const method extends Method.AnyClient>(
  method: method,
  derive: TransactionHash,
  deriveDecoded?: DecodedTransactionHash,
): method {
  broadcastHashes.set(method, derive)
  if (deriveDecoded) decodedBroadcastHashes.set(method, deriveDecoded)
  return method
}

/**
 * Returns the hash of the payment the client already broadcast for `credential`, if any: its
 * funds moved whatever the server answers, so paying a new Challenge for it would pay twice.
 * Throws when the method can't read the credential (such as one over the size limit), which
 * doesn't show that nothing was broadcast.
 */
export function getBroadcastHash(
  method: Method.AnyClient,
  credential: string | Credential.Credential,
): string | undefined {
  if (typeof credential !== 'string') return decodedBroadcastHashes.get(method)?.(credential)
  return broadcastHashes.get(method)?.(credential)
}

/**
 * Whether `value` reads as a Payment credential: a serialized one (`Payment <token>`) within the
 * size limit, or a decoded one such as MCP `_meta["org.paymentauth/credential"]`.
 */
export function isReadableCredential(value: unknown): boolean {
  return readCredential(value) !== undefined
}

/** Reads a Credential already attached to an HTTP or MCP request. */
function readCredential(value: unknown): Credential.Credential | undefined {
  if (typeof value !== 'string') return parseDecodedCredential(value)
  try {
    return Credential.deserializeReceived(value)
  } catch {
    return undefined
  }
}

/** Identifies a caller's original charge independently of the next Challenge. */
export function attachedCharge(value: unknown) {
  const parsed = readCredential(value)
  if (parsed?.challenge.intent !== Constants.Intents.charge) return undefined
  return {
    challenge: parsed.challenge,
    credential: typeof value === 'string' ? value : formatAttachedCredential(parsed),
  }
}

/**
 * Extracts a previously broadcast payment from an already-decoded credential object (such as MCP
 * `_meta["org.paymentauth/credential"]`) directly, without round-tripping through HTTP header
 * serialization and its 64 KiB header limit.
 */
export function getDecodedAttachedBroadcastPayment(
  methods: readonly Method.AnyClient[],
  value: unknown,
): AttachedBroadcastPayment | undefined {
  const parsed = parseDecodedCredential(value)
  if (!parsed) return undefined
  return classifyAttachedBroadcastPayment(methods, parsed)
}

/**
 * Extracts a previously broadcast payment from a caller-attached credential (serialized header
 * value or decoded MCP credential object), checking installed methods' broadcast-hash extractors
 * and built-in Tempo push/Zone credential payloads.
 */
export function getAttachedBroadcastPayment(
  methods: readonly Method.AnyClient[],
  value: unknown,
): AttachedBroadcastPayment | undefined {
  const parsed = readCredential(value)
  if (!parsed) return undefined
  return classifyAttachedBroadcastPayment(
    methods,
    parsed,
    typeof value === 'string' ? value : undefined,
  )
}

function classifyAttachedBroadcastPayment(
  methods: readonly Method.AnyClient[],
  parsed: Credential.Credential,
  raw?: string | undefined,
): AttachedBroadcastPayment | undefined {
  let serialized = raw
  const getSerialized = () => {
    if (serialized !== undefined) return serialized
    serialized = formatAttachedCredential(parsed)
    return serialized
  }

  for (const method of methods) {
    if (method.name !== parsed.challenge.method || method.intent !== parsed.challenge.intent)
      continue
    const decodedDerive = decodedBroadcastHashes.get(method)
    let transactionHash: string | undefined
    if (decodedDerive) {
      try {
        transactionHash = decodedDerive(parsed)
      } catch {
        transactionHash = undefined
      }
    } else if (broadcastHashes.has(method)) {
      const candidate = getSerialized()
      try {
        transactionHash = candidate ? getBroadcastHash(method, candidate) : undefined
      } catch {
        transactionHash = undefined
      }
    }
    if (transactionHash)
      return { challenge: parsed.challenge, credential: getSerialized(), transactionHash }
  }

  // Recognize Tempo push (`hash`) and Zone (`zone`) credentials even when the client handles
  // the replacement challenge with another installed method.
  if (
    parsed.challenge.method === Constants.Methods.tempo &&
    parsed.challenge.intent === Constants.Intents.charge
  ) {
    const payload = parsed.payload as { hash?: unknown; type?: unknown } | undefined
    if (
      (payload?.type === 'hash' || payload?.type === 'zone') &&
      typeof payload.hash === 'string' &&
      payload.hash.length > 0
    )
      return {
        challenge: parsed.challenge,
        credential: getSerialized(),
        transactionHash: payload.hash,
      }
  }
  return undefined
}

function parseDecodedCredential(value: unknown): Credential.Credential | undefined {
  if (!isRecord(value)) return undefined
  if (!isRecord(value.challenge) || !isRecord(value.payload)) return undefined
  if (value.source !== undefined && value.source !== null && typeof value.source !== 'string')
    return undefined

  const { meta: rawMeta, opaque: rawOpaque, ...restChallenge } = value.challenge
  let challengeInput: Record<string, unknown> = restChallenge
  if (rawOpaque !== undefined && rawOpaque !== null) {
    if (typeof rawOpaque === 'string') {
      challengeInput = {
        ...restChallenge,
        ...(isStringRecord(rawMeta) ? { meta: rawMeta } : {}),
        opaque: rawOpaque,
      }
    } else {
      if (!isStringRecord(rawOpaque)) return undefined
      challengeInput = {
        ...restChallenge,
        meta: isStringRecord(rawMeta) ? rawMeta : rawOpaque,
        opaque: PaymentRequest.serialize(rawOpaque),
      }
    }
  } else if (rawMeta !== undefined && rawMeta !== null) {
    if (isStringRecord(rawMeta)) {
      challengeInput = {
        ...restChallenge,
        meta: rawMeta,
        opaque: PaymentRequest.serialize(rawMeta),
      }
    } else {
      try {
        challengeInput = {
          ...restChallenge,
          opaque: PaymentRequest.serialize(rawMeta as Record<string, string>),
        }
      } catch {
        return undefined
      }
    }
  }

  const challenge = Challenge.Schema.safeParse(challengeInput)
  if (!challenge.success) return undefined

  return {
    challenge: challenge.data as Challenge.Challenge,
    payload: value.payload,
    ...(typeof value.source === 'string' && value.source.length > 0
      ? { source: value.source }
      : {}),
  }
}

function formatAttachedCredential(credential: Credential.Credential): string {
  try {
    return Credential.serialize(credential)
  } catch {
    try {
      return JSON.stringify(credential)
    } catch {
      return ''
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (!isRecord(value)) return false
  return Object.values(value).every((entry) => typeof entry === 'string')
}

/** Associates an explicitly verified HTTP origin with credential creation. */
export function attachOrigin(parameters: object, origin: string): void {
  origins.set(parameters, origin)
}

/** Returns the authorized origin for direct or fetch-owned credential creation. */
export function getOrigin(parameters: object): string | undefined {
  return origins.get(parameters) ?? attempts.get(parameters)?.origin
}

/**
 * Associates the resource a credential pays for (the request URL without its fragment) with
 * credential creation.
 */
export function attachResource(parameters: object, resource: string): void {
  resources.set(parameters, resource)
}

/** Returns the resource a credential pays for, when its caller named one. */
export function getResource(parameters: object): string | undefined {
  return resources.get(parameters)
}

/** The resource (origin, path and query) of a request URL, without its fragment. */
export function resourceOf(url: URL): string {
  return `${url.origin}${url.pathname}${url.search}`
}
