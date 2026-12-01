---
'mppx': patch
---

Fixed the Tempo charge client to set a fee token on transactions whose payer pays its own fees (including a local account's push payment for a challenge that offers a fee payer), choosing one the payer holds enough of to cover an estimated maximum fee on top of what the calls debit, and that is a default fee token or has enough fee AMM liquidity (its fee-token preference, the payment currency, then the default fee tokens). Access keys, sponsored transactions, wallets that send the calls themselves and any failed lookup leave the choice to the chain as before.
