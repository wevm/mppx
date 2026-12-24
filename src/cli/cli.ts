import { once } from 'node:events'
import * as fs from 'node:fs'
import { createRequire } from 'node:module'
import * as path from 'node:path'

import { Cli, Errors, z } from 'incur'
import { Base64 } from 'ox'
import { type Address, createClient, http, isAddress } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { tempo as tempoMainnet } from 'viem/tempo/chains'

import * as Challenge from '../Challenge.js'
import {
  bufferErrorBody,
  hasPaymentCredential,
  normalizeHeaders,
  paymentExpiredType,
  paymentOutcomeUnknownType,
  responseProblemType,
} from '../client/internal/Fetch.js'
import * as MethodResponse from '../client/internal/MethodResponse.js'
import * as PaymentLifecycle from '../client/internal/PaymentLifecycle.js'
import * as ProofRealm from '../client/internal/ProofRealm.js'
import { mpp as mppProtocol } from '../client/internal/protocols/Mpp.js'
import { x402 as x402Protocol } from '../client/internal/protocols/X402.js'
import * as Mppx from '../client/Mppx.js'
import * as Transport from '../client/Transport.js'
import * as Constants from '../Constants.js'
import * as Credential from '../Credential.js'
import { validate as validateDiscovery } from '../discovery/Validate.js'
import { LegacyUnicodeEscapedChallengeError } from '../Errors.js'
import type * as Method from '../Method.js'
import { stripePreviewVersion } from '../stripe/internal/constants.js'
import { isTempoSessionChallenge } from '../tempo/session/client/Transports.js'
import * as x402_ChallengeBrand from '../x402/internal/ChallengeBrand.js'
import * as x402_Header from '../x402/internal/Header.js'
import * as x402_Types from '../x402/internal/Types.js'
import { createDefaultStore, createKeychain, resolveAccountName } from './account.js'
import { detectAgent } from './agent.js'
import {
  assertSamePaymentRequest,
  flattenConfigMethods,
  loadConfig,
  preparePayment,
  resolveAcceptPayment,
  selectChallenge,
} from './internal.js'
import type { Plugin } from './plugins/plugin.js'
import {
  orderTempoChargeChallengesByBalance,
  readTempoKeystore,
  resolveTempoAccount,
} from './plugins/tempo.js'
import sessions, { sessionCommandError } from './sessions/commands.js'
import { runPersistentSessionRequest } from './sessions/request.js'
import { createSessionRegistry } from './sessions/store.js'
import * as StripeCli from './stripe.js'
import {
  chainName,
  confirm,
  decodeMemo,
  fetchBalanceLines,
  fmtBalance,
  fmtChallengeValue,
  fmtProblemValue,
  fmtRequestValue,
  isTempoAccount,
  link,
  parseMethodOpts,
  pc,
  printRequestHeaders,
  printResponseHeaders,
  prompt,
  resolveChain,
  resolveFundingNetwork,
  resolveRpcUrl,
} from './utils.js'
import validate from './validate/index.js'
import inspect from './validate/inspect.js'

declare const __MPPX_CLI_VERSION__: string

const version =
  typeof __MPPX_CLI_VERSION__ === 'string'
    ? __MPPX_CLI_VERSION__
    : (createRequire(import.meta.url)('../../package.json') as { version: string }).version

const accountSummarySchema = z.object({
  address: z.string(),
  isDefault: z.boolean().optional(),
  name: z.string(),
  source: z.string().optional(),
})

const accountViewSchema = z.object({
  address: z.string(),
  balances: z.array(z.string()).optional(),
  name: z.string(),
  type: z.string().optional(),
})

const discoveryIssueSchema = z.object({
  message: z.string(),
  path: z.string(),
  severity: z.string(),
})

const serviceSummarySchema = z.object({
  description: z.string().optional(),
  id: z.string(),
  name: z.string().optional(),
  paidEndpoints: z.number(),
  status: z.string().optional(),
  url: z.string().optional(),
})

const serviceEndpointSchema = z.object({
  description: z.string().optional(),
  method: z.string(),
  path: z.string(),
  payment: z.unknown().optional(),
})

const servicesRegistryUrl = 'https://mpp.dev/api/services'

function shouldReturnStructured(c: { format: string; formatExplicit: boolean }) {
  return c.format === 'json' && c.formatExplicit
}

function outputResult<Data>(
  c: { format: string; formatExplicit: boolean; ok: (data: Data) => never },
  data: Data,
  print: () => void,
): Data {
  if (shouldReturnStructured(c)) return c.ok(data)
  print()
  return undefined as unknown as Data
}

async function writeResponseBody(response: Response) {
  if (!response.body) return
  const reader = response.body.getReader()
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!process.stdout.write(Buffer.from(value))) await once(process.stdout, 'drain')
    }
  } finally {
    reader.releaseLock()
  }
}

function canReadCommandStdin() {
  if (process.stdin.isTTY !== false) return false
  return process.stdin.listenerCount('data') === 0 && process.stdin.listenerCount('readable') === 0
}

type ServiceRegistryService = Record<string, unknown>
type ServiceRegistryEndpoint = Record<string, unknown>

function getString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function getEndpoints(service: ServiceRegistryService): ServiceRegistryEndpoint[] {
  return Array.isArray(service.endpoints)
    ? service.endpoints.filter(
        (endpoint): endpoint is ServiceRegistryEndpoint =>
          typeof endpoint === 'object' && endpoint !== null,
      )
    : []
}

function summarizeService(service: ServiceRegistryService) {
  const endpoints = getEndpoints(service)
  return {
    ...(getString(service.description) ? { description: getString(service.description) } : {}),
    id: getString(service.id) ?? getString(service.name) ?? 'unknown',
    ...(getString(service.name) ? { name: getString(service.name) } : {}),
    paidEndpoints: endpoints.filter((endpoint) => endpoint.payment).length,
    ...(getString(service.status) ? { status: getString(service.status) } : {}),
    ...(getString(service.serviceUrl) || getString(service.url)
      ? { url: getString(service.serviceUrl) ?? getString(service.url) }
      : {}),
  }
}

function summarizeEndpoint(endpoint: ServiceRegistryEndpoint) {
  return {
    ...(getString(endpoint.description) ? { description: getString(endpoint.description) } : {}),
    method: getString(endpoint.method) ?? 'GET',
    path: getString(endpoint.path) ?? '/',
    ...(endpoint.payment !== undefined ? { payment: endpoint.payment } : {}),
  }
}

function formatPayment(payment: unknown): string {
  if (!payment) return 'free'
  if (typeof payment !== 'object') return String(payment)
  const p = payment as Record<string, unknown>
  const amount = getString(p.amount)
  const currency = getString(p.currency)
  const method = getString(p.method)
  const intent = getString(p.intent)
  return [amount, currency, method && intent ? `${method}/${intent}` : (method ?? intent)]
    .filter(Boolean)
    .join(' ')
}

/** Returns the asset identifier used by a native MPP or x402 challenge. */
function offeredCurrency(challenge: Challenge.Challenge): unknown {
  return challenge.request.currency ?? challenge.request.asset
}

function filterChallengesByCurrency(
  challenges: readonly Challenge.Challenge[],
  currency: string | undefined,
): Challenge.Challenge[] {
  if (!currency) return [...challenges]
  const normalized = currency.toLowerCase()
  return challenges.filter((challenge) => {
    const offered = offeredCurrency(challenge)
    return typeof offered === 'string' && offered.toLowerCase() === normalized
  })
}

/** Payment protocol selected by the command line. */
type ProtocolOption = 'auto' | 'mpp' | 'x402'

/**
 * Reads the challenges allowed by the selected protocol.
 *
 * Automatic mode preserves the CLI's native MPP preference and tolerates a malformed x402
 * offer when the same response has a valid MPP challenge. Explicit selection reports malformed
 * offers so callers can diagnose the requested protocol.
 */
async function collectChallenges(
  response: Response,
  protocol: ProtocolOption,
  options: { ignoreX402ResponseUrl?: boolean | undefined } = {},
): Promise<Challenge.Challenge[]> {
  const mpp = () => mppProtocol().getChallenges(response)
  const x402 = () =>
    x402Protocol().getChallenges(
      options.ignoreX402ResponseUrl
        ? new Response(null, { headers: response.headers, status: response.status })
        : response,
    )
  if (protocol === 'mpp') return mpp()
  if (protocol === 'x402') return x402()

  let mppChallenges: Challenge.Challenge[] = []
  let mppError: unknown
  try {
    mppChallenges = await mpp()
  } catch (error) {
    mppError = error
  }

  let x402Challenges: Challenge.Challenge[] = []
  let x402Error: unknown
  try {
    x402Challenges = await x402()
  } catch (error) {
    x402Error = error
  }
  if (mppChallenges.length || x402Challenges.length) return [...mppChallenges, ...x402Challenges]
  if (mppError) throw mppError
  if (x402Error) throw x402Error
  return []
}

/** Largest 402 body the CLI reads to look for challenges in it. */
const maxChallengeBodyBytes = 1024 * 1024

/**
 * Reads up to `maxBytes` of a response body so the response can be inspected and read again. A
 * longer body is not read further: the returned response streams what was read and then the rest,
 * and `complete` is false.
 */
async function bufferResponse(
  response: Response,
  maxBytes: number,
): Promise<{ complete: boolean; response: Response }> {
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  let complete = true
  if (reader)
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      size += value.byteLength
      if (size > maxBytes) {
        complete = false
        break
      }
    }
  const body = complete
    ? reader
      ? new Blob(chunks as BlobPart[])
      : null
    : new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk)
        },
        async pull(controller) {
          const { done, value } = await reader!.read()
          if (done) controller.close()
          else controller.enqueue(value)
        },
        cancel(reason) {
          return reader!.cancel(reason)
        },
      })
  const buffered = new Response(body, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  })
  Object.defineProperty(buffered, 'url', { value: response.url })
  return { complete, response: buffered }
}

/** Whether a 402's challenges, MPP or x402, include the one a sent credential answered. */
async function reoffersChallenge(
  response: Response,
  key: string | undefined,
  protocol: ProtocolOption,
  options: { ignoreX402ResponseUrl?: boolean | undefined } = {},
): Promise<boolean> {
  if (key === undefined) return false
  const copy = response.clone()
  try {
    const challenges = await collectChallenges(copy, protocol, options)
    return challenges.some((challenge) => answeredChallengeKey(challenge) === key)
  } catch {
    return false
  } finally {
    // An unread copy holds the response's body open, so cancelling the response would wait on it.
    // Not awaited: a branch's cancel settles only once the response's branch is done too.
    void copy.body?.cancel().catch(() => {})
  }
}

/**
 * Identifies the challenge a sent credential answers. A native MPP challenge is its ID, which binds every
 * field that can change what is paid, so display text such as `description` can't make an
 * answered challenge look new. x402 challenges carry synthetic positional IDs, so they are
 * identified by their payment fields instead.
 */
function answeredChallengeKey(challenge: Challenge.Challenge): string {
  if (!x402_ChallengeBrand.is(challenge)) return `mpp:${challenge.id}`
  const { description: _, id: __, request, ...identity } = challenge
  const { description: ___, ...resource } = (request.resource ?? {}) as Record<string, unknown>
  return `x402:${Challenge.serialize({
    ...identity,
    id: '',
    request: { ...request, ...(request.resource ? { resource } : {}) },
  } as Challenge.Challenge)}`
}

/** Returns whether two response URLs share an origin. An unknown URL is treated as the same. */
function isSameOrigin(a: string, b: string): boolean {
  if (!a || !b) return true
  try {
    return new URL(a).origin === new URL(b).origin
  } catch {
    return false
  }
}

/** Most challenge rounds one paid request may take, matching the client's fetch. */
const maxPaymentRounds = 3

/**
 * Returns whether a 402 answering a credential offers a challenge the CLI can pay, so the request
 * continues with a new challenge round instead of failing.
 */
async function hasPayableChallenge(
  response: Response,
  options: {
    config?: Parameters<typeof selectChallenge>[1]
    currency?: string | undefined
    ignoreX402ResponseUrl?: boolean | undefined
    protocol: ProtocolOption
  },
): Promise<boolean> {
  const offered = await collectChallenges(response, options.protocol, {
    ignoreX402ResponseUrl: options.ignoreX402ResponseUrl,
  }).catch(() => [])
  return (
    selectChallenge(filterChallengesByCurrency(offered, options.currency), options.config) !==
    undefined
  )
}

/**
 * Returns the payment the client already broadcast for an MPP `credential` (with its transaction
 * hash when known), or `undefined` when the credential moved no funds before being sent.
 */
function getBroadcastPayment(
  methods: readonly Method.AnyClient[],
  credential: string,
): { transactionHash: string | undefined } | undefined {
  try {
    Credential.deserializeReceived(credential)
  } catch {
    return { transactionHash: undefined }
  }
  const payment = MethodResponse.getAttachedBroadcastPayment(methods, credential)
  return payment ? { transactionHash: payment.transactionHash } : undefined
}

/**
 * Presents the CLI-selected challenge to credential creation without serializing it again.
 *
 * x402 challenges carry non-enumerable protocol provenance that selects `PAYMENT-SIGNATURE`;
 * retaining the original object ensures the signer receives that provenance.
 */
function selectedChallengeTransport(
  challenge: Challenge.Challenge,
): Transport.Transport<RequestInit, Response> {
  return Transport.from({
    name: 'selected-challenge',
    isPaymentRequired: (response) => response.status === 402,
    getChallenges: () => [challenge],
    setCredential: (request) => request,
  })
}

/** Returns a selected challenge as a one-off response for credential overrides. */
function toSelectedChallengeResponse(challenge: Challenge.Challenge, response: Response): Response {
  if (!x402_ChallengeBrand.is(challenge))
    return new Response(null, {
      status: 402,
      headers: { [Constants.Headers.wwwAuthenticate]: Challenge.serialize(challenge) },
    })

  const request = challenge.request as x402_Types.ExactRequest
  if (!request.resource) return response
  return new Response(null, {
    status: 402,
    headers: {
      [x402_Types.paymentRequiredHeader]: x402_Header.encodePaymentRequired({
        accepts: [x402_Types.toPaymentRequirements(request)],
        ...(request.extensions && { extensions: request.extensions }),
        resource: request.resource,
        x402Version: 2,
      }),
    },
  })
}

/** Resolves the actual fetch target and required Host header for a local subdomain. */
function resolveFetchTarget(url: string): { host?: string | undefined; url: string } {
  const { host, hostname, protocol } = new URL(url)
  if (protocol === 'https:') return { url }
  if (!hostname.endsWith('.localhost') || hostname === 'localhost') return { url }
  return { host, url: url.replace(hostname, '127.0.0.1') }
}

type ChallengeRequest = {
  insecureTransport: boolean
  init: RequestInit
  logicalUrl: string
  response: Response
  target: { host?: string | undefined; url: string }
}

/** Follows challenge redirects while retaining the request semantics used at the final URL. */
async function fetchChallengeRequest(
  fetch: typeof globalThis.fetch,
  url: string,
  init: RequestInit,
  follow: boolean,
): Promise<ChallengeRequest> {
  let insecureTransport = false
  let logicalUrl = url
  let target = resolveFetchTarget(logicalUrl)
  let requestInit: RequestInit = {
    ...init,
    redirect: 'manual',
    headers: normalizeHeaders(init.headers),
  }
  if (target.host) setTargetHost(requestInit.headers as Record<string, string>, target.host)

  for (let redirects = 0; redirects <= 20; redirects++) {
    const { protocol, hostname } = new URL(target.url)
    const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(hostname)
    // A cleartext redirect can replace the destination even if the final hop uses TLS.
    insecureTransport ||= protocol !== 'https:' && !(protocol === 'http:' && isLoopback)
    const response = await fetch(target.url, requestInit)
    const location = response.headers.get('location')
    if (!follow || !location || ![301, 302, 303, 307, 308].includes(response.status))
      return { insecureTransport, init: requestInit, logicalUrl, response, target }
    if (redirects === 20) throw new TypeError('Too many redirects')
    await response.body?.cancel().catch(() => {})

    const nextUrl = new URL(location, logicalUrl)
    const currentUrl = new URL(logicalUrl)
    const headers = normalizeHeaders(requestInit.headers)
    if (nextUrl.origin !== currentUrl.origin)
      for (const name of [
        'authorization',
        'cookie',
        'host',
        'proxy-authorization',
        Constants.Headers.paymentAuthorization.toLowerCase(),
        x402_Types.paymentSignatureHeader.toLowerCase(),
        x402_Types.legacyPaymentSignatureHeader.toLowerCase(),
      ])
        for (const key of Object.keys(headers)) if (key.toLowerCase() === name) delete headers[key]

    const method = (requestInit.method ?? (requestInit.body ? 'POST' : 'GET')).toUpperCase()
    const becomesGet =
      (response.status === 303 && method !== 'GET' && method !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && method === 'POST')
    if (becomesGet)
      for (const name of [
        'content-encoding',
        'content-language',
        'content-length',
        'content-location',
        'content-type',
      ])
        for (const key of Object.keys(headers)) if (key.toLowerCase() === name) delete headers[key]

    logicalUrl = nextUrl.href
    target = resolveFetchTarget(logicalUrl)
    if (target.host) setTargetHost(headers, target.host)
    const redirectedInit = { ...requestInit }
    if (becomesGet) {
      delete redirectedInit.body
      redirectedInit.method = 'GET'
    }
    requestInit = {
      ...redirectedInit,
      headers,
      redirect: 'manual',
    }
  }

  throw new TypeError('Too many redirects')
}

/** Resolves a credential retry without allowing an MPP challenge redirect to change origins. */
export function resolveMppCredentialTarget(
  initialUrl: string,
  _initialTarget: { host?: string | undefined; url: string },
  responseUrl: string,
): { host?: string | undefined; url: string } {
  const initial = new URL(initialUrl)
  const response = new URL(responseUrl || initialUrl)

  if (response.origin !== initial.origin) throwUnsafePaymentRedirect(response)
  return resolveFetchTarget(response.href)
}

/** Accepts only the challenge origin or its exact local development transport mapping. */
export function resolveX402CredentialTarget(initialUrl: string, resourceUrl: string) {
  const initial = new URL(initialUrl)
  const resource = new URL(resourceUrl || initialUrl)
  const transport = new URL(resolveFetchTarget(initialUrl).url)
  if (resource.origin !== initial.origin && resource.origin !== transport.origin)
    throwUnsafePaymentRedirect(resource)
  return resolveFetchTarget(resource.href)
}

function throwUnsafePaymentRedirect(target: URL): never {
  throw new Errors.IncurError({
    code: 'UNSAFE_PAYMENT_REDIRECT',
    message: `Refusing to send a payment credential to redirected origin ${target.origin}.`,
    exitCode: 1,
  })
}

/** Replaces a target-specific Host header without forwarding it to another origin. */
function setTargetHost(headers: Record<string, string>, host?: string | undefined): void {
  for (const key of Object.keys(headers)) if (key.toLowerCase() === 'host') delete headers[key]
  if (host) headers.Host = host
}

/** Returns the resource URL that an x402 credential is bound to. */
function x402ResourceUrl(challenge: Challenge.Challenge): string | undefined {
  const resource = (challenge.request as { resource?: { url?: unknown } }).resource
  return typeof resource?.url === 'string' ? resource.url : undefined
}

async function fetchServicesRegistry(): Promise<ServiceRegistryService[]> {
  const url = process.env.MPPX_SERVICES_URL ?? servicesRegistryUrl
  const response = await globalThis.fetch(url)
  if (!response.ok)
    throw new Errors.IncurError({
      code: 'SERVICES_FETCH_FAILED',
      message: `Failed to fetch services registry: HTTP ${response.status}`,
      exitCode: 1,
    })
  const json = (await response.json()) as unknown
  if (
    !json ||
    typeof json !== 'object' ||
    !Array.isArray((json as { services?: unknown }).services)
  )
    throw new Errors.IncurError({
      code: 'SERVICES_INVALID',
      message: 'Services registry response did not contain a services array.',
      exitCode: 1,
    })
  return (json as { services: ServiceRegistryService[] }).services
}

function findService(
  services: ServiceRegistryService[],
  id: string,
): ServiceRegistryService | undefined {
  const needle = id.toLowerCase()
  return services.find((service) => {
    const serviceId = getString(service.id)?.toLowerCase()
    const serviceName = getString(service.name)?.toLowerCase()
    return serviceId === needle || serviceName === needle
  })
}

/** Said when payment-outcome-unknown answered the credential sent and nothing settled it since. */
const paymentOutcomeUnknownMessage =
  'Payment outcome unknown: the payment may still settle. Check it before paying again.'

const cli = Cli.create('mppx', {
  mcp: { tools: { discovery: 'direct' } },
  version,
  description: 'Make HTTP requests with automatic payment handling',
  usage: [{ suffix: '<url> [options]' }],
  args: z.object({
    url: z.string().describe('URL to make request to'),
  }),
  options: z.object({
    account: z.string().optional().describe('Account name (env: MPPX_ACCOUNT)'),
    autoSwap: z.boolean().optional().describe('Auto-swap source tokens into payment currency'),
    config: z.string().optional().describe('Path to config file'),
    confirm: z.boolean().optional().default(false).describe('Show confirmation prompts'),
    currency: z.string().optional().describe('Payment currency/token address to select'),
    data: z.string().optional().describe('Send request body (implies POST unless -X is set)'),
    fail: z.boolean().optional().describe('Fail silently on HTTP errors (exit 22)'),
    header: z.array(z.string()).optional().describe('Add header (repeatable)'),
    include: z.boolean().optional().describe('Include response headers in output'),
    insecure: z
      .boolean()
      .optional()
      .describe('Skip TLS certificate verification (disables payment retries)'),
    jsonBody: z
      .string()
      .optional()
      .describe('Send JSON body (sets Content-Type and Accept, implies POST)'),
    location: z.boolean().optional().describe('Follow redirects'),
    method: z.string().optional().describe('HTTP method'),
    methodOpt: z
      .array(z.string())
      .optional()
      .describe('Method-specific option (key=value, repeatable)'),
    network: z.enum(['mainnet', 'testnet']).optional().describe('Tempo network'),
    payWith: z.string().optional().describe('Source token for Tempo auto-swap'),
    protocol: z.enum(['auto', 'mpp', 'x402']).default('auto').describe('Payment protocol to use'),
    rpcUrl: z
      .string()
      .optional()
      .describe('RPC endpoint, defaults to public RPC for chain (env: MPPX_RPC_URL)'),
    session: z
      .string()
      .optional()
      .default('auto')
      .refine(
        (value) => value === 'auto' || value === 'new' || /^0x[0-9a-fA-F]{64}$/.test(value),
        'Expected auto, new, or a 32-byte channel ID',
      )
      .describe('Session selection: auto, new, or channel ID'),
    silent: z.boolean().default(false).describe('Silent mode (suppress progress and info)'),
    slippage: z.number().optional().describe('Tempo auto-swap max slippage percentage'),
    userAgent: z.string().optional().describe('Set User-Agent header'),
    verbose: z
      .number()
      .default(0)
      .meta({ count: true })
      .describe('Verbosity (-v details, -vv headers)'),
  }),
  alias: {
    account: 'a',
    config: 'c',
    data: 'd',
    fail: 'f',
    header: 'H',
    include: 'i',
    insecure: 'k',
    jsonBody: 'J',
    location: 'L',
    method: 'X',
    methodOpt: 'M',
    rpcUrl: 'r',
    silent: 's',
    userAgent: 'A',
    verbose: 'v',
  },
  examples: [{ args: { url: 'mpp.dev/api/ping/paid' }, description: 'Make a payment request' }],
  async run(c) {
    const info = c.options.silent
      ? (_msg: string) => {}
      : (msg: string) => process.stderr.write(msg)

    const loaded = await loadConfig(c.options.config)
    if (loaded && c.options.verbose >= 1)
      info(`${pc.dim('Using config')} ${pc.blue(path.relative(process.cwd(), loaded.path))}\n`)

    const agent = detectAgent()
    const headers: Record<string, string> = {
      'User-Agent': c.options.userAgent ?? `mppx/${version}${agent ? ` AIAgent/${agent}` : ''}`,
    }
    if (c.options.header) {
      for (const header of c.options.header) {
        const index = header.indexOf(':')
        if (index === -1) {
          return c.error({
            code: 'INVALID_HEADER',
            message: `Invalid header format: ${header}`,
            exitCode: 2,
          })
        }
        headers[header.slice(0, index).trim()] = header.slice(index + 1).trim()
      }
    }
    const acceptPayment = resolveAcceptPayment(loaded?.config)
    if (
      acceptPayment &&
      !Object.keys(headers).some((key) => key.toLowerCase() === 'accept-payment')
    ) {
      headers['Accept-Payment'] = acceptPayment
    }

    const url = (() => {
      const hasProtocol = /^https?:\/\//.test(c.args.url)
      const isLocal = /^(localhost|.*\.localhost|127\.0\.0\.1|\[::1\])(:\d+)?/.test(c.args.url)
      return hasProtocol ? c.args.url : `${isLocal ? 'http' : 'https'}://${c.args.url}`
    })()
    const { hostname } = new URL(url)
    const insecure = c.options.insecure ?? false

    // Scoped fetch that temporarily disables TLS verification only for
    // the target connection when `insecure` is true, then restores
    // the original value so other HTTPS connections are unaffected.
    const targetFetch: typeof globalThis.fetch = insecure
      ? async (input, init) => {
          const orig = process.env.NODE_TLS_REJECT_UNAUTHORIZED
          process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
          try {
            return await globalThis.fetch(input, init)
          } finally {
            if (orig === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
            else process.env.NODE_TLS_REJECT_UNAUTHORIZED = orig
          }
        }
      : globalThis.fetch

    // Node.js doesn't resolve *.localhost subdomains to loopback (unlike
    // browsers per RFC 6761). Rewrite plain HTTP to loopback. HTTPS keeps
    // its hostname for certificate validation and uses the system resolver.
    const initialTarget = resolveFetchTarget(url)
    const fetchUrl = initialTarget.url
    if (initialTarget.host) headers.Host = initialTarget.host

    // The request's payment lifecycle, once it starts, so every exit can tell an unknown outcome.
    let paymentLifecycle: PaymentLifecycle.Lifecycle | undefined
    try {
      const methodOpts = parseMethodOpts(c.options.methodOpt)
      const sessionRegistry = createSessionRegistry()

      const init: RequestInit = { redirect: c.options.location ? 'follow' : 'manual' }
      if (c.options.jsonBody) {
        init.body = c.options.jsonBody
        headers['Content-Type'] ??= 'application/json'
        headers.Accept ??= 'application/json'
      } else if (c.options.data) {
        init.body = c.options.data
      }
      if (c.options.method) init.method = c.options.method.toUpperCase()
      else if (init.body) init.method = 'POST'
      if (Object.keys(headers).length > 0) init.headers = headers

      const headerOpts = {
        include: c.options.include ?? false,
        verbose: c.options.verbose,
        silent: c.options.silent,
      }

      if (c.options.verbose >= 2) printRequestHeaders(url, init, info)
      const supplied = new Headers(init.headers)
      const challengeRequest = await fetchChallengeRequest(
        targetFetch,
        url,
        init,
        c.options.location ?? false,
      )
      let challengeResponse = challengeRequest.response
      if ((insecure || challengeRequest.insecureTransport) && challengeResponse.status === 402)
        return c.error({
          code: 'INSECURE_PAYMENT',
          message:
            'Payment requires verified HTTPS (except loopback HTTP). Use HTTPS and omit --insecure.',
          exitCode: 2,
        })
      if (challengeResponse.status !== 402) {
        if (c.options.session !== 'auto')
          return c.error({
            code: 'UNSUPPORTED_SESSION',
            message: '--session requires a tempo/session payment challenge.',
            exitCode: 2,
          })
        if (c.options.fail && challengeResponse.status >= 400)
          return c.error({
            code: 'HTTP_ERROR',
            message: `HTTP error ${challengeResponse.status}`,
            exitCode: 22,
          })
        printResponseHeaders(challengeResponse, headerOpts)
        await writeResponseBody(challengeResponse)
        return
      }

      // A caller-supplied payment may already have settled before the first 402.
      // A redirect may have stripped the credential after the first hop received it.
      if (
        hasPaymentCredential(supplied) ||
        hasHeaderValue(supplied, x402_Types.paymentSignatureHeader) ||
        hasHeaderValue(supplied, x402_Types.legacyPaymentSignatureHeader)
      ) {
        void challengeResponse.body?.cancel().catch(() => {})
        if (c.options.fail)
          return c.error({ code: 'HTTP_ERROR', message: 'HTTP error 402', exitCode: 22 })
        return c.error({
          code: 'PAYMENT_REJECTED',
          message: 'Payment rejected after a supplied credential. Not paying again.',
          exitCode: 75,
        })
      }

      // Decides which challenge may be paid and when a credential may be created or sent again.
      // The challenge the last credential answered, offered again, gets the same credential, as the
      // client's fetch does, so it is not paid twice. Once payment-expired answers a sent credential,
      // only that credential may be sent again, for its challenge, since the answer doesn't say
      // whether it settled.
      const lifecycle = PaymentLifecycle.create({ maxRounds: maxPaymentRounds })
      lifecycle.dispatch({ type: 'challenge' })
      paymentLifecycle = lifecycle
      // Once payment-outcome-unknown answered the credential sent, its payment may still settle, so
      // every exit without a settled payment says so.
      const rejectedMessage = () =>
        lifecycle.state.unknown ? paymentOutcomeUnknownMessage : 'Payment rejected'
      const httpErrorMessage = (status: number) =>
        lifecycle.state.unknown
          ? `HTTP error ${status}. ${paymentOutcomeUnknownMessage}`
          : `HTTP error ${status}`
      // The credential last sent.
      let lastSent: string | undefined
      for (let round = 0; ; round++) {
        const challengeResponseUrl = challengeResponse.url
          ? new URL(challengeResponse.url)
          : undefined
        const ignoreX402ResponseUrl =
          initialTarget.host !== undefined && challengeResponseUrl?.hostname === '127.0.0.1'
        const offeredChallenges = await collectChallenges(challengeResponse, c.options.protocol, {
          ignoreX402ResponseUrl,
        })
        if (offeredChallenges.length === 0)
          return c.error({
            code: 'UNSUPPORTED_PROTOCOL',
            message:
              c.options.protocol === 'auto'
                ? 'Server did not offer a payment challenge.'
                : `Server did not offer an ${c.options.protocol} payment challenge.`,
            exitCode: 2,
          })
        const currencyChallenges = filterChallengesByCurrency(offeredChallenges, c.options.currency)
        if (c.options.currency && currencyChallenges.length === 0) {
          const offers = offeredChallenges
            .map(offeredCurrency)
            .filter((currency): currency is string => typeof currency === 'string')
            .join(', ')
          return c.error({
            code: 'UNSUPPORTED_CURRENCY',
            message: `Server did not offer payment currency ${c.options.currency}.${offers ? ` Offered currencies: ${offers}.` : ''}`,
            exitCode: 2,
          })
        }
        // Configured methods own their payer and preference ordering. The CLI
        // wallet's balances cannot determine which of their offers are payable.
        const challenges = flattenConfigMethods(loaded?.config)?.length
          ? currencyChallenges
          : await orderTempoChargeChallengesByBalance(currencyChallenges, {
              options: {
                account: c.options.account,
                network: c.options.network,
                rpcUrl: c.options.rpcUrl,
              },
            })

        // The challenge answered in the previous round, when offered again, is resent before any
        // other offer, so a lower balance after paying it can't make the CLI pay a second offer.
        const answeredKey = lifecycle.state.sent?.key
        const previousIndex =
          answeredKey === undefined
            ? -1
            : challenges.findIndex((offer) => answeredChallengeKey(offer) === answeredKey)
        if (previousIndex > 0) challenges.unshift(...challenges.splice(previousIndex, 1))
        // After payment-expired only the answered challenge may be paid, so configured preferences
        // can't select another offer the server makes with it.
        if (lifecycle.state.resendOnly) {
          const answered = challenges.filter((offer) => answeredChallengeKey(offer) === answeredKey)
          if (!answered.length) {
            if (c.options.fail)
              return c.error({ code: 'HTTP_ERROR', message: httpErrorMessage(402), exitCode: 22 })
            return c.error({ code: 'PAYMENT_REJECTED', message: rejectedMessage(), exitCode: 75 })
          }
          challenges.splice(0, challenges.length, ...answered)
        }

        const selected = selectChallenge(challenges, loaded?.config, methodOpts)
        if (!selected) {
          const offers = challenges
            .map((challenge) => `${challenge.method}/${challenge.intent}`)
            .join(', ')
          return c.error({
            code: 'UNSUPPORTED_METHOD',
            message: `Unsupported payment method. Server offers: ${offers}. Add it to mppx.config.ts using defineConfig().`,
            exitCode: 2,
          })
        }

        const { challenge, plugin, method: configMethod } = selected
        const selection = lifecycle.dispatch({
          type: 'select',
          key: answeredChallengeKey(challenge),
          now: Date.now(),
        })
        // Whether the challenge is the one the last credential answered: it gets that credential again.
        const resend = selection.status === 'selected' && selection.key === answeredKey
        // A paid HEAD has no problem body to distinguish a replay rejection
        // from a new offer. Only resend an existing credential, never sign again.
        if (
          round > 0 &&
          challengeRequest.init.method?.toUpperCase() === 'HEAD' &&
          (!resend || (configMethod && isTempoSessionChallenge(challenge)))
        ) {
          if (c.options.fail)
            return c.error({ code: 'HTTP_ERROR', message: httpErrorMessage(402), exitCode: 22 })
          return c.error({ code: 'PAYMENT_REJECTED', message: rejectedMessage(), exitCode: 75 })
        }
        // After payment-expired the round only sends the same credential again: no plugin, session
        // or method may start a new payment, and an offer that credential can't answer as it is ends
        // the request.
        const resending = lifecycle.state.resendOnly
        if (
          resending &&
          (selection.status === 'done' || (configMethod && isTempoSessionChallenge(challenge)))
        ) {
          if (c.options.fail)
            return c.error({ code: 'HTTP_ERROR', message: httpErrorMessage(402), exitCode: 22 })
          return c.error({ code: 'PAYMENT_REJECTED', message: rejectedMessage(), exitCode: 75 })
        }
        const isX402Challenge = x402_ChallengeBrand.is(challenge)
        const credentialTarget = isX402Challenge
          ? resolveX402CredentialTarget(
              challengeRequest.logicalUrl,
              (x402ResourceUrl(challenge) ?? challengeResponse.url) || challengeRequest.logicalUrl,
            )
          : resolveMppCredentialTarget(url, initialTarget, challengeRequest.logicalUrl)
        // A zero-amount Tempo proof authenticates the payer at the challenge realm, so sign one only
        // for the server that owns that realm.
        if (!isX402Challenge) {
          try {
            ProofRealm.assert(challenge, new URL(challengeRequest.logicalUrl || url), undefined)
          } catch (error) {
            return c.error({
              code: 'UNTRUSTED_PROOF_REALM',
              message: (error as Error).message,
              exitCode: 1,
            })
          }
        }
        const selectedChallengeResponse = toSelectedChallengeResponse(challenge, challengeResponse)

        let tokenSymbol = (challenge.request.currency as string | undefined) ?? ''
        let tokenDecimals = (challenge.request.decimals as number | undefined) ?? 6
        let explorerUrl: string | undefined
        let pluginResult: Awaited<ReturnType<Plugin['setup']>> | undefined
        if (plugin && !resending) {
          pluginResult = await plugin.setup({
            challenge,
            options: {
              account: c.options.account,
              autoSwap: c.options.autoSwap,
              network: c.options.network,
              payWith: c.options.payWith,
              rpcUrl: c.options.rpcUrl,
              slippage: c.options.slippage,
            },
            methodOpts,
          })
          tokenSymbol = pluginResult.tokenSymbol
          tokenDecimals = pluginResult.tokenDecimals
          explorerUrl = pluginResult.explorerUrl
        }

        const confirmEnabled = c.options.silent ? false : c.options.confirm

        // Display challenge
        const shownKeys = new Set<string>()
        {
          printResponseHeaders(
            challengeResponse,
            challenge.method === 'tempo' && challenge.intent === 'session' && c.options.include
              ? { ...headerOpts, include: false, verbose: Math.max(headerOpts.verbose, 2) }
              : headerOpts,
          )

          const challengeRows = (() => {
            const skip = new Set(['id', 'request'])
            const rows: [string, string][] = []
            for (const [key, value] of Object.entries(challenge)) {
              if (skip.has(key) || value === undefined) continue
              rows.push([key, fmtChallengeValue(key, value)])
            }
            return rows.sort(([a], [b]) => a.localeCompare(b))
          })()

          const fmtCtx = { tokenSymbol, tokenDecimals, explorerUrl }
          const requestRows = (() => {
            const skip = new Set(['decimals', 'currency', 'methodDetails'])
            const rows: [string, string][] = []
            for (const [key, value] of Object.entries(challenge.request)) {
              if (skip.has(key) || value === undefined) continue
              rows.push([key, fmtRequestValue(key, value, fmtCtx)])
            }
            return rows.sort(([a], [b]) => a.localeCompare(b))
          })()

          const detailRows = (() => {
            const methodDetails = challenge.request.methodDetails as
              | Record<string, unknown>
              | undefined
            if (!methodDetails) return []
            const rows: [string, string][] = []
            for (const [key, value] of Object.entries(methodDetails)) {
              if (value === undefined) continue
              if (key === 'memo' && typeof value === 'string') {
                const decoded = decodeMemo(value)
                rows.push([key, decoded ? `${decoded}\n${pc.dim(value)}` : value])
              } else {
                rows.push([key, fmtRequestValue(key, value, fmtCtx)])
              }
            }
            return rows.sort(([a], [b]) => a.localeCompare(b))
          })()

          const sections: [string, [string, string][]][] = [
            ['Challenge', challengeRows],
            ['Request', requestRows],
            ...(detailRows.length ? [['Details', detailRows] as [string, [string, string][]]] : []),
          ]
          for (const [, rows] of sections) for (const [key] of rows) shownKeys.add(key)
          const pad = Math.max(...sections.flatMap(([, rows]) => rows.map(([k]) => k.length)))
          const indent = `  ${''.padEnd(pad)}  `

          if (c.options.verbose >= 1 || confirmEnabled) {
            info(`${pc.bold(pc.yellow('Payment Required'))}\n`)
            for (const [title, rows] of sections) {
              info(`${pc.bold(title)}\n`)
              for (const [label, value] of rows) {
                const [first, ...rest] = value.split('\n')
                info(`  ${pc.dim(label.padEnd(pad))}  ${first}\n`)
                for (const line of rest) info(`${indent}${line}\n`)
              }
            }
          }
          if (confirmEnabled && !resending) {
            info('\n')
            const ok = await confirm(`Proceed with ${challenge.intent}?`, true)
            if (!ok) {
              lifecycle.dispatch({ type: 'decline' })
              info('Aborted.\n')
              return
            }
          }
        }

        const persistentSessionAccount =
          process.env.MPPX_PRIVATE_KEY?.trim() ||
          !isTempoAccount(resolveAccountName(c.options.account))
        // Configured methods and plugins own their signing policies and channel storage.
        // Rebuilding a persistent manager would discard those policies.
        if (
          !resending &&
          isTempoSessionChallenge(challenge) &&
          persistentSessionAccount &&
          !configMethod &&
          !(plugin && loaded?.config.plugins?.includes(plugin))
        ) {
          try {
            const credentialContext = await preparePayment(
              challenge,
              loaded?.config.extensions,
              pluginResult?.credentialContext,
            )
            await runPersistentSessionRequest({
              challenge,
              challengeResponse: selectedChallengeResponse,
              credentialContext,
              endpoint: challengeRequest.logicalUrl,
              fetch: targetFetch,
              fetchInput: credentialTarget!.url,
              init: { ...challengeRequest.init, redirect: 'manual' },
              info,
              methodOptions: methodOpts,
              options: {
                account: c.options.account,
                fail: c.options.fail,
                include: c.options.include,
                network: c.options.network,
                rpcUrl: c.options.rpcUrl,
                session: c.options.session,
                silent: c.options.silent,
                verbose: c.options.verbose,
              },
              registry: sessionRegistry,
            })
          } catch (error) {
            return sessionCommandError(error, 'SESSION_REQUEST_FAILED')
          }
          return
        }
        if (c.options.session !== 'auto')
          return c.error({
            code: 'UNSUPPORTED_SESSION',
            message:
              configMethod && isTempoSessionChallenge(challenge)
                ? '--session cannot override a configured session method. Configure its channelStore instead.'
                : '--session requires a tempo/session payment challenge.',
            exitCode: 2,
          })

        const credentialContext =
          resending || (configMethod && isTempoSessionChallenge(challenge))
            ? undefined
            : await preparePayment(
                challenge,
                loaded?.config.extensions,
                pluginResult?.credentialContext,
              )

        let credentialResponse: Response
        let credential: string | undefined
        // The request that sent the CLI's own credential, to send it again as it is.
        let resendInit: RequestInit | undefined
        if (configMethod && isTempoSessionChallenge(challenge)) {
          // Reuse the selected challenge, then let the method settle channel state
          // and handle SSE vouchers through the payment-aware fetch lifecycle.
          let initialResponse: Response | undefined = selectedChallengeResponse
          const mppx = Mppx.create({
            methods: [configMethod],
            polyfill: false,
            async onChallenge(retry, { createCredential }) {
              const context = await preparePayment(
                retry,
                loaded?.config.extensions,
                pluginResult?.credentialContext,
              )
              assertSamePaymentRequest(challenge, retry)
              return createCredential(context as never)
            },
            fetch: async (input, requestInit) => {
              if (initialResponse) {
                const response = initialResponse
                initialResponse = undefined
                return response
              }
              return targetFetch(input, requestInit)
            },
          })
          credentialResponse = await mppx.fetch(credentialTarget!.url, {
            ...challengeRequest.init,
            context: credentialContext as never,
            redirect: 'manual',
          })
        } else {
          // Create credential, or resend the one already sent for this challenge
          const resent = resend ? lastSent : undefined
          if (resent !== undefined) credential = resent
          else
            credential = await PaymentLifecycle.createCredential(lifecycle, selection, () => {
              if (pluginResult?.createCredential)
                return pluginResult.createCredential(selectedChallengeResponse, credentialContext)
              if (pluginResult) {
                const mppx = Mppx.create({
                  methods: pluginResult.methods,
                  polyfill: false,
                  transport: selectedChallengeTransport(challenge),
                })
                return mppx.createCredential(
                  selectedChallengeResponse,
                  credentialContext as undefined,
                )
              }
              if (configMethod) {
                const mppx = Mppx.create({
                  methods: [configMethod],
                  polyfill: false,
                  transport: selectedChallengeTransport(challenge),
                })
                return mppx.createCredential(selectedChallengeResponse, credentialContext as never)
              }
              throw new Error('unreachable')
            })

          // Send credential and get response
          const credentialHeader = isX402Challenge
            ? x402_Types.paymentSignatureHeader
            : Challenge.credentialHeader(challenge)
          const credentialHeaders = {
            ...normalizeHeaders(challengeRequest.init.headers),
            [credentialHeader]: credential,
          }
          if (isX402Challenge) setTargetHost(credentialHeaders, credentialTarget.host)
          plugin?.prepareCredentialRequest?.({ challenge, credential, headers: credentialHeaders })

          const credentialFetchInit = {
            ...challengeRequest.init,
            redirect: 'manual' as const,
            headers: credentialHeaders,
          }
          if (c.options.verbose >= 2)
            printRequestHeaders(credentialTarget.url, credentialFetchInit, info)
          lifecycle.dispatch(
            resent !== undefined
              ? { type: 'send', resent: true }
              : { type: 'send', key: answeredChallengeKey(challenge) },
          )
          credentialResponse = await targetFetch(credentialTarget.url, credentialFetchInit)
          resendInit = credentialFetchInit
        }

        lastSent = credential
        // A credential for a payment the client already broadcast (a Tempo push or Zone transfer)
        // moved funds whatever the server answers, so a 402 to it ends the request instead of
        // paying a new challenge, as the client's fetch does. A credential that can't be read is
        // treated the same way.
        const broadcast =
          credential !== undefined && !isX402Challenge
            ? getBroadcastPayment(
                pluginResult?.methods ?? (configMethod ? [configMethod] : []),
                credential,
              )
            : undefined
        // An invalid Challenge can mean a previously settled credential was replayed. An expired one
        // doesn't say whether the credential settled, so only the same credential may be sent again,
        // when the server offers its challenge again; paying another could pay twice.
        // payment-outcome-unknown offers no challenge, and the payment may still settle: the same
        // credential goes again as it is, for the challenge it pays, while the lifecycle allows.
        let rejected = false
        let problemType: string | undefined
        for (;;) {
          rejected = false
          problemType = undefined
          if (
            credentialResponse.status === 402 &&
            !broadcast &&
            !ProofRealm.isProof(challenge) &&
            credentialResponse.headers
              .get('content-type')
              ?.toLowerCase()
              .includes('application/problem+json')
          ) {
            credentialResponse = await bufferErrorBody(credentialResponse)
            const truncated = credentialResponse.headers.has('Mppx-Body-Truncated')
            problemType = truncated
              ? undefined
              : await responseProblemType(credentialResponse, undefined)
            rejected =
              truncated ||
              (problemType === paymentExpiredType &&
                !(await reoffersChallenge(
                  credentialResponse,
                  credential === undefined ? undefined : answeredChallengeKey(challenge),
                  c.options.protocol,
                  { ignoreX402ResponseUrl },
                )))
          }
          // The lifecycle reads the server's answer to a credential the CLI sent itself. A credential
          // for a payment already broadcast leaves its outcome unknown when a 402 answers it.
          if (credential !== undefined)
            lifecycle.dispatch(
              credentialResponse.status === 402
                ? { type: 'challenge', broadcast: broadcast !== undefined, problem: problemType }
                : { type: 'answer' },
            )
          if (
            problemType !== paymentOutcomeUnknownType ||
            !resendInit ||
            lifecycle.state.status !== 'challenged' ||
            lifecycle.dispatch({
              type: 'select',
              key: answeredChallengeKey(challenge),
              now: Date.now(),
            }).status !== 'selected'
          )
            break
          lifecycle.dispatch({ type: 'send', resent: true })
          if (c.options.verbose >= 2) printRequestHeaders(credentialTarget.url, resendInit, info)
          credentialResponse = await targetFetch(credentialTarget.url, resendInit)
        }
        // A 402 to a credential that offers a payable challenge starts a new challenge round, as the
        // client's fetch does: a new challenge gets a new credential, and the challenge just answered
        // gets the same credential again. For example, a zero-amount proof for a wallet without credit
        // is answered with a 402 offering only the real charge. A configured session method already
        // runs its rounds through the payment-aware fetch.
        // Only a 402 from the server that issued the first challenges starts a new round: its
        // challenges are checked against the original request's origin and realm.
        // The lifecycle ends the request after an invalid challenge, a broadcast payment or the last
        // round.
        if (
          credentialResponse.status === 402 &&
          lifecycle.state.status === 'challenged' &&
          !rejected &&
          !(configMethod && isTempoSessionChallenge(challenge)) &&
          isSameOrigin(credentialResponse.url, challengeRequest.response.url)
        ) {
          const payable = (response: Response) =>
            hasPayableChallenge(response, {
              config: loaded?.config,
              currency: c.options.currency,
              ignoreX402ResponseUrl,
              protocol: c.options.protocol,
            })
          // Challenges in headers decide the round without reading the body. Only a body that may
          // hold x402 challenges is read, and only up to a limit.
          const headersOnly = new Response(null, {
            headers: credentialResponse.headers,
            status: credentialResponse.status,
            statusText: credentialResponse.statusText,
          })
          Object.defineProperty(headersOnly, 'url', { value: credentialResponse.url })
          if (await payable(headersOnly.clone())) {
            await credentialResponse.body?.cancel().catch(() => {})
            challengeResponse = headersOnly
            continue
          }
          if (c.options.protocol !== 'mpp' && !ignoreX402ResponseUrl) {
            const buffered = await bufferResponse(credentialResponse, maxChallengeBodyBytes)
            if (buffered.complete && (await payable(buffered.response.clone()))) {
              challengeResponse = buffered.response
              continue
            }
            credentialResponse = buffered.response
          }
        }

        if (c.options.fail && credentialResponse.status >= 400)
          return c.error({
            code: 'HTTP_ERROR',
            message: httpErrorMessage(credentialResponse.status),
            exitCode: 22,
          })

        // An error that answers a credential sent again after payment-outcome-unknown leaves the
        // payment unsettled, as a 402 does.
        if (
          credentialResponse.status === 402 ||
          (lifecycle.state.unknown && credentialResponse.status >= 400)
        ) {
          // A body that fails to read must not hide the broadcast transaction reported below.
          const body = await credentialResponse.text().catch(() => '')
          info(`${pc.bold(pc.red('Payment Rejected'))}\n`)
          try {
            const problem = JSON.parse(body) as Record<string, unknown>
            const rows: [string, string][] = []
            for (const [key, value] of Object.entries(problem)) {
              if (value === undefined) continue
              rows.push([key, fmtProblemValue(value)])
            }
            rows.sort(([a], [b]) => a.localeCompare(b))
            const pad = Math.max(...rows.map(([k]) => k.length))
            for (const [label, value] of rows) info(`  ${pc.dim(label.padEnd(pad))}  ${value}\n`)
          } catch {
            if (body) info(`  ${body}\n`)
          }
          if (broadcast)
            return c.error({
              code: 'PAYMENT_REJECTED',
              message: broadcast.transactionHash
                ? `Payment rejected after its transaction ${broadcast.transactionHash} was broadcast. Not paying again.`
                : 'Payment rejected after its transaction may have been broadcast. Not paying again.',
              exitCode: 75,
            })
          return c.error({ code: 'PAYMENT_REJECTED', message: rejectedMessage(), exitCode: 75 })
        }

        printResponseHeaders(credentialResponse, headerOpts)

        // Let plugin own the response lifecycle if it wants to
        const handled =
          credential &&
          (await plugin?.handleResponse?.({
            challenge,
            credential,
            response: credentialResponse,
            fetchUrl,
            fetchInit: init,
            silent: c.options.silent,
            verbose: c.options.verbose,
            confirmEnabled,
            confirm,
            tokenSymbol,
            tokenDecimals,
            explorerUrl,
            shownKeys,
          }))

        if (!handled) {
          // Default: print receipt + body
          const receiptHeader = credentialResponse.headers.get(Constants.Headers.paymentReceipt)
          if (receiptHeader && c.options.verbose >= 1) {
            try {
              const receiptJson = JSON.parse(Base64.toString(receiptHeader)) as Record<
                string,
                unknown
              >
              info(`\n${pc.bold(pc.green('Payment Receipt'))}\n`)
              const rows: [string, string][] = []
              const channelId = receiptJson.channelId
              const reference = receiptJson.reference
              const skipReference = channelId && reference && channelId === reference
              const receiptBalanceKeys = new Set(['acceptedCumulative', 'spent'])
              for (const [key, value] of Object.entries(receiptJson)) {
                if (value === undefined || shownKeys.has(key)) continue
                if (key === 'reference' && skipReference) continue
                const formatted = plugin?.formatReceiptField?.(key, value)
                if (formatted !== undefined) {
                  rows.push([key, formatted])
                } else if (receiptBalanceKeys.has(key) && typeof value === 'string') {
                  rows.push([
                    key,
                    `${value} ${pc.dim(`(${fmtBalance(BigInt(value), tokenSymbol, tokenDecimals)})`)}`,
                  ])
                } else if (
                  (key === 'reference' || key === 'txHash') &&
                  typeof value === 'string' &&
                  explorerUrl
                ) {
                  rows.push([key, link(`${explorerUrl}/tx/${value}`, value)])
                } else rows.push([key, String(value)])
              }
              rows.sort(([a], [b]) => a.localeCompare(b))
              const pad = Math.max(...rows.map(([k]) => k.length))
              for (const [label, value] of rows) info(`  ${pc.dim(label.padEnd(pad))}  ${value}\n`)
              info('\n')
            } catch {}
          }

          await writeResponseBody(credentialResponse)
        }
        return
      }
    } catch (err) {
      // Re-throw IncurError so incur's error handler formats it properly
      if (err instanceof Errors.IncurError) throw err

      // A request that failed after payment-outcome-unknown leaves a payment that may still settle.
      if (paymentLifecycle?.state.unknown)
        return c.error({
          code: 'PAYMENT_REJECTED',
          message: `${paymentOutcomeUnknownMessage} (Request failed: ${err instanceof Error ? err.message : String(err)})`,
          exitCode: 75,
        })

      // TODO: revert cast when https://github.com/wevm/zile/pull/26 is merged
      const errCause =
        err instanceof Error ? (err as unknown as Record<string, unknown>).cause : undefined
      const cause = errCause instanceof Error ? errCause : undefined

      if (cause && 'code' in cause) {
        const code = cause.code as string
        if (code === 'ENOTFOUND')
          return c.error({
            code: 'DNS_ERROR',
            message: `Could not resolve host "${hostname}". Check the URL and try again.`,
            exitCode: 6,
          })
        else if (code === 'ECONNREFUSED')
          return c.error({
            code: 'CONNECTION_REFUSED',
            message: `Connection refused by "${hostname}". Is the server running?`,
            retryable: true,
            exitCode: 7,
          })
        else if (code === 'ECONNRESET')
          return c.error({
            code: 'CONNECTION_RESET',
            message: `Connection to "${hostname}" was reset.`,
            retryable: true,
            exitCode: 56,
          })
        else if (code === 'ETIMEDOUT')
          return c.error({
            code: 'CONNECTION_TIMEOUT',
            message: `Connection to "${hostname}" timed out.`,
            retryable: true,
            exitCode: 28,
          })
        else if (code === 'CERT_HAS_EXPIRED' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE')
          return c.error({
            code: 'TLS_ERROR',
            message: `TLS certificate error for "${hostname}". Use --insecure to skip verification.`,
            exitCode: 60,
          })
        else
          return c.error({
            code: 'REQUEST_FAILED',
            message: `Request to "${hostname}" failed: ${cause.message}`,
          })
      } else {
        const msg = err instanceof Error ? err.message : String(err)
        return c.error({
          code: 'REQUEST_FAILED',
          message: cause
            ? `Request failed: ${msg} (Cause: ${cause.message})`
            : `Request failed: ${msg}`,
        })
      }
    }
  },
})

const account = Cli.create('account', {
  description: 'Manage accounts (create, default, delete, export, fund, list, view)',
})
  .command('create', {
    description: 'Create new account',
    options: z.object({
      account: z.string().optional().describe('Account name (env: MPPX_ACCOUNT)'),
      network: z.enum(['mainnet', 'testnet']).optional().describe('Tempo network'),
      rpcUrl: z.string().optional().describe('RPC endpoint (env: MPPX_RPC_URL)'),
    }),
    output: z.object({ address: z.string(), name: z.string() }),
    alias: { account: 'a', rpcUrl: 'r' },
    async run(c) {
      const structured = shouldReturnStructured(c)
      let resolvedName = c.options.account
      if (!resolvedName) {
        const existing = await createKeychain().list()
        if (existing.length === 0) resolvedName = 'main'
        else {
          if (structured)
            return c.error({
              code: 'ACCOUNT_REQUIRED',
              message: 'Account name is required in structured mode.',
              exitCode: 2,
            })
          const input = await prompt('Account name')
          if (!input) return undefined as never
          resolvedName = input
        }
      }
      let keychain = createKeychain(resolvedName)
      while (await keychain.get()) {
        if (structured)
          return c.error({
            code: 'ACCOUNT_EXISTS',
            message: `Account "${resolvedName}" already exists.`,
            exitCode: 1,
          })
        process.stderr.write(`${pc.dim(`Account "${resolvedName}" already exists.`)}\n\n`)
        const input = await prompt('Enter different name')
        if (!input) return undefined as never
        resolvedName = input
        keychain = createKeychain(resolvedName)
      }
      const privateKey = generatePrivateKey()
      const acct = privateKeyToAccount(privateKey)
      await keychain.set(privateKey)
      const accounts = await createKeychain().list()
      if (accounts.length === 1) createDefaultStore().set(resolvedName)
      const explorerUrl = tempoMainnet.blockExplorers?.default?.url
      const addrDisplay = explorerUrl
        ? link(`${explorerUrl}/address/${acct.address}`, acct.address)
        : acct.address
      const fundingNetwork = resolveFundingNetwork(c.options)
      const rpcUrl = resolveRpcUrl(c.options.rpcUrl, { network: fundingNetwork })
      resolveChain({ network: fundingNetwork, rpcUrl })
        .then((chain) => createClient({ chain, transport: http(rpcUrl) }))
        .then((client) =>
          import('viem/tempo').then(({ Actions }) =>
            Actions.faucet.fund(client, { account: acct }).catch(() => {}),
          ),
        )
      return outputResult(c, { address: acct.address, name: resolvedName }, () => {
        console.log(`Account "${resolvedName}" saved to keychain.`)
        console.log(pc.dim(`Address ${addrDisplay}`))
        console.log(
          pc.dim(
            `Fund testnet tokens: mppx account fund --account ${resolvedName} --network testnet`,
          ),
        )
      })
    },
  })
  .command('default', {
    description: 'Set default account',
    options: z.object({
      account: z.string().describe('Account name'),
    }),
    output: z.object({ name: z.string() }),
    alias: { account: 'a' },
    async run(c) {
      const accountName = c.options.account
      if (isTempoAccount(accountName)) {
        const tempoEntry = resolveTempoAccount(accountName)
        if (!tempoEntry) {
          return c.error({
            code: 'ACCOUNT_NOT_FOUND',
            message: `Account "${accountName}" not found. Is Tempo wallet configured?`,
            exitCode: 69,
          })
        }
        createDefaultStore().set(accountName)
        return outputResult(c, { name: accountName }, () => {
          console.log(`Default account set to "${accountName}"`)
        })
      }
      const key = await createKeychain(accountName).get()
      if (!key) {
        return c.error({
          code: 'ACCOUNT_NOT_FOUND',
          message: `Account "${accountName}" not found.`,
          exitCode: 69,
        })
      }
      createDefaultStore().set(accountName)
      return outputResult(c, { name: accountName }, () => {
        console.log(`Default account set to "${accountName}"`)
      })
    },
  })
  .command('delete', {
    description: 'Delete account',
    options: z.object({
      account: z.string().describe('Account name'),
      yes: z.boolean().optional().describe('DANGER!! Skip confirmation prompts'),
    }),
    output: z.object({ defaultAccount: z.string().optional(), name: z.string() }),
    alias: { account: 'a' },
    async run(c) {
      const keychain = createKeychain(c.options.account)
      const key = await keychain.get()
      if (!key) {
        return c.error({
          code: 'ACCOUNT_NOT_FOUND',
          message: `Account "${c.options.account}" not found.`,
          exitCode: 69,
        })
      }
      const acct = privateKeyToAccount(key as `0x${string}`)
      const balanceLines = await fetchBalanceLines(acct.address, { includeTestnet: false })
      if (!c.options.yes) {
        if (shouldReturnStructured(c))
          return c.error({
            code: 'CONFIRMATION_REQUIRED',
            message: 'Pass --yes to delete an account in structured mode.',
            exitCode: 2,
          })
        const explorerUrl = tempoMainnet.blockExplorers?.default?.url
        const addrDisplay = explorerUrl
          ? link(`${explorerUrl}/address/${acct.address}`, acct.address)
          : acct.address
        process.stderr.write(pc.dim(`Delete account "${c.options.account}"\n`))
        process.stderr.write(pc.dim(`  Address  ${addrDisplay}\n`))
        for (let i = 0; i < balanceLines.length; i++)
          process.stderr.write(pc.dim(`  ${i === 0 ? 'Balance' : '       '}  ${balanceLines[i]}\n`))
        process.stderr.write(pc.dim('This action cannot be undone\n\n'))
        const confirmed = await confirm('Confirm delete?')
        if (!confirmed) {
          console.log('Canceled')
          return undefined as never
        }
      }
      await keychain.delete()
      const currentDefault = createDefaultStore().get()
      let defaultAccount: string | undefined
      if (currentDefault === c.options.account) {
        const remaining = await createKeychain().list()
        if (remaining.length > 0) {
          defaultAccount = remaining[0]!
          createDefaultStore().set(defaultAccount)
        } else {
          createDefaultStore().clear()
        }
      }
      return outputResult(c, { defaultAccount, name: c.options.account }, () => {
        if (defaultAccount) console.log(`Default account set to "${defaultAccount}"`)
        console.log(`Account "${c.options.account}" deleted`)
      })
    },
  })
  .command('fund', {
    description: 'Fund an account or address with testnet tokens',
    options: z.object({
      account: z.string().optional().describe('Account name (env: MPPX_ACCOUNT)'),
      address: z
        .string()
        .optional()
        .describe('Address to fund instead of a keychain account (0x…)'),
      network: z.enum(['testnet']).optional().describe('Tempo network'),
      rpcUrl: z.string().optional().describe('RPC endpoint (env: MPPX_RPC_URL)'),
    }),
    output: z.object({
      account: z.string().optional(),
      address: z.string(),
      chain: z.string(),
      transactions: z.array(z.string()),
    }),
    alias: { account: 'a', rpcUrl: 'r' },
    examples: [
      { description: 'Fund the default account' },
      {
        options: { address: '0x742d35Cc6634c0532925a3b844bC9e7595F8fE00' },
        description: 'Fund any address',
      },
    ],
    async run(c) {
      const structured = shouldReturnStructured(c)
      let accountName: string | undefined
      let address: Address
      if (c.options.address !== undefined) {
        if (c.options.account)
          return c.error({
            code: 'INVALID_ARGUMENTS',
            message: 'Pass either --account or --address, not both.',
            exitCode: 2,
          })
        if (!isAddress(c.options.address, { strict: false }))
          return c.error({
            code: 'INVALID_ADDRESS',
            message: `Invalid address "${c.options.address}".`,
            exitCode: 2,
          })
        address = c.options.address
      } else {
        accountName = resolveAccountName(c.options.account)
        const keychain = createKeychain(accountName)
        const key = await keychain.get()
        if (!key) {
          if (c.options.account)
            return c.error({
              code: 'ACCOUNT_NOT_FOUND',
              message: `Account "${accountName}" not found.`,
              exitCode: 69,
            })
          else
            return c.error({
              code: 'ACCOUNT_NOT_FOUND',
              message: 'No account found.',
              exitCode: 69,
            })
        }
        address = privateKeyToAccount(key as `0x${string}`).address
      }
      const fundingNetwork = resolveFundingNetwork(c.options)
      const rpcUrl = resolveRpcUrl(c.options.rpcUrl, { network: fundingNetwork })
      const chain = await resolveChain({ network: fundingNetwork, rpcUrl })
      const client = createClient({ chain, transport: http(rpcUrl) })
      if (!structured)
        console.log(`Funding ${accountName ? `"${accountName}"` : address} on ${chainName(chain)}`)
      try {
        const { Actions } = await import('viem/tempo')
        const hashes = await Actions.faucet.fund(client, { account: address })
        const explorerUrl = chain.blockExplorers?.default?.url
        if (!structured) {
          for (const hash of hashes) {
            const label = explorerUrl ? link(`${explorerUrl}/tx/${hash}`, pc.gray(hash)) : hash
            console.log(`  ${label}`)
          }
        }
        const { waitForTransactionReceipt } = await import('viem/actions')
        await Promise.all(hashes.map((hash) => waitForTransactionReceipt(client, { hash })))
        return outputResult(
          c,
          {
            ...(accountName !== undefined ? { account: accountName } : {}),
            address,
            chain: chainName(chain),
            transactions: [...hashes],
          },
          () => {
            console.log('Funded successfully')
          },
        )
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        if (structured)
          return c.error({
            code: 'FUNDING_FAILED',
            message,
            exitCode: 1,
          })
        return c.error({
          code: 'FUNDING_FAILED',
          message: `Funding failed: ${message}`,
          exitCode: 1,
        })
      }
    },
  })
  .command('list', {
    description: 'List all accounts',
    output: z.object({ accounts: z.array(accountSummarySchema) }),
    async run(c) {
      const currentDefault = createDefaultStore().get()
      const accounts = (await createKeychain().list()).sort()
      const resolved: { name: string; address: string; source?: string }[] = []
      for (const accountName of accounts) {
        const key = await createKeychain(accountName).get()
        if (!key) continue
        resolved.push({
          name: accountName,
          address: privateKeyToAccount(key as `0x${string}`).address,
        })
      }
      const tempoEntries = readTempoKeystore()
      for (let i = 0; i < tempoEntries.length; i++) {
        const entry = tempoEntries[i]!
        const tempoName = i === 0 ? 'tempo:default' : `tempo:${i}`
        if (entry.wallet_address)
          resolved.push({ name: tempoName, address: entry.wallet_address, source: 'tempo wallet' })
      }
      if (resolved.length === 0) {
        return outputResult(c, { accounts: [] }, () => {
          console.log(`No accounts found.`)
        })
      }
      const explorerUrl = tempoMainnet.blockExplorers?.default?.url
      const maxWidth = Math.max(
        ...resolved.map((e) => e.name.length + (e.name === currentDefault ? 1 : 0)),
      )
      return outputResult(
        c,
        {
          accounts: resolved.map((entry) => ({
            ...entry,
            ...(entry.name === currentDefault ? { isDefault: true } : undefined),
          })),
        },
        () => {
          for (const entry of resolved) {
            const isDefault = entry.name === currentDefault
            const label = isDefault ? `${entry.name}${pc.dim('*')}` : entry.name
            const width = entry.name.length + (isDefault ? 1 : 0)
            const addrDisplay = explorerUrl
              ? link(`${explorerUrl}/address/${entry.address}`, entry.address)
              : entry.address
            const sourceLabel = entry.source ? `  ${pc.dim(`(${entry.source})`)}` : ''
            console.log(
              `${label}${' '.repeat(maxWidth - width + 2)}${pc.dim(addrDisplay)}${sourceLabel}`,
            )
          }
        },
      )
    },
  })
  .command('export', {
    description: 'Export the private key for a local account',
    options: z.object({
      account: z.string().optional().describe('Account name (env: MPPX_ACCOUNT)'),
    }),
    output: z.object({ privateKey: z.string() }),
    alias: { account: 'a' },
    async run(c) {
      const accountName = resolveAccountName(c.options.account)

      if (isTempoAccount(accountName)) {
        return c.error({
          code: 'UNSUPPORTED_ACCOUNT',
          message: `Account "${accountName}" is managed by Tempo wallet and does not expose a private key via mppx.`,
          exitCode: 2,
        })
      }

      const key = await createKeychain(accountName).get()
      if (!key) {
        if (c.options.account)
          return c.error({
            code: 'ACCOUNT_NOT_FOUND',
            message: `Account "${accountName}" not found.`,
            exitCode: 69,
          })
        else
          return c.error({ code: 'ACCOUNT_NOT_FOUND', message: 'No account found.', exitCode: 69 })
      }

      return outputResult(c, { privateKey: key }, () => {
        console.log(key)
      })
    },
  })
  .command('view', {
    description: 'View account address',
    options: z.object({
      account: z.string().optional().describe('Account name (env: MPPX_ACCOUNT)'),
      network: z.enum(['mainnet', 'testnet']).optional().describe('Tempo network'),
      rpcUrl: z.string().optional().describe('RPC endpoint (env: MPPX_RPC_URL)'),
    }),
    output: accountViewSchema,
    alias: { account: 'a', rpcUrl: 'r' },
    async run(c) {
      const accountName = resolveAccountName(c.options.account)

      if (isTempoAccount(accountName)) {
        const tempoEntry = resolveTempoAccount(accountName)
        if (!tempoEntry) {
          return c.error({
            code: 'ACCOUNT_NOT_FOUND',
            message: `Account "${accountName}" not found. Is Tempo wallet configured?`,
            exitCode: 69,
          })
        }
        const address = tempoEntry.wallet_address as Address
        const rpcUrl = resolveRpcUrl(c.options.rpcUrl, { network: c.options.network })
        const chain = await resolveChain({ network: c.options.network, rpcUrl })
        const explorerUrl = chain.blockExplorers?.default?.url
        const addrDisplay = explorerUrl
          ? link(`${explorerUrl}/address/${address}`, address)
          : address

        const balanceLines = await fetchBalanceLines(
          address,
          chain && rpcUrl ? { chain, rpcUrl } : undefined,
        )
        return outputResult(
          c,
          {
            address,
            balances: balanceLines,
            name: accountName,
            type: `${tempoEntry.wallet_type} (tempo wallet)`,
          },
          () => {
            console.log(`${pc.dim('Address')}  ${addrDisplay}`)
            for (let i = 0; i < balanceLines.length; i++)
              console.log(`${pc.dim(i === 0 ? 'Balance' : '       ')}  ${balanceLines[i]}`)
            console.log(`${pc.dim('Name')}     ${accountName}`)
            console.log(
              `${pc.dim('Type')}     ${tempoEntry.wallet_type} ${pc.dim('(tempo wallet)')}`,
            )
          },
        )
      }

      const keychain = createKeychain(accountName)
      const key = await keychain.get()
      if (!key) {
        if (c.options.account)
          return c.error({
            code: 'ACCOUNT_NOT_FOUND',
            message: `Account "${accountName}" not found.`,
            exitCode: 69,
          })
        else
          return c.error({ code: 'ACCOUNT_NOT_FOUND', message: 'No account found.', exitCode: 69 })
      }
      const acct = privateKeyToAccount(key as `0x${string}`)
      const rpcUrl = resolveRpcUrl(c.options.rpcUrl, { network: c.options.network })
      const chain = await resolveChain({ network: c.options.network, rpcUrl })
      const explorerUrl = chain.blockExplorers?.default?.url
      const addrDisplay = explorerUrl
        ? link(`${explorerUrl}/address/${acct.address}`, acct.address)
        : acct.address

      const balanceLines = await fetchBalanceLines(
        acct.address,
        chain && rpcUrl ? { chain, rpcUrl } : undefined,
      )
      return outputResult(
        c,
        { address: acct.address, balances: balanceLines, name: accountName },
        () => {
          console.log(`${pc.dim('Address')}  ${addrDisplay}`)
          for (let i = 0; i < balanceLines.length; i++)
            console.log(`${pc.dim(i === 0 ? 'Balance' : '       ')}  ${balanceLines[i]}`)
          console.log(`${pc.dim('Name')}     ${accountName}`)
        },
      )
    },
  })

const sign = Cli.create('sign', {
  description: 'Sign a payment challenge and output the Authorization header',
  usage: [
    { suffix: '--challenge <value> [options]' },
    { prefix: 'echo <challenge> |', suffix: '[options]' },
  ],
  options: z.object({
    account: z.string().optional().describe('Account name (env: MPPX_ACCOUNT)'),
    challenge: z.string().optional().describe('WWW-Authenticate challenge value'),
    config: z.string().optional().describe('Path to config file'),
    dryRun: z
      .boolean()
      .optional()
      .describe('Validate the challenge and print it decoded, without signing'),
    autoSwap: z.boolean().optional().describe('Auto-swap source tokens into payment currency'),
    methodOpt: z
      .array(z.string())
      .optional()
      .describe('Method-specific option (key=value, repeatable)'),
    network: z.enum(['mainnet', 'testnet']).optional().describe('Tempo network'),
    payWith: z.string().optional().describe('Source token for Tempo auto-swap'),
    rpcUrl: z
      .string()
      .optional()
      .describe('RPC endpoint, defaults to public RPC for chain (env: MPPX_RPC_URL)'),
    slippage: z.number().optional().describe('Tempo auto-swap max slippage percentage'),
  }),
  output: z.object({
    authorization: z
      .string()
      .optional()
      .describe('Authorization header value (absent with --dry-run)'),
    challenges: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe('Decoded challenges (--dry-run only)'),
  }),
  alias: {
    account: 'a',
    challenge: 'C',
    config: 'c',
    methodOpt: 'M',
    rpcUrl: 'r',
  },
  async run(c) {
    const raw =
      c.options.challenge ||
      (canReadCommandStdin()
        ? await new Promise<string>((resolve, reject) => {
            let data = ''
            process.stdin.setEncoding('utf-8')
            process.stdin.on('data', (chunk) => {
              data += chunk
            })
            process.stdin.on('end', () => resolve(data.trim()))
            process.stdin.on('error', reject)
          })
        : undefined)
    if (!raw) {
      return c.error({
        code: 'NO_CHALLENGE',
        message: 'No challenge provided. Use --challenge or pipe via stdin.',
        exitCode: 2,
      })
    }

    let challenges: Challenge.Challenge[]
    try {
      challenges = Challenge.deserializeList(raw)
    } catch (err) {
      return c.error({
        code: 'INVALID_CHALLENGE',
        message: `Failed to parse challenge: ${err instanceof Error ? err.message : err}`,
        exitCode: 2,
      })
    }

    if (c.options.dryRun) {
      process.stderr.write('Challenge is valid.\n')
      return outputResult(c, { challenges }, () => {
        console.log(JSON.stringify(challenges, null, 2))
      })
    }

    // Skip offers a legacy server escaped as `\\uXXXX`: the server would reject their credential.
    const usable = challenges.filter((challenge) => !Challenge.isLegacyUnicodeEscaped(challenge))
    if (challenges.length > 0 && usable.length === 0)
      return c.error({
        code: 'LEGACY_UNICODE_ESCAPED_CHALLENGE',
        message: new LegacyUnicodeEscapedChallengeError().message,
        exitCode: 2,
      })

    const loaded = await loadConfig(c.options.config)
    const methodOpts = parseMethodOpts(c.options.methodOpt)
    const selected = selectChallenge(usable, loaded?.config, methodOpts)
    if (!selected) {
      const offers = challenges
        .map((challenge) => `${challenge.method}/${challenge.intent}`)
        .join(', ')
      return c.error({
        code: 'UNSUPPORTED_METHOD',
        message: `Unsupported payment method. Server offers: ${offers}. Add it to mppx.config.ts using defineConfig().`,
        exitCode: 2,
      })
    }

    const { challenge, plugin, method: configMethod } = selected

    const wwwAuth = Challenge.serialize(challenge)
    const fakeResponse = new Response(null, {
      status: 402,
      headers: { [Constants.Headers.wwwAuthenticate]: wwwAuth },
    })

    let pluginResult: Awaited<ReturnType<Plugin['setup']>> | undefined
    if (plugin) {
      pluginResult = await plugin.setup({
        challenge,
        options: {
          account: c.options.account,
          autoSwap: c.options.autoSwap,
          network: c.options.network,
          payWith: c.options.payWith,
          rpcUrl: c.options.rpcUrl,
          slippage: c.options.slippage,
        },
        methodOpts,
      })
    }
    const credentialContext = await preparePayment(
      challenge,
      loaded?.config.extensions,
      pluginResult?.credentialContext,
    )

    let credential: string
    if (pluginResult) {
      if (pluginResult.createCredential) {
        credential = await pluginResult.createCredential(fakeResponse, credentialContext)
      } else {
        const mppx = Mppx.create({ methods: pluginResult.methods, polyfill: false })
        credential = await mppx.createCredential(fakeResponse, credentialContext as undefined)
      }
    } else if (configMethod) {
      const mppx = Mppx.create({ methods: [configMethod], polyfill: false })
      credential = await mppx.createCredential(fakeResponse, credentialContext as never)
    } else {
      return c.error({
        code: 'UNSUPPORTED_METHOD',
        message: `Unsupported payment method: ${challenge.method}/${challenge.intent}. Add it to mppx.config.ts using defineConfig().`,
        exitCode: 2,
      })
    }

    return outputResult(c, { authorization: credential }, () => {
      console.log(credential)
    })
  },
})

const init = Cli.create('init', {
  description: 'Create an mppx.config.ts file in the current directory',
  options: z.object({
    force: z.boolean().optional().describe('Overwrite existing config file'),
  }),
  output: z.object({ file: z.string() }),
  alias: { force: 'f' },
  async run(c) {
    const cwd = process.cwd()

    // Determine file extension: .ts if tsconfig exists, .mjs if type:module, else .js
    const ext = (() => {
      if (fs.existsSync(path.join(cwd, 'tsconfig.json'))) return '.ts'
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf-8'))
        if (pkg.type === 'module') return '.mjs'
      } catch {}
      return '.js'
    })()

    const filename = `mppx.config${ext}`
    const dest = path.join(cwd, filename)

    if (fs.existsSync(dest) && !c.options.force) {
      return c.error({
        code: 'CONFIG_EXISTS',
        message: `${filename} already exists. Use --force to overwrite.`,
        exitCode: 1,
      })
    }

    const template = `import { defineConfig } from 'mppx/cli'

export default defineConfig({
  methods: [],
  plugins: [],
})
`

    fs.writeFileSync(dest, template)
    return outputResult(c, { file: dest }, () => {
      console.log(`Created ${filename}`)
    })
  },
})

const services = Cli.create('services', {
  description: 'Browse the MPP services registry',
})
  .command('list', {
    description: 'List registered MPP services',
    options: z.object({
      query: z.string().optional().describe('Filter by id, name, category, tag, or description'),
    }),
    output: z.object({ services: z.array(serviceSummarySchema) }),
    alias: { query: 'q' },
    async run(c) {
      const query = c.options.query?.toLowerCase()
      const registry = await fetchServicesRegistry()
      const filtered = query
        ? registry.filter((service) =>
            [
              service.id,
              service.name,
              service.description,
              ...(Array.isArray(service.categories) ? service.categories : []),
              ...(Array.isArray(service.tags) ? service.tags : []),
            ]
              .filter((value): value is string => typeof value === 'string')
              .some((value) => value.toLowerCase().includes(query)),
          )
        : registry
      const summaries = filtered.map(summarizeService).sort((a, b) => a.id.localeCompare(b.id))
      return outputResult(c, { services: summaries }, () => {
        if (summaries.length === 0) {
          console.log('No services found.')
          return
        }
        const idWidth = Math.max(...summaries.map((service) => service.id.length))
        const paidWidth = Math.max(
          ...summaries.map((service) => String(service.paidEndpoints).length),
        )
        for (const service of summaries) {
          const name = service.name && service.name !== service.id ? `  ${service.name}` : ''
          const url = service.url ? `  ${pc.dim(service.url)}` : ''
          console.log(
            `${service.id.padEnd(idWidth)}  ${String(service.paidEndpoints).padStart(paidWidth)} paid${name}${url}`,
          )
        }
      })
    },
  })
  .command('show', {
    description: 'Show one registered MPP service',
    args: z.object({
      service: z.string().describe('Service id or name'),
    }),
    output: z.object({ service: z.record(z.string(), z.unknown()) }),
    async run(c) {
      const registry = await fetchServicesRegistry()
      const service = findService(registry, c.args.service)
      if (!service)
        return c.error({
          code: 'SERVICE_NOT_FOUND',
          message: `Service not found: ${c.args.service}`,
          exitCode: 1,
        })
      const summary = summarizeService(service)
      const endpoints = getEndpoints(service)
      return outputResult(c, { service }, () => {
        console.log(`${summary.name ?? summary.id} ${pc.dim(`(${summary.id})`)}`)
        if (summary.description) console.log(summary.description)
        if (summary.url) console.log(`${pc.dim('URL')}       ${link(summary.url, summary.url)}`)
        if (summary.status) console.log(`${pc.dim('Status')}    ${summary.status}`)
        console.log(`${pc.dim('Endpoints')} ${endpoints.length} (${summary.paidEndpoints} paid)`)
        const docs = service.docs as Record<string, unknown> | undefined
        const homepage = docs && getString(docs.homepage)
        if (homepage) console.log(`${pc.dim('Docs')}      ${link(homepage, homepage)}`)
      })
    },
  })
  .command('endpoints', {
    description: 'List endpoints for a registered MPP service',
    args: z.object({
      service: z.string().describe('Service id or name'),
    }),
    output: z.object({
      endpoints: z.array(serviceEndpointSchema),
      service: serviceSummarySchema,
    }),
    async run(c) {
      const registry = await fetchServicesRegistry()
      const service = findService(registry, c.args.service)
      if (!service)
        return c.error({
          code: 'SERVICE_NOT_FOUND',
          message: `Service not found: ${c.args.service}`,
          exitCode: 1,
        })
      const summary = summarizeService(service)
      const endpoints = getEndpoints(service).map(summarizeEndpoint)
      return outputResult(c, { endpoints, service: summary }, () => {
        if (endpoints.length === 0) {
          console.log(`No endpoints found for ${summary.id}.`)
          return
        }
        const methodWidth = Math.max(...endpoints.map((endpoint) => endpoint.method.length))
        const pathWidth = Math.max(...endpoints.map((endpoint) => endpoint.path.length))
        for (const endpoint of endpoints) {
          const payment = formatPayment(endpoint.payment)
          const description = endpoint.description ? `  ${pc.dim(endpoint.description)}` : ''
          console.log(
            `${endpoint.method.padEnd(methodWidth)}  ${endpoint.path.padEnd(pathWidth)}  ${payment}${description}`,
          )
        }
      })
    },
  })

const discover = Cli.create('discover', {
  description: 'Discovery tooling',
})
  .command('generate', {
    description: 'Generate a static OpenAPI discovery document from a module',
    args: z.object({
      module: z.string().describe('Path to a module that default-exports a discovery config'),
    }),
    options: z.object({
      output: z.string().optional().describe('Write output to a file instead of stdout'),
    }),
    output: z.record(z.string(), z.unknown()),
    alias: { output: 'o' },
    async run(c) {
      const modulePath = path.resolve(c.args.module)
      if (!fs.existsSync(modulePath)) {
        return c.error({
          code: 'MODULE_NOT_FOUND',
          message: `Module not found: ${modulePath}`,
          exitCode: 1,
        })
      }

      let mod: Record<string, unknown>
      try {
        mod = await import(modulePath)
      } catch (error) {
        return c.error({
          code: 'MODULE_IMPORT_FAILED',
          message: `Failed to import module: ${(error as Error).message}`,
          exitCode: 1,
        })
      }

      const exported = (mod.default ?? mod) as Record<string, unknown>

      // If the export is already a plain OpenAPI doc (has `openapi` key), use it directly.
      // Otherwise, expect { mppx, ...GenerateConfig } and call generate().
      let doc: Record<string, unknown>
      if (typeof exported.openapi === 'string') {
        doc = exported
      } else {
        const { generate } = await import('../discovery/OpenApi.js')
        const mppx = exported.mppx as { methods: readonly any[]; realm: string }
        if (!mppx) {
          return c.error({
            code: 'INVALID_MODULE',
            message:
              'Module must default-export an OpenAPI document (with `openapi` key) or an object with `mppx` (server instance) and `routes`.',
            exitCode: 1,
          })
        }
        doc = generate(mppx, exported as any)
      }

      const json = JSON.stringify(doc, null, 2)
      if (c.options.output) {
        const outPath = path.resolve(c.options.output)
        fs.writeFileSync(outPath, `${json}\n`)
        process.stderr.write(`Wrote ${outPath}\n`)
        return outputResult(c, doc, () => {})
      } else {
        return outputResult(c, doc, () => {
          console.log(json)
        })
      }
    },
  })
  .command('validate', {
    description: 'Validate an OpenAPI discovery document from a file or URL',
    args: z.object({
      input: z.string().describe('Path or URL to a discovery document'),
    }),
    output: z.object({
      errorCount: z.number(),
      issues: z.array(discoveryIssueSchema),
      valid: z.boolean(),
      warningCount: z.number(),
    }),
    async run(c) {
      const input = c.args.input
      let raw: string
      if (/^https?:\/\//.test(input)) {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), 30_000)
        let response: Response
        try {
          response = await globalThis.fetch(input, { signal: controller.signal })
        } catch (error) {
          clearTimeout(timeout)
          const msg =
            error instanceof DOMException && error.name === 'AbortError'
              ? 'Request timed out after 30s'
              : (error as Error).message
          return c.error({
            code: 'DISCOVERY_FETCH_FAILED',
            message: `Failed to fetch discovery document: ${msg}`,
            exitCode: 1,
          })
        }
        clearTimeout(timeout)
        if (!response.ok) {
          return c.error({
            code: 'DISCOVERY_FETCH_FAILED',
            message: `Failed to fetch discovery document: HTTP ${response.status}`,
            exitCode: 1,
          })
        }
        const maxSize = 10 * 1024 * 1024 // 10 MB
        const contentLength = response.headers.get('content-length')
        if (contentLength && Number(contentLength) > maxSize) {
          return c.error({
            code: 'DISCOVERY_TOO_LARGE',
            message: `Discovery document exceeds 10 MB limit`,
            exitCode: 1,
          })
        }
        raw = await response.text()
        if (raw.length > maxSize) {
          return c.error({
            code: 'DISCOVERY_TOO_LARGE',
            message: `Discovery document exceeds 10 MB limit`,
            exitCode: 1,
          })
        }
      } else {
        const resolved = path.resolve(input)
        if (!fs.existsSync(resolved)) {
          return c.error({
            code: 'DISCOVERY_NOT_FOUND',
            message: `Discovery document not found: ${resolved}`,
            exitCode: 1,
          })
        }
        raw = fs.readFileSync(resolved, 'utf-8')
      }

      let doc: unknown
      try {
        doc = JSON.parse(raw)
      } catch (error) {
        return c.error({
          code: 'DISCOVERY_INVALID_JSON',
          message: `Invalid discovery JSON: ${(error as Error).message}`,
          exitCode: 1,
        })
      }

      const issues = validateDiscovery(doc)
      if (!shouldReturnStructured(c))
        for (const issue of issues)
          console.log(`[${issue.severity}] ${issue.path}: ${issue.message}`)

      const errorCount = issues.filter((issue) => issue.severity === 'error').length
      const warningCount = issues.filter((issue) => issue.severity === 'warning').length

      if (errorCount > 0) {
        return c.error({
          code: 'DISCOVERY_INVALID',
          message: `Discovery document has ${errorCount} error(s) and ${warningCount} warning(s).`,
          exitCode: 1,
        })
      }

      return outputResult(c, { errorCount, issues, valid: true, warningCount }, () => {
        console.log(
          warningCount > 0
            ? `Discovery document is valid with ${warningCount} warning(s).`
            : 'Discovery document is valid.',
        )
      })
    },
  })

const stripeApiUrl = 'https://api.stripe.com'

const stripeDepositAddressSchema = z.object({
  address: z.string(),
  id: z.string(),
  livemode: z.boolean(),
  network: z.string(),
  supportedTokens: z.array(z.object({ contractAddress: z.string(), currency: z.string() })),
})

const stripe = Cli.create('stripe', {
  description: 'Stripe machine payments tooling',
}).command('address', {
  description: 'Create a Stripe crypto deposit address and print its public address',
  usage: [
    { suffix: '[--network tempo|base|solana] [--env [path]] [--secret-key <key>] [options]' },
  ],
  options: z.object({
    customer: z
      .string()
      .optional()
      .describe(
        'Scope the address to a Stripe customer (cus_...); it then only accepts their funds',
      ),
    env: z
      .string()
      .optional()
      .describe(
        'Write <NETWORK>_DEPOSIT_ADDRESS to this env file instead of printing (default path: .env)',
      ),
    live: z
      .boolean()
      .optional()
      .describe("Use the Stripe CLI's live mode key instead of its test mode key"),
    network: z
      .enum(['tempo', 'base', 'solana'])
      .default('tempo')
      .describe('Network to create the address on'),
    projectName: z
      .string()
      .optional()
      .describe(
        'Stripe CLI project to read the key from (env: STRIPE_PROJECT_NAME, default: default)',
      ),
    secretKey: z
      .string()
      .optional()
      .describe("Stripe secret key (sk_...); else STRIPE_SECRET_KEY, else the Stripe CLI's login"),
    stripeAccount: z
      .string()
      .optional()
      .describe('Connected account to create the address for (acct_...)'),
  }),
  output: stripeDepositAddressSchema,
  alias: { network: 'n' },
  async run(c) {
    const {
      customer,
      env: envFile,
      live,
      network,
      projectName,
      secretKey,
      stripeAccount,
    } = c.options
    // A customer-scoped address only accepts that customer's funds, so it can't be the
    // server-wide recipient that stripe.create({ depositAddresses }) reads from .env.
    if (envFile && customer)
      return c.error({
        code: 'INVALID_OPTIONS',
        message:
          "--env can't be combined with --customer: that address only accepts the customer's funds.",
        exitCode: 2,
      })
    const resolved = StripeCli.resolveKey({ live, projectName, secretKey })
    if (!resolved)
      return c.error({
        code: 'MISSING_STRIPE_SECRET_KEY',
        message: `No Stripe key found. Pass --secret-key <sk_...>, set STRIPE_SECRET_KEY, or run \`stripe login\` so mppx can read the Stripe CLI's ${live ? 'live' : 'test'} mode key.`,
        exitCode: 2,
      })

    const body = new URLSearchParams({ network })
    if (customer) body.set('customer', customer)
    const response = await globalThis.fetch(
      new URL('/v1/crypto/deposit_addresses', process.env.MPPX_STRIPE_API_URL ?? stripeApiUrl),
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resolved.key}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          'Stripe-Version': stripePreviewVersion,
          ...(stripeAccount ? { 'Stripe-Account': stripeAccount } : {}),
        },
        body,
      },
    )
    const json = (await response.json().catch(() => ({}))) as {
      address?: string
      error?: { code?: string }
      id?: string
      livemode?: boolean
      network?: string
      supported_tokens?: { token_contract_address: string; token_currency: string }[]
    }
    if (!response.ok || !json.address) {
      // Stripe's error text is upstream data: report only the status and an allowlisted code.
      const code =
        json.error?.code && /^[a-z_]+$/.test(json.error.code) ? `, ${json.error.code}` : ''
      const detail = `HTTP ${response.status}${code}`
      const refused = response.status === 401 || response.status === 403
      const source =
        resolved.source === 'stripe-cli'
          ? "the Stripe CLI's login"
          : resolved.source === 'flag'
            ? '--secret-key'
            : 'STRIPE_SECRET_KEY'
      const message = (() => {
        // The Stripe CLI logs in with a restricted key, which may lack crypto deposit address access.
        if (refused && resolved.key.startsWith('rk_'))
          return `Stripe refused the restricted key (rk_...) from ${source} for crypto deposit addresses (${detail}). Pass a secret key with --secret-key <sk_...> or STRIPE_SECRET_KEY.`
        if (refused && resolved.source === 'stripe-cli')
          return `Stripe refused the key from the Stripe CLI's login (${detail}). Run \`stripe login\` again, or pass --secret-key <sk_...>.`
        return `Stripe could not create a deposit address (${detail}).`
      })()
      return c.error({ code: 'STRIPE_REQUEST_FAILED', message, exitCode: 1 })
    }

    // The address may be written to a dotenv file or used as a payment recipient: accept only
    // its network's address format, and don't echo an unexpected value.
    if (!StripeCli.isAddress(network, json.address))
      return c.error({
        code: 'STRIPE_INVALID_ADDRESS',
        message: `Stripe returned a deposit address that isn't a valid ${network} address.`,
        exitCode: 1,
      })

    const result = {
      address: json.address,
      id: json.id ?? '',
      livemode: json.livemode ?? false,
      network: json.network ?? network,
      supportedTokens: (json.supported_tokens ?? []).map((token) => ({
        contractAddress: token.token_contract_address,
        currency: token.token_currency,
      })),
    }
    if (envFile) {
      const key = `${network.toUpperCase()}_DEPOSIT_ADDRESS`
      StripeCli.writeEnvValue(envFile, key, result.address)
      console.error(`Wrote ${key} to ${envFile}`)
      return outputResult(c, result, () => {})
    }
    return outputResult(c, result, () => console.log(result.address))
  },
})

cli.command(account)
cli.command(discover)
cli.command(init)
cli.command(inspect)
cli.command(services)
cli.command(sessions)
cli.command(sign)
cli.command(stripe)
cli.command(validate)

// `mppx stripe address --env` takes an optional path, which incur flags can't express.
const serve = cli.serve.bind(cli)
cli.serve = (argv = process.argv.slice(2), options) => serve(StripeCli.normalizeArgv(argv), options)

export default cli

/** Whether `headers` carries a nonempty value for `name`: an empty header sends no payment. */
function hasHeaderValue(headers: Headers, name: string): boolean {
  return (headers.get(name)?.trim() ?? '') !== ''
}
