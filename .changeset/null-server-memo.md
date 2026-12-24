---
'mppx': patch
---

Changed Tempo charge clients and servers to treat a received `null` memo (`methodDetails.memo` or `splits[i].memo`) as absent. A challenge whose `methodDetails.memo` is `null` now accepts a pushed (`hash`) payment bound by its attribution memo, and its transaction claims expire as for a challenge without a memo, instead of the payment being refused.
