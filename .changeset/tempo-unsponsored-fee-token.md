---
'mppx': patch
---

Fixed the Tempo charge client to set a fee token on transactions whose payer pays its own fees, including a local account's push payment for a challenge that offers a fee payer. It sets the token the chain would charge: the `feeToken` option, else the chain's fee token, else the payer's fee-token preference, else the payment currency when it is a default fee token (pathUSD, or USDC.e on mainnet). Other currencies, a failed preference read, access keys, auto-swap payments, sponsored transactions and wallets that send the calls themselves leave the choice to the chain as before.
