---
'mppx': patch
---

Raised the default fee payer `maxGas` for transactions that carry a key authorization from 8,000,000 to 15,000,000, and scaled their default `maxTotalFee` with it (from 5e16 to 3.75e17, the same budget per unit of gas), so a sponsor accepts the first payment from a Tempo ID access key (about 9.7M gas). The default `sponsorBudget.maxInFlightTotalFee` is now 10 times the largest per-transaction budget, so it still holds ten such transactions. An explicit `feePayerPolicy.maxGas` or `maxTotalFee` still replaces the defaults.
