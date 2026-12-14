---
'mppx': patch
---

Added a `settle: 'after-handler'` route option. The route checks the Credential without spending it, runs the handler, and settles in `withReceipt()` only when the handler's response status is under 400, as `@x402/hono` does, so a failing handler charges nothing. The default stays `'before-handler'`.
