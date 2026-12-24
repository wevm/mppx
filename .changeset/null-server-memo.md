---
'mppx': patch
---

Changed Tempo charge clients and servers to treat a `methodDetails.memo` of `null` as no server memo, as an absent one. Such a challenge now accepts a pushed (`hash`) payment bound by its attribution memo, and its transaction claims expire as for a challenge without a memo, instead of the payment being refused.
