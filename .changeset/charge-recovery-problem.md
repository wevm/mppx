---
'mppx': patch
---

Fixed Tempo charge recovery to return `verification-failed` when a mined transfer was already counted. Ordinary replays still return `invalid-challenge`.
