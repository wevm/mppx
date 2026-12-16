---
'mppx': patch
---

Fixed `Challenge.deserialize` and `Challenge.deserializeList` to accept only spaces and horizontal tabs as optional whitespace in `WWW-Authenticate` auth-params. Other whitespace, such as no-break spaces, line separators, vertical tabs and form feeds, is now refused as malformed.
