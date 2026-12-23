---
'@fuzdev/fuz_app': patch
---

fix: throw from `create_db` when a `file://` database cannot be opened, where it resolved and the failure came from the first query, or ended the process when none was waiting
