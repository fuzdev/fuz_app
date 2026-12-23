---
'@fuzdev/fuz_app': patch
---

fix: `AccountSessionsState.submit_revoke_all` aborts a `fetch` in flight, whose late answer refilled the emptied list
