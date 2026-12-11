---
'mppx': patch
---

Changed the default Tempo token order to OUSD, then USDC.e, then pathUSD. Auto-swap now tries OUSD first, and the default fee tokens (used by payers that need a fee token and by fee sponsors picking a funded token) are OUSD, the chain's default currency, then pathUSD, so OUSD is now an allowed fee token by default. Fee sponsors pick the first allowed token whose balance covers the transaction's gas budget, fall back to pathUSD rather than OUSD when no balance can be read, and payers paying gas in the payment currency switch to another supported fee token when their balance does not cover the amount plus gas. The CLI now shows OUSD balances. Documented that the single-currency `charge`, `session` and `subscription` factories keep their chain default currency, and that the `tempo()` builders offer OUSD first.
