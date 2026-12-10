---
'mppx': patch
---

Removed the Zone RPC URL, which may hold an API key in its path or query, from errors that Zone payments throw. viem's error types and causes are kept.
