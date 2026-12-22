---
'mppx': patch
---

Fixed `Currency.isToken` to return `false` when `addresses` is `null`, so `Currency.resolve` and `Currency.find` no longer throw a `TypeError` for such a value.
