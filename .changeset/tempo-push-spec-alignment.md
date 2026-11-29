---
'mppx': patch
---

Aligned Tempo charge push payments (hash credentials) with the spec. The server now rejects them when the signed challenge sets `methodDetails.memo`, requires the attribution memo on the primary transfer rather than on any transfer, and skips other challenges' transfers in a batched transaction instead of rejecting it. Split transfers prefer one carrying this challenge's attribution memo and never count another challenge's. A transfer counted without this challenge's attribution memo, such as a plain split, is accepted only when the transaction pays no other challenge. The client pays a challenge with a server memo in pull mode and refuses an explicit push for it.
