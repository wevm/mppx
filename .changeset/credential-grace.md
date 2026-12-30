---
'mppx': patch
---

Added a `credentialGrace` option to `Method.toServer`, so a custom method can accept a Credential for a payment made in time but presented after its Challenge expires.
