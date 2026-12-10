---
'mppx': patch
---

Fixed `Fetch` paying a 402 for a request whose body can only be read once (a `ReadableStream` or async iterable in `init.body`). The first request already sent that body, so the paid retry could not send it again; the 402 is now returned unpaid. A `Request` input with a stream body is still paid and sent again.
