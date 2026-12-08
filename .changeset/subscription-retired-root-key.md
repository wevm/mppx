---
'mppx': patch
---

Fixed `tempo.subscription` reusing an active subscription for a credential signed by a root key that an in-place account upgrade (TIP-1113) retired. Reuse now reads the signer's config commitment and rejects the credential when it is nonzero.
