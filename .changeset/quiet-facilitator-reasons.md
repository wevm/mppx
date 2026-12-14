---
'mppx': patch
---

Fixed x402 payments forwarding a facilitator's free-text `invalidMessage` or `errorMessage`, such as a raw contract revert with its call arguments, to the client in the 402. The 402 now names the facilitator's reason code, such as `insufficient_funds`, or a generic reason.
