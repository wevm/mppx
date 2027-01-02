---
'mppx': patch
---

Added `available`, `required` and `token` to `Errors.InsufficientBalanceError`, set when a Tempo payment stops before signing because the payer's balance is too low. They are not sent in Problem Details.
