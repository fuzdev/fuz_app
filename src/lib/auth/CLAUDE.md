# auth/

> Auth domain: credentials, identity, schema and migrations, queries,
> middleware, routes, RPC actions, the cell verbs, cleanup.

An index. What a symbol does is its TSDoc, and a module's rules are its module
comment. The rest:

- ../../../docs/identity.md — why accounts, actors and role grants are separate.
- ../../../docs/security.md — what each protection promises, and its limits. Read its section before changing one.
- ../../../CLAUDE.md §Middleware Ordering, §AppDeps Vocabulary, §Action Registries.
- ../../../docs/architecture.md §Session System, §Query Modules, and ../../../docs/migrations.md.
- `src/lib/db/CLAUDE.md` for the cell tables, queries and access rule, `src/lib/actions/CLAUDE.md` for the dispatcher and connection closes, `src/lib/http/CLAUDE.md` for routes.

Most modules have a twin in the Rust spine (crates `fuz_auth` and
`fuz_cell_actions`) over the same database and wire. A change to SQL, a lock,
an error code, an audit row or a credential's format is made on both sides.

## Module map

### Credentials

- `auth/credential_headers.ts` — the one reader of each credential header (`read_session_cookie_value`, `read_bearer_token`, `read_daemon_token`). Never read those headers another way: `src/test/request_reads_census.test.ts` fails, and the two spines would accept different requests.
- `auth/session_cookie.ts` — the signed cookie: `parse_session_from_cookies`, `sign_session_cookie`, `format_session_clear_cookie`. `auth/keyring.ts` holds the signing keys (`create_keyring`).
- `auth/api_token.ts` — the token's format, hash and public id (`generate_api_token`, `to_api_token_id`). `auth/token_scope.ts` narrows a token to named methods (`TokenScope`), `auth/token_lifetime.ts` bounds it in time.
- `auth/daemon_token.ts` — the keeper's loopback token (`DaemonTokenState`).
- `auth/password.ts` — `Password` where one is created or changed, `PasswordProvided` where one is checked. `auth/password_argon2.ts` is the hashing (`argon2_password_deps`).
- `auth/resolved_auth.ts` — `ResolvedAuth`, the credential a request resolved to, and `recheck_admission` for a connection that outlives its request. `auth/credential_deadline.ts` is when such a connection has to close.
- `auth/bootstrap_account.ts` — `bootstrap_account`, the one-shot first account. `auth/bootstrap_token_store.ts` is its only access to the token file.
- `auth/account_rate_keys.ts`, `auth/fail_floor.ts` — the keys of the per-account failure limiter, and the least time a denial takes (`start_fail_floor`).

### Schemas and registries

- `auth/account_schema.ts` — accounts, actors, role grants, sessions, API tokens, as rows and as wire shapes (`*Json`), and the client-side grant predicates (`has_global_role`).
- `auth/role_schema.ts` — `RoleSpec` and `create_role_registry`, which checks roles against the open registry of `auth/scope_kind_schema.ts` and the closed sets of `auth/grant_path_schema.ts` and `auth/credential_type_schema.ts`. `auth/name_schema.ts` is the name grammar of roles, scope kinds and token surfaces.
- `auth/grant_scope.ts` — the scope rules every grant verb holds, whatever a consumer's `authorize` says. `create_cell_scope_kind` declares a scope kind whose scopes are cells, which makes `cell_delete` its teardown.
- `auth/audit_log_schema.ts` — the audit event types, their metadata schemas and what each revokes, and `create_audit_log_config` for a consumer's own events. Which ids a row carries is on `AuditLogEvent`.
- `auth/role_grant_offer_schema.ts`, `auth/invite_schema.ts`, `auth/app_settings_schema.ts` — one table each.
- `auth/migrations.ts` — the `fuz_auth` chain, frozen and append-only. Adding an entry: ../../../docs/migrations.md §The SQL files.
- `auth/deps.ts` — `AppDeps`, `RouteFactoryDeps`, `ActionFactoryDeps`, and `RevokingActionFactoryDeps` for a factory whose handlers end credentials or global role grants.

### Queries

- `auth/account_queries.ts` — accounts and actors, and the locks on an account's row (§Row locks).
- `auth/session_queries.ts` — sessions, minted only through `create_capped_session`. `auth/api_token_queries.ts` — API tokens. Mint one for a signed-in user through `create_capped_api_token`, which also re-reads the session and writes the audit row.
- `auth/role_grant_queries.ts` — role grants, and the scope locks. `auth/role_grant_offer_queries.ts` — offers, and `query_revoke_role_grant`, which is there because a revoke also ends offers. The offer module imports the grant module, never the reverse. SQL both need goes in `auth/role_grant_sql.ts` (liveness predicates) or `auth/role_grant_offer_sql.ts`.
- `auth/audit_log_queries.ts` — reads and retention.
- `auth/invite_queries.ts`, `auth/app_settings_queries.ts`, `auth/actor_lookup_queries.ts`, `auth/actor_search_queries.ts`.

Rules they share:

- **Project through the table's `*_COLUMNS`**, never a star (`db/sql_columns.ts`). A new column goes in the const, and a new table in `src/test/db/column_projections.ts`, or `column_projections.db.test.ts` beside it fails.
- **A wire timestamp has second precision.** Read one through `iso8601_timestamp_column`, and make one in TS with `to_iso8601_seconds`. `Timestamp` admits milliseconds, so the schema doesn't catch a raw one.
- **`_unscoped` in a name** means the SQL doesn't check the owner, and the caller has to.

### Routes

- `auth/account_routes.ts` — login, logout, password change, status. `auth/signup_routes.ts`, `auth/bootstrap_routes.ts`, and `auth/audit_log_routes.ts`, the optional audit stream.
- `auth/auth_guard_resolver.ts` — `fuz_auth_guard_resolver`, what turns a route's `auth` into guards, injected so that `http/` knows nothing of auth.

Only what sets a cookie or streams is REST, plus `GET /status`. Anything else is
an RPC action.

**A route's shape lives apart from its handler**, in `auth/*_route_schema.ts`
with its schemas and the limits a test needs, so a suite against a Rust binary
can build the surface without loading the query layer. The live factory attaches
the handler (`attach_route_handler`), a surface builder a stub. A route module
imports nothing from `hono` and builds no `Response`
(`src/test/route_modules_hono_free.test.ts`).

### Middleware

The order of the layers, and why, is ../../../CLAUDE.md §Middleware Ordering.

- `auth/middleware.ts` — `create_auth_middleware_specs`, the stack, and what assembly refuses: an endpoint outside `/api/*` (`assert_endpoint_in_auth_scope`), a route there that reads or mints a credential (`assert_credential_routes_in_auth_scope`), an origin carve-out that reaches inside it (`assert_origin_carve_outs_valid`), a transform that disturbs the stack (`assert_middleware_stack_mounted`).
- `auth/daemon_token_middleware.ts`, `auth/session_middleware.ts`, `auth/bearer_auth.ts` — the credential legs. The session leg's lookup is in `auth/request_context.ts`.
- `auth/request_context.ts` — the authorization phase (`apply_authorization_phase`), role checks (`has_scoped_role`), the guards (`require_role`), and the pre-commit role reconfirm (`confirm_role_grants_active`). `auth/role_snapshot_refused.ts` records that reconfirm's refusal.

## Rules across modules

### Two-phase identity

The two phases are the module comment of `auth/request_context.ts`: middleware
names an account, and the authorization phase picks the actor. What follows for
a handler:

- **A requirement that depends on the input is the handler's to check**, since auth runs before the input is parsed. Refuse with the dispatcher's own error, as `account_delete` does with `credential_type_required_error` when an account deletes itself.
- **Outside RPC, read an optional caller through `get_public_account`**, never off the credential, or a scope-narrowed token gets full answers. `src/test/auth/token_scope_surface_census.test.ts` fails on a new module that reads a credential until you add it there, with what it does about the scope.

**Production-middleware invariant.** The credential legs write the identity to
`RESOLVED_AUTH_KEY` and never set a context on `REQUEST_CONTEXT_KEY`, which is
the authorization phase's. A test that presets a context also sets
`TEST_CONTEXT_PRESET_KEY` to the `TEST_CONTEXT_PRESET` symbol, or the phase
resolves over it (`true` reads as unset).

### Keeper auth shape

Keeper has no guard of its own. It is a `RouteAuth`:
`{account: 'required', actor: 'required', roles: ['keeper'], credential_types: ['daemon_token']}`.
Declare both: the role alone would admit the keeper's browser session. The
credential type is checked before the role on routes and actions alike.

### Ending a credential

Revoking a credential does nothing to a connection it already opened, so a
handler that ends a session, a token or a global role grant closes those
connections, a cap's evictions included. Close with `queue_connection_close`,
whose comment says when to use `close_connections_after_commit`.
../../../docs/security.md §Closing on Revocation has which verb closes what.

When a user's verb takes the id of a session or a token, close only if the
revoke hit. A close on a miss would let anyone close another account's
connections by naming its session or token.

### Audit emitter

A handler writes its audit rows through `deps.audit` (`auth/audit_emitter.ts`),
whose module comment has where a row is written and when listeners hear it. The
rows of an accept (`query_accept_offer`) and of the offer sweep
(`auth/cleanup.ts`) are written with `query_audit_log` instead, and announced
with `notify` after the commit.

- **Always `await deps.audit.emit(ctx, …)`.** A success row is written in the transaction of the change it reports, and throws when none is open, so an action that audits a success needs `side_effects: true`, and a route `transaction: true` or a transaction of its own.
- **A failure row survives the rollback**, so write it before you throw.

To add a builtin event type, extend `AUDIT_EVENT_TYPES` and follow the type
errors: a metadata schema, and a revocation scope. A type that revokes also goes
in the table of `src/test/actions/connection_closer.revocation_guard.test.ts`.
Every new type goes in the covered set of `testing/audit_completeness.ts`, or in
its excluded set with a reason: no type error asks for it, and consumers run
that suite. Then the Rust `AuditEventType`, with its arm in `revocation_scope`,
and the list in ../../../docs/security.md §Audit Logging. The column is plain
text, so it takes no migration.

### Row locks

Every transaction takes its locks in one order. Read
../../../docs/security.md §Row Locks before adding a lock or a multi-row write.
`src/test/cross_backend/lock_pins.cross.test.ts` pins the locks on both spines,
and runs only in the cross-backend projects.

## RPC action surfaces

Each registry is a pair: `auth/*_action_specs.ts` with the schemas and specs,
which client codegen imports, and `auth/*_actions.ts` with the handlers.

- **admin** (`create_admin_actions`) — accounts and their credentials, the audit log, invites, app settings. Account removal is here too, under `account_delete`, `account_purge` and `account_undelete`, though a user may delete their own account.
- **role_grant_offer** (`create_role_grant_offer_actions`) — offering a role and answering an offer, and the admin's revoke and assign.
- **account** (`create_account_actions`) — a user's own sessions and tokens, and `account_verify`, the credential probe.
- **self_service_role** (`create_self_service_role_actions`) — a user turns an eligible role on or off. Opt-in.
- **actor_lookup**, **actor_search** — ids to names, and names by prefix. Opt-in. What a row may give away is the module comment of `auth/actor_lookup_action_specs.ts`: read it before adding a field.
- **cell** — §Cell layer. Opt-in.

A new registry is added by hand to `auth/all_action_spec_registries.ts` (all but
the cell one), or every test that walks that list skips it.

To add an action, write the spec and add it to its registry's `all_*` list,
then bind the handler with `rpc_action`. What the checks then ask for:

- **A decision on the credential gate.** `src/test/auth/all_action_spec_registries.credential_gate.test.ts` lists every mutation of the registries in that module as gated, with its reason, or not. A verb that mints a credential or moves the caller's own authority is session-only, and is listed in ../../../docs/security.md §Credential-channel gating too.
- **An `id_access` on each id in the input** (`id_access.ts`), and a `rate_limit` on a mutation and on anything callable without an account: `'mutation'` for a write to an existing cell, `'account'` for any other mutation, `'ip'` for a read open to anonymous callers. The admin's paged reads and `cell_audit_find` take `'account'` too, since one caller can page through a whole table or history with them, and so do `actor_lookup` and `actor_search`, which answer usernames.
- **The committed surface**, for every registry but the cell one: `gro gen`, and a row by hand in `src/test/surface_access.test.ts` (`src/test/CLAUDE.md` §Surface snapshots).
- **Cross-backend coverage**: a row in `src/test/cross_backend/spine_method_coverage.ts`, and the same method on the Rust spine, which the parity project compares.

### Role grants and offers

- **`role_grant_offer_create` never grants**, not even for an admin: the recipient has to accept. A test that needs a grant drives both with `role_grant_offer_and_accept` (`testing/role_grant_helpers.ts`), or writes the row with `create_test_role_grant_direct` (`testing/db_entities.ts`). The admin's path without consent is `role_grant_assign`.
- **Revoke one grant with `query_revoke_role_grant`, and a scope's with `query_role_grant_revoke_for_scope`.** Both also end offers, and the caller writes the audit rows: `emit_supersede_audits` for the offers a revoke ended, `emit_scope_teardown_audits` for the whole teardown.
- **A refusal's `reason` is declared in the spec's `error_reasons`.** `src/test/auth/role_grant_offer_actions.error_reasons.test.ts` compares the two by scanning the handler module's source, so throw it in the handler or in a `const` helper of that module, declared above the first handler.

### WS notifications

`auth/role_grant_offer_notifications.ts` tells the other party of an offer or a
revoke over their open sockets. Its module comment lists each notification and
who gets it, and the payloads are its `*Params` schemas. Send with
`queue_offer_notification` or `queue_supersede_notifications`, which wait for
the commit. The revokee's notification is `role_grant_revoked`, one letter from
the admin's action `role_grant_revoke`.

### Standard RPC bundle

`create_standard_rpc_actions` (`auth/standard_rpc_actions.ts`) is the admin,
role-grant-offer and account actions, and `all_standard_action_specs`
(`auth/standard_action_specs.ts`) their specs. An action added to one of those
registries reaches every consumer of the bundle, so an opt-in one gets a
registry of its own. Mounting it, over HTTP and WebSocket:
../../../docs/usage.md §Server Assembly.

## Cell layer

The cell verbs. Tables, queries and the access rule are in `db/`
(`src/lib/db/CLAUDE.md` §Cell layer), and the consumer's guide is
../../../docs/usage.md §Cell data layer. Who may call each verb, and the rules
the verbs share, are the module comments of the handler modules.

- `auth/cell_actions.ts` — create, get, update, delete, find, clone. Specs in `auth/cell_action_specs.ts`, whose `all_cell_action_specs` holds the other modules' specs too.
- `auth/cell_grant_actions.ts`, `auth/cell_field_actions.ts`, `auth/cell_item_actions.ts`, `auth/cell_audit_actions.ts` — sharing, named edges, ordered edges, the audit timeline. Each has its `_action_specs.ts`.
- `auth/all_cell_actions.ts` — `create_all_cell_actions`. Mount this, not the factories, so that HTTP and WebSocket serve the same verbs.
- `auth/cell_action_helpers.ts` — the gates and locks every handler goes through. Start here for a new verb.
- `auth/cell_create_authorize.ts`, `auth/cell_ref_admission.ts` — who may create what, and which fact refs a write may introduce.
- `auth/cell_derived_id.ts` — the id a `nonce` gives a new cell. It loads WASM, so no schema or spec module imports it (`src/test/auth/cell_derived_id.test.ts`).
- `auth/cell_data_schema.ts`, `auth/cell_json_schema.ts`, `auth/cell_relation_find_limit.ts` — the base of a kind's `data`, the wire row, the relation finds' page inputs.
- `auth/cell_audit_events.ts` — `cell_audit_events`, the metadata schemas of the `auth/cell_*audit_metadata.ts` modules. The cell events are not builtin: a consumer spreads this into `create_audit_log_config`'s `extra_events`, and a new one is added here.

Rules for a cell handler:

- **Never decide access in TS.** The rule is SQL (`db/cell_access_sql.ts`), and a gate reads the caller's level through the helpers. What each verb needs of each id is a table in ../../../docs/security.md §Authorization, and `src/test/auth/cell_action_specs.verb_table.test.ts` holds the specs' `id_access` to it.
- **Don't add a 403 where the caller can't view the cell**: a miss and a denial are the same 404.
- **A content write to an existing cell starts with `lock_editable_cell`**, passing it the input's `expected_revision`, and moves `revision`, `updated_at` and `updated_by` with `bump_cell_revision` unless its query does. A relation write answers the cell's `revision`. A grant change locks with `lock_cell_for_grant_change`.
- **A verb that creates a cell takes a `nonce`**, and asks `cell_nonce_is_used` before its own checks. With one, the insert is `query_cell_create_with_id`, whose `null` is a repeat too.
- **A verb that writes `data` runs `validate_data` and the fact-ref gate**, and one that creates cells `authorize_create` too, for each cell, as `cell_clone` does.

## Cleanup

`auth/cleanup.ts` sweeps expired sessions (and closes their connections through
`AuthCleanupDeps.connection_closer`), expired offers and old audit rows.
`create_app_server` schedules it from its required `auth_cleanup` option. Its
module comment has the rules, first that it runs in the process that holds the
connections. Wiring: ../../../docs/usage.md §Auth cleanup.
