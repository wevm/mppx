---
'mppx': patch
---

Added `rebuildChallengeOnFailure` to `Method.toServer`: when set, the retry Challenge after a failed `verify` runs the `request` hook again with a `null` Credential, so it reflects state that `verify` changed (such as a retired single-use recipient). Other methods reuse the original Challenge.
