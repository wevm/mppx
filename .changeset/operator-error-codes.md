---
'mppx': patch
---

Added `code` to mppx's errors that are not Problem Details, such as `tempo.simulation_failed` and `tempo.fee_payer_rejected`, which now extend `MppxError`. Exported `FeePayerValidationError` from `mppx/tempo` with typed `reason` and `details`, and added `reason` to `VerificationFailedError`, so callers can stop parsing error messages.
