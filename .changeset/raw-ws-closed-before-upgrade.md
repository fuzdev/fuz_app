---
'@fuzdev/fuz_app': patch
---

fix: `connect_raw_ws` rejects when the server closes the connection before a whole upgrade response, where it never settled
