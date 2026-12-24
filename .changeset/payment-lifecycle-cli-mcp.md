---
'mppx': patch
---

Refactored the MCP client and the `mppx` CLI to drive payments through the internal payment lifecycle state machine, so one code path creates every Credential. Behavior is unchanged.
