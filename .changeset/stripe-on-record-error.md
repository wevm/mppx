---
'mppx': patch
---

Added an `onRecordError` option to `stripe.create()`, called when mppx fails to record a settled crypto payment as a Stripe PaymentIntent, with the error and the payment's `amount`, `network`, `reference`, `metadata` and `connect`, so a server can alert or queue `stripe.recordPayment()` instead of finding unreconciled funds later. Errors the hook throws are logged.
