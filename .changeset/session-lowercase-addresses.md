---
'mppx': patch
---

Changed Tempo session Challenges and Credentials to carry addresses in lowercase hex, as the session spec requires. Servers now bind a Challenge's `currency` and `recipient` case-insensitively, so a Challenge issued with a checksummed address still verifies.
