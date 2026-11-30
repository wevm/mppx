---
'mppx': patch
---

Added the `credentialGraceMs` option to `tempo.charge`, which also accepts a `hash` Credential presented after its Challenge expires when its transaction was mined before the expiry, for Challenges issued by this release; `zoneCredentialGraceMs` is now a deprecated alias for it. The fetch client and `McpClient.wrap` no longer pay a new Challenge after one answers a push (`hash`) or Zone (`zone`) payment the client already made, and throw `PaymentOutcomeUnknownError` with the transaction hash instead; a 402 without a new Challenge is returned as before. The tempo client now throws when its push transaction reverts instead of sending a Credential for it.
