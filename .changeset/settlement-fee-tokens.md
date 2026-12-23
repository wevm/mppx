---
'mppx': patch
---

Fixed payee-side session settles and closes of MACH channels, which now pay fees in the default fee stablecoins instead of MACH, which cannot pay fees. Channels in other tokens still pay in their own token. An account paying its own fee names a fee token only among the default fee stablecoins, and leaves it to the chain when none is funded or the balances can't be read within 5 seconds.
