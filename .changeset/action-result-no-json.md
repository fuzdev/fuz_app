---
'@fuzdev/fuz_app': patch
---

fix: answer `internal_error`, and log it, when an action's handler returns a value JSON drops, such as a function, where the response was a 200 with no `result`
