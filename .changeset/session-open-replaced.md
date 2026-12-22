---
'mppx': patch
---

Fixed automatic Tempo session payments signing a second channel open when an open the server did not acknowledge was followed by another Credential: a different Challenge, a Credential created with another context, or one returned by `onChallenge`. The client now throws `PaymentOutcomeUnknownError` with the open Credential so the caller can reconcile it.
