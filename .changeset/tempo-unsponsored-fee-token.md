---
'mppx': patch
---

The Tempo charge client now sets a fee token on transactions it signs for a challenge without a fee payer, choosing one the payer holds that can pay fees (its fee-token preference, the payment currency, then the default fee tokens). Sponsored transactions and wallets that send the calls themselves were unchanged.
