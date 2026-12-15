---
'mppx': patch
---

Added recovery for Stripe charges with an unknown outcome: they are answered with a 500 and `Retry-After`, and sending the same Credential again returns Stripe's stored result, so a charge that succeeded pays for the request once instead of being rejected as a replay. Pass `store` to `stripe.charge` to share this across server instances.
