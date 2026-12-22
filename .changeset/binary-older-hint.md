---
'@fuzdev/fuz_app': patch
---

fix: migration error hints no longer suggest unsafe tracker deletes

- `binary-older-than-db` says to run a binary that includes the migrations, restore the database from a backup taken before them, or revert a shortened migrations list; it no longer suggests deleting `schema_version` rows
- `name-divergence-at-N` limits deleting rows to re-apply the tail to migrations whose bodies are idempotent
