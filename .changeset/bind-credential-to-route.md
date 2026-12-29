---
'mppx': patch
---

Bound a Credential to its route in one server function that runs before any method-specific verification, and made the evm charge verify against the route's request instead of the Credential's echo. A Credential issued for a route with a different `externalId` is now rejected for `evm` and `stripe` charges.
