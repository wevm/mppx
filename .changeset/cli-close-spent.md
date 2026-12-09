---
'mppx': patch
---

Fixed the CLI session close summary to report the amount the server settled (the close receipt's `spent`) instead of the signed voucher total, which it now labels as authorized when no receipt amount is available.
