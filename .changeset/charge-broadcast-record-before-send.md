---
'mppx': patch
---

Tempo charge servers now write their broadcast record before sending a transaction, so a store failure can no longer leave a sent transaction unrecognised on retry, and a retry that finds its own earlier broadcast already included settles from that receipt instead of sending it again.
