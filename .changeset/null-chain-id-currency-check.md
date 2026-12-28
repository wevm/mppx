---
'mppx': patch
---

Fixed `tempo.charge` and `tempo.session` clients to check the currency on the resolved signing chain when a challenge's `methodDetails.chainId` is `null`, as they already did when it is absent.
