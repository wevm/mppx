---
'mppx': patch
---

Added `AcceptPayment.negotiate` to `mppx/server`, which orders Challenges a server built itself by a request's `Accept-Payment` header, as `Mppx.compose` does.
