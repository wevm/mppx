---
'mppx': patch
---

Fixed the Tempo charge client to set a fee token on transactions it signs for a challenge without a fee payer, choosing one the payer holds that can pay fees (its fee-token preference, the payment currency, then the default fee tokens). Sponsored transactions and wallets that send the calls themselves were unchanged.
