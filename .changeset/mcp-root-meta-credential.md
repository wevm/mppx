---
'mppx': patch
---

Fixed `Transport.mcp()` ignoring a Credential sent in the root-level `_meta` of a JSON-RPC request: it now reads `params._meta` and then the root.
