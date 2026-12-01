---
'mppx': patch
---

Added support for passing several secret keys to `Mppx.create()` and `Challenge.verify()`, so servers keep verifying Challenges issued under a previous key while rotating it. Challenges are issued with the first key, and a single string works as before.
