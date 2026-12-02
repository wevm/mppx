---
'mppx': patch
---

Added an `spt` option to the Stripe `charge` client for wallets that already hold a Shared Payment Token: pass the token, or a callback that returns it for the challenge's terms, instead of `createToken` and `paymentMethod`.
