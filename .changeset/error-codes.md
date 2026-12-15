---
'mppx': patch
---

Added a stable, machine-readable `code` to payment errors. `PaymentError` now extends a new `MppxError` base class, its `code` is derived from the problem type (`verification_failed`, `session.insufficient_balance`), and `CredentialReplayedError` and `MultipleCredentialsError` narrow it to `credential_replayed` and `multiple_credentials`. Problem Details responses include `code` as an extension member. Added `Errors.find(error, Class)` and `Errors.code(error)`, which search an error's `cause` chain, so callers can match on codes instead of messages.
