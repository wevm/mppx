---
'mppx': patch
---

Fixed session management requests through an identity-wrapped fetch timing the whole request against one deadline: each wire send is now timed on its own, and a refresh that fails or times out after a 401 returns that 401 instead of leaving a top-up's outcome unknown.
