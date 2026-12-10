---
'mppx': patch
---

Sent World ID, World IdP, Poppy and Tempo ID verification and key requests without payment, so a `fetch` wrapped by another layer (such as `Identity.Client.wrapFetch`) does not pay a 402 from an identity issuer. A custom layer between them must pass the request options through to the inner `fetch` for this to apply.
