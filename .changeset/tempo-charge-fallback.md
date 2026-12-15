---
'mppx': patch
---

Added automatic fetch fallback between equivalent Tempo pull charges in OUSD, USDC.e and pathUSD when a pre-signing simulation found insufficient balance or an exhausted access key limit. Returning one candidate from `orderChallenges` kept the payment pinned to that offer.
