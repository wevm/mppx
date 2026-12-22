---
'mppx': patch
---

Fixed the Tempo charge client to pay a charge only when its `currency` is a TIP-20 token address, as the Tempo charge spec requires. Other offers are skipped during selection and refused before spending options, RPC requests or signing.
