---
'mppx': patch
---

`mppx validate <url>` now validates the URL itself as a `GET` endpoint when the server serves no discovery document and the URL names a route, instead of failing. The missing document is reported as a warning. `discovery()` defaults the OpenAPI `info.title` to `'API'` when no realm is set, so its document passes validation without `info.title`.
