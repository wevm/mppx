const httpMethods = new Set(['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'])

/** Extracts the pathname from a URL, stripping the optional `basePath` prefix. Returns `null` if the path doesn't match. */
export function pathname(url: URL, basePath?: string): string | null {
  let pathname = url.pathname
  if (basePath) {
    const base = basePath.replace(/\/+$/, '')
    if (!(pathname === base || pathname.startsWith(`${base}/`))) return null
    pathname = pathname.slice(base.length)
  }
  return pathname
}

/**
 * Splits a `/{serviceId}/rest/of/path` pathname into its service ID and upstream path. The
 * upstream path keeps a trailing slash, which an upstream may redirect to, and collapses
 * repeated slashes.
 */
export function parse(pathname: string): { serviceId: string; upstreamPath: string } | null {
  const segments = pathname.split('/').filter(Boolean)
  const serviceId = segments[0]
  if (!serviceId) return null

  const rest = segments.slice(1)
  const trailingSlash = rest.length > 0 && pathname.endsWith('/')
  const upstreamPath = `/${rest.join('/')}${trailingSlash ? '/' : ''}`
  return { serviceId, upstreamPath }
}

/**
 * Percent-decodes each segment of an upstream path, as upstream routers read it, so routes match
 * `/articles/%73earch` as `/articles/search`. Returns `null` when a segment has a malformed
 * escape or decodes to `/`, `\\`, `.` or `..`: an upstream may read those as a different path.
 * Also `null` when a decoded segment holds `?`, `#` or a control character, or is a dot segment
 * once its `%2e` escapes are read as `.`: route matching would read those as a different path.
 */
export function decode(path: string): string | null {
  // A parsed URL path without escapes holds none of the characters checked below.
  if (!path.includes('%')) return path
  const segments = path.split('/')
  for (let i = 0; i < segments.length; i++) {
    let segment: string
    try {
      segment = decodeURIComponent(segments[i]!)
    } catch {
      return null
    }
    if (/[/\\?#\x00-\x1f\x7f]/.test(segment)) return null
    if (/%[0-9a-f]{2}/i.test(segment)) return null
    const dots = segment.replace(/%2e/gi, '.')
    if (dots === '.' || dots === '..') return null
    segments[i] = segment
  }
  return segments.join('/')
}

/**
 * Percent-decodes the escapes in a route pattern's literal text, as `decode` reads a request
 * path, so the key `GET /items/%40private` still matches the request path `/items/%40private`.
 * A decoded character that `URLPattern` reads as syntax is escaped. Text in a regexp group,
 * and an escape that is malformed or decodes to `/`, stay as written.
 */
export function decodePattern(pattern: string): string {
  if (!pattern.includes('%')) return pattern
  let decoded = ''
  let group = 0
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!
    if (char === '\\') {
      decoded += pattern.slice(i, i + 2)
      i++
      continue
    }
    if (char === '%' && group === 0) {
      const escapes = /^(?:%[0-9a-f]{2})+/i.exec(pattern.slice(i))?.[0]
      let text: string | undefined
      try {
        if (escapes) text = decodeURIComponent(escapes)
      } catch {}
      if (escapes && text !== undefined && !text.includes('/')) {
        decoded += text.replace(/[\\:*(){}?+]/g, '\\$&')
        i += escapes.length - 1
        continue
      }
    }
    if (char === '(') group++
    else if (char === ')' && group > 0) group--
    decoded += char
  }
  return decoded
}

/** Normalize the last slash without leaving its URLPattern escape behind. */
function routePattern(pattern: string): string {
  if (!pattern.endsWith('/')) return decodePattern(pattern)
  let end = pattern.length - 1
  let i = end
  while (i > 0 && pattern[i - 1] === '\\') i--
  if ((end - i) % 2 === 1) end--
  return decodePattern(pattern.slice(0, end) || '/')
}

/** Finds the first route matching both the HTTP method and path (via `URLPattern`). */
export function match(
  routes: Record<string, unknown>,
  method: string,
  path: string,
): { key: string; value: unknown } | null {
  for (const [key, value] of Object.entries(routes)) {
    const { method: routeMethod, pattern } = parseRouteKey(key)
    if (routeMethod && routeMethod !== method.toUpperCase()) continue
    const urlPattern = new URLPattern({ pathname: routePattern(pattern) })
    if (urlPattern.test({ pathname: path })) return { key, value }
  }
  return null
}

/** Finds the first route matching the path, ignoring the HTTP method. Optional `filter` predicate can exclude routes. */
export function matchPath(
  routes: Record<string, unknown>,
  path: string,
  filter?: (value: unknown) => boolean,
): { key: string; value: unknown } | null {
  let match: { key: string; value: unknown } | null = null
  for (const [key, value] of Object.entries(routes)) {
    if (filter && !filter(value)) continue
    const { pattern } = parseRouteKey(key)
    const urlPattern = new URLPattern({ pathname: routePattern(pattern) })
    if (!urlPattern.test({ pathname: path })) continue
    if (match) return null
    match = { key, value }
  }
  return match
}

/** Parses a proxy route key like `"POST /v1/messages"` into method + pathname pattern. */
export function parseRouteKey(key: string): { method: string | undefined; pattern: string } {
  const tokens = key.trim().split(/\s+/)
  if (tokens.length >= 2 && httpMethods.has(tokens[0]!.toUpperCase())) {
    return { method: tokens[0]!.toUpperCase(), pattern: tokens.slice(1).join(' ') }
  }
  return { method: undefined, pattern: key }
}
