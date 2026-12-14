---
'mppx': patch
---

Added `spendRequestId` and `create` options to `Link.Client.spt` to pay with an existing Link spend request or pass extra create fields. The callback now retries reading a Shared Payment Token that Link hasn't attached to an approved request yet.
