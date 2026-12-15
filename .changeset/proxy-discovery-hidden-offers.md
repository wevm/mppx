---
'mppx': patch
---

Added `hidden`, `parameters` and `offers` to proxy endpoint objects, to leave a route out of `/openapi.json`, emit its OpenAPI parameters, and advertise discovery offers (such as amount-less offers) for a handler whose price depends on the request.
