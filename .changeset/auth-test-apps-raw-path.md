---
'@fuzdev/fuz_app': patch
---

fix: the in-process auth test apps (`create_test_app_from_specs`, `create_auth_test_apps`) match routes on the percent-encoded path, as `create_app_server` does
