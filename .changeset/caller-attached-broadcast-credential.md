---
'mppx': patch
---

Prevented payment-aware HTTP and MCP clients from creating a second payment when a caller-attached broadcast Tempo credential receives a payment-required response without an `invalid-challenge` problem, throwing `PaymentOutcomeUnknownError` with the transaction hash instead.
