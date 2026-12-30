---
'mppx': patch
---

Added a `credentialGraceMs` option to `Method.toServer`, so a custom method can accept a Credential for a payment made in time but presented after its Challenge expires. Added `Method.redeemableUntil`, which says how long such a method keeps its record of a used payment.
