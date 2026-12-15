---
'mppx': patch
---

Added `settlement.success` and `settlement.failed` server events: `mppx.on('settlement.success', handler)` runs when a session settlement or close transaction is confirmed, and `settlement.failed` when one fails. Deprecated `tempo.session`'s `onSessionSettlement` and `onSessionSettlementFailure`; they still work and will be removed in a later release.
