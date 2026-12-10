---
'mppx': patch
---

Stopped accepting root key signatures from accounts that registered a TIP-1166 config: the ERC-8004 verifier now reads the wallet's config commitment before accepting a recovered EOA signature, and session close authorizations from a payer distinct from the voucher signer require the payer's config commitment to be zero.
