---
'mppx': patch
---

Fixed the Tempo charge client to set a fee token on transactions it signs for a challenge without a fee payer, choosing one that can pay the fee: the payer holds enough of it to cover an estimated maximum fee on top of what the transaction's calls debit (the charge and any auto-swap input), and it is a default fee token or the fee AMM holds enough liquidity for it (its fee-token preference, the payment currency, then the default fee tokens). When a lookup fails, the chain picks the fee token as before; sponsored transactions and wallets that send the calls themselves were unchanged.
