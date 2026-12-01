---
'mppx': patch
---

Fixed the Express adapter to pass the raw request body to mppx: it now uses `req.rawBody` when a body parser keeps it, so body digests and signatures over the body verify.
