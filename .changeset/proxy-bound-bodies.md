---
'mppx': patch
---

Fixed `Proxy` to cap request bodies without a Payment credential at `maxRequestBodySize`: a route's identity verifier that reads past it now gets a read error, and the proxy answers `413 Payload Too Large`. The Challenge is still sent without reading the body. The capped body stays a byte stream, so a verifier can read it with a BYOB reader, and when a verifier reads only part of it, the proxy reads the rest before it responds, so a Node listener sends the Challenge instead of waiting on the body.
