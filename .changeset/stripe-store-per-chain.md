---
'mppx': patch
---

Fixed `stripe.create()` without a `store` reusing the in-memory Tempo store created for a testnet method for a method on another chain. A Tempo method outside testnet now always requires the factory-level `store`.
