---
'mppx': patch
---

Tempo charge clients now put the attribution memo on every split transfer that has no memo of its own, so each split is bound to the challenge it pays. An access key whose call scopes name split recipients must allow `transferWithMemo` to them, as it already must for the primary recipient.
