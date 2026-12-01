---
'mppx': patch
---

Fixed the Express and Elysia adapters to pass raw request bodies to mppx. Express now uses `req.rawBody` when a body parser keeps it, and Elysia guards on routes with `digest` or `identity` keep the unparsed body, so body digests and signatures over the body verify.
