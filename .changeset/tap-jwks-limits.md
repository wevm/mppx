---
'mppx': patch
---

`Tap.Jwks.resolver` now fails a fetch whose key set is larger than 64 KiB or holds more than 64 keys, and caches only the key members it reads. HTTP message signature verification refuses a used nonce before reading a request body to check its `content-digest`.
