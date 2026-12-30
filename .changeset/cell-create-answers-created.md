---
'@fuzdev/fuz_app': minor
---

break: `cell_create` and `cell_clone` answer `created` beside `cell`, `false` for a repeat of a `nonce`. To migrate, deploy a server that answers it before a client whose specs require it, and add it to a stub of these verbs
