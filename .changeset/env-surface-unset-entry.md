---
'@fuzdev/fuz_app': patch
---

fix: the surface reads an env entry's `optional` and `has_default` from a parse without the entry, as `load_env` does with an unset variable
