---
'mppx': patch
---

Added `Errors.StripeChargeError`, which reports a failed Stripe charge with a `stripe.*` code, whether Stripe may have charged (`outcome`), and Stripe's error fields for server logs. Stripe's error message and decline code are no longer sent to clients, and a charge that may have succeeded is answered with a 500 instead of a 402, so clients don't pay again.
