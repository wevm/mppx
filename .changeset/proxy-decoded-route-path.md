---
'mppx': patch
---

Fixed `Proxy` route matching to compare percent-decoded path segments, so an encoded path picks the same route, and price, as the upstream that decodes it. A path with a malformed escape, or a segment that decodes to a `/`, `\`, `?`, `#`, control character or dot segment, now returns `404`, and upstream redirects are returned to the client instead of followed. A redirect within the service's base URL pointed at the same path under the service's proxy mount, a redirect to another origin was returned as sent, and one elsewhere on the upstream's origin or with an empty path segment was returned without its `Location`. A trailing slash in the request path, including at the service's mount root, was forwarded to the upstream, and the route was matched without it. Route keys written with percent escapes, such as `GET /items/%40private`, matched the decoded path.
