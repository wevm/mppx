---
'mppx': patch
---

Fixed the CLI Stripe method to check the challenge's `livemode` against the secret key's mode before minting a Shared Payment Token, so a test key no longer pays a live mode challenge and a live key no longer pays a test mode challenge.
