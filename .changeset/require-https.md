---
'mppx': patch
---

Added `requireHttps` to the server and client `Mppx.create` (and `Fetch.from`), also turned on by `MPP_REQUIRE_HTTPS=1`: servers then answer plain HTTP requests with 400 instead of a Challenge, and clients refuse to send Credentials to `http:` URLs, except on loopback. Plain HTTP stays allowed by default.
