---
'mppx': patch
---

Added a `digest` route option to `mppx/server` handlers. With `digest: true`, a route binds each Challenge to the request body and accepts a Credential only with the same body; requests without a body get no digest. In Express such a route needs a body parser, x402 credentials need `extensions.mppx` and Tempo transaction credentials need the attribution memo bound to the Challenge to pay it, a Method's own `digest` request input (any non-boolean value) still reaches the Method, and `Mppx.toNodeListener` now passes handlers a readable request body.
