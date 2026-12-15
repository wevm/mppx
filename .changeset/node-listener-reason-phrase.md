---
'mppx': patch
---

Fixed `Mppx.toNodeListener` and `NodeListener.sendResponse` writing an empty HTTP/1.1 reason phrase. A 402 Challenge now has the status line `402 Payment Required`.
