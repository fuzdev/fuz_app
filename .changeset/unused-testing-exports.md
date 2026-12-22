---
'@fuzdev/fuz_app': minor
---

break: remove unused testing exports and options

- `MinimalActionEnvironment`, `is_testing_gate_name`
- `provide_key` on `create_cross_backend_global_setup`, which always provides `backend_handle`
- `rpc_skip_methods` on `describe_spine_cross_suites` and `describe_standard_cross_tests`; `skip_methods` stays on `describe_rpc_round_trip_tests`
