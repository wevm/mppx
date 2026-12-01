---
'mppx': patch
---

Added `requireHttps` to the server and client `Mppx.create` (and `Fetch.from` and `McpClient.wrap`), also turned on by `MPP_REQUIRE_HTTPS=1`: servers then answer plain HTTP requests with 400 instead of a Challenge, and clients refuse to send Credentials to `http:` URLs or MCP endpoints (or to relative URLs outside a browser), to pay a Challenge reached through a redirect from one, or to create a Credential for a Response from one, except on loopback. WebSocket session servers pass `secure` to `serveWebSocket` when the client connected over TLS. Plain HTTP stays allowed by default.
