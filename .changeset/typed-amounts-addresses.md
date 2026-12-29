---
'mppx': patch
---

Added `Amount` and `Address` types that parse amounts and addresses once at the boundary, and used them in the Tempo and Stripe charge paths. Amount conversions floor, and malformed amount strings in a Challenge are rejected instead of coerced. A Stripe crypto rail now refuses a quoted amount that isn't atomic digits before payment, instead of settling it and failing to record the PaymentIntent.
