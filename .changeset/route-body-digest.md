---
'mppx': patch
---

Added a `digest` route option to `mppx/server` handlers. With `digest: true`, a route binds each Challenge to the request body and accepts a Credential only with the same body; requests without a body get no digest.
