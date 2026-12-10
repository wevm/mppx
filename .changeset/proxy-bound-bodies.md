---
'mppx': patch
---

Fixed `Proxy` to cap request bodies without a Payment credential at `maxRequestBodySize`: a route's identity verifier that reads past it now gets a read error, and the proxy answers `413 Payload Too Large`. The Challenge is still sent without reading the body. The capped body stays a byte stream, so a verifier can read it with a BYOB reader, and when a verifier read only part of it or left a read pending, the Node listener read the rest before responding instead of waiting on the body forever.
