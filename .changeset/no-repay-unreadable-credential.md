---
'mppx': patch
---

Fixed `Fetch` paying a new challenge when a credential the caller attached, or one it sent itself, can't be read: a `Payment` credential over the size limit or not decodable now returns the 402, and an own `Payment` credential a method can't read throws `PaymentOutcomeUnknownError`, while one in another scheme, such as an x402 payload, gets a new challenge. MCP request bodies sent as a Blob or buffer, or that aren't valid UTF-8, are read for an attached credential, an MCP request whose body can't be read returns its 402 unpaid, and `init.body: null` keeps reading a Request's MCP body. Tempo push and Zone payments now refuse to pay before broadcasting when their credential would be too large to send.
