---
'mppx': patch
---

Added `stage` to the server's `payment.failed` event context: the verification step that raised the failure (such as `simulateTempoTransaction` or `sendRawTransaction` for Tempo charges), so an internal failure no longer needs stack matching to locate.
