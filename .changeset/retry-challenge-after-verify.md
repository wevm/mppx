---
'mppx': patch
---

Added `rebuildChallengeOnFailure` to `Method.toServer`: when set, the retry Challenge after a failed `verify` runs the `request` hook again with a `null` Credential, so it reflects state that `verify` changed (such as a retired single-use recipient). A rebuild that fails or takes longer than 2 seconds falls back to the original Challenge, which other methods always reuse.
