---
'mppx': patch
---

Fixed `Proxy` route matching to compare percent-decoded path segments, so an encoded path picks the same route, and price, as the upstream that decodes it. A path with a malformed escape, or a segment that decodes to a `/`, `\`, `?`, `#`, control character or dot segment, now returns `404`, and upstream redirects are returned to the client instead of followed.
