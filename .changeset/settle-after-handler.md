---
'mppx': patch
---

Added a `settle: 'after-handler'` option for `evm` charge routes settled by an x402 facilitator (including Stripe's Base rail). The route checks the Credential without spending it, runs the handler, and settles in `withReceipt()` only when the handler's response status is under 400, as `@x402/hono` does, so a failing handler charges nothing. `withReceipt()` then returns a Promise, and one Credential runs the handler once. The authorization must stay valid at least 60 seconds after the request (x402 `maxTimeoutSeconds` of at least 120). It works with the Hono and Next.js middlewares and direct calls; other methods, custom `settle` functions, Express, Elysia, `Mppx.toNodeListener`, `compose()` and an intent handler that offers several methods refuse it. The default stays `'before-handler'`.
