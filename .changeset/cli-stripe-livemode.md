---
'mppx': patch
---

Fixed the CLI Stripe method to check the challenge's `livemode` against the secret key's mode before minting a Shared Payment Token, so a test key no longer pays a live mode challenge and a live key no longer pays a test mode challenge. When a server offers Stripe challenges for both modes, the CLI now pays the one that matches the secret key's mode instead of the first one offered. `mppx validate` with a Stripe test key now skips a live mode challenge as before instead of reporting a failed payment.
