---
'mppx': patch
---

Changed `tempoX402()` to leave payout binding off by default, so routes no longer advertise `extra.tempoSettlementBinding: 'nonce-v1'` and any x402 client, such as `@x402/fetch` or purl, can pay them. Pass `binding: true` to require buyers to sign the payout address into the payment nonce.
