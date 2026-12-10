---
'mppx': patch
---

Session clients confirmed a server-reported deposit above the local deposit against on-chain channel state before planning top-ups or vouchers, and recovered or hydrated cumulative authorization only from a signed voucher verified against the channel's own authorized signer (plus the current request amount, or the server's `minVoucherDelta` when larger), no longer from an unsigned `requiredCumulative` or `spent`.
