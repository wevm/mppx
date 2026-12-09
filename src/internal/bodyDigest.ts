/**
 * Returns a body digest in the RFC 9530 byte-sequence form `sha-256=:base64hash:`
 * that `BodyDigest.compute` issues, so digests compare as strings. Accepts that form
 * with or without padding (RFC 8941 §4.2.7), and the bare `sha-256=base64hash` form
 * earlier versions issued, which Challenges in flight still carry. Other text is
 * left unchanged.
 */
export function normalize(digest: string): string {
  const match =
    /^sha-256=:([A-Za-z0-9+/]+)=*:$/.exec(digest) ?? /^sha-256=([A-Za-z0-9+/]+)=*$/.exec(digest)
  if (!match) return digest
  const hash = match[1]!
  return `sha-256=:${hash}${'='.repeat((4 - (hash.length % 4)) % 4)}:`
}
