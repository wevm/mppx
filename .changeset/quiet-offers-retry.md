---
'mppx': patch
---

Fixed composed routes rejecting a Credential that no offer accepts, such as a session top-up posted with a Challenge issued for `GET`, with the first offer's Challenge. The offer with the Credential's terms now rejects it, so the retry Challenge is in the Credential's currency and a session top-up in any offered currency succeeds.
