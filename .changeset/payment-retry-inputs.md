---
'mppx': patch
---

Fixed CLI payment retries after a supplied credential or an invalid Challenge. Checked MCP credentials in JSON-only request bodies and retained the original bytes of mutable request buffers.

Returned an invalid Challenge for Stripe PaymentIntent idempotency conflicts so clients stop retrying.
