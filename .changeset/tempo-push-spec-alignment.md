---
'mppx': patch
---

Aligned Tempo charge push payments (hash credentials) with the spec. The server now rejects them when the signed challenge sets `feePayer: true` or `methodDetails.memo`, requires the attribution memo on the primary transfer rather than on any transfer, and skips other challenges' transfers in a batched transaction instead of rejecting it. A transfer counted without this challenge's attribution memo, such as a plain split, is accepted only when the transaction pays no other challenge. Sponsored challenges now advertise only pull, and push-only routes no longer set `feePayer: true`. The client pays sponsored challenges in pull mode, and a client set to push skips offers it can't pay by push.
