---
'mppx': patch
---

Added `handle()` to server route handlers, such as `mppx.charge({ amount }).handle(request, () => Response.json(...))`, which returns the 402 Challenge or attaches the Receipt to the response the route returns.
