---
'@fuzdev/fuz_app': minor
---

feat: make cross-backend setup failures readable and extend the WebSocket envelope suite

- a failed `globalSetup` built by `create_cross_backend_global_setup` or `create_dual_spawn_global_setup` prints its error and cause chain; wrap your own setups with `with_legible_setup_failure` (`testing/cross_backend/legible_setup_failure.ts`)
- `create_dual_spawn_global_setup` takes `cargo_binaries`, building a side's binary before the spawns
- the `ws_envelope` suite covers version, `method`, `params` and id errors, and the id each refusal echoes
- `assert_action_manifests_equal` throws on an empty manifest
