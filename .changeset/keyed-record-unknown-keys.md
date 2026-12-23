---
'@fuzdev/fuz_app': patch
---

fix: `safe_parse_dropping_unknown_keys` no longer fails a payload with several hundred unknown keys under a `keyed_record`, as it already didn't under a `record`
