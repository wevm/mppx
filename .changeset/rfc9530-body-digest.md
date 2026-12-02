---
'mppx': patch
---

Changed Challenge body digests to the RFC 9530 byte-sequence form `sha-256=:base64hash:`. Verification still accepts the bare `sha-256=base64hash` form earlier versions issued.
