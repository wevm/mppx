---
'mppx': patch
---

Deprecated returning a Credential from `challenge.received` event handlers (decide how to pay in `onChallenge`), the client and server `onX` event shortcuts (use `on(name)`), the per-method `onPaymentSuccess` server option (use `mppx.on('payment.success')`), and `rebuildChallengeOnFailure`. All will be removed in a later release.
