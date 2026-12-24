---
'mppx': patch
---

Changed servers to compare a Challenge's hex `currency` and `recipient` case-insensitively when binding a Credential to its route, so a Challenge issued with a checksummed address still verifies when the route's address differs only in case.
