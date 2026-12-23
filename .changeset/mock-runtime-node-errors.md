---
'@fuzdev/fuz_app': patch
---

fix: in `create_mock_runtime`, a write or a file's rename onto a directory throws `EISDIR` (`ENOTEMPTY` for a rename onto the directory that holds the file), `mkdir` throws `EEXIST` over a file and `ENOTDIR` beneath one, a recursive `mkdir` keeps a relative path relative, text reads keep a BOM, and changing the bytes that were written or read no longer changes the stored file
