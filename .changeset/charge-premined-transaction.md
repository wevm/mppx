---
'mppx': patch
---

Fixed Tempo charge servers settling a transaction Credential whose transaction was already onchain before the server broadcast it. Such a Credential is now refused as replayed unless the server holds its own broadcast record for that transaction and Challenge.
