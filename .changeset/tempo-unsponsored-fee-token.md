---
'mppx': patch
---

Fixed the Tempo charge client to set a fee token on transactions whose payer pays its own fees, including a local account's push payment for a challenge that offers a fee payer: the `feeToken` option, else the chain's fee token, else the payment currency when it is a default fee token (pathUSD, or USDC.e on mainnet). Other currencies, access keys, sponsored transactions and wallets that send the calls themselves leave the choice to the chain as before.
