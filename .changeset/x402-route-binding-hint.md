---
'mppx': patch
---

Changed the default x402 `routeBinding` from `'required'` to `'resource'`, so stock x402 clients (such as `@x402/fetch` and purl) can pay scoped routes, including Stripe's Base rail, without extra options. Such a payment is bound to its route only by x402's unsigned `resource` echo, a design limitation of x402; use MPP, or set `x402: { routeBinding: 'required' }`, for stronger guarantees. Under `'required'`, a stock client's 402 now says the route takes only route-bound payments.
