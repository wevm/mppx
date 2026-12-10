---
'mppx': patch
---

Sent World ID, World IdP, Poppy and Tempo ID verification and key requests without payment, so a `fetch` wrapped by another layer (such as `Identity.Client.wrapFetch`) never pays a 402 from an identity issuer.
