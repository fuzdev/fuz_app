---
'@fuzdev/fuz_app': minor
---

feat: page the admin invite and session lists by keyset cursor

- breaking: `invite_list` takes `{acting?, limit?, cursor?}` and answers `{items, next_cursor}`, newest first with the id breaking ties, in place of `{invites}`. `limit` defaults to `INVITE_LIST_LIMIT_DEFAULT` (50), at most `INVITE_LIST_LIMIT_MAX` (200); `cursor` is the previous page's `next_cursor`, absent or `null` for the first page. It returned every invite: a caller that wants them all walks `next_cursor` until it's `null`
- breaking: `admin_session_list` takes `{acting?, limit?, cursor?}` and answers `{items, next_cursor}` over the live sessions, in place of `{sessions}`, with `ADMIN_SESSION_LIST_LIMIT_DEFAULT` (50) and `ADMIN_SESSION_LIST_LIMIT_MAX` (200). It returned the newest 200: a caller that wants them all walks `next_cursor`
- breaking: `query_invite_list_all_with_usernames(deps, limit, after)` and `query_session_list_all_active(deps, limit, after)` take the page size and the position to read after (`ListPagePosition | null`) and return a `ListPage`; the session query's `limit` default is gone
- a malformed `cursor`, or one over the other list's id kind, is refused with `invalid_params` and the new declared reason `ERROR_CURSOR_INVALID` (`cursor_invalid`); an out-of-range `limit` carries `limit_invalid`, as on the other paged reads
- `ListPager<T>` (`ui/list_pager.svelte.ts`) is the client of a keyset-paged list: `items`, `next_cursor`, `has_more`, the `list` and `more` slots, `fetch()` (the first page, dropping a page in flight), `fetch_more()`, and `remove()` for rows a write removed
- breaking: `AdminInvitesState` and `AdminSessionsState` hold their list as `pages`, a `ListPager`: `state.fetch()`, `state.list`, and `state.invites` / `state.sessions` become `state.pages.fetch()`, `state.pages.list`, and `state.pages.items`. `AdminInvites` and `AdminSessions` offer "load more"; deleting an invite or revoking an account's sessions drops their rows and keeps the loaded pages, and a token revoke no longer reloads the sessions. `AdminOverview`'s session and invite counts read the first page, `N+` while more pages exist, and `AdminInvites` says `N+ total` there
- breaking: `ADMIN_ACCOUNT_LIST_DEFAULT_LIMIT` is renamed `ADMIN_ACCOUNT_LIST_LIMIT_DEFAULT`, and `AUDIT_LOG_DEFAULT_LIMIT` `AUDIT_LOG_LIST_LIMIT_DEFAULT`, beside the `*_LIMIT_MAX` consts
- `SPINE_LIST_PAGING` declares both `cursor`; `admin_session_list`'s `cursor` declares `id_access: {kind: 'admin', gate: 'role'}` (its id is a session digest, which the id-access census reads as an id field), and the Rust spine declares the same
- `generate_valid_value` (`testing/schema_generators.ts`) generates a well-formed list cursor for a cursor field
