---
'mppx': patch
---

Fixed `Currency.isToken` to return `false` when `addresses` is `null`, and `Currency.find` to skip values that are neither addresses, tokens nor resolved tokens, so `Currency.resolve` and `Currency.find` no longer throw a `TypeError` for such a value.
