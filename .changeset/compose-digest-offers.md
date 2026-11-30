---
'mppx': patch
---

Changed `compose` to throw a `TypeError` when x402 offers in one route use different `digest` settings, which one `PAYMENT-REQUIRED` header cannot advertise together.
