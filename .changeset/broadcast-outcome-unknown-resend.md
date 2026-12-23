---
'mppx': patch
---

Changed servers to answer a Tempo charge whose broadcast outcome is unknown with a 402 `payment-outcome-unknown` problem that re-offers the Challenge the Credential paid, instead of a 500 `internal-payment-error`. The fetch, MCP and CLI clients now treat `payment-outcome-unknown` like `payment-expired`: they send only the same Credential again, so the server settles the original transaction rather than a second one. When the fetch client stops without a settled payment, it emits `payment.failed` with a `PaymentOutcomeUnknownError` carrying the Credential it sent. A server with `waitForConfirmation: false` now settles a resent Credential whose earlier broadcast the node already holds.
