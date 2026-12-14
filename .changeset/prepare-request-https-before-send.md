---
'mppx': patch
---

Changed `prepareRequest` with `requireHttps` to refuse a plain `http:` URL, or a redirect to one, before sending it, so the unpaid request's headers and body never go out in the clear.
