---
'mppx': patch
---

Fixed session close and settlement edge cases. `superviseCloses` now bounds the payee close it sends in answer to a payer close request, sends no second close while an earlier one may still land, keeps refusing charges until that close can no longer land, and reports a close that paid less than the spend as `unrecovered`. A scheduled settlement now settles charges made during it once a close request stops new charges. `tempo.session()` now throws at construction on a store without atomic updates, and `Session.Server.charge` and `Session.Server.credit` throw on one. Channel updates that change nothing no longer write to the store, so they no longer postpone a stale Cloudflare settlement.
