---
'mppx': minor
---

Made x402 an opt-in client protocol. `Transport.http()` now speaks MPP and MCP only; pass `Transport.http({ protocols: [x402.protocol()] })` with `protocol` from `mppx/x402` to `Mppx.create` or `Fetch.from` to let a client pay x402 offers. `Spend.readReceipt(response)` reads an x402 `PAYMENT-RESPONSE` only when given that transport as its second argument. Core client modules no longer import `mppx/x402`: spending limits, offer matching and receipts reach x402 through the challenge origin and the transport.
