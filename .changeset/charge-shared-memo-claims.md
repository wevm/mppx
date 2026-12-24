---
'mppx': patch
---

Fixed Tempo charge servers releasing the replay claim of a transaction that paid a route's shared `methodDetails.memo` when its Challenge expired, which let a later Challenge with the same memo accept the same transfer. Those claims now never expire.
