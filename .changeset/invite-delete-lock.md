---
'@fuzdev/fuz_app': patch
---

fix: `invite_delete` locks its caller's account before the invite, so it no longer deadlocks with the removal of the admin who issued it
