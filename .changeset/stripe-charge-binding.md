---
'mppx': patch
---

Fixed `stripe.charge` to reject a Credential whose Challenge was issued with a different Business Network (`networkId`) or metadata than the route now requests. The 402 retry carries a fresh Challenge for the current request.
