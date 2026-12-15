---
'mppx': patch
---

Fixed fee-token resolution picking a token whose balance was known to be too low for gas, or read as 0, when another token's balance could not be read; the unread token is used instead.
