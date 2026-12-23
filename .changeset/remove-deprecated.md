---
'mppx': minor
---

Removed the APIs deprecated before this release, including `Method.toServer`'s `verify` hook, per-method `onPaymentSuccess`, the `on*` event methods and the `currency` option. `MIGRATING.md` lists each replacement, and passing a removed server option now throws a `TypeError`.
