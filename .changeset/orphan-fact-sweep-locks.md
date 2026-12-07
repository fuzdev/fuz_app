---
'@fuzdev/fuz_app': minor
---

fix: order the orphan-fact sweep against a cell write naming a candidate

- breaking: `query_orphan_facts_select_for_delete` is replaced by `query_orphan_facts_delete(deps, older_than)`, which locks, rechecks, and deletes in the caller's transaction and returns the deleted rows in hash order. A select followed by per-row `query_delete_fact` let a cell write admit a ref to a fact the sweep then deleted (or one it was deleting), leaving a live ref to a missing fact. The sweep takes its candidates `FOR UPDATE SKIP LOCKED` (a fact being admitted is skipped), then its holders' accounts `FOR KEY SHARE` (so it waits out a purge rather than meeting its cascade), then rechecks in a fresh statement
- cell ref admission (`require_new_refs_held`, `require_new_refs_held_by_actor`) locks each new ref's `fact` row `FOR KEY SHARE` before it reads possession, so a write racing a sweep either keeps the fact or is refused `cell_ref_not_held`; a global admin takes the lock too, still unchecked for possession. `query_fact_lock_key_share` is the lock
- breaking: the `@fuzdev/pglet-wasm` peer range is `>=0.3.0`, the first that runs `SKIP LOCKED`
