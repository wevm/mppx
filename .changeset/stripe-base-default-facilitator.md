---
'mppx': patch
---

Stripe's Base rail now defaults its x402 facilitator in test mode: `base.charge({ recipient })` and `.additional({ base: {} })` use x402.org's public testnet facilitator when `livemode` is false. Live mode still requires `x402.facilitator` (such as Coinbase CDP's) and now says so when it's missing.
