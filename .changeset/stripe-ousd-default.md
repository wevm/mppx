---
'mppx': minor
---

Changed Stripe `defaultMethods()` and `.additional({ tempo: { session } })` to offer OUSD before USDC.e (pathUSD on testnet).

When both Tempo and Stripe SPT are enabled, SPT moves from the second entry to the third. If you select methods by position, update your indexes. Passing the full list to `Mppx.create()` requires no changes.
