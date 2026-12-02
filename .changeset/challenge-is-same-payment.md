---
'mppx': patch
---

Added `Challenge.isSamePayment(approved, next)`, which says whether a freshly issued challenge asks for the payment a payer approved, ignoring the `id`, `expires`, issuance-only metadata (such as `_mpp_nonce`) and Tempo session snapshots that change on every issuance. The `mppx` CLI's approval check now uses it.
