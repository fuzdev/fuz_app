---
'@fuzdev/fuz_app': patch
---

fix: `KeyedAsyncSlot`'s writes read its map untracked

- `ui/keyed_async_slot.svelte.ts`: `run`, `abort`, `abort_all`, `delete`, and `reset` read the map inside `untrack`, so an `$effect` calling one no longer depends on the map and reruns on every later write to it; a consumer wrapping them in `untrack` for that can drop the wrapper. `AsyncSlot.reset` already read nothing reactive
