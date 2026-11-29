---
'mppx': patch
---

Changed `tempo.charge` on the server to require the attribution memo bound to the Challenge on every `transaction` credential the server does not co-sign as fee payer, not only when the node already held the transaction. mppx clients already add this memo.
