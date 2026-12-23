---
'@fuzdev/fuz_app': patch
---

fix: `RoomState` keeps the member events past an answer's `seq` when the seat or watch it had ends before that answer, and a watching client hears its own state set once
