---
'@fuzdev/fuz_app': minor
---

feat: `cell_audit_list` pages, so newer rows naming a cell no longer push its older rows out of reach

- feat: `cell_audit_list` takes optional `limit` (an integer from 1 to `CELL_AUDIT_LIST_LIMIT_MAX`, 200; default `CELL_AUDIT_LIST_LIMIT_DEFAULT`, 50) and `seq_before` (an exclusive keyset cursor on `seq`, a safe integer at least 1). The output is unchanged, newest first; page on with the last event's `seq`. An out-of-range or `null` value, or an unknown key, is `invalid_params`, checked before the manage gate
- break: `CELL_AUDIT_LIST_EVENTS_MAX` is renamed `CELL_AUDIT_LIST_LIMIT_DEFAULT`. To migrate: rename the import
- break: `cell_audit_list` declares `rate_limit: 'account'`, so past the per-account action budget (`default_action_account_rate_limit`) it answers 429
- break: `CellAuditListOptions.before` (`db/cell_audit_queries.ts`) is renamed `seq_before`
