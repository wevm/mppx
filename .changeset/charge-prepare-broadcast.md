---
'mppx': patch
---

Added `prepareBroadcast` and `simulateBeforeBroadcast` options to the Tempo `charge` server method, to receive a transaction's exact final bytes before broadcast and to skip pre-broadcast simulations of payer-funded transactions when the confirmed receipt gates settlement (sponsored transactions always simulate). A reverted receipt now throws a `VerificationFailedError` with `details.revertedTransaction`.
