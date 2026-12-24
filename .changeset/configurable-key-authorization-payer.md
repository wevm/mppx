---
'mppx': patch
---

Fixed `tempo.session` not attributing an open or top-up to its payer when a TIP-1166 configurable account authorized the signing access key in the same transaction. Inline key authorizations bound to another account no longer authenticate the payer, configurable account authorizations must name the exact chain, and a failed config commitment read now returns a retryable error instead of rejecting the open or broadcasting it unsponsored.
