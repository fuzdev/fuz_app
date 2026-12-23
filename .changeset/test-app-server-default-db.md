---
'@fuzdev/fuz_app': patch
---

fix: close the database `create_test_app_server` created when its `audit_factory` throws, and migrate the `migration_namespaces` each call passes, where one sharing a name with an earlier call's got that call's tables
