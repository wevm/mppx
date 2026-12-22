---
'mppx': patch
---

Fixed automatic Tempo session payments signing a second channel open when the server answered an open with a different Challenge that did not acknowledge it. The client now throws `PaymentOutcomeUnknownError` with the open Credential so the caller can reconcile it.
