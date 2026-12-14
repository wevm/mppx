---
'mppx': patch
---

Fixed Stripe's crypto rails offering and taking a charge under 0.01 on a route with one method, where `canOffer` doesn't run, then skipping the PaymentIntent. Defining such a route now throws.
