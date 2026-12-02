---
'mppx': patch
---

Added an opt-in `idempotency` route option to `mppx/server` that honors `Idempotency-Key` on paid HTTP requests. A duplicate with the same key and Credential on the same route gets the stored response without settling or running the handler again, `409` while the first request is in progress, and `422` when the key was used with another Credential or URL.
