---
'mppx': patch
---

Changed servers to answer a Tempo charge whose broadcast outcome is unknown with a 402 `payment-outcome-unknown` problem and no Challenge, instead of a 500 `internal-payment-error`, so a client has nothing new to pay. The fetch, MCP and CLI clients now send the same Credential again when they get `payment-outcome-unknown`, and when they stop without a settled payment they report that Credential: fetch emits `payment.failed` with a `PaymentOutcomeUnknownError`, the MCP client throws one and the CLI says the payment may still settle.
