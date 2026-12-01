---
'mppx': patch
---

HTTP message signature verification now throws instead of checking a covered `content-digest` against a body that was already read, parsed by Express without its raw bytes, or dropped from a `GET` or `HEAD` request, and claims a digest-bound nonce before reading the body when the nonce store can release it again.
