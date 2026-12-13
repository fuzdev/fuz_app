---
'@fuzdev/fuz_app': patch
---

test: `default_in_process_suite_options` seeds a keeper-only account by default, so the admin suite's keeper ≠ admin probe runs in-process instead of skipping

- `NON_ADMIN_KEEPER_ACCOUNT` (`testing/cross_backend/setup.ts`) is the `ExtraAccountSpec` the probe reads; it joins the consumer's `extra_accounts`, and an entry with its username (`non_admin_keeper`) replaces it — that entry must hold `ROLE_KEEPER` without `ROLE_ADMIN`, or `default_in_process_suite_options` throws
- every in-process suite's database now holds one more account, `non_admin_keeper`, so a consumer's own test that counts accounts or lists usernames over the bundle's `setup_test` sees it
