---
'mppx': patch
---

Fixed the fetch client, the MCP client and the `mppx` CLI paying a fresh Challenge after a server answered a Credential they sent with payment-expired, which could pay twice. They now return that answer, and send the same Credential again only when the server offers its Challenge again.
