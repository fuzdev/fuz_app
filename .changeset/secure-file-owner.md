---
'@fuzdev/fuz_app': minor
---

break: the secure read refuses a file owned by anyone but the reader's effective uid or root, so another user who can write in a secret's directory can't plant a bootstrap token of their own

- `load_secure_file_node` checks the owner from the same descriptor `fstat` as its other checks, skipped on Windows as the mode check is; the new `assert_secure_owner` names the fix (`chown`)
- a server running as root now refuses a token owned by another user, such as one a non-root `dev:setup` wrote; chown it to root or run the server as its owner
- `MockRuntime` has `mock_fs_owners`, a file with no entry owned by `MOCK_READER_UID`, which the mock's secure read checks
- the Rust spine's `load_secure_file` makes the same check, before the mode, as this one does
