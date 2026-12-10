---
'mppx': patch
---

Fixed `Proxy` route matching to compare percent-decoded path segments, so an encoded path picks the same route, and price, as the upstream that decodes it. A path with a malformed escape, or a segment that decodes to a `/`, `\`, `?`, `#`, control character or dot segment, now returns `404`, and upstream redirects are returned to the client instead of followed. A redirect within the service's base URL pointed at the same path under the service's proxy mount, and one on another origin, elsewhere on the upstream's origin, or with an empty path segment was returned without its `Location`. A trailing slash in the request path was forwarded to the upstream, and the route was matched without it.
