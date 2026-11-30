---
'mppx': patch
---

Fixed x402 EVM charges dropping the payment payload's `extensions` and `resource` before `/verify` and `/settle`; the facilitator now gets them. Added `x402.extensions` to declare extensions, such as Bazaar discovery, in `PAYMENT-REQUIRED`.
