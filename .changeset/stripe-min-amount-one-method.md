---
'mppx': patch
---

Fixed Stripe's crypto rails offering and taking a charge under 0.01 on a route with one method, where `canOffer` doesn't run, then skipping the PaymentIntent. Such a route now fails the request with `Errors.OfferUnavailableError` instead of offering the charge. Zero-amount proofs are still offered. A composed route still drops only the sub-cent Stripe offer, including when a `request` hook quotes under 0.01, and serves the others.
