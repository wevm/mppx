---
'mppx': patch
---

Refactored `Transport.mcp()` and `Transport.mcpSdk()` to share one implementation for reading credentials, building payment challenge errors and attaching receipts. Behavior is unchanged.
