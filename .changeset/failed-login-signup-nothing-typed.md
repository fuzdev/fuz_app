---
'@fuzdev/fuz_app': minor
---

break: a failed sign-in or signup records nothing that was typed: `username` is gone from the `login` audit metadata and optional on `signup`, and `email` is gone from `signup`; rows already stored keep what was typed until the audit retention deletes them
