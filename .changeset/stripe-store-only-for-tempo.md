---
'mppx': patch
---

Changed `stripe.create()` to need a `store` only for Tempo charges and sessions. SPT and Base rails work without one. Without a `store`, the first Tempo method throws in live mode; in test mode it throws in production and on multi-instance platforms and otherwise warns and uses memory, as `tempo.charge()` does.
