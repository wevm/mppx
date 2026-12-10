---
'mppx': patch
---

Removed the Zone RPC URL, which may hold an API key in its path or query, from errors that Zone payments throw. viem's error types and causes are kept, including causes with read-only fields, and the URLs of nested fallback transports and the `path` and `input` fields of runtime fetch errors were covered too.
