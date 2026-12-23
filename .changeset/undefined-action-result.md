---
'@fuzdev/fuz_app': patch
---

fix: answer `result: null` when an action's handler returns `undefined`, where the response had no `result` and clients did not accept it
