---
'mppx': patch
---

Added `onChallenge` to `McpClient.wrap`, matching `Mppx.create`: return a Credential to send it, `undefined` to pay with the method's default Credential, or `false` to decline. Deprecated `onPaymentRequired`; it still works and will be removed in a later release.
