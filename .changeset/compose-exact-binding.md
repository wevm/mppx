---
'mppx': patch
---

Fixed composed routes to send a Credential to the offer whose whole binding matches its Challenge, so an offer that leaves a field such as metadata unset no longer takes a Credential issued for a twin offer that sets it.
