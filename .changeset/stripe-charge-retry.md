---
'mppx': patch
---

Added recovery for Stripe charges with an unknown outcome: they are answered with a 500 and `Retry-After`, and sending the same Credential again pays for the request once Stripe's PaymentIntent succeeded. Pass `store` to `stripe.charge` to share this across server instances.
