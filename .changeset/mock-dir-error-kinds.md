---
'@fuzdev/fuz_app': patch
---

fix: `create_mock_dir` answers a `write` to the handle itself with `'exists'`, and throws the `kind` a gro handle does for a `write` whose path ends in `/`, `/.` or `/..`, and for a `rename` with a missing parent or onto the directory that holds the file
