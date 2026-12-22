---
'@fuzdev/fuz_app': minor
---

break: remove unused testing exports and options

- `MinimalActionEnvironment`, `is_testing_gate_name`
- `describe_standard_cross_process_tests`, `StandardCrossProcessTestOptions` and their module, `testing/cross_backend/standard_bundle.ts`; call `describe_standard_auth_cross_tests` and `describe_standard_cross_tests`
- `provide_key` on `create_cross_backend_global_setup`, which always provides `backend_handle`
- `before_spawn` and `databases` on `create_cross_backend_global_setup`; `cargo_binaries` builds the binary and opens its database
- `bootstrap_overrides`, `log_path` and `log_allow_errors` on `make_default_ts_backend_config` and `make_default_rust_backend_config`, and the `DefaultBackendLogOptions` type; allow a suite's own error lines with `with_backend_log_allowances(config, allow)`
- `test_timeout` and `hook_timeout` on `make_cross_backend_project`, which always sets 30s
- `rpc_skip_methods` on `describe_spine_cross_suites` and `describe_standard_cross_tests`; `skip_methods` stays on `describe_rpc_round_trip_tests`
