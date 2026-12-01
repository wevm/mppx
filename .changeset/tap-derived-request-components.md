---
'mppx': patch
---

Added RFC 9421 `@method`, `@scheme`, and `@query` request components to HTTP message signature signing and verification, allowing TAP signatures to cover more than the required authority and path. Behind `Mppx.toNodeListener` and the Express adapter, `@method`, `@path`, and `@query` are verified as the request sent them rather than as Fetch normalizes them.
