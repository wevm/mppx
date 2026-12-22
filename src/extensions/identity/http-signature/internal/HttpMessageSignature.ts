import { Base64 } from 'ox'
import {
  isInnerList,
  parseDictionary,
  serializeItem,
  serializeDictionary,
  serializeInnerList,
  serializeParameters,
} from 'structured-headers'
import type { BareItem, Dictionary, InnerList, Item } from 'structured-headers'

import * as SigningContextInternal from '../../../../identity/internal/SigningContext.js'
import { constantTimeEqual } from '../../../../internal/constantTimeEqual.js'
import type { MaybePromise } from '../../../../internal/types.js'
import * as RequestBody from '../../../../server/internal/requestBody.js'
import * as RequestLine from '../../../../server/internal/requestLine.js'
import * as Store from '../../../../Store.js'
import { Algorithms, Headers as SignatureHeaders } from '../Constants.js'
import type { KeyResolver, SignatureAlgorithm, SigningContext, SigningKey } from '../Types.js'
import * as Signer from './Signer.js'

/** RFC 9421 constants used by identity signature profiles. */
export const Constants = {
  /** Derived request components supported by this narrow request profile. */
  components: {
    /** The target host and non-default port. */
    authority: '@authority',
    /** The RFC 9530 `Content-Digest` request header, checked against the body. */
    contentDigest: 'content-digest',
    /**
     * The case-sensitive HTTP request method. Verified as received where a Node adapter
     * (`Mppx.toNodeListener`, Express) passes it on; elsewhere as Fetch reports it, which
     * uppercases the standard methods (`get` becomes `GET`).
     */
    method: '@method',
    /**
     * The request target's path without its query string. Verified as received where a Node
     * adapter passes it on; elsewhere from the WHATWG-parsed request URL.
     */
    path: '@path',
    /**
     * The query string, including the leading `?`, or `?` when absent. Verified as received where
     * a Node adapter (`Mppx.toNodeListener`, Express) passes it on. Elsewhere it is read from the
     * WHATWG-parsed request URL, which percent-encodes characters such as `'` (`?q='` becomes
     * `?q=%27`) and keeps other escapes as sent.
     */
    query: '@query',
    /** The lowercased request URL scheme without its trailing colon. */
    scheme: '@scheme',
    /** The lowercased `Signature-Agent` request header. */
    signatureAgent: 'signature-agent',
    /** The signature's canonicalized covered-components and parameters. */
    signatureParams: '@signature-params',
  },
} as const

const algorithmDescriptors = {
  [Algorithms.ed25519]: {
    hash: undefined,
    keyAlgorithm: 'Ed25519',
    namedCurve: undefined,
    webCryptoAlgorithm: 'Ed25519',
  },
  [Algorithms.ecdsaP256Sha256]: {
    hash: undefined,
    keyAlgorithm: 'ECDSA',
    namedCurve: 'P-256',
    webCryptoAlgorithm: { name: 'ECDSA', hash: 'SHA-256' },
  },
  [Algorithms.ecdsaP384Sha384]: {
    hash: undefined,
    keyAlgorithm: 'ECDSA',
    namedCurve: 'P-384',
    webCryptoAlgorithm: { name: 'ECDSA', hash: 'SHA-384' },
  },
  [Algorithms.rsaPssSha512]: {
    hash: 'SHA-512',
    keyAlgorithm: 'RSA-PSS',
    namedCurve: undefined,
    webCryptoAlgorithm: { name: 'RSA-PSS', saltLength: 64 },
  },
} as const satisfies Record<
  SignatureAlgorithm,
  {
    hash: string | undefined
    keyAlgorithm: string
    namedCurve: string | undefined
    webCryptoAlgorithm: AlgorithmIdentifier | RsaPssParams | EcdsaParams
  }
>

/** A covered HTTP message component and its RFC 9421 component parameters. */
export type Component = {
  /** Derived component identifier or lowercased HTTP field name. */
  id: string
  /** Parameters that qualify the component, such as `;key="agent"`. */
  parameters?: ReadonlyMap<string, BareItem> | undefined
}

/** Input accepted by signers; bare strings denote unparameterized components. */
export type ComponentInput = string | Component

export type SignatureInput = {
  algorithm: SignatureAlgorithm
  components: readonly Component[]
  created: number
  expires: number
  keyId: string
  label: string
  nonce: string
  parameters: ReadonlyMap<string, BareItem>
  tag: string
}

/** Result of validating one supported RFC 9421 signature. */
export type VerificationResult =
  | { status: 'absent' }
  | { status: 'invalid'; reason: string }
  | { status: 'unverified'; reason: string }
  | { status: 'verified'; input: SignatureInput }

/** Signs a request using the configured RFC 9421-derived component list. */
export async function sign(
  request: Request,
  options: {
    components: readonly ComponentInput[]
    expiresIn?: number | undefined
    keyId: string
    key: SigningKey
    label: string
    context?: SigningContext | undefined
    tag: string
  },
): Promise<Request> {
  const context = options.context ?? SigningContextInternal.create()
  const created = context.created
  const expires = created + (options.expiresIn ?? 60)
  const signer = Signer.resolve(options.key)
  const algorithm = signer.algorithm
  const parameters = new Map<string, BareItem>([
    ['created', created],
    ['expires', expires],
    ['keyid', options.keyId],
    ['alg', algorithm],
    ['nonce', context.nonce],
    ['tag', options.tag],
  ])
  const input: SignatureInput = {
    algorithm,
    components: options.components.map(toComponent),
    created,
    expires,
    keyId: options.keyId,
    label: options.label,
    nonce: context.nonce,
    parameters,
    tag: options.tag,
  }
  for (const component of input.components) {
    const reason = unsupportedParameters(component)
    if (reason) throw new Error(reason)
  }
  if (!hasValidComponents(input.components))
    throw new Error('Covered components must be unique and must not include "@signature-params".')
  // Check the existing signatures first, so a request this refuses never reaches a remote signer.
  const headers = new Headers(request.headers)
  const inputs = parseHeaderDictionary(headers, SignatureHeaders.signatureInput)
  const signatures = parseHeaderDictionary(headers, SignatureHeaders.signature)
  if (!haveSameKeys(inputs, signatures))
    throw new Error('Signature-Input and Signature must contain the same labels.')
  if (inputs.has(input.label) || signatures.has(input.label))
    throw new Error(`HTTP message signature label "${input.label}" already exists.`)
  // `new Request(request)` below throws on a read or locked body: refuse it before signing.
  if (request.bodyUsed || request.body?.locked)
    throw new TypeError('Cannot sign a request whose body has already been read or is locked.')
  inputs.set(input.label, toInnerList(input))
  // Serializing validates the label and parameters before the signer is called.
  const signatureInput = serializeDictionary(inputs)
  // The components of the request this returns, as Fetch will send it: a request line a Node
  // adapter received for the input is not what goes out.
  const bytes = encode(signatureBase(request, input))
  const signature = (await signer.sign(bytes)).buffer
  signatures.set(input.label, [signature, new Map()])
  headers.set(SignatureHeaders.signatureInput, signatureInput)
  headers.set(SignatureHeaders.signature, serializeDictionary(signatures))
  return new Request(request, { headers })
}

/** Verifies a request signature, its lifetime, and optionally its nonce. */
export async function verify(
  request: Request,
  options: {
    keyResolver: KeyResolver
    maxAge: number
    /** Seconds a signer's clock may differ from this one. @default 0 */
    clockSkew?: number | undefined
    nonceNamespace: string
    /**
     * Whether a nonce is single-use per key ID (`'key'`) or across every key in the namespace
     * (`'namespace'`). @default 'key'
     */
    nonceScope?: 'key' | 'namespace' | undefined
    nonceStore: Store.AtomicStore
    requiredComponents: readonly string[]
    tag: string | readonly string[]
    /** Rejects a request carrying more than one signature with an expected tag. @default false */
    unique?: boolean | undefined
    /** Algorithms this profile accepts. @default every algorithm in {@link Algorithms} */
    algorithms?: readonly SignatureAlgorithm[] | undefined
    validate?: ((input: SignatureInput, request: Request) => string | undefined) | undefined
    validateKey?:
      | ((
          key: CryptoKey,
          input: SignatureInput,
          request: Request,
        ) => MaybePromise<string | undefined>)
      | undefined
  },
): Promise<VerificationResult> {
  const parsed = parse(request, options.tag, options.unique ?? false)
  if (!parsed) return { status: 'absent' }
  if (parsed.reason) return { status: 'invalid', reason: parsed.reason }
  if (!parsed.input || !parsed.signature)
    return { status: 'invalid', reason: 'The HTTP message signature is malformed.' }
  const { input, signature } = parsed
  if (options.algorithms && !options.algorithms.includes(input.algorithm))
    return { status: 'invalid', reason: 'The signature algorithm is not supported.' }

  if (!options.requiredComponents.every((component) => hasComponent(input.components, component)))
    return {
      status: 'invalid',
      reason: 'The signature does not cover the required request components.',
    }
  const skew = options.clockSkew ?? 0
  const now = Math.floor(Date.now() / 1000)
  if (
    input.created > now + skew ||
    input.expires <= now - skew ||
    input.expires - input.created > options.maxAge
  )
    return { status: 'invalid', reason: 'The signature is expired or has an invalid lifetime.' }
  if (options.validate) {
    const reason = options.validate(input, request)
    if (reason) return { status: 'invalid', reason }
  }
  let key: CryptoKey | undefined
  try {
    key = await options.keyResolver({
      algorithm: input.algorithm,
      keyId: input.keyId,
      request,
    })
  } catch {
    return { status: 'unverified', reason: 'The public key could not be resolved.' }
  }
  if (!key)
    return {
      status: 'unverified',
      reason: 'No public key is available for the signature key ID.',
    }
  if (!keySupportsAlgorithm(key, input.algorithm))
    return {
      status: 'invalid',
      reason: 'The public key does not support the signature algorithm.',
    }
  if (options.validateKey) {
    const reason = await options.validateKey(key, input, request)
    if (reason) return { status: 'invalid', reason }
  }
  let valid: boolean
  try {
    valid = await crypto.subtle.verify(
      webCryptoAlgorithm(input.algorithm),
      key,
      toArrayBuffer(signature),
      toArrayBuffer(encode(signatureBase(request, input, RequestLine.get(request)))),
    )
  } catch {
    valid = false
  }
  if (!valid) return { status: 'invalid', reason: 'The HTTP message signature is invalid.' }
  const { nonceNamespace: namespace, nonceScope: scope, nonceStore: store } = options
  let digests: readonly ExpectedDigest[] | undefined
  if (hasComponent(input.components, Constants.components.contentDigest)) {
    // A digest is checked only when the whole field is signed: covering one member (`;key=`)
    // would let an unsigned member stand in for it.
    if (!coversWholeField(input.components, Constants.components.contentDigest))
      return {
        status: 'invalid',
        reason: 'The signature must cover the whole Content-Digest field.',
      }
    const parsedDigests = expectedDigests(request)
    if (typeof parsedDigests === 'string') return { status: 'invalid', reason: parsedDigests }
    digests = parsedDigests
    // A body the server consumed or replaced cannot prove the digest: that is a server
    // configuration error, so it is not answered as an invalid signature.
    const unavailable =
      RequestBody.unavailable(request) ??
      (request.bodyUsed || request.body?.locked
        ? 'The request body was already read before mppx.'
        : undefined)
    if (unavailable)
      throw new TypeError(`A signature covering Content-Digest cannot be checked: ${unavailable}`)
  }
  // Held for as long as the skewed lifetime check could still accept the signature.
  const expires = (input.expires + skew) * 1000
  // With a store that releases owned claims, a digest-bound nonce is claimed before the body is
  // read, so a spent or concurrently checked signature never buffers or hashes a body, and
  // released when the body does not match, so a wrong body does not spend the nonce.
  const owner = digests && canRelease(store) ? crypto.randomUUID() : undefined
  if (digests && owner === undefined) {
    // Only an early exit for a nonce already used: the claim below decides, so a failed read
    // falls through to it.
    try {
      if (await isNonceClaimed(store, namespace, scope, input))
        return { status: 'invalid', reason: 'The signature nonce has already been used.' }
    } catch {}
    const reason = await checkContentDigest(request, digests)
    if (reason) return { status: 'invalid', reason }
  }
  try {
    if (!(await claimNonce(store, namespace, scope, input, expires, owner)))
      return { status: 'invalid', reason: 'The signature nonce has already been used.' }
  } catch {
    if (owner !== undefined) await releaseNonce(store, namespace, scope, input, owner)
    return { status: 'unverified', reason: 'Replay protection is unavailable.' }
  }
  if (digests && owner !== undefined) {
    const reason = await checkContentDigest(request, digests)
    if (reason) {
      await releaseNonce(store, namespace, scope, input, owner)
      return { status: 'invalid', reason }
    }
  }
  if (input.expires <= Math.floor(Date.now() / 1000) - skew)
    return { status: 'invalid', reason: 'The signature has expired.' }
  return { status: 'verified', input }
}

/**
 * Claims a signature's nonce. A namespace-wide claim also claims the per-key ID entry, so a
 * verifier that still claims per key (an earlier release, mid-deploy) refuses a nonce this one
 * accepted, and this one refuses a nonce such a verifier accepted.
 *
 * The namespace-wide entry is claimed first, so of two concurrent copies only the one that wins
 * it goes on to claim the per-key entry. Its nonce is percent-encoded, so the key has a single
 * `:` and never equals a per-key entry (`<namespace>:<keyId>:<nonce>`).
 */
async function claimNonce(
  store: Store.AtomicStore,
  namespace: string,
  scope: 'key' | 'namespace' | undefined,
  input: SignatureInput,
  expires: number,
  owner?: string | undefined,
): Promise<boolean> {
  for (const key of nonceKeys(namespace, scope, input))
    if (!(await Store.tryClaim(store, key, expires, owner))) return false
  return true
}

/**
 * Releases a nonce's claims that `owner` holds, leaving any other claim. A release that fails
 * leaves the nonce spent until it expires, which only refuses the signature.
 */
async function releaseNonce(
  store: Store.AtomicStore,
  namespace: string,
  scope: 'key' | 'namespace' | undefined,
  input: SignatureInput,
  owner: string,
): Promise<void> {
  // Per-key entry first: while the namespace-wide one is held, no other copy can claim it.
  for (const key of nonceKeys(namespace, scope, input).reverse())
    await Store.releaseClaim(store, key, owner).catch(() => {})
}

/**
 * Whether a store releases owned claims: it has an atomic `releaseClaim`, or claims through
 * `update` (see {@link Store.tryClaim}).
 */
function canRelease(store: Store.AtomicStore): boolean {
  return typeof store.releaseClaim === 'function' || typeof store.tryClaim !== 'function'
}

/** The store keys a nonce claims, in the order they are claimed. */
function nonceKeys(
  namespace: string,
  scope: 'key' | 'namespace' | undefined,
  input: SignatureInput,
): string[] {
  const perKey = `${namespace}:${input.keyId}:${input.nonce}`
  if (scope !== 'namespace') return [perKey]
  return [`${namespace}:${encodeURIComponent(input.nonce)}`, perKey]
}

/**
 * Whether a nonce is already claimed, read without claiming it. Only an early exit for stores
 * that cannot release owned claims: the claim in {@link claimNonce} still decides. A store whose
 * claims `get` cannot read reports `false`.
 */
async function isNonceClaimed(
  store: Store.AtomicStore,
  namespace: string,
  scope: 'key' | 'namespace' | undefined,
  input: SignatureInput,
): Promise<boolean> {
  for (const key of nonceKeys(namespace, scope, input)) {
    const current = (await store.get(key)) as { expires?: unknown; type?: unknown } | null
    if (current === null) continue
    // Mirrors Store.tryClaim: an expired replay marker is free; any other value is taken.
    const expired =
      current?.type === 'mppx:replay' &&
      typeof current.expires === 'number' &&
      current.expires <= Date.now()
    if (!expired) return true
  }
  return false
}

function parse(
  request: Request,
  expectedTag: string | readonly string[],
  unique: boolean,
): { input?: SignatureInput; reason?: string; signature?: Uint8Array } | undefined {
  const inputHeader = request.headers.get(SignatureHeaders.signatureInput)
  const signatureHeader = request.headers.get(SignatureHeaders.signature)
  if (!inputHeader && !signatureHeader) return undefined
  if (!inputHeader || !signatureHeader)
    return { reason: 'Signature-Input and Signature must both be provided.' }
  let inputs: Dictionary
  let signatures: Dictionary
  try {
    inputs = parseDictionary(inputHeader)
    signatures = parseDictionary(signatureHeader)
  } catch {
    return { reason: 'The HTTP message signature is malformed.' }
  }
  if (!haveSameKeys(inputs, signatures))
    return { reason: 'Signature-Input and Signature do not contain the same labels.' }
  const tags = new Set(typeof expectedTag === 'string' ? [expectedTag] : expectedTag)
  if (unique && [...inputs.values()].filter((entry) => hasExpectedTag(entry, tags)).length > 1)
    return { reason: 'More than one matching HTTP message signature was provided.' }
  for (const [label, entry] of inputs) {
    if (!hasExpectedTag(entry, tags)) continue
    const input = toSignatureInput(label, entry)
    if (!input) return { reason: 'The HTTP message signature is malformed.' }
    const signature = signatures.get(label)
    if (!signature || isInnerList(signature) || !(signature[0] instanceof ArrayBuffer))
      return { reason: 'No matching HTTP message signature was provided.' }
    return { input, signature: new Uint8Array(signature[0]) }
  }
  return undefined
}

function serializeInput(input: SignatureInput): string {
  return serializeInnerList(toInnerList(input))
}

function toInnerList(input: SignatureInput): InnerList {
  const components: InnerList[0] = input.components.map((component) => [
    component.id,
    new Map(component.parameters),
  ])
  return [components, new Map(input.parameters)]
}

function toSignatureInput(label: string, entry: unknown): SignatureInput | undefined {
  const innerList = entry as InnerList
  if (!isInnerList(innerList)) return undefined
  const [componentEntries, parameters] = innerList
  if (
    !componentEntries.length ||
    !componentEntries.every(([component]) => typeof component === 'string')
  )
    return undefined
  const components = componentEntries.map(([id, parameters]) => ({
    id: id as string,
    parameters,
  }))
  if (!hasValidComponents(components)) return undefined
  const created = parameters.get('created')
  const expires = parameters.get('expires')
  const algorithm = parameters.get('alg')
  const keyId = parameters.get('keyid')
  const nonce = parameters.get('nonce')
  const tag = parameters.get('tag')
  if (
    !isInteger(created) ||
    !isInteger(expires) ||
    !isSignatureAlgorithm(algorithm) ||
    typeof keyId !== 'string' ||
    typeof nonce !== 'string' ||
    typeof tag !== 'string'
  )
    return undefined
  return {
    algorithm,
    components,
    created,
    expires,
    keyId,
    label,
    nonce,
    parameters,
    tag,
  }
}

function isInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
}

function isSignatureAlgorithm(value: unknown): value is SignatureAlgorithm {
  return typeof value === 'string' && Object.hasOwn(algorithmDescriptors, value)
}

function keySupportsAlgorithm(key: CryptoKey, algorithm: SignatureAlgorithm): boolean {
  const { hash, keyAlgorithm, namedCurve } = algorithmDescriptors[algorithm]
  return (
    key.algorithm.name === keyAlgorithm &&
    (!hash || (key.algorithm as RsaHashedKeyAlgorithm).hash.name === hash) &&
    (!namedCurve || (key.algorithm as EcKeyAlgorithm).namedCurve === namedCurve)
  )
}

function webCryptoAlgorithm(
  algorithm: SignatureAlgorithm,
): AlgorithmIdentifier | RsaPssParams | EcdsaParams {
  return algorithmDescriptors[algorithm].webCryptoAlgorithm
}

/**
 * Builds the signature base. `line` is the request line a Node adapter received, read for
 * `@method`, `@path` and `@query` in place of the Fetch-normalized values; only verification
 * passes it.
 */
function signatureBase(
  request: Request,
  input: SignatureInput,
  line?: ReturnType<typeof RequestLine.get>,
): string {
  const lines = input.components.map(
    (component) => `${serializeComponent(component)}: ${componentValue(request, component, line)}`,
  )
  lines.push(`"${Constants.components.signatureParams}": ${serializeInput(input)}`)
  return lines.join('\n')
}

/**
 * Why a component's parameters are unsupported, if they are: derived components take none, and
 * a field takes only `key`. {@link componentValue} refuses the same components when it reads them.
 */
function unsupportedParameters({ id, parameters }: Component): string | undefined {
  if (!parameters?.size) return undefined
  if (id.startsWith('@')) return `Unsupported parameters for "${id}".`
  if (parameters.size !== 1 || typeof parameters.get('key') !== 'string')
    return `Unsupported parameters for signed HTTP header "${id}".`
  return undefined
}

function componentValue(
  request: Request,
  component: Component,
  line: ReturnType<typeof RequestLine.get>,
): string {
  const url = new URL(request.url)
  if (component.id === Constants.components.method) {
    if (component.parameters?.size) throw new Error('Unsupported parameters for "@method".')
    return line?.method ?? request.method
  }
  if (component.id === Constants.components.authority) {
    if (component.parameters?.size) throw new Error('Unsupported parameters for "@authority".')
    return url.host
  }
  if (component.id === Constants.components.path) {
    if (component.parameters?.size) throw new Error('Unsupported parameters for "@path".')
    return line?.path ?? url.pathname
  }
  if (component.id === Constants.components.query) {
    if (component.parameters?.size) throw new Error('Unsupported parameters for "@query".')
    return line?.query ?? (url.search || '?')
  }
  if (component.id === Constants.components.scheme) {
    if (component.parameters?.size) throw new Error('Unsupported parameters for "@scheme".')
    return url.protocol.slice(0, -1)
  }
  if (component.parameters?.size)
    return componentDictionaryValue(request, component.id, component.parameters)
  const value = request.headers.get(component.id)
  if (value === null) throw new Error(`Missing signed HTTP header "${component.id}".`)
  // RFC 9421 signs the serialized field value, not a Unicode-normalized string.
  if (!/^[\x20-\x7e]*$/.test(value))
    throw new Error(`Signed HTTP header "${component.id}" is not ASCII.`)
  return value
}

function componentDictionaryValue(
  request: Request,
  component: string,
  parameters: ReadonlyMap<string, BareItem>,
): string {
  const key = parameters.get('key')
  if (typeof key !== 'string' || parameters.size !== 1)
    throw new Error(`Unsupported parameters for signed HTTP header "${component}".`)
  const value = request.headers.get(component)
  if (value === null) throw new Error(`Missing signed HTTP header "${component}".`)
  let dictionary: Dictionary
  try {
    dictionary = parseDictionary(value)
  } catch {
    throw new Error(`Signed HTTP header "${component}" is not a structured dictionary.`)
  }
  const member = dictionary.get(key)
  if (!member || isInnerList(member))
    throw new Error(`Signed HTTP header "${component}" has no member "${key}".`)
  return serializeItem(member)
}

function hasComponent(components: readonly Component[], expected: string): boolean {
  return components.some((component) => component.id === expected)
}

function haveSameKeys(left: Dictionary, right: Dictionary): boolean {
  return left.size === right.size && [...left.keys()].every((key) => right.has(key))
}

function hasExpectedTag(entry: unknown, tags: ReadonlySet<string>): boolean {
  const value = entry as Item | InnerList
  if (!isInnerList(value)) return false
  const tag = value[1].get('tag')
  return typeof tag === 'string' && tags.has(tag)
}

/** Whether `id` is covered without parameters, so its whole field value is signed. */
export function coversWholeField(components: readonly Component[], id: string): boolean {
  return components.some((component) => component.id === id && !component.parameters?.size)
}

/**
 * RFC 9421 §2.5: each component is covered at most once, and never `@signature-params`.
 *
 * This runs before any key lookup, so it compares components by identifier and their one
 * supported `key` parameter rather than serializing parameters. Components with any other
 * parameters are refused here, as the signature base refuses them later.
 */
function hasValidComponents(components: readonly Component[]): boolean {
  const seen = new Set<string>()
  for (const { id, parameters } of components) {
    if (id === Constants.components.signatureParams) return false
    let identifier = id
    if (parameters?.size) {
      const key = parameters.get('key')
      if (parameters.size !== 1 || typeof key !== 'string') return false
      // Identifiers and keys are printable ASCII, so a newline separates them unambiguously.
      identifier = `${id}\n${key}`
    }
    if (seen.has(identifier)) return false
    seen.add(identifier)
  }
  return true
}

function serializeComponent(component: Component): string {
  return `"${component.id}"${component.parameters?.size ? serializeParameters(new Map(component.parameters)) : ''}`
}

function toComponent(component: ComponentInput): Component {
  return typeof component === 'string'
    ? { id: component }
    : { id: component.id, parameters: component.parameters && new Map(component.parameters) }
}

function parseHeaderDictionary(headers: Headers, name: string): Dictionary {
  const value = headers.get(name)
  if (!value) return new Map()
  try {
    return parseDictionary(value)
  } catch {
    throw new Error(`HTTP header "${name}" is not a structured dictionary.`)
  }
}

/** RFC 9530 digest algorithms this verifier checks, by their `Content-Digest` key. */
const digestAlgorithms = { 'sha-256': 'SHA-256', 'sha-512': 'SHA-512' } as const

/**
 * Returns a request with an RFC 9530 `sha-256` `Content-Digest` of its body, so a signature can
 * cover it. A request that already has the header is returned unchanged.
 */
export async function withContentDigest(request: Request): Promise<Request> {
  if (request.headers.has('content-digest')) return request
  if (request.bodyUsed || request.body?.locked)
    throw new TypeError('Cannot digest a request whose body has already been read or is locked.')
  const digest = await crypto.subtle.digest('SHA-256', await request.clone().arrayBuffer())
  const headers = new Headers(request.headers)
  headers.set('Content-Digest', `sha-256=:${Base64.fromBytes(new Uint8Array(digest))}:`)
  return new Request(request, { headers })
}

/** A supported digest from a `Content-Digest` header, by its Web Crypto algorithm. */
type ExpectedDigest = { algorithm: string; value: Uint8Array }

/**
 * Reads the supported digests of a request's `Content-Digest` header, without its body. Returns
 * the reason the header cannot be checked when it is malformed or has no supported digest.
 */
function expectedDigests(request: Request): readonly ExpectedDigest[] | string {
  let digests: Dictionary
  try {
    digests = parseDictionary(request.headers.get('content-digest') ?? '')
  } catch {
    return 'The Content-Digest header is malformed.'
  }
  const expected: ExpectedDigest[] = []
  for (const [key, algorithm] of Object.entries(digestAlgorithms)) {
    const member = digests.get(key)
    if (!member) continue
    if (isInnerList(member) || !(member[0] instanceof ArrayBuffer))
      return 'The Content-Digest header is malformed.'
    expected.push({ algorithm, value: new Uint8Array(member[0]) })
  }
  if (!expected.length) return 'The Content-Digest header has no supported digest.'
  return expected
}

/**
 * Checks a request body against the digests of its covered `Content-Digest`: every supported
 * digest present must match. Returns the reason it fails, or `undefined`.
 */
async function checkContentDigest(
  request: Request,
  expected: readonly ExpectedDigest[],
): Promise<string | undefined> {
  let body: ArrayBuffer
  try {
    body = await request.clone().arrayBuffer()
  } catch {
    return 'The request body could not be read to check its Content-Digest.'
  }
  for (const { algorithm, value } of expected) {
    const actual = new Uint8Array(await crypto.subtle.digest(algorithm, body))
    if (!constantTimeEqual(Base64.fromBytes(actual), Base64.fromBytes(value)))
      return 'The Content-Digest does not match the request body.'
  }
  return undefined
}

function encode(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

function toArrayBuffer(value: Uint8Array): ArrayBuffer {
  return Uint8Array.from(value).buffer
}
