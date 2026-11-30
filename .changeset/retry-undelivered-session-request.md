---
'mppx': patch
---

Added one retry without a second charge for a Tempo session HTTP request whose response was not delivered, when the retry presents the same voucher. Added the `onReceipt` server method hook, called when a verified credential's receipt is handed to the application.
