---
'mppx': patch
---

Added the reason each offered Challenge was rejected to the client's "No method found" error, such as a currency outside `currencies` or an amount over `maxAmount`, and added a `rejectionReason` hook to `Method.toClient`. Updated the README quick start to charge on Tempo testnet, matching mpp.dev.
