---
'mppx': patch
---

Fixed paid retries of `digest` routes: `mppx/client` now replays a request body byte for byte (a body with a leading BOM or invalid UTF-8 is no longer re-encoded) and encodes a `FormData` body once, so the retry keeps its multipart boundary. A `digest` route's default expiry now counts from when the request body has arrived, and `mppx/proxy` bounds a `digest` route's request body by `maxRequestBodySize` before issuing a Challenge.
