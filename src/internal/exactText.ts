/**
 * Decodes a body as UTF-8 only when the text encodes back to the same bytes (a leading BOM is
 * kept), so a body replayed as text is byte-identical. Returns `undefined` for invalid UTF-8.
 */
export function exactText(body: ArrayBuffer): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body)
  } catch {
    return undefined
  }
}
