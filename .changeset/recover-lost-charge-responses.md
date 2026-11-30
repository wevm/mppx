---
'mppx': patch
---

Added recovery of a Tempo charge whose response was lost: when the Challenge carries a nonce (the default), on a `GET` or `HEAD` route or one whose Challenge binds the request body digest, the server answers the same Credential sent again for the same request once with the original Receipt instead of charging again, even after its Challenge expired. Other requests are unchanged.
