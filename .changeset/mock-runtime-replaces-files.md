---
'@fuzdev/fuz_app': patch
---

fix: in `create_mock_runtime`, a write or a rename replaces a file whether it was stored as text or bytes, a rename onto itself keeps the file, a rename of a missing path leaves the target's mode, link count, and owner alone, `mode` applies only when `write_text_file` creates the file, and `exclusive` refuses a directory's path
