---
'mppx': patch
---

Refactored the fetch client and `Mppx.createCredential` to drive payments through the internal payment lifecycle state machine. The paid retry now goes to the URL its Credential was created for, even when the caller changes its `URL` object meanwhile.
