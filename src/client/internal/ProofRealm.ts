import type * as Challenge from '../../Challenge.js'

/**
 * Pins that let a server origin request zero-amount Tempo proofs or session payments for a realm other than its
 * hostname, keyed by origin (`scheme://host[:port]`), such as
 * `{ 'https://api.example.com': 'MPP Payment' }`.
 */
export type TrustedRealms = Readonly<Record<string, string>>

/**
 * Refuses a Tempo proof or session payment whose realm the HTTP server that sent the Challenge does not
 * own. A proof authenticates the payer at the Challenge realm, so a foreign origin could otherwise
 * relay another server's Challenge and replay the signed proof there. The server owns the realm
 * when it is the request hostname, or when `trustedRealms` pins it to the request origin. Pass
 * `url` as a function to resolve it only for proof Challenges.
 */
export function assert(
  challenge: Challenge.Challenge,
  url: URL | (() => URL),
  trustedRealms: TrustedRealms | undefined,
): void {
  if (!isProof(challenge) && !(challenge.method === 'tempo' && challenge.intent === 'session'))
    return
  url = typeof url === 'function' ? url() : url
  const { realm } = challenge
  if (realm.toLowerCase() === url.hostname.toLowerCase()) return
  const origin = url.origin.toLowerCase()
  for (const [trustedOrigin, trustedRealm] of Object.entries(trustedRealms ?? {}))
    if (trustedRealm === realm && normalizeOrigin(trustedOrigin) === origin) return
  throw new Error(
    `Refusing to sign Tempo proof for realm ${JSON.stringify(realm)} from ${url.origin}. Pin the realm to this origin with \`trustedTempoProofRealms\` if this server is expected to issue it.`,
  )
}

/**
 * Refuses a Tempo proof or session payment on a transport without an origin, such as MCP, unless
 * `trustedRealms` lists its realm.
 */
export function assertWithoutOrigin(
  challenge: Challenge.Challenge,
  trustedRealms: readonly string[] | undefined,
): void {
  if (!isProof(challenge) && !(challenge.method === 'tempo' && challenge.intent === 'session'))
    return
  if (trustedRealms?.includes(challenge.realm)) return
  throw new Error(
    `Refusing to sign Tempo proof for untrusted realm ${JSON.stringify(challenge.realm)}. Add it to \`trustedTempoProofRealms\` if this server is expected to issue it.`,
  )
}

/** Whether the Tempo charge client would sign a proof for this Challenge. */
export function isProof(challenge: Challenge.Challenge): boolean {
  return (
    challenge.method === 'tempo' &&
    challenge.intent === 'charge' &&
    isProofAmount(challenge.request.amount)
  )
}

/** Recognize BigInt's zero spellings without converting untrusted amounts before validation. */
export function isProofAmount(amount: unknown): boolean {
  if (amount === false || amount === 0 || amount === 0n) return true
  if (typeof amount !== 'string' && !Array.isArray(amount)) return false
  try {
    // BigInt also accepts empty strings and coerces arrays to strings.
    const text = String(amount).trim()
    return text === '' || /^(?:[+-]?|0[xob])0+$/i.test(text)
  } catch {
    return false
  }
}

function normalizeOrigin(origin: string): string {
  try {
    return new URL(origin).origin.toLowerCase()
  } catch {
    return origin.toLowerCase()
  }
}
