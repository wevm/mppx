---
'mppx': patch
---

Fixed the retry Challenge after a failed `verify`: methods with a `request` hook now get it run again without the Credential, so the retry reflects state that `verify` changed (such as a retired single-use recipient).
