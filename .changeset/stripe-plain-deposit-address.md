---
'mppx': patch
---

Changed `stripe.create()`'s `base.charge()`, `tempo.charge()` and `tempo.session()` to accept the deposit address as a plain string, such as an env var, without a cast to `stripe.DepositAddress`. A Base-only server can now pass `[machinePayments.base.charge({ recipient, x402 })]` as its methods.
