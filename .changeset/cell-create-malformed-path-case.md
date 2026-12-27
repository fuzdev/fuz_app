---
'@fuzdev/fuz_app': minor
---

feat: `describe_cell_crud_cross_tests` asserts that a malformed `path` on `cell_create` and `cell_update` is `invalid_params` (-32602) to a non-admin, ahead of `cell_path_admin_only`
