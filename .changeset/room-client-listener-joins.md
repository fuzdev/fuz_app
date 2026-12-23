---
'@fuzdev/fuz_app': patch
---

fix: `RoomState.join` never answers a `null` seat after an unseen close, nor a `join` made in a listener with the answer of the join before it
