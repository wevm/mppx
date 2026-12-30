---
'mppx': patch
---

Moved the RFC 9110 auth-param parsing for `WWW-Authenticate`, `Authorization`, `Payment-Receipt` and `Accept-Payment` into one shared tokenizer module. Header parsing behavior is unchanged.
