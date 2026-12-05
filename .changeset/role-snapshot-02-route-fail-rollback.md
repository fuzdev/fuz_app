---
'@fuzdev/fuz_app': minor
---

fix: a `route_fail` from a transactional REST route rolls its transaction back

- breaking: a `route_fail` in a route transaction now rolls it back (it committed): the handler's writes and queued post-commit effects are discarded, failure audit rows (written on the pool) stay — the twin of the Rust dispatcher rolling back on a handler's `Err`. A consumer route that writes before refusing and needs the write kept moves it to the pool
