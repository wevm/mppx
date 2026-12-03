---
'mppx': patch
---

Added an optional `challenge` hook to identity payment checks that returns headers for every 402 of the route, such as a proof request bound to its Challenges. A route can now return `result.challenge` as is, so payment checks like x401 work with the framework middlewares, `compose` and the proxy.
