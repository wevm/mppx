---
'mppx': patch
---

Added `Link.maxPayment`, a `maxPayment` limit for the most one Link spend request can pay (500 USD), so clients refuse larger Stripe charges before asking the user to approve them.
