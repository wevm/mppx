---
'mppx': patch
---

Changed `tempo.session()`'s `sponsorshipLimit` so a fee payer's sponsored transactions are limited by default. When fee sponsorship is enabled, each payer now gets 10 sponsored transactions per UTC day (`sponsorshipLimit.perDay`, default `10`), counted in the session's `store` unless `sponsorshipLimit.store` names another. Opens, top-ups and closes that capture nothing new now share one count across all of a payer's channels, so closing a channel and opening another no longer resets it. An open or top-up over the limit, or one whose signatures prove no payer, is broadcast unsponsored, and a close that captures nothing new over the limit is rejected so the payer closes the channel on chain. Pass `sponsorshipLimit: false` to turn the limit off.
