---
'mppx': patch
---

Added a `digest` route option to `mppx/server` handlers. With `digest: true`, a route binds each Challenge to the request body and accepts a Credential only with the same body; requests without a body get no digest. In Express such a route needs a body parser, x402 credentials need `extensions.mppx` to pay it, and `Mppx.toNodeListener` now passes handlers a readable request body.
