---
'mppx': patch
---

Fixed x402 EVM charges dropping the payment payload's `extensions` and `resource` before `/verify` and `/settle`; the facilitator now gets them. Added `x402.extensions` to declare extensions, such as Bazaar discovery, in `PAYMENT-REQUIRED`. A payload that leaves out `resource` is forwarded with the route's resource, the forwarded resource URL leaves out the request's query string and fragment, an echoed SIWX extension stays on the server, and composed offers whose methods declare different extensions now merge them instead of keeping only the first offer.
