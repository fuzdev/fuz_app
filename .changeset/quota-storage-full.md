---
'@fuzdev/fuz_app': minor
---

break: `is_enospc_error` is `is_storage_full_error`, and it and `FactStorageFullError` cover a used-up disk quota (`EDQUOT`) as they do a full disk, so a route that answers 507 for the error answers it for both
