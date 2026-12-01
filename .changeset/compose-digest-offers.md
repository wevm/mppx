---
'mppx': patch
---

Changed `compose` to throw a `TypeError` when it would advertise x402 offers that bind the request body together with x402 offers that do not in one `PAYMENT-REQUIRED` header. An x402 requirement that another advertised offer already lists is now left out of that header instead of replacing it with an error.
