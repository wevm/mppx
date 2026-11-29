---
'mppx': patch
---

Made `tempo.charge` proof credentials single use per Challenge by default, claimed in the configured `store` (or the default fallback store) until the Challenge expires, rather than only when `store` was passed.
