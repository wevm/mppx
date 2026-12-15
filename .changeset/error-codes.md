---
'mppx': patch
---

Added a stable `code` to payment errors, derived from their problem type (`verification_failed`, `session.insufficient_balance`) and sent in Problem Details, with a new `MppxError` base class. Added `Errors.find(error, Class)` and `Errors.code(error)` to read errors and codes from a `cause` chain instead of matching messages.
