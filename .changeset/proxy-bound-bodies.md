---
'mppx': patch
---

Fixed `Proxy` to cap request bodies without a Payment credential at `maxRequestBodySize`: a route's identity verifier that reads past it now gets a read error, and the proxy answers `413 Payload Too Large`. The Challenge is still sent without reading the body. The capped body has the same stream type as the request's, so a verifier can read a byte stream with a BYOB reader, and empty chunks are skipped. When a verifier read only part of it or left a read pending, the Node listener lets the rest arrive before responding instead of waiting on the body forever. Tempo ID and ERC-8004 verifiers check a request and the proxy's capped copy of it once.
