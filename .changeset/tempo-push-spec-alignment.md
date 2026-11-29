---
'mppx': patch
---

Aligned Tempo charge push payments (hash credentials) with the spec. The server now rejects them when the challenge sets `feePayer: true` or `methodDetails.memo`, requires the attribution memo on the primary transfer rather than on any transfer, and skips other challenges' transfers in a batched transaction instead of rejecting it. Push-only routes no longer set `feePayer: true` in their challenges. The client pays sponsored challenges in pull mode and refuses an explicit push for them.
