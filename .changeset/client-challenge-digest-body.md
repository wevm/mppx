---
'mppx': patch
---

Fixed the fetch client to refuse a Challenge whose `digest` is not the SHA-256 digest of the request body it would pay for, before any hook or Credential, and to pay a later offer that matches instead.
