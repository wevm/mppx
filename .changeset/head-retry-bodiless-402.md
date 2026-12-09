---
'mppx': patch
---

The client no longer paid a new Challenge when a paid `HEAD` retry was answered with a bodiless `402`. It returned that response instead, unless the server offered again the Challenge of a Credential the client had prepared, which it resent.
