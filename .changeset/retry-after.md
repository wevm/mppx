---
'mppx': patch
---

Added `retryAfter` to `VerificationFailedError`, `InternalPaymentError` and custom payment errors, which the HTTP transport sends as a `Retry-After` header. Tempo subscription activations and renewals that are already in flight now answer their 402 with `Retry-After: 1`.
