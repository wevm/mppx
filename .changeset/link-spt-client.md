---
'mppx': patch
---

Added `Link.Client.spt`, an `spt` callback for `stripe.charge` that creates a Link spend request from the challenge's terms, waits for the user's approval and pays with the approved Shared Payment Token.
