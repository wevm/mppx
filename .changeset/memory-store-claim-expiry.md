---
'mppx': patch
---

Fixed `Store.memory()` keeping expired replay claims: it now removes them when their key is next read or written and sweeps a few on every write, so memory stays bounded by unexpired claims. Sibling `tempo.charge()` and `tempo()` charge offers now share one store when none is passed, and a zero-amount proof whose Challenge expires before its claim is now rejected as expired.
