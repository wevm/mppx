---
'mppx': patch
---

Changed `evm.charge` with an x402 facilitator to check the facilitator's `GET /supported` before offering x402 on a network. If the facilitator doesn't list `exact` x402 v2 payments on it, such as a Base mainnet charge on a testnet facilitator, the route withholds its x402 offer, keeps its other offers and logs why. Routes with a custom `settle` or SIWX, facilitator clients without `supported()`, and a `GET /supported` that fails, times out after 5 seconds or is unreadable aren't blocked. Each answer is remembered for a minute and shared by every offer on the same facilitator, such as each currency of `evm({ currencies })`.
