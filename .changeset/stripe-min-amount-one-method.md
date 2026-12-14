---
'mppx': patch
---

Fixed Stripe's crypto rails offering and taking a charge under 0.01 on a route with one method, where `canOffer` doesn't run, then skipping the PaymentIntent. Such a route now fails the request with an error instead of offering the charge. Zero-amount proofs are still offered, and a composed route still drops only the sub-cent Stripe offer.
