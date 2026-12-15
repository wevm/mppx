---
'mppx': patch
---

Tightened `Credential.deserialize` and `Receipt.deserialize` to require unpadded base64url and lowercase ASCII method names, and spaces after the Payment scheme. Kept legacy parsing in `Credential.fromRequest` and `Receipt.fromResponse` with a one-time warning.
