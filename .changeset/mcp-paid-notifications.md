---
'mppx': patch
---

Fixed `Transport.mcp()` verifying and running a paid operation sent as a JSON-RPC notification: a request without an `id` now has its Credential ignored, so it gets a Challenge and never runs.
