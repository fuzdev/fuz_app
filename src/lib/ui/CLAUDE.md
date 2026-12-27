# ui/

> Frontend: Svelte 5 components for auth, admin and role grant offers, the
> reactive state classes behind them, and display helpers.

What a symbol does is its TSDoc, and what a component needs and shows
is its `@component` comment. The rest:

- ../../../docs/usage.md §Admin UI, §Role grant offer UI — how an app wires them.
- ../../../docs/identity.md — accounts, actors, and why a role is offered rather than granted.
- `src/lib/actions/CLAUDE.md` for the typed RPC client, and `src/lib/auth/CLAUDE.md` for the actions the state classes call.
- Skill(fuz-stack), `svelte-patterns.md` and `css-patterns.md`.

## Module map

### Auth

- `ui/auth_state.svelte.ts` — `AuthState`, the browser session as the tab knows it, and `create_session_recheck` for a hint that it ended, such as a socket closed as revoked. A page picks its signed-in or signed-out view only after `session_checked`.
- `ui/session_socket.svelte.ts` — `bind_session_socket`, which opens and closes the app's `FrontendWebsocketClient` with the session, and rechecks the session when the socket is revoked, closed for a lost role, or can't reconnect.
- `ui/LoginForm.svelte`, `ui/BootstrapForm.svelte`, `ui/SignupForm.svelte`, `ui/LogoutButton.svelte` — each over one `AuthState` method.
- `ui/form_state.svelte.ts` — `FormState`, for any form: when a field's error shows, Enter to advance and submit, focus on an invalid field.
- `ui/backend_probe.svelte.ts` — `BackendProbe`, to tell a backend that is down from a logged-out caller.
- `ui/AccountSessions.svelte`, `ui/account_sessions_state.svelte.ts` — the account's own sessions.

### Admin

- `ui/admin_rpc_adapters.ts` — wires an app's RPC client to the admin contexts, in the admin shell's layout: `create_admin_rpc_adapters`, `provide_admin_rpc_contexts`.
- `ui/AdminAccounts.svelte`, `ui/admin_accounts_state.svelte.ts` — accounts, their role grants and pending offers.
- `ui/AdminSessions.svelte`, `ui/admin_sessions_state.svelte.ts` — every account's sessions. It shares `AdminAccountsRpc` and its context with the accounts.
- `ui/AdminInvites.svelte`, `ui/admin_invites_state.svelte.ts` — invites.
- `ui/AdminAuditLog.svelte`, `ui/AdminRoleGrantHistory.svelte`, `ui/audit_log_state.svelte.ts` — the audit log, with its live stream.
- `ui/AdminSettings.svelte`, `ui/OpenSignupToggle.svelte`, `ui/app_settings_state.svelte.ts` — the app settings.
- `ui/AdminOverview.svelte` — the dashboard over all of the above.
- `ui/AdminSurface.svelte` — the app's own attack surface. `ui/SurfaceExplorer.svelte` renders any `AppSurface`.
- `ui/table_state.svelte.ts` — `TableState`, for a database browser over the routes of `http/db_routes.ts`. It has no component here.

### Role grant offers

- `ui/role_grant_offers_state.svelte.ts` — `RoleGrantOffersState`, one cache of offers fed by RPC and by WebSocket notifications. `create_role_grant_offers_rpc_adapter` builds its `rpc` from a typed throwing client. `apply_notification` ignores a method it doesn't know, so a new offer notification (`auth/role_grant_offer_notifications.ts`) needs a case there.
- `ui/RoleGrantOfferInbox.svelte`, `ui/RoleGrantOfferForm.svelte`, `ui/RoleGrantOfferHistory.svelte` — receive, make, and look back.

### Shared pieces

- `ui/async_slot.svelte.ts`, `ui/keyed_async_slot.svelte.ts`, `ui/find_pager.svelte.ts` — §State primitives.
- `ui/request_error.ts` — why a request failed, as data, and its wording: `to_request_error`, `format_request_error`, and `ThrownRequestError`, which a slot over a REST call throws for a failed response.
- `ui/fuz_app_texts.ts` — every text the components show: `FUZ_APP_TEXT_SET`, `fuz_app_texts_context`.
- `ui/ui_fetch.ts` — `ui_fetch`, for a REST call to the app's own API with the session cookie.
- `ui/Datatable.svelte`, `ui/datatable.ts` — the table the listings render in.
- `ui/format_scope.ts` — `format_scope_context`, the app's labels for the scopes of grants and offers.
- `ui/ui_format.ts` — times, ids, cell values, and an audit event's metadata (`format_audit_metadata`).

## State primitives

A state class over RPC holds a slot for each operation, by composition: an
`AsyncSlot` for a fetch or a single write, a `KeyedAsyncSlot` for a write that
runs per row, so that rows don't abort each other and each shows its own error,
and a `FindPager` for a keyset-paged find. `AuthState` holds none, and
`TableState` keeps its row delete in `deleting` and `delete_error`, not a slot.
Rules the others share:

- **The payload lives on the class**, in `$state.raw` fields that are replaced and never mutated. A slot's `data` is for a result that belongs to the one operation, such as the offer in `AdminAccountsState.grant`.
- **Check `signal.aborted` after the await, before writing to the class.** The slot drops a superseded run's result, not what its callback writes. `RoleGrantOffersState` and `AppSettingsState.submit_update` leave it out on purpose, and their comments say why.
- **Name a write method `submit_*`**, which leaves the bare verb to its slot: `submit_revoke` runs the `revoke` slot.
- **Methods don't throw.** A caller reads the slot's `succeeded` or `error`.

## Contexts

Shared dependencies come from context, not props: an RPC adapter as an
accessor, `() => Rpc` (../../../docs/usage.md §Admin UI), and `AuthState` and
`RoleGrantOffersState` as themselves. Only `fuz_app_texts_context` and
`format_scope_context` have a default. For any other, a missing wire fails at
mount.

To add an RPC call to an admin component, add the method to its `*Rpc`
interface, to `AdminRpcApi` and to `create_admin_rpc_adapters`. A new context
for the admin shell is set in `provide_admin_rpc_contexts` too.

## Rules for a component

- **Never render a slot's `error` as it is.** It is an object: word it with `format_request_error`, or `format_auth_error` for `AuthState.verify_error`. `src/test/ui/request_error.render_guard.test.ts` fails on a template that renders a bare `*error` reference. Name a string of the component's own `*_message`, and hand an error to a child's prop through a `{@const}` alias whose name doesn't end in `error`.
- **Word a refusal the user can act on** by its code, in the `reasons` passed to `format_request_error`, as `RoleGrantOfferForm` does. An auth route's refusal gets an `AuthError` kind instead.
- **Write no English in a component.** Add a text to `FUZ_APP_TEXT_SET`, named by the rules in its module comment, and read it through `fuz_app_texts_context`.
- **Gate on a role with `AuthState.is_admin` or `has_global_role`**, never by looking for the role's name among the grants, which a grant scoped to one resource would pass (../../../docs/usage.md §Admin UI).
- **Put a destructive action behind a `ConfirmButton`**, as the admin tables do for a delete, a retract and a revoke.
- **While a form's submit is in flight, don't disable its focused element**, or focus drops to `<body>`: the module comment of `ui/form_state.svelte.ts` says what to do instead.

## Tests

In `src/test/ui/`. A test that mounts a component is a `*.dom.test.ts` over
`dom_test_helpers.ts`. vitest resolves svelte's server builds, so the file mocks
`svelte` with the client one (`import_svelte_client`), and `svelte/reactivity`
too when it checks what a change in a `KeyedAsyncSlot` or a `FormState` does to
the page. `ContextHarness.svelte` sets the contexts a component needs.

`AuthState` can't be written from outside. A component's test casts a stub of
the fields the component reads, and a test of the state itself answers
`check_session` from a mocked `fetch`.
