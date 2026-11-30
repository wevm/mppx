---
'mppx': patch
---

Changed `tempo.charge` on the server to require the attribution memo bound to the Challenge on every `transaction` credential the server does not co-sign as fee payer, not only when the node already held the transaction. mppx clients already add this memo. A retry of a transaction the server already broadcast for the same Challenge with an unknown outcome is still recovered without it.
