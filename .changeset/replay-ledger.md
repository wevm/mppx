---
'mppx': minor
---

Required an explicit `store` for `tempo.charge()`, `tempo.session()`, `tempo.subscription()`, `stripe.charge()` and `stripe.create()` Tempo methods: omitting it now throws instead of falling back to an in-memory store, so pass `Store.memory()` to keep instance-local replay protection. Routed Tempo charge replay claims and Stripe charge records through one replay ledger with unchanged stored keys.
