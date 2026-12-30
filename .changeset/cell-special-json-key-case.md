---
'@fuzdev/fuz_app': minor
---

feat: `describe_cell_crud_cross_tests` asserts that `data` keyed `$serde_json::private::RawValue` or `$serde_json::private::Number` comes back as it was sent, its string unread. A Rust backend fails it while a dependency turns on `serde_json`'s `raw_value` feature, as axum's default `json` feature does
