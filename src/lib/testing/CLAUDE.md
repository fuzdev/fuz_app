# testing/

Test utilities that fuz_app exports for consumers, and runs on itself: stubs
and seeders, test databases, an assembled test app, the suites an app mounts,
and the layer that runs them against a spawned backend.

What one symbol does is in its doc comment. To wire a consumer's tests, read
../../../docs/testing.md. For fuz_app's own tests, read ../../test/CLAUDE.md.
For the conventions both share (`.db.test.ts`, `assert` from vitest,
`vi.mock`), read Skill(fuz-stack) testing-patterns. For spawned backends, start
at §Cross-backend integration layer.

## Production guard — always the first import

The first statement of every module here is `import './assert_dev_env.ts';`, by
its depth (`../assert_dev_env.ts` from a subdirectory), ahead of the module
comment. It throws on load outside development, so the backdoors and fixed
secrets of this directory can't run in a production build.
`src/test/testing/assert_dev_env.coverage.test.ts` fails a module without it.

`testing/cross_backend/make_cross_backend_project.ts` is exempt: a consumer's
`vite.config.ts` loads it during a production build too.

## Stubs, factories, mocks

For tests with no database:

- `testing/stubs.ts` — stub deps, and the declared surface of an app: `create_stub_app_deps`, `create_throwing_stub`, `create_test_app_surface_spec`.
- `testing/entities.ts` — accounts, actors, role grants, audit events and token values in memory: `create_test_account`, `create_test_context`.
- `testing/resolved_auth.ts` — `create_test_resolved_auth`, the credential the auth middleware would resolve, for a harness that presets it.
- `testing/auth_apps.ts` — Hono apps with a preset auth context, one per auth level, for the adversarial suites: `create_auth_test_apps`. They run no auth middleware, so test authentication itself on `create_test_app`.
- `testing/stub_api.ts`, `testing/mock_websocket.ts` — frontend doubles: `create_stub_api`, `rpc_error`, `install_mock_websocket`. Wiring: ../../../docs/testing.md §Frontend doubles.
- `testing/connection_closer_helpers.ts`, `testing/setup_logger_helpers.ts` — recorders for the connections a handler closes and for the output of a `dev/setup.ts` flow.
- `testing/token_scope_fixtures.ts` — `token_scope_methods_at_bytes`, a token scope of an exact size, which the Rust spine's tests build alike.
- `testing/action_spec_invariants.ts` — `describe_action_spec_invariants`, what every action registry holds. Wiring: ../../../docs/testing.md §Action spec registry invariants.

For rows in a real database:

- `testing/db_entities.ts` — an account with its actor, another actor, a session, a role grant or an actor's tombstone, written by query: `create_test_account_with_actor`. For an account with working credentials, use `testing/app_server.ts` (§Test app assembly).
- `testing/role_grant_helpers.ts` — `role_grant_offer_and_accept`, a grant made over RPC with its audit rows and notifications. Use it unless the test only needs the grant to exist, which `create_test_role_grant_direct` does.

Rules across them:

- **An `AppServerOptions` field that changes the surface goes on `CreateTestAppSurfaceSpecOptions` too**, with a case in `src/test/testing/app_server.db.test.ts`, which holds the stub surface equal to the live server's.
- **A layer added to `create_auth_middleware_specs`, or an error it declares, goes in `create_stub_api_middleware` too.** `src/test/auth/middleware.mounted.test.ts` fails until they match.
- **Rows seeded in one transaction tie on `created_at`**, so a list of them comes back in random order. Stamp them with `clock_timestamp()`, as `create_test_extra_actor` and `RESET_SESSION_CLOCK_STAMP_SQL` (`testing/cross_backend/testing_reset_actions.ts`) do.

### `audit_drift_guard.ts` — audit-emission validation

In production a malformed audit row is written anyway and a failure row that
can't be written is dropped, each with only a log line, so a test has to check
for both.

- An app that `create_test_app` builds in a test is checked for you. A block that emits any other way (deps of its own, an app built in `beforeAll`) calls `install_audit_drift_guard` at its top.
- `create_recording_audit_emitter` shows what a handler emits, without a database.
- `assert_audit_event_metadata` holds a row read over the wire, from either spine, to its event's schema.

### `logged_errors.ts` — fail a test on an error it logs

`install_logged_error_gate`, called from a vitest `setupFiles` module, fails a
test that logs an error it didn't declare. Declare one the test provokes with
`expect_logged_error`, and one its setup causes with `allow_logged_error`. The
module comment says which test an error counts against. Wiring, and concurrent
tests: ../../../docs/testing.md §Failing a test on what it logs.

## Database — `db.ts` + `describe_db.ts`

Wiring, and how each driver resets: ../../../docs/testing.md §DB Fixture Setup.

- `testing/db.ts` — the `DbFactory` of each driver, and the resets: `create_default_db_factory` (pglet-wasm unless a setup file installed another), `create_pg_factory`, `reset_auth_state`. `install_unit_db_guard` makes a unit test that opens the default database fail.
- `testing/describe_db.ts` — `create_describe_db`, a suite run once per driver, and `assert_columns_match_live`, a `*_COLUMNS` const held to the live table.
- `testing/close_after_error.ts` — `close_after_error`, for a helper that acquires a database and then fails.

Rules:

- **Keep vitest out of `testing/db.ts`, `testing/app_server.ts` and `testing/db_invariant_queries.ts`**, and what they import: a spawned test server loads them. What needs vitest is in the module beside each (`testing/describe_db.ts`, `testing/test_app.ts`, `testing/db_invariants.ts`). `src/test/vitest_free_modules.test.ts` fails otherwise.
- **Pass one module-level `init_schema`**, since pglet-wasm migrates again for each new function.
- **`describe_db` gives a suite one database and empties only the tables you list** before each test, along with those that reference them.
- **A new auth table goes in `auth_truncate_tables`**, ahead of the tables it references, or, when it holds a singleton row, in `reset_auth_singletons`. The Rust reset has its own copy of each to change too: `AUTH_INTEGRATION_TRUNCATE_TABLES` in `fuz_auth`, and the updates in `fuz_testing`'s `testing_reset.rs`. `src/test/testing/db.reset_auth_state.db.test.ts` fails on a new table until it is in the TS list, or named in that test as one the reset doesn't empty.

### Database invariants after every test

States of the auth tables that no sequence of operations may leave, checked
when a test finishes. `create_test_app`, `describe_db` with `account` among its
tables, and the cross-process setup register the check.

- `testing/db_invariant_queries.ts` — the invariants (`DB_INVARIANTS`) and the one SQL statement of them all, which both spines run. The module comment says how a row's creation is ordered against a removal.
- `testing/db_invariants.ts` — the hooks. A fixture built in `beforeAll` registers nothing: check it with `check_db_invariants_and_close_after_all`, or with `check_db_invariants_after_suite` in the `afterAll` that closes it.

**When it fails, suspect the code first.** Exclude an invariant
(`exclude_db_invariants`, with a reason) only for rows the test wrote by hand,
or for a gap an `xfail_until` marker tracks, never for any other state a
production path leaves:
../../../docs/testing.md §Database invariants after every test.

To add an invariant, add it to `DB_INVARIANTS`, run `gro gen` to write
`testing/db_invariants.sql`, and copy that file over the Rust workspace's in
`fuz_testing`. `src/test/cross_backend/conformance_table_copies.cross.test.ts`
fails while the two differ. It runs in `npm run test:cross:rust-spine-stub` and
`npm run test:cross`, not in `gro test`.

## Test app assembly

- `testing/test_app.ts` — `create_test_app`, what most integration tests start from: the server `create_app_server` assembles, over a database with a keeper on it, with header builders and `create_account`.
- `testing/app_server.ts` — the backend alone, with no routes (`create_test_app_server`), and the accounts: `bootstrap_test_keeper` for the keeper, `create_test_account_with_credentials` for any other, `mint_test_session` for a session of a given lifetime.
- `testing/test_origin.ts`, `testing/test_credentials.ts` — the origin, headers and password the fixtures share, importable without `hono`.

Traps:

- **The default keeper is an admin too.** Passing `roles` without admin breaks a database invariant unless the test ends with a live admin: ../../../docs/testing.md §Database invariants after every test says what to do.
- **An app built in a test closes when that test finishes**, and a concurrent test can't build one. Build a shared one in `beforeAll`: ../../../docs/testing.md §Test apps close when their test finishes.
- **The rate limiters, the auth cleanup and real password hashing are off.** Turn on the one under test through the options of `create_test_app`.
- **The server discards a bearer or daemon token sent beside an `Origin`**, so the request runs without it. `create_bearer_headers` and `create_daemon_token_headers` leave the `Origin` out, but `rpc_call` adds one: send those headers with `rpc_call_non_browser` (`testing/rpc_helpers.ts`).

## Cross-impl schema parity

Two backends over one schema, such as a TS server and its Rust twin, each
bootstrap an empty database and are compared. Wiring:
../../../docs/testing.md §Cross-Impl Schema Parity.

- `testing/schema_introspect.ts` — reads a live database: `query_schema_snapshot` its structure, `query_migration_tracker` the migrations it records.
- `testing/schema_parity.ts` — compares two of either: `assert_schema_snapshots_equal`, `assert_migration_trackers_equal`. Run both, since equal tables can come from different migrations. What a snapshot can't show is listed on `diff_schema_snapshots`.
- `testing/schema_ready_fixture.ts` — `sync_expected_schema_fixture`, for one backend: the committed column map its `/ready` route checks against.

## Two backends compared

fuz_app's own runs of these, their projects and commands, are in
../../test/CLAUDE.md §Cross-backend self-tests. Make a change to the wire or
the schema on both spines. These runs catch most changes made on one alone, but
not an input field or an output that no case reaches.

- `testing/cross_backend/action_manifest.ts` and `testing/cross_backend/action_manifest_parity.ts` — the RPC methods each backend mounts, with their auth, rate limit and id access: `assert_action_manifests_equal` over two `capture_action_manifest` results (`testing/cross_backend/setup.ts`). It allows no exception. `assert_frontend_specs_registered` holds one backend to the specs its frontend declares.
- `testing/cross_backend/differential.ts` — `describe_differential_conformance_tests`, the answers: each conformance case sent to both, and the two responses compared whole. An accepted difference goes in the `KnownDivergence` ledger: ../../../docs/testing.md §Cross-backend differential.
- `testing/cross_backend/differential_normalize.ts` — what the differential ignores in a response, such as fresh ids and header values.
- `testing/cross_backend/db_state_diff.ts` — `create_db_state_probe`, which adds the rows each case leaves to the differential. A new table is read without an edit here, but one whose rows sort by a reference to another goes in `DB_STATE_SORT_KEYS`, and in `DB_STATE_TABLES` after the table it references.
- `testing/cross_backend/find_paging_census.ts` — a table of how each `*_find` method pages, and each list of another name such as `role_grant_offer_history`, which each spine keeps a copy of. Add a new spine find to `SPINE_FIND_PAGING`, or `src/test/testing/cross_backend/find_paging_census.test.ts` fails, and to the Rust copy, which that test doesn't read. Add a list named otherwise too, though no test asks for it. `describe_spine_cross_suites` doesn't run the census, so a consumer calls `assert_find_paging_census` over its own methods.

### Backend swap

`testing/cross_backend/backend_swap.ts` — `describe_backend_swap_tests`: two
backends take turns on one database, and each honors the credentials and
writes the other left. Steps and wiring: ../../../docs/testing.md §Backend swap.

### Both spines live

`testing/cross_backend/backend_both_live.ts` —
`describe_backend_both_live_tests`: two backends on one database at once, where
a credential revoked on one is refused on the other. It also pins the
per-process limits, and the module comment says what to do when one of those
tests fails. Steps and gates: ../../../docs/testing.md §Both spines live.

`testing/cross_backend/shared_database_backends.ts` holds what the two suites
share: the check that the configs can share a database
(`to_shared_database_problems`), the content snapshots, and the calls to a live
backend. Start a new suite over a shared database there, and never call
`_testing_reset` in it, which would wipe what the other backend holds.

## Assertions, coverage, helpers

- `testing/assertions.ts` — one check on a surface or an error response, for a test of your own: `assert_surface_matches_snapshot`, `assert_only_expected_public_routes`, `assert_error_schema_valid`.
- `testing/surface_invariants.ts` — what must hold on every route, RPC method and WS method of an `AppSurface`. The attack surface suite runs an invariant only through one of the module's runners (`assert_surface_invariants`, `assert_rpc_ws_surface_invariants`, `assert_surface_security_policy`), so add a new one there too. What registration can refuse goes in `compile_action_registry` or `apply_route_specs` instead.
- `testing/error_coverage.ts` — which declared error codes the tests observed: `ErrorCoverageCollector`, `assert_error_coverage`. Wiring: ../../../docs/testing.md §Error Coverage Tracking.
- `testing/schema_generators.ts` — valid values from a schema, for generated requests: `generate_valid_body`, `resolve_valid_path` (route params), `to_route_content_type`. A new generator reads a field's format and bounds through `to_field_json_schema`, which can also read a field with a `transform`.
- `testing/integration_helpers.ts` — what the suites share: route lookup (`find_auth_route`), the response check (`assert_response_matches_spec`), the principal of a generated request (`pick_auth_principal`), the skip helpers, and the field blocklists. A new secret column's name goes in `sensitive_field_blocklist`.

## Attack surface suites

They run on stub deps with no database. Consumer wiring:
../../../docs/testing.md §Attack Surface Tests.

- `testing/attack_surface.ts` — `describe_standard_attack_surface_tests`, the bundle a consumer calls: the snapshot, the invariants, and the adversarial auth, input and 404 suites. `describe_adversarial_auth` is its auth part alone.
- `testing/adversarial_input.ts`, `testing/adversarial_404.ts` — the other two adversarial parts, each callable alone.
- `testing/adversarial_input_cases.ts` — the invalid bodies, params and queries, as data (`generate_input_test_cases`). The RPC suites, the cross-process one included, build their params cases from it, so a new kind of case goes here.
- `testing/adversarial_headers.ts` — `describe_standard_adversarial_headers`, `Origin`, `Referer` and bearer combinations against the real middleware. Keep it in a test file of its own (§Middleware stack).

The JSON-RPC counterpart is `testing/rpc_attack_surface.ts` (§RPC helpers).

## Middleware stack

`testing/middleware.ts` — bearer auth and the proxy, origin and bearer stack over
mocked queries: `describe_bearer_auth_cases` for a table of cases,
`create_test_middleware_stack_app` for an app to send requests to.

- **Loading the module mocks `auth/api_token_queries.ts`, `auth/account_queries.ts` and `auth/role_grant_queries.ts`** for every later import in the test file, so keep a test that needs the real queries in another file.
- When bearer auth comes to call another query of those modules, stub it in the `vi.mock` factory, since reading an export the mocks lack throws.

## Round-trip suites

Each calls what the surface declares and holds the answer to the declared
schemas.

- `testing/round_trip.ts` — `describe_round_trip_validation`, every REST route.
- `testing/rpc_round_trip.ts` — `describe_rpc_round_trip_tests`, every RPC method.
- `testing/sse_round_trip.ts` — `describe_sse_route_tests`, the SSE routes, which the REST suite skips. In-process only; the spawned-backend suite is `testing/cross_backend/sse_round_trip.ts`. Wiring, and what the close-on-revoke check needs: ../../../docs/testing.md §SSE Validation.
- `testing/ws_round_trip.ts` — not a suite but an in-process driver for `register_action_ws`: `create_ws_test_harness`, whose `connect()` gives a `WsClient` (`testing/transports/ws_client.ts`). It skips the upgrade's guards and the live authorization phase, among others (its module comment). To test WebSocket auth, drive `register_action_ws` over a real database, as `src/test/actions/register_action_ws.admission.db.test.ts` does, or use a cross-process suite. `create_stub_upgrade` takes an upgrade through a whole app's middleware.

Rules for the suites that generate requests (both round trips, and data exposure
below):

- **A declared error passes a round trip**, and generated ids name no row, so a method that acts on an existing row is only checked on its refusal. Give it a `success_fixtures` entry; a standard spine method's goes in `create_spine_rpc_success_fixtures` (`testing/cross_backend/rpc_success_fixtures.ts`).
- **A handler that answers 401 to a valid credential names a reason of its own**, in `data.reason` over RPC and `error` over REST. Without one these suites fail it as a credential that stopped working (`is_unauthenticated_refusal`).
- **A request goes out as the principal its auth picks**: `pick_auth_principal`, sent through `to_principal_transport` and never straight through `fixture.transport`, which can add the keeper's cookie. A side-effecting call as the plain account runs on a fresh one (`round_trip_uses_fresh_account`).
- **When a generated request can't drive a route or method**, take the narrowest way out that the suite's options offer: `param_values` for a path param, `input_overrides` for a body or params, and `skip_routes` or `skip_methods` last. For a common format that `testing/schema_generators.ts` doesn't know, teach it the format.

## Data exposure + rate limiting

- `testing/data_exposure.ts` — `describe_data_exposure_tests`, which looks for sensitive and admin-only field names in the declared schemas and in real responses. The schema checks are exported on their own (`assert_output_schemas_no_sensitive_fields`).
- `testing/rate_limiting.ts` — `describe_rate_limiting_tests`, the login limiters, in-process only. Wiring, and why there is no bearer group: ../../../docs/testing.md §Rate Limiting Tests.

## Integration suites

Real database, full middleware stack. Consumer wiring:
../../../docs/testing.md §Integration Tests.

- `testing/integration.ts` — `describe_standard_integration_tests`: login, sessions, tokens, passwords, signup, and what isolates one account from another.
- `testing/middleware_gate_probes.ts` — `describe_middleware_gate_tests`: the refusals of the origin check, the host gate and the body limit, on the routes the integration suite counts.
- `testing/admin_integration.ts` — `describe_standard_admin_integration_tests`: what admin actions do and their audit trail, not their output schemas.
- `testing/audit_completeness.ts` — `describe_audit_completeness_tests`: the auth mutations write their audit events. In-process only. To test only that a handler emits, use `create_recording_audit_emitter` (`testing/audit_drift_guard.ts`).

Rules for editing them:

- **A new audit event type fails the `completeness` test** until it is in one of the hand-kept lists in `testing/audit_completeness.ts`: `COVERED_EVENT_TYPES` with a test that asserts it, or `EXCLUDED_EVENT_TYPES` with the reason. Nothing checks that a listed type has its test.
- **A new error declared on a login, logout, password, signup or RPC route fails fuz_app's own runs**, which pin the exact uncovered list (`src/test/testing/integration.db.test.ts`, and `SPINE_UNCOVERED_ERRORS` in `src/test/cross_backend/spine_suites.cross.test.ts`). Drive the error from `testing/integration.ts`, or add it to the lists when the suite can't provoke it, such as a 429 with the limiters off. When a test comes to cover a listed error, take it off.
- **In the integration and admin suites, each test builds its own fixture and sends only through `fixture.transport` and `fixture.fresh_transport`**, where the transcript differential records them. A check that can't keep both rules goes in a suite of its own, run from `testing/cross_backend/standard.ts`, as the gate probes are.
- **An admin test grants a role with `role_grant_offer_and_accept`** (`testing/role_grant_helpers.ts`), as production does.

## RPC helpers

- `testing/rpc_helpers.ts` — calling a method from a test. `rpc_call_for_spec` is typed by the action's spec, `rpc_call` is for malformed params, and `rpc_call_non_browser` is for a bearer or daemon token, which the server discards when `rpc_call`'s default `Origin` goes with it.
- `testing/rpc_attack_surface.ts` — `describe_rpc_attack_surface_tests`: wrong credentials, malformed envelopes and invalid params for each RPC method, on stub deps.
- `testing/rpc_envelope_cases.ts` — those envelope and params cases as data (`create_rpc_envelope_cases`), shared with the cross-process `testing/cross_backend/rpc_adversarial.ts`. A case added here is held on every backend, the Rust spine included.

**An action bundle outside `create_standard_rpc_actions` gets neither the RPC
attack surface suite nor the RPC round trip** until a `*.rpc_suites.db.test.ts`
file mounts it (../../test/CLAUDE.md §Composable Test Suites).

## Cross-cutting conventions

Shared conventions (`.db.test.ts`, `isolate: false`, `assert` from vitest,
`vi.mock`) are in Skill(fuz-stack) testing-patterns. fuz_app's own:

- **`create_test_app` sets `await_pending_effects: true`**, so an HTTP response arrives after its effects (failure audit rows, API token usage, notifications) and a test asserts on them with no polling. A WebSocket reply never waits for them.
- **A suite's new skip option goes through `assert_skip_entries_known`**, so that an entry naming nothing throws.
- **A test whose route or method the app doesn't have reports a skip with the reason**, by `test_or_skip` at collection or `ctx.skip` in the test. It never passes empty.
- **Keep a module free of `hono` where you can.** A consumer with a Rust backend doesn't install it, and imports these modules for the cross-process suites. `src/test/hono_free_modules.test.ts` fails a module that reaches a value import of it: move what needs Hono to a module of its own, or, for one that drives a Hono app on purpose, add it to `HONO_SIDE` there.

## Cross-backend integration layer

`cross_backend/` runs one suite body against an in-process Hono app and against
a spawned backend over real HTTP: a TS spine on Node or Bun, or a Rust spine.
In-process is the fast path. Cross-process is the source of truth for the wire.

Wiring it into an app is ../../../docs/testing.md §Cross-Backend Integration.
fuz_app's own runs, their projects and commands, and which suites also have an
in-process leg are ../../test/CLAUDE.md §Cross-backend self-tests. Spawning,
databases and Cargo binaries are §Cross-process plumbing below, and a TS test
binary is §Building a TS test-server binary.

Where a new check goes:

- **One request and its answer** (a gate, a refusal, a validation): a
  `ConformanceCase` row (§Conformance cases).
- **An id the caller can't reach answers as one that doesn't exist**: an
  `id_access` declaration and an id seeder, not a hand-written row
  (§`testing/cross_backend/spine_suites.ts`).
- **A flow of several steps, a socket, a stream, raw bytes**: a suite module
  (§Suite modules).
- **Two backends answering alike**: a `ConformanceCase` row too. The
  differential (`testing/cross_backend/differential.ts`) sends the same rows to
  both. A new case array is added by hand to
  `src/test/cross_backend/spine_differential.ts`, as it is to the conformance
  test files.

### Fixture protocol + capabilities

- `testing/cross_backend/setup.ts` — the protocol every suite takes as `setup_test`: `SetupTest` resolves a `TestFixture` over a fresh keeper. `default_cross_process_setup` makes one over a spawned backend, and the module holds the option bases a suite's options extend (`CrossSuiteOptions` and its variants).
- `testing/cross_backend/in_process_setup.ts` — the same over `create_test_app`: `default_in_process_suite_options` is the whole options bag of a standard suite.
- `testing/cross_backend/capabilities.ts` — `BackendCapabilities`, what a backend declares it supports, and `test_if(requires(capabilities, [...flags]), name, fn)`, the gate a case puts on it. Who states each kind of flag is its module comment.
- `testing/cross_backend/declared_skips.ts` — `check_declared_skips`, the closing test that fails on a gated skip nobody declared and on a declaration that covers none. A cross file with a gated case of its own ends with it.
- `testing/cross_backend/provided_context.ts` — `inject_backend_handle` and `inject_parity_handles`, how a test file reads what the global setup spawned, with the typing of vitest's `inject`.

Traps:

- **Keeper is not admin.** The fixture's keeper holds both roles, as two grants. To show what keeper alone reaches, seed an account with `extra_accounts` (`NON_ADMIN_KEEPER_ACCOUNT`).
- **`create_account` takes different routes.** Cross-process it goes through invite, signup and offers, so a role an admin can't grant fails there and passes in-process. Seed such a role with `extra_accounts`.
- **Cross-process, `fixture.transport` carries the keeper's cookie.** Use `fresh_transport` for an anonymous caller or another credential, with `origin: null` for a bearer or daemon token, which the auth middleware discards beside an `Origin`.
- **Cross-process, each `setup_test()` resets the backend**, so a fixture from an earlier call is dead.

To add a capability flag, add it to `BackendCapabilities` and follow the type
errors. Who states it (every config, a family's defaults, or the reference
policies) is the module comment of `testing/cross_backend/capabilities.ts`.

### `testing/cross_backend/spine_suites.ts` — `describe_spine_cross_suites`

The one call that runs every single-backend suite a backend's capabilities
admit, so a suite added here reaches every consumer. Each option's rules are on
`SpineCrossSuitesOptions`, and how skips are stated is the module comment. A
suite called on its own starts from `to_cross_suite_options(handle)`.

`capability_mounts` and `testing_backdoor` check the declarations the other
suites gate on, so neither can be excluded. When one fails, fix the config or
the mount.

The call also holds the RPC methods to census tables. The rate census reads the
backend's live manifest, and the two id checks read the declared surface
and `live_rpc_endpoints`. The spine's exemptions and seeders are inherited, so a
consumer passes only its own. A new spine RPC method owes:

- a `rate_limit`, or an exemption with its reason, when it has side effects or is callable without an account (`testing/cross_backend/rate_limit_census.ts`)
- an `id_access` on each id field of its input (`testing/cross_backend/id_access_census.ts`). A `delegated` one also needs an override from each mounting, the spine's own fields included (`DEFAULT_OFFER_AUTHORIZE_ID_ACCESS_OVERRIDES` for the default offer predicate).
- a seeder in `SPINE_ID_SEEDERS` when one of those fields is masked (`testing/cross_backend/id_seeding.ts`)
- outside this call, a row in `src/test/cross_backend/spine_method_coverage.ts`, and one in `SPINE_FIND_PAGING` (`testing/cross_backend/find_paging_census.ts`) when it lists rows, which the census asks for only when its name ends in `_find`

The tests of the same names hold the spine to each with no backend. The Rust
spine runs the same censuses (`fuz_testing`) and keeps identical rate exemption
and find paging tables, so an entry in either goes on both sides. The id checks
don't see a WebSocket-only verb: pass it to
`assert_rpc_surface_id_access_census` in a unit test.

Around it:

- `testing/cross_backend/standard_auth.ts` and `testing/cross_backend/standard.ts` — the standard suites against a spawned backend, in two halves. Which half a suite goes in is the first one's module comment.
- `testing/cross_backend/rpc_success_fixtures.ts` — `create_spine_rpc_success_fixtures`, for the RPC round trip of spine methods that act on an existing row.
- `testing/cross_backend/rust_spine_consumer_surface.ts` — `create_rust_spine_consumer_surface_spec`, the declared surface of an app served by the Rust spine, built from its own action specs.
- `testing/cross_backend/test_scope.ts` — `create_spine_space_scope`, the live scope a scoped grant or offer needs.

### Conformance cases

Rows that say what a request must get, run in-process and cross-process
(../../../docs/testing.md §Declarative conformance table). fuz_app's rows are
`src/test/cross_backend/conformance_*_cases.ts`.

- `testing/cross_backend/conformance_case.ts` — `ConformanceCase`, the row, and `ConformancePrincipal`, whom it is sent as.
- `testing/cross_backend/conformance_table.ts` — `describe_conformance_table_tests`, the runner, over HTTP or a WebSocket.
- `testing/cross_backend/conformance_rpc_auth.ts` — `generate_rpc_auth_conformance_cases`, the rows for each method's declared gates, which nobody writes by hand.
- `testing/cross_backend/conformance_principal.ts` and `testing/cross_backend/session_cookie_effect.ts` — how a principal becomes a transport and headers, and what a response did to the session cookie.
- `testing/cross_backend/xfail.ts` — `xfail_until`, for a gap deferred by design.

The conformance tables are JSON both spines are held to, edited by hand:
`credential_conformance.json`, `request_header_conformance.json`,
`request_target_conformance.json` and `origin_conformance.json`, each beside the
module of its name that documents its columns. The first three have a
byte-identical copy in the Rust workspace, so an edit goes to both.
`src/test/cross_backend/conformance_twin_tables.ts` pairs them, and a new JSON
table fails `conformance_table_census.test.ts` until it is paired there or
exempted in that test. `expected_schema.json` is generated instead: regenerate it
after a schema change (`SPINE_EXPECTED_SCHEMA_URL`).

### Suite modules

Each suite is `testing/cross_backend/<name>.ts`, exporting one `describe_*`
function. One in `SUITE_NAMES` names it `describe_<name>_cross_tests`, and its
options `<Name>CrossTestOptions`. What it holds a backend to, and what the
backend must mount, is its module comment.

To add one:

1. Write the module, its options extending a base from `testing/cross_backend/setup.ts`.
2. In `testing/cross_backend/spine_suites.ts`, add its name to `SUITE_NAMES`, its options to `SuiteOptionsMap` and its entry to `SUITE_ENTRIES`. `src/test/cross_backend/transcript_census.test.ts` checks the entry's `transcript` against what the module imports. A suite that can't run against the one shared backend goes in `STANDALONE_CROSS_SUITES` with its reason instead.
3. Add its row here, in `SUITE_NAMES` order, which `src/test/testing/cross_backend/spine_suites.test.ts` checks.

"Gate" is what the suite skips without: a capability flag, a `_testing_*`
backdoor, or a mounted method. One in parentheses gates only some of its cases.

| suite | pins | gate |
| --- | --- | --- |
| `account_lifecycle` | account delete, undelete and purge, and what a password change ends | (`account_lifecycle`) |
| `actor_lookup` | what a resolved actor shows, and a deleted account's not resolving | `actor_lookup` mounted |
| `actor_search` | a search reaching only the scopes the caller holds a grant on | `actor_search` mounted |
| `app_settings` | the `open_signup` setting taking effect on the next signup | — |
| `body_size` | the request body cap, at its exact boundary | — |
| `body_size_smuggling` | an unread or ambiguously framed body never parsed as a second request | — |
| `capability_mounts` | each flag a request can observe against what the backend mounts, both ways | — |
| `cell_crud` | the cell verbs' lifecycle, access matrix, paging and order of refusals | `cell_crud` (`cell_relations`) |
| `cell_gated_create` | the authorizer of cell creation, and its 404 and 403 | `cell_gated_create` |
| `cell_grant_role` | a cell grant made to a role | `cell_relations` |
| `cell_grant_steward` | a scope's steward revoking a grant bound to it | `cell_relations` + `cell_gated_create` |
| `cell_ref_admission` | a non-admin's cell taking a fact ref only when its actor holds the fact | `fact_serving` (`cell_relations`) |
| `cell_relations` | the grant, field, item, clone and audit verbs | `cell_relations` (`account_lifecycle`) |
| `cell_rules` | the cell access rules, asked across verbs | `cell_relations` (`cell_crud`, `account_lifecycle`) |
| `cookie_attributes` | the session cookie's attributes on login and logout | — |
| `credential_conformance` | how the backend reads the credential headers, by its own report | `_testing_credential_read` |
| `credential_conformance_wire` | the same table sent as raw requests, and which credential won | (`ws`) |
| `credential_deadline` | a socket or stream closing when its credential expires | `_testing_shorten_credential_expiry` (`ws`, `sse`) |
| `credential_header_robustness` | a malformed or oversized credential header doing no harm | — |
| `fact_serving` | who can read a fact, the masked 404 and the hardening headers | `fact_serving` (`fact_serving_admin_hash`) |
| `identity_parity` | usernames, emails and malformed bodies at login, signup and bootstrap | — |
| `origin` | a request with no `Origin` passing | — |
| `origin_conformance` | the origin allowlist's grammar, matcher and host check | `_testing_origin_check` |
| `origin_scope` | the origin check outside `/api` | (`ready`) |
| `peer_ping_ws` | a request the server sends to a client, and each way its reply goes wrong | `peer_request` |
| `presence_ws` | the presence verbs, their notifications, and `PresenceClient` | `ws` + `presence` |
| `query_shape` | duplicate and unknown query keys, and when they are refused | (`account_status`, `fact_serving_admin_hash`) |
| `ready` | `/ready` on a freshly bootstrapped database | `ready` |
| `request_header_conformance_wire` | `Origin`, `Host` and `Content-Type` lines sent raw, and which gate answers | (`ws`, `host_gate`) |
| `request_target_conformance_wire` | request targets sent raw: decoding, routing, 404 and 405 | (`ws`, `sse`, `account_status`, `fact_serving`, `fact_serving_admin_hash`, `spine_fallback`) |
| `role_grant_offer_enumeration` | a missing offer told apart from a sibling actor's | — |
| `role_grant_offer_lifecycle` | how an offer ends, and what a lost grantor or recipient does to it | — |
| `role_grant_offer_notification_ws` | each offer and grant notification reaching its party and nobody else | `ws` (`account_lifecycle`) |
| `role_grant_participation` | assigning a role, accepting an offer, and a scope's teardown | — |
| `role_grant_role_grammar` | a malformed role or scope kind refused and left out of the audit log | — |
| `rooms_ws` | the room verbs, their notifications, and `RoomClient` | `ws` + `rooms` |
| `rpc_adversarial` | malformed envelopes and invalid params on a live endpoint | (`peer_request`) |
| `self_service_role` | an admin's revoke of a self-service role sticking, and the revoke cascade | `self_service_role_set` mounted |
| `session_cap` | the cap on an account's sessions evicting the oldest | (`ws`, `ws_account_actions`) |
| `session_cookie_codec` | one accepted spelling of a signed cookie | — |
| `simple_request` | a `POST` not typed `application/json` refused, such as one a browser sends cross-origin without a preflight | — |
| `sse_round_trip` | the audit stream, and the revocations that close it | `sse` (`account_lifecycle`) |
| `standard` | middleware gates, round trips and data exposure | — |
| `standard_auth` | the standard integration and admin suites | (`account_status`) |
| `testing_backdoor` | the declared backdoors, and each refusing every credential but the daemon token | (`ws`) |
| `token_lifetime` | the limits on a minted API token, and which credential wins beside it | — |
| `token_scope_surface` | a narrowed API token outside RPC | (`sse`, `fact_serving_admin_hash`, `account_status`) |
| `transport_composition` | which refusal answers first, on every transport | (`ws`, `sse`) |
| `ws_connection_cap` | the cap on an account's sockets closing the oldest | `ws` |
| `ws_envelope` | what each malformed or unanswerable frame gets | `ws` (`peer_request`) |
| `ws_inbound_dispatch` | a reused id, and too much in flight on one socket | `peer_request` |
| `ws_outbound_overflow` | a socket closed when its client falls too far behind | `ws` + `_testing_flood_notifications` |
| `ws_role_gated` | a revoked role closing the sockets it admitted, and no others | `ws` + `ws_role_gated` |
| `ws_round_trip` | a real upgrade, and the revocations that close it | `ws` (`ws_handshake_pipelining`, `ws_account_actions`, `account_lifecycle`) |

What the suites share, to reach for before writing it again:

- `testing/cross_backend/cross_rpc.ts` — `cross_rpc_call` and `expect_output`, one RPC call and its parsed success.
- `testing/cross_backend/audit_cross_helpers.ts` — `find_audit_events`, the only way a suite reads audit rows: it waits for pending writes first.
- `testing/cross_backend/wire_shapes.ts` — `assert_iso8601_seconds`, for a timestamp's exact form, which parsing it as `Timestamp` doesn't check.
- `testing/cross_backend/session_login.ts`, `testing/cross_backend/role_grant_cross_helpers.ts` and `testing/cross_backend/narrowed_api_token.ts` — a session of its own, an offer or grant, and a method-scoped token, each made through the production actions. `cross_put_fact` (`testing/cross_backend/fact_serving.ts`) seeds a fact.
- `testing/cross_backend/ws_endpoint.ts` — `open_session_ws`, a socket as an account's session, and `assert_ws_upgrade_refused`. `create_holding_peer_ping_responder` (`testing/cross_backend/ws_inbound_dispatch.ts`) keeps a request in flight until the test releases it.
- `testing/cross_backend/revocation_drivers.ts` — `create_account_revocations`, the revocations both the WebSocket and SSE round trips close a connection on. Add a new one here.
- `testing/cross_backend/credential_wire.ts` — the raw requests of the conformance wire suites, and how an answer names its credential.
- `testing/cross_backend/test_*_authorize.ts`, `testing/cross_backend/test_room_ice.ts` and `testing/cross_backend/testing_gate.ts` — the test policies behind `cell_gated_create`, `rooms` and `presence`. The Rust stub mounts a twin of each, so change both.

Rules across them:

- **Silence is asserted behind a round trip.** Send a `heartbeat` on the socket and check what arrived before its answer. A wait alone passes when the frame is late.
- **Some wire literals are copied on purpose.** Where a suite says its codes are independent copies, don't import the producer's constant: the copy is what fails when one spine's value changes.
- **A suite that enumerates the declared surface (`create_spine_surface_spec`) never sees what is mounted off it**: WebSocket, SSE, `/ready`, the fact routes, and the RPC methods `testing/cross_backend/full_spine_mount.ts` adds. Cover those with a suite here. For the RPC methods, `rpc_adversarial` and the conformance table also reach them when given `live_rpc_endpoints`.

### Cross-process plumbing

What spawns a backend, gives it a database, and talks to it. Wiring:
../../../docs/testing.md §Consumer wire-up recipe. How a `BackendConfig`, the
spawn and the log check fit together: ../../../docs/testing.md §Lifecycle.

Configuring a backend:

- `testing/cross_backend/make_cross_backend_project.ts` — for `vite.config.ts`: `make_cross_backend_project`, the vitest project of one global setup, and `cross_backend_enabled`, the `FUZ_TEST_CROSS_BACKEND` gate in front of them.
- `testing/cross_backend/backend_config.ts` — `BackendConfig`, what a spawned backend is.
- `testing/cross_backend/default_backend_configs.ts` — `make_default_ts_backend_config` and `make_default_rust_backend_config`, which a consumer builds its config with. An env var every backend of a family needs goes here.
- `testing/cross_backend/build_test_backend_paths.ts`, `testing/cross_backend/default_secrets.ts` — the temp directory of each backend, and the public secrets it runs on.
- `testing/cross_backend/ts_spine_backend_config.ts`, `testing/cross_backend/rust_spine_stub_backend_config.ts` — the presets of fuz_app's own TS binary and of the Rust `testing_spine_stub`.

Bringing it up and down:

- `testing/cross_backend/create_cross_backend_global_setup.ts`, `testing/cross_backend/create_dual_spawn_global_setup.ts` — the vitest `globalSetup` of a project over one backend, and over two at once. Start here: the modules below are what they call.
- `testing/cross_backend/bootstrap_backend.ts` — `bootstrap_backend`, a spawn and its keeper bootstrap. `testing/transports/bootstrap.ts` is the bootstrap alone.
- `testing/cross_backend/spawn_backend.ts` — `spawn_backend`: the port check, the health probe, and the teardown. What fails a teardown is on `BackendHandle.teardown`.
- `testing/cross_backend/backend_log.ts` — which logged errors fail the run. Allow one a suite provokes on purpose with `with_backend_log_allowances`, or in `SPINE_CROSS_SUITE_BACKEND_ERRORS` when it is a shipped suite.
- `testing/cross_backend/test_database.ts` — `open_test_database`, a database per backend: a `pglet_server` process, or a PostgreSQL database under `FUZ_TEST_POSTGRES_URL`.
- `testing/cross_backend/cargo_binary.ts` — `prepare_cargo_binary`, a Rust binary built before the spawn.
- `testing/cross_backend/exit_cleanup.ts` — `register_exit_cleanup`, which stops what this process spawned when it exits. A new spawner registers here and installs no signal handler of its own.
- `testing/cross_backend/legible_setup_failure.ts` — `with_legible_setup_failure`, for a global setup of your own, whose error vitest can hide.

Talking to it:

- `testing/transports/fetch_transport.ts` — `create_fetch_transport`, HTTP with a cookie jar. `testing/set_cookie.ts` reads a `Set-Cookie` line, for the jar and for a test of a cookie's attributes.
- `testing/transports/raw_http.ts` — request bytes `fetch` won't send. Use `raw_http_send` for the one response a request must get, `raw_http_send_head` for a request the server refuses on its declared `Content-Length` alone, and `raw_http_exchange` when there may be no response or several.
- `testing/transports/ws_transport.ts` — `create_admitted_ws_transport` and `create_ws_transport`, a socket through the `ws` package.
- `testing/transports/ws_client.ts` — `WsClient`, the interface that socket shares with the in-process harness, and the frame predicates such as `is_notification`. Behavior both clients need goes here.
- `testing/transports/ws_raw_client.ts` — `connect_raw_ws`, for a client that withholds its close frame or sends frames with the handshake. `RAW_WS_UPGRADE_HEADERS` probes an upgrade's refusal through `raw_http_send`.
- `testing/cross_backend/socket_tab.ts` — `SocketTab`, one browser tab's socket, to drive a frontend client such as `RoomClient` against a spawned backend.
- `testing/transports/sse_transport.ts` — `create_sse_transport`, a stream over `fetch`. Its framing, shared with the in-process suite, is `testing/transports/sse_frame_reader.ts`.

Traps:

- **An open socket isn't an admitted one.** A test that waits for a push, or needs sockets registered in order, opens through `create_admitted_ws_transport`.
- **Each backend binds a fixed port that no other repo's uses**, so that their runs can overlap. Pick one outside these, and add it here.

  | repo | ports |
  | --- | --- |
  | fuz_app | 1177–1194 except 1179 (`src/test/cross_backend/cross_backend_projects.ts`) |
  | fuz_forge | 14041, 14042, 14051, 14141, 14151 |
  | zzz | 4462–4465 |
  | forum.fuz.dev | 14241 |
  | cord | 14261–14263 |
  | visionesdelcaribe.org | 14341 |

### Testing backdoors — the `_testing_*` actions

RPC actions that only a test binary mounts, and only the daemon token may call.
Why they are safe to have: ../../../docs/security.md §Test Backdoor Actions.

- `testing/cross_backend/testing_reset_actions.ts` — the specs and builders. `create_testing_actions` is what every TS test binary mounts, and the module comment lists what a binary appends itself. `_testing_reset` starts each test, and `_testing_drain_effects` comes before a read of audit rows or effects.
- `testing/cross_backend/testing_origin_check.ts`, `testing/cross_backend/testing_credential_read.ts` — the two that answer how the server reads an `Origin` or a credential header, for the conformance tables.
- `testing/daemon_token_file.ts` — `create_daemon_token_file`, the token a test binary writes for the harness to read. Where it goes is on `TestBackendPaths.daemon_token_path` (`testing/cross_backend/build_test_backend_paths.ts`), and the middleware that checks it is `auth/daemon_token_middleware.ts`.

**Don't add one that grants a role to an existing account**: the module comment
of `testing_reset_actions.ts` says why. To add another:

1. Write its spec with `auth: TESTING_ACTION_AUTH` and mount it, in `create_testing_actions` or in `build_full_spine_rpc_actions` (`testing/cross_backend/full_spine_mount.ts`). The bundle reaches every consumer's TS binary, so one that a consumer's Rust binary may lack goes in the second.
2. Name it in `testing/cross_backend/spine_surface_constants.ts`, among the consumer backdoors, or among the reference ones when it drives what only the reference spines mount. Typecheck then asks for its params in `testing/cross_backend/testing_backdoor.ts`.
3. Give it a `backdoor` row in `src/test/cross_backend/spine_method_coverage.ts`, and add its spec to the list in `src/test/testing/cross_backend/testing_reset_actions.auth.test.ts`.
4. Write its twin in the Rust workspace's `fuz_testing` and mount it on `testing_spine_stub`. When it joins the kit every Rust test binary mounts, add it to `RUST_STANDARD_TESTING_BACKDOOR_METHODS` too.

### Limiters and timers on a spawned spine

- `testing/cross_backend/login_security.ts`, `testing/cross_backend/ws_action_rate_limit.ts` — the suites of the login and the action rate limiters. They need a second backend, which the two can share, with the limiters on. Why, and when a consumer runs them: ../../../docs/testing.md §Consumer wire-up recipe.
- **No reset clears a limiter.** A new case keyed by IP sends forwarded addresses that no other case sends.
- **The limiters and the timeouts are options of both spine presets**, such as `enable_login_rate_limit` and `ws_receive_timeout_ms`. To add one, put it in both presets, through `action_rate_limit_env` or `timing_env` (`testing/cross_backend/default_backend_configs.ts`) where it fits, name its env var in `testing/cross_backend/spine_surface_constants.ts` unless production reads it too, and read it in both spine binaries. fuz_app's projects over them are in ../../test/CLAUDE.md §Cross-backend self-tests.

### Building a TS test-server binary

How a consumer's TS backend becomes a process the harness can spawn. Wiring:
../../../docs/testing.md §TS spine binaries. The worked example is
`src/test/cross_backend/testing_spine_server.ts`, one app build with a Node and a
Bun entry.

- `testing/cross_backend/testing_server_core.ts` — `start_testing_server`: the bind check, serving, and the shutdown, whose exit code the teardown reads. The app is the caller's `build_app`.
- `testing/cross_backend/testing_server_node.ts`, `testing/cross_backend/testing_server_bun.ts` — the adapter of each runtime. Change them together.
- `testing/daemon_info.ts` — `daemon.json`, by which a server notices one left running. It isn't where the daemon token is.

Rules for a binary:

- **Spawn the runtime itself** (`node …`, `bun …`), or a wrapper that exits with the server's own code. One that dies by the teardown's `SIGTERM` reads as an unclean shutdown.
- **Keep its shutdown bound under the teardown's grace** (`BackendHandle.teardown`).
- **Hash passwords with test parameters**, since every reset hashes: pass `create_app_backend` weakened `password` deps of the binary's own, such as `testing_argon2_password_deps` (`src/test/cross_backend/testing_password_argon2.ts`).
- **Leave `auth_cleanup` `'off'`.** A pass would delete the expired credentials that some cases seed.
- **What it imports stays free of vitest**, which isn't there when it runs. `src/test/vitest_free_modules.test.ts` holds fuz_app's to that.

What fuz_app's own binary serves:

- `testing/cross_backend/default_spine_surface.ts` — the declared surface, with no domain: `create_spine_surface_spec`, `spine_roles`.
- `testing/cross_backend/full_spine_mount.ts` — `build_full_spine_mount`, every action the binary mounts: the declared RPC methods, the ones kept off that surface, and the WebSocket-only verbs. `create_spine_live_rpc_endpoints` is the RPC part as a suite's `live_rpc_endpoints`.
- `src/test/cross_backend/testing_spine_server.ts` — the REST routes, those kept off the declared surface (`/ready` and fact serving) among them.
- `testing/cross_backend/spine_surface_constants.ts` — the paths, roles, backdoor names and env vars that suites and binaries share.

The Rust `testing_spine_stub` mounts a twin of all of it, so a change to a role, a
path or a mounted method goes on both.

### Live-method coverage reconciliation

`testing/cross_backend/method_coverage.ts` — `assert_rpc_method_coverage` holds
the methods of a backend's RPC endpoint to a manifest that says how each is
covered. It doesn't see the WebSocket-only verbs.

fuz_app's manifest is `src/test/cross_backend/spine_method_coverage.ts`, checked by
the test beside it. When that fails on a method you mounted, add its row. An
`off_surface` one names the suite that covers it, so write that suite first
(§Suite modules).

### Cross-impl measurement — `cross_backend/bench/`

The same requests timed against several spawned backends, over fuz_util's
benchmark library. fuz_app's run is `npm run benchmark:cross-impl`
(`src/benchmarks/cross_impl.bench.ts`).

- `testing/cross_backend/bench/scenario.ts` — `BenchScenario`, one timed request, and `default_bench_scenarios`.
- `testing/cross_backend/bench/run_cross_impl_bench.ts` — `run_cross_impl_bench`, over backends already bootstrapped.
- `testing/cross_backend/bench/bench_report.ts` — the tables, the verdict against a reference backend, and the JSON.
