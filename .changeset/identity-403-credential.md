---
'mppx': patch
---

Changed the identity 403's Problem Details `detail` to say "No payment was settled." only when the request carried no Payment Credential, since a client may have pushed its payment before sending one.
