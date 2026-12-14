---
'mppx': patch
---

Added a `settle: 'after-handler'` option for charge routes. The route checks the Credential without spending it, runs the handler, and settles in `withReceipt()` only when the handler's response status is under 400, as `@x402/hono` does, so a failing handler charges nothing. `withReceipt()` then returns a Promise, and one Credential runs the handler once. It works with the Express, Hono, Next.js and Elysia (paired hooks) middlewares and direct calls; sessions, `Mppx.toNodeListener`, `compose()` and an intent handler that offers several methods refuse it. The default stays `'before-handler'`.
