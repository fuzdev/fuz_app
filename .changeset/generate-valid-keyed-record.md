---
'@fuzdev/fuz_app': patch
---

fix: `generate_valid_body` generates an empty object for a `keyed_record` field, and no longer overflows the stack on a recursive optional field when the schema accepts the object without its optional fields
