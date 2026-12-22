---
'mppx': patch
---

Fixed discovery validation to require method, intent, and amount on every payment offer. Proxy offers without an amount now publish `amount: null` for dynamic pricing.
