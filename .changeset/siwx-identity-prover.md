---
'mppx': patch
---

Added `Siwx.prover`, an identity prover that answers an x402 `sign-in-with-x` 402 before mppx pays: `Mppx.create({ identity: [Siwx.prover({ account, scope })] })`. Identity provers can now return headers from a new `paymentRequired` hook to resend an unpaid 402 once; when the server still answers 402, mppx pays that 402 without those headers.
