---
'mppx': patch
---

Returned `CredentialReplayedError` (`invalid-challenge`) when Stripe reports an idempotently replayed PaymentIntent so clients stop instead of paying the replacement challenge.
