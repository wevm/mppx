---
'mppx': patch
---

Added `network` and `binding` options to `tempoX402()`: `network: 'eip155:84532'` pays on Base Sepolia with a sandbox API key, and `binding: false` stops routes from advertising `extra.tempoSettlementBinding` so x402 clients that can't sign the bound nonce can pay. `tempoX402()` now also sends the API key on `GET /supported`, where the facilitator lists the networks the key may use.
