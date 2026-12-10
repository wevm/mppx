import {
  createClient,
  getAddress,
  hashMessage,
  http,
  isAddressEqual,
  recoverMessageAddress,
  zeroAddress,
  type Address,
  type Client,
  type Hex,
} from 'viem'
import { readContract } from 'viem/actions'
import { Actions } from 'viem/tempo'

import type * as Identity from '../../../../identity/Types.js'
import * as RequestLine from '../../../../server/internal/requestLine.js'
import * as Store from '../../../../Store.js'
import { Constants } from '../Constants.js'
import * as Agent from '../internal/Agent.js'
import type * as Types from '../Types.js'

const abi = [
  {
    type: 'function',
    name: 'getAgentWallet',
    stateMutability: 'view',
    inputs: [{ name: 'agentId', type: 'uint256' }],
    outputs: [{ name: '', type: 'address' }],
  },
  {
    type: 'function',
    name: 'isValidSignature',
    stateMutability: 'view',
    inputs: [
      { name: 'hash', type: 'bytes32' },
      { name: 'signature', type: 'bytes' },
    ],
    outputs: [{ name: '', type: 'bytes4' }],
  },
] as const

/**
 * Creates an ERC-8004 agent verifier for one API.
 *
 * - `verifier` requires a request signed by the agent's wallet, as the Identity Registry's
 *   `getAgentWallet` names it: an EOA signature while the wallet's root key is active, or ERC-1271
 *   for a contract or configurable account.
 * - `paymentCheck` accepts a `tempo` charge the agent's wallet signed (a transaction or proof), so
 *   the payment itself proves the agent. For anything else (no Credential, transaction hashes,
 *   sessions, Zones, other methods) it requires the signature.
 *
 * @example
 * ```ts
 * const agents = Erc8004.Server.create({ origin: 'https://api.example', store })
 * mppx.charge({ amount: '0.01', identity: { request: [agents.verifier], payment: agents.paymentCheck } })
 * ```
 */
export function create(config: create.Config = {}): Erc8004 {
  const origin = config.origin === undefined ? undefined : new URL(config.origin)
  if (
    origin &&
    (!['http:', 'https:'].includes(origin.protocol) ||
      origin.username ||
      origin.password ||
      origin.pathname !== '/' ||
      origin.search ||
      origin.hash)
  )
    throw new TypeError('Pass an HTTP(S) origin without credentials, path, query, or fragment.')
  const expectedOrigin = origin?.origin
  const chainId = config.chainId ?? Constants.chainId
  const registry = getAddress(config.registry ?? Constants.identityRegistry)
  if (!config.client && !config.rpcUrl && chainId !== Constants.chainId)
    throw new TypeError('Pass `client` or `rpcUrl` for a chain other than Tempo mainnet.')
  const client: Client =
    config.client ?? createClient({ transport: http(config.rpcUrl ?? Constants.rpcUrl) })
  const store = config.store
  // One lookup per request, so the verifier and payment check share it and spend a nonce once.
  const agents = new WeakMap<Request, Promise<Identity.Verification<Types.Agent>>>()
  const signed = new WeakMap<Request, Promise<Identity.Verification<Types.Agent>>>()

  const invalid = (reason: string) => ({ status: 'invalid', reason }) as const

  /** Reads the request's agent and its wallet from the registry. */
  async function lookup(request: Request): Promise<Identity.Verification<Types.Agent>> {
    if (expectedOrigin !== undefined && new URL(request.url).origin !== expectedOrigin)
      return invalid('The request origin does not match this API.')
    const id = request.headers.get(Constants.idHeader)
    if (!id) return { status: 'missing', reason: 'Sign the request as an ERC-8004 agent.' }
    const agent = Agent.parse(id)
    if (!agent || agent.chainId !== chainId || !isAddressEqual(agent.registry, registry))
      return invalid(`The agent must be in the Identity Registry ${registry} on chain ${chainId}.`)
    let wallet: Address
    try {
      wallet = await readContract(client, {
        abi,
        address: registry,
        args: [agent.agentId],
        functionName: 'getAgentWallet',
      })
    } catch {
      return { status: 'unavailable', reason: 'The Identity Registry is unavailable.' }
    }
    if (isAddressEqual(wallet, zeroAddress))
      return { status: 'forbidden', reason: 'The agent has no wallet.' }
    return {
      status: 'valid',
      value: { agentId: agent.agentId, id: Agent.format(agent), wallet: getAddress(wallet) },
    }
  }

  /** Checks that the agent's wallet signed this request. */
  async function verifySignature(request: Request): Promise<Identity.Verification<Types.Agent>> {
    const result = await getAgent(request)
    if (result.status !== 'valid') return result
    const [created = '', nonce = '', signature = '', ...rest] = (
      request.headers.get(Constants.signatureHeader) ?? ''
    ).split('.')
    if (
      rest.length > 0 ||
      !/^\d{1,12}$/.test(created) ||
      !nonce ||
      !/^0x[0-9a-fA-F]+$/.test(signature)
    )
      return invalid('The agent signature is missing or malformed.')
    const now = Math.floor(Date.now() / 1_000)
    const expires = Number(created) + Constants.maxAge + Constants.clockTolerance
    if (Number(created) > now + Constants.clockTolerance || expires < now)
      return invalid('The agent signature has expired.')

    const message = Agent.message({
      created: Number(created),
      id: request.headers.get(Constants.idHeader)!,
      nonce,
      request,
    })
    const signer = await signedBy(result.value.wallet, message, signature as Hex)
    if (signer === 'unavailable')
      return { status: 'unavailable', reason: "The agent's account config is unavailable." }
    if (!signer) return invalid("The agent's wallet did not sign the request.")
    if (store) {
      const key = `mppx:erc8004:nonce:${hashMessage(`${result.value.id}:${nonce}`)}`
      const claimed = await Promise.resolve()
        .then(() => Store.tryClaim(store, key, expires * 1_000))
        .catch(() => null)
      if (claimed === null)
        return { status: 'unavailable', reason: 'The replay store is unavailable.' }
      if (!claimed) return invalid('The agent signature was already used.')
    }
    return result
  }

  /**
   * Returns whether `wallet` signed `message`: by EOA recovery while the wallet's root key is
   * active, else by ERC-1271. On Tempo, an account that registered a config (a nonzero config
   * commitment) has retired its root key, so a recovered root key signature no longer counts.
   */
  async function signedBy(
    wallet: Address,
    message: string,
    signature: Hex,
  ): Promise<boolean | 'unavailable'> {
    const recovered = await recoverMessageAddress({ message, signature }).catch(() => undefined)
    if (recovered && isAddressEqual(recovered, wallet)) {
      const commitment = await Actions.accounts
        .getConfigCommitment(client, { account: wallet })
        .catch(() => undefined)
      if (commitment === undefined) return 'unavailable'
      if (BigInt(commitment) === 0n) return true
    }
    const magic = await readContract(client, {
      abi,
      address: wallet,
      args: [hashMessage(message), signature],
      functionName: 'isValidSignature',
    }).catch(() => undefined)
    return magic === '0x1626ba7e'
  }

  function getAgent(request: Request) {
    // Keyed by the request a copy was made from, so a proxy's copy of it shares the result.
    const key = RequestLine.origin(request)
    let result = agents.get(key)
    if (!result) agents.set(key, (result = lookup(request)))
    return result
  }

  function getSigned(request: Request) {
    const key = RequestLine.origin(request)
    let result = signed.get(key)
    if (!result) signed.set(key, (result = verifySignature(request)))
    return result
  }

  /** Runs `allow` on a verified agent. */
  async function allowed(
    result: Identity.Verification<Types.Agent>,
  ): Promise<Identity.Verification<Types.Agent>> {
    if (result.status !== 'valid' || !config.allow || (await config.allow(result.value)))
      return result
    return { status: 'forbidden', reason: 'This agent may not call this API.' }
  }

  const headers = { request: [Constants.idHeader, Constants.signatureHeader] }
  return {
    verifier: { headers, verify: async (request) => allowed(await getSigned(request)) },
    paymentCheck: {
      headers,
      requires: [{ type: Constants.type }],
      async verify({ challenge, credential, request }) {
        // Only a tempo charge the source signed binds it to the payer: a transaction or a proof.
        // A hash credential doesn't (the charge's validateSender can accept another payer), and
        // neither do sessions, Zones or other methods, so they need the agent's signature instead.
        const type = (credential?.payload as { type?: unknown } | undefined)?.type
        if (
          !credential ||
          challenge.method !== 'tempo' ||
          challenge.intent !== 'charge' ||
          (type !== 'transaction' && type !== 'proof')
        )
          return allowed(await getSigned(request))
        const agent = await getAgent(request)
        if (agent.status !== 'valid') return agent
        // The source is a did:pkh:eip155:<chainId>:<address>.
        const parts = credential.source?.split(':') ?? []
        const [did, pkh, namespace, chain, address = ''] = parts
        if (
          parts.length !== 5 ||
          did !== 'did' ||
          pkh !== 'pkh' ||
          namespace !== 'eip155' ||
          chain !== String(chainId) ||
          !/^0x[0-9a-fA-F]{40}$/.test(address)
        )
          return invalid(`The payment must name its source account on chain ${chainId}.`)
        if (!isAddressEqual(address as Address, agent.value.wallet))
          return { status: 'forbidden', reason: "The payment is not from the agent's wallet." }
        return allowed(agent)
      },
    },
  }
}

export declare namespace create {
  type Config = {
    /** Decides whether a verified agent may call the API, such as by its ID or reputation. */
    readonly allow?: ((agent: Types.Agent) => boolean | Promise<boolean>) | undefined
    /** The registry's chain. Payments must settle on it too. @default 4217 (Tempo mainnet) */
    readonly chainId?: number | undefined
    /** A viem client for the registry's chain. @default an HTTP client for `rpcUrl` */
    readonly client?: Client | undefined
    /**
     * Trusted receiving origin, independent of request headers (for example, `https://api.example`).
     * Configure this when an adapter derives URLs from Host. Without it, trusted ingress must
     * reject foreign hosts to prevent signed requests for another service from being accepted.
     */
    readonly origin?: string | undefined
    /** The Identity Registry. @default '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432' */
    readonly registry?: Address | undefined
    /** RPC URL of the registry's chain. @default 'https://rpc.tempo.xyz' */
    readonly rpcUrl?: string | undefined
    /** Accepts each request signature once. Without it, a signature can be replayed for six minutes. */
    readonly store?: Store.AtomicStore | undefined
  }
}

/** An ERC-8004 agent verifier from {@link create}. */
export type Erc8004 = {
  /** A request-stage verifier: requires a request signed by the agent's wallet, before any 402. */
  readonly verifier: Identity.Verifier<Types.Agent>
  /** A payment check: requires that the agent's wallet paid. */
  readonly paymentCheck: Identity.PaymentCheck<Types.Agent>
}
