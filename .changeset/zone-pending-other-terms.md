---
'mppx': patch
---

Held back Zone payments while an earlier withdrawal to the same recipient was unresolved. A new challenge from the same server and route (or request path, when the server names no route) with other terms (amount, splits) now fails with `ZoneSettlementPendingError` instead of withdrawing again. Once the earlier challenge can no longer be redeemed, the client looks up on Tempo whether its withdrawal settled before paying: a settled withdrawal is reported once (`ZoneSettlementPendingError` with `settled: true`), and a bounced one lets the new challenge pay.
