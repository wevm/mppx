---
'mppx': patch
---

Fixed `tempo.charge` server verification of zero-amount proof credentials signed by an access key that the chain has not registered yet. The server now verifies a TIP-1165 pre-authorized signature: the account's root key must have signed the bundled key authorization for this chain, and the authorization must be unexpired and unrevoked.
