---
'mppx': patch
---

Added an `idempotency` route option to `mppx/server` that honors `Idempotency-Key` on paid HTTP requests. A duplicate with the same key, Credential and request gets the stored response without settling again or running the route's handler, and a duplicate gets `409` while the first is in progress or `422` when the key was used with another Credential or request.
