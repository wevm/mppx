---
'mppx': patch
---

Added `Charge.inspect()` to `mppx/tempo`, which reads the payer, transfers, fee and expiry a charge Credential's transaction signs, and a `maxFee` option on the `tempo.charge` client. The client now refuses to send a pull transaction that differs from the one it asked the account to sign.
