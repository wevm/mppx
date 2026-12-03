---
'mppx': patch
---

Fixed `tempo.charge` to follow `req-tempo-charge-031`, `req-tempo-charge-010` and `req-tempo-charge-042`: the server refuses a `hash` credential for a challenge with `feePayer: true` and a credential for a challenge with no splits or more than 10, and the client pays a challenge with `feePayer: true` only with a transaction, refusing one that supports only `push` unless it pays it from its Zone.
