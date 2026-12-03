---
'mppx': patch
---

Added the Tempo x402 facilitator's `nonce-v1` recipient binding. When payment requirements carry `extra.tempoSettlementBinding: 'nonce-v1'`, x402 exact clients sign a nonce that commits to `extra.tempoSettlement` and send its salt as `payload.tempoSettlementSalt`; `evm.charge` servers forward the salt to the facilitator and accept the binding on route-bound credentials; and `tempoX402()` routes advertise the binding.
