---
'mppx': patch
---

Changed `evm.charge` with an x402 facilitator to check the facilitator's `GET /supported` before its first offer on a network, and to throw instead of offering when the facilitator doesn't list `exact` payments on it, such as a Base mainnet charge on a testnet facilitator. Facilitator clients without `supported()` aren't checked, and a failed `GET /supported` doesn't block payments.
