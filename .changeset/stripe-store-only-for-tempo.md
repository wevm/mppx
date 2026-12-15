---
'mppx': patch
---

Changed `stripe.create()` to need a `store` only for Tempo charges and sessions. SPT and Base rails work without one. Without a `store`, only a test-mode Tempo method on Tempo testnet falls back to memory (warning, and still throwing in production and on multi-instance platforms, as `tempo.charge()` does); live mode or any other chain throws.
