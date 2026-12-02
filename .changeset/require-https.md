---
'mppx': patch
---

Added an opt-in HTTPS-only mode: `requireHttps: true` (or `MPP_REQUIRE_HTTPS=1`) on the server and client `Mppx.create`, `Fetch.from`, `McpClient.wrap` and `sessionManager`. Servers answer 400 instead of a Challenge unless the request URL is `https:`, its host is loopback, or `X-Forwarded-Proto` is `https`; clients throw instead of sending a Credential to an `http:` or `ws:` URL on a host other than loopback.
