---
'mppx': patch
---

Changed the default Tempo token order to OUSD, then USDC.e, then pathUSD. Auto-swap now tries OUSD first, and the default fee tokens (used by payers that need a fee token and by fee sponsors picking a funded token) are OUSD, the chain's default currency, then pathUSD, so OUSD is now an allowed fee token by default. The CLI now shows OUSD balances. Documented that the single-currency `charge`, `session` and `subscription` factories keep their chain default currency, and that the `tempo()` builders offer OUSD first.
