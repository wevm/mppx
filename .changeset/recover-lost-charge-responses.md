---
'mppx': patch
---

Added recovery of a Tempo charge whose response was lost: the server answers the same Credential sent again for the same request once with the original Receipt instead of charging again, even after its Challenge expired, and a concurrent duplicate waits for the first to settle. The client now resends the same charge Credential once after a lost response.
