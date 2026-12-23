---
'mppx': patch
---

Fixed `mppx/express` routes with `digest` to stop issuing Challenges whose digest covers a parsed body serialized again: when only a parsed body (`express.json()` or `express.urlencoded()` without `req.rawBody`) reaches mppx, a composed route leaves out the digest offer and a route with one offer answers with a 500.
