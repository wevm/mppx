---
'mppx': patch
---

Fixed fee-token resolution picking a token whose balance was known to be too low for gas, or read as 0, when another token's balance could not be read; the unread token is used instead. A machine-token charge, whose gas budget is estimated before gas estimation, keeps its largest funded balance unless the pathUSD fallback could not be read.
