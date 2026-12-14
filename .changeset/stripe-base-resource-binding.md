---
'mppx': patch
---

Changed Stripe's Base rail (`stripe.create().base.charge()` and `.additional({ base })`) to default `x402.routeBinding` to `'resource'`, so stock x402 clients such as purl and `@x402/fetch` can pay a scoped route. Pass `routeBinding: 'required'` to keep the route mppx-only.
