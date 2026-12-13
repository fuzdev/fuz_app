---
'@fuzdev/fuz_app': patch
---

fix: a `require_single_link` refusal names the link count it read (`secure file link count is 0: …`), not "0 hard links" for an entry unlinked between the open and the stat
