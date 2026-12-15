---
'@fuzdev/fuz_app': minor
---

feat: `setup_bootstrap_token` makes each missing directory of the state directory at `0700` from the start, with one `mkdir`, in place of a temp directory set to `0700` and renamed, so no other user can write in it at any point

- `DirWrite.mkdir` takes a `mode`, the permission bits of each directory it makes, as gro's `FsDir.mkdir` does from 0.246.0. A gro handle from an older gro ignores the mode, so pass one from 0.246.0 or later
- `create_mock_dir`'s `mkdir` records the mode of each directory it makes in `mock_modes`
