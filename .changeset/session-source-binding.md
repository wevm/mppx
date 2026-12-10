---
'mppx': patch
---

Fixed `tempo.session` servers accepting `topUp` and `close` credentials whose `source` names an account other than the channel's payer. A `source`, when present, is now checked against the channel payer as it already was for vouchers.
