---
'mppx': patch
---

Fixed `mppx/express` routes with `digest` to answer a body that reached mppx only as a parsed value (`express.json()` or `express.urlencoded()` without `req.rawBody`) with a 500 instead of issuing a Challenge whose digest covers the body serialized again.
