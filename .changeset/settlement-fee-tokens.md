---
'mppx': patch
---

Fixed payee-side session settles and closes of MACH channels, which now pay fees in the default fee stablecoins instead of MACH, which cannot pay fees. Channels in other tokens still pay in their own token.
