---
'@fuzdev/fuz_app': minor
---

break: a verb that answers many things ends in `_find`, and a page answers `rows`

"List" is left to a cell that holds items, so `list_id` stays, and `items` means a list's items alone.

- the verbs: every `X_list` is `X_find`: `account_session_find`, `account_token_find`, `admin_account_find`, `admin_session_find`, `audit_log_find`, `cell_audit_find`, `cell_field_find`, `cell_find`, `cell_grant_find`, `cell_item_find`, `invite_find` and `role_grant_offer_find`
- the wire: a page is `{rows, next_cursor}`, not `{items, next_cursor}`, from `admin_session_find`, `cell_field_find`, `cell_find`, `cell_grant_find`, `cell_item_find` and `invite_find`. An answer that names its contents (`{accounts}`, `{events}`, `{offers}`, `{sessions}`, `{tokens}`) and the cursors are unchanged
- the wire: `cell_clone` takes `original_id`, not `source_id`, and its audit metadata names it so. The `cell_item` hand step rewrites the stored rows
- the refusal reasons: `cell_list_created_by_requires_auth`, `cell_list_shared_with_requires_auth` and `cell_list_ids_unpaged` are `cell_find_…`, `cell_field_list_requires_source_or_target` is `cell_field_find_requires_source_or_target`, and `cell_relation_list_with_cells_limit` is `cell_relation_find_with_cells_limit`. The error texts that quote a verb follow
- the exports: every name built from such a verb follows it: `CellListInput` is `CellFindInput`, `CELL_LIST_LIMIT_MAX` is `CELL_FIND_LIMIT_MAX`, `cell_list_action_spec` is `cell_find_action_spec`, `query_cell_list` is `query_cell_find`, `query_session_list_for_account` is `query_session_find_for_account`
- the modules: `auth/cell_relation_list_limit.ts`, `db/list_page.ts`, `testing/cross_backend/list_paging_census.ts` and `ui/list_pager.svelte.ts` are `auth/cell_relation_find_limit.ts`, `db/find_page.ts`, `testing/cross_backend/find_paging_census.ts` and `ui/find_pager.svelte.ts`, and their names follow: `ListPage` is `FindPage`, `to_list_page` is `to_find_page`, `ListPager` is `FindPager`, `SPINE_LIST_PAGING` is `SPINE_FIND_PAGING`. `FindPage` and `FindPager` hold `rows`, not `items`
- the UI's rpc adapters: `list` is `find` on `AccountSessionsRpc`, `AdminInvitesRpc`, `AuditLogRpc` and `RoleGrantOffersRpc`, and `list_accounts` and `list_sessions` are `find_accounts` and `find_sessions` on `AdminAccountsRpc`
- the UI's state classes: the slot of the read that fills one is `load`, not `list`, on `AccountSessionsState`, `AdminAccountsState`, `AppSettingsState`, `AuditLogState`, `FindPager`, `RoleGrantOffersState` and `TableState`, and `RoleGrantOffersState.list_history` is `load_history`
- the testing helper `list_audit_events` is `find_audit_events`
- the paging census covers a verb ending in `_find`, so a consumer's own `_list` verb is no longer checked: rename it, or its entry is reported stale
- an API token whose scope lists a renamed method no longer admits that verb under its new name: mint a new token
