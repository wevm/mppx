---
'mppx': patch
---

Fixed `Credential.extractPaymentScheme` to ignore commas inside quoted strings, so it reads the same Payment credential the server's multiple-credential check counts.
