---
'mppx': patch
---

Added the `credentialGraceMs` option to `tempo.charge`, which also accepts a `hash` Credential presented after its Challenge expires when its transaction was mined before the expiry; `zoneCredentialGraceMs` is now a deprecated alias for it. The fetch client no longer pays a new Challenge after a 402 answers a push (`hash`) payment it already broadcast, and throws `PaymentOutcomeUnknownError` with the transaction hash instead.
