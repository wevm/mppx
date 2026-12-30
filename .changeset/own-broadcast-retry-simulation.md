---
'mppx': patch
---

Fixed `tempo.charge` to settle a retry of its own broadcast whose outcome was unknown when that transaction has since landed and no longer simulates, instead of refusing it as a replay. A broadcast whose receipt reverted now also deletes its broadcast record, and a retry that resumed an earlier broadcast's sponsor budget reservation keeps it reserved when it fails before sending.
