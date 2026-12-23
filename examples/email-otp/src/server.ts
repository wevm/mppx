// Email OTP identity with MPP on Cloudflare Workers — Example
//
// A paid API that only callers with a verified email address may use. A
// request to /api/report without an email attestation gets 401 with
// `Identity-Attestation-Required: email;issuer="…"`. The client gets a
// one-time code by email from that issuer, exchanges it for an attestation
// bound to this server's origin, and sends it in `Identity-Attestation`.
// Only then does the server issue or accept an MPP payment challenge.
import * as EmailOtp from 'mppx/extensions/identity/email-otp'
import * as Identity from 'mppx/identity'
import { Mppx, Store, tempo } from 'mppx/server'
import { createClient, type Hex, http } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { Chain } from 'viem/tempo'

// The Durable Object class that stores spent credentials, bound as `MPPX_STORE`.
export class MppxStore extends Store.DurableObjectStore {}

type Env = {
  /** Durable Object namespace of {@link MppxStore}. */
  MPPX_STORE: Store.durableObject.Namespace
  /** Payee account key: receives payments. */
  MPP_PRIVATE_KEY: string
  /** Secret that binds challenge IDs. */
  MPP_SECRET_KEY: string
  /** URL of the email attestation issuer this server trusts. */
  IDENTITY_ISSUER: string
  /** Optional: comma-separated API keys accepted in `X-Api-Key` instead of a verified email. */
  API_KEYS?: string | undefined
  /** Optional: only accept addresses at this domain, such as `example.com`. */
  ALLOWED_EMAIL_DOMAIN?: string | undefined
  /** Optional Tempo RPC URL, such as a dedicated provider. Defaults to the public RPC. */
  TEMPO_RPC_URL?: string | undefined
}

// pathUSD on Tempo testnet (6 decimals).
const currency = '0x20c0000000000000000000000000000000000000' as const

// One server per origin, so each verifier only accepts attestations bound to its own origin.
// A Worker serves few hosts, but the cache stays bounded so stray Host values can't grow it.
const maxServers = 8
const servers = new Map<string, ReturnType<typeof createServer>>()
function createServer(env: Env, origin: string) {
  const email = EmailOtp.Server.verifier({
    // Attestations must be bound to this server's origin.
    audience: origin,
    issuer: env.IDENTITY_ISSUER,
    // Route policy: which verified addresses may call the API.
    allow: (address) =>
      !env.ALLOWED_EMAIL_DOMAIN || address.endsWith(`@${env.ALLOWED_EMAIL_DOMAIN}`),
  })
  // Your own identity system, through a callback: here, API keys. Callers with a
  // key skip email verification; the route accepts either.
  const keys = new Set((env.API_KEYS ?? '').split(',').filter(Boolean))
  const apiKey = Identity.from({
    verify(request) {
      const key = request.headers.get('X-Api-Key')
      if (!key) return undefined
      if (!keys.has(key)) throw new Identity.Rejection('Unknown API key.', { status: 'forbidden' })
      return { key: key.slice(0, 4) + '…' }
    },
  })
  const identity = keys.size > 0 ? Identity.anyOf(email, apiKey) : email
  const account = privateKeyToAccount(env.MPP_PRIVATE_KEY as Hex)
  const client = createClient({ chain: Chain.testnet, transport: http(env.TEMPO_RPC_URL) })
  const mppx = Mppx.create({
    secretKey: env.MPP_SECRET_KEY,
    methods: [
      tempo({
        chainId: Chain.testnet.id,
        currencies: [currency],
        getClient: () => client,
        recipient: account.address,
        store: Store.durableObject(env.MPPX_STORE),
      }),
    ],
  })
  return { apiKey, email, identity, mppx }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/api/health') return Response.json({ status: 'ok' })
    if (url.pathname !== '/api/report') return new Response('Not found', { status: 404 })

    // A Worker only receives requests for the hosts routed to it, so its request URL's origin
    // is one of this server's origins.
    let server = servers.get(url.origin)
    if (!server) {
      server = createServer(env, url.origin)
      if (servers.size >= maxServers) servers.delete(servers.keys().next().value!)
      servers.set(url.origin, server)
    }
    const { apiKey, email, identity, mppx } = server
    const result = await mppx.charge({ amount: '0.01', identity: [identity] })(request)

    // No or an invalid attestation gets 401 (a disallowed address 403);
    // a verified caller without payment gets the 402 challenge.
    if (result.status === 402) return result.challenge

    // The verified email address, or the API key, of the caller.
    return result.withReceipt(
      Response.json({
        report: 'Quarterly usage report',
        email: result.identity?.get(email)?.email,
        apiKey: result.identity?.get(apiKey)?.key,
      }),
    )
  },
}
