---
'mppx': patch
---

The client no longer paid a new Challenge when a paid `HEAD` retry was answered with a bodiless `402`, including a `HEAD` sent with an x402 payment header. It returned that response instead, unless it could resend the Credential it had prepared for the Challenge offered again.
