---
'@fuzdev/fuz_app': patch
---

fix: `query_public_columns` and `check_schema_drift` read a table named like an `Object.prototype` member, such as `constructor`
