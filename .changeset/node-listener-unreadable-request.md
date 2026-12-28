---
'mppx': patch
---

Fixed `Mppx.toNodeListener` to answer a request it can't read with an error response instead of rejecting: `405` for a method Fetch can't represent (`CONNECT`, `TRACE`, `TRACK`) and `400` for a request whose body didn't arrive, such as an aborted upload.
