---
'mppx': patch
---

Fixed Tempo session SSE responses omitting the `Payment-Receipt` header: a streamed response now carries the receipt in its initial headers as well as in its final `payment-receipt` event.
