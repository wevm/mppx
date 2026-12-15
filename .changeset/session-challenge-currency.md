---
'mppx': patch
---

Added `currencies` to `tempo.sessionManager`, and session clients now pick a server's session offer in an allowed currency, or in an existing channel's currency, instead of the first offer. This applies to WebSocket opens, voucher retries, top-ups and closes.
