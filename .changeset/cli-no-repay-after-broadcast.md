---
'mppx': patch
---

Fixed the CLI to stop after a 402 answers a credential whose payment it already broadcast (a Tempo push or Zone transfer), reporting the transaction hash instead of paying the server's new challenge, as `Mppx.fetch` does. The hash is reported even when the 402 body cannot be read in full.
