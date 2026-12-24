---
'@fuzdev/fuz_app': patch
---

fix: an `account_delete` of an already deleted account is refused before it writes, so an `account_undelete` committing meanwhile can't let it delete the last admin
