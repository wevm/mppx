---
'mppx': patch
---

Added an optional `ttlMs` to `Store.put`, honored by every store adapter: reads return `null` once the value expires, and adapters with a native expiry (memory, Redis `pexpire`, Upstash `px`, Cloudflare KV `expirationTtl`) also set it. The Tempo charge now writes the Receipt it keeps for recovering a lost response with that expiry.
