---
'mppx': patch
---

Added automatic fallback in `fetch`: when a Tempo charge offer can't be paid before signing (insufficient balance, access key limit or `maxPayment`), it tries the next offer from the same 402 that differs only in currency.
