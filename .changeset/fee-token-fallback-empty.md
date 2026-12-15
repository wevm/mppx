---
'mppx': patch
---

Fixed fee-token resolution picking pathUSD as a fallback when its balance was read as 0 and no token was funded; the first token whose balance could not be read is used instead.
