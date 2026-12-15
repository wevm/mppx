---
'mppx': patch
---

Changed the 402 an x402 route sends a stock x402 client (such as `@x402/fetch` or purl) under the default `routeBinding: 'required'` to say the route takes only route-bound payments and to pay with an mppx client, and added a one-time server warning naming `x402: { routeBinding: 'resource' }` as the way to accept those clients.
