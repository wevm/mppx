---
'mppx': patch
---

The client no longer paid a new Challenge when a paid `HEAD` retry was answered with a bodiless `402`. It returned that response instead, and still resent the same Credential when the server offered the same Challenge again.
