---
'@fuzdev/fuz_app': minor
---

break: `ActionRegistry` keeps `specs`, `spec_by_method`, `methods`, `remote_notification_specs`, `remote_notification_methods`, `local_call_specs`, `local_call_methods` and `broadcast_specs`, and its other getters are gone. To migrate, filter `specs` by `kind`, `initiator` or `auth`
