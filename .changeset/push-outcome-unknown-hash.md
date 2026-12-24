---
'mppx': patch
---

Changed the fetch client to throw a `PaymentOutcomeUnknownError` carrying the transaction hash, and emit `payment.failed`, when a 402 `payment-outcome-unknown` answers a push payment, including in the last round, instead of returning the 402. The payment moved funds, so the caller gets its hash to reconcile, as for a 402 that offers a new Challenge.
