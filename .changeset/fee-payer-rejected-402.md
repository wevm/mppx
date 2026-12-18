---
'mppx': patch
---

Raised the default fee payer `maxGas` for transactions that carry a key authorization from 8M to 15M, and answered a fee payer's refusal to sponsor a Tempo charge with a 402 `VerificationFailedError` ("fee payer rejected the transaction") instead of a 500 `InternalPaymentError`.
