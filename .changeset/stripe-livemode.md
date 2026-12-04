---
'mppx': patch
---

Added `livemode` to Stripe charge challenges (`methodDetails.livemode`) and to `stripe.charge` on the client, which refuses a challenge for the other mode before creating an SPT.
