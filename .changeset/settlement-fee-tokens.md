---
'mppx': patch
---

Fixed payee-side session settles and closes of machine-token (MACH) channels. MACH cannot pay fees, so without `candidateFeeTokens` these channels now pay fees in the default fee stablecoins (OUSD, the chain's default currency, then pathUSD) instead of in MACH. Channels in other tokens still pay in their own token.
