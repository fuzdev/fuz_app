---
'@fuzdev/fuz_app': patch
---

fix: `resolve_cargo_binary_path` finds a binary built under Cargo's `test` profile in `debug/` and one under `bench` in `release/`, where Cargo writes them
