---
'mppx': patch
---

Changed an invalid route `amount`, such as `"$0.01"`, to throw one readable error when the route is defined, naming the method, the field and the value (and saying to drop a leading `$`), instead of a raw Zod issue array.
