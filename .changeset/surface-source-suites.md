---
'@fuzdev/fuz_app': minor
---

break: the attack surface suites take `surface_source`, as every other suite does

- `describe_adversarial_auth`, `describe_adversarial_input`, `describe_adversarial_404`, `describe_rpc_attack_surface_tests` and `describe_standard_attack_surface_tests` take `surface_source: AppSurfaceSpec` in place of `build: () => AppSurfaceSpec`: pass `create_my_app_surface_spec()`
- `describe_standard_attack_surface_tests` also takes `rebuild_surface_source: () => AppSurfaceSpec`, the function itself, for its determinism test
- `assert_surface_deterministic` takes the surface and the function that rebuilds it
