---
'mppx': patch
---

Added a `validBefore` session context option that bounds when an automatic channel open may land, and an `onChannelOpening` hook on `tempo.session()` that receives a signed open before it is sent.
