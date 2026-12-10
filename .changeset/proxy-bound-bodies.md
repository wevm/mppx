---
'mppx': patch
---

Fixed `Proxy` to cap request bodies without a Payment credential at `maxRequestBodySize`: a route's identity verifier that reads past it now gets a read error, and the proxy answers `413 Payload Too Large`. The Challenge is still sent without reading the body.
