---
'@fuzdev/fuz_app': patch
---

fix: `create_capped_session` caps the account at `DEFAULT_MAX_SESSIONS` when `max_sessions` is omitted, which evicted nothing; `null` still turns the cap off
