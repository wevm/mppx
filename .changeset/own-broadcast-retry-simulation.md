---
'mppx': patch
---

Fixed `tempo.charge` to settle a retry of its own broadcast whose outcome was unknown when that transaction has since landed and no longer simulates, instead of refusing it as a replay. If that transaction's receipt reverted, validation now refuses it. A broadcast whose receipt reverted also deletes its broadcast record, and a retry that took over an earlier broadcast's pending sponsor budget reservation keeps it reserved when it fails before sending.
