# fuz_app's own tests

The tests of `src/lib`, mirroring its directories: `src/lib/auth/keyring.ts` is
tested by `auth/keyring.test.ts`. Paths here are relative to `src/test/`, and a
module of the library is under `#lib/`, as the tests import it.

- ../lib/testing/CLAUDE.md — the helpers and suites exported to consumers, which these tests use too. A helper a consumer could use goes there.
- ../../docs/testing.md — how a consumer wires them.
- Skill(fuz-stack), testing-patterns — the shared conventions (`assert`, splitting by aspect, `vi.mock` under `isolate: false`).

Most test files and helpers say in their module comment what they hold and
what they can't see. Read it before changing one.

## What each run covers

A green run speaks only for its own legs. **A local `gro check` runs no Rust
backend and no PostgreSQL**, and nothing on a push runs a Rust backend either.
After a change to the wire, the schema, a row lock, a locking read or the order of
a `RETURNING`, run `npm run test:cross` with `FUZ_TEST_POSTGRES_URL` set.

- **`gro check`, `gro test`** — the `unit` and `db` projects, the `db` suites on pglet-wasm and PGlite.
- **CI on a push or pull request** — `check.yml`: `gro check --build --lint` with a PostgreSQL server (a plain `gro check` neither builds nor lints), and the TS spine over real HTTP on Node and on a pinned Bun, compared with each other. `cell-faults.yml`: the replay of §Cell fault list.
- **CI weekly**, `cross-canary.yml` — the Bun legs on the latest Bun. It gates nothing.
- **The fuz repo's nightly `cross-contract`** — the Rust stub, parity, security and timing projects, at this repo's `main`.
- **By hand only** — the swap and both-live projects, the full fault run (§Cell fault list) and the `pglet-server` leg (§Database Tests). `npm run test:cross` runs every cross project, and with `FUZ_TEST_POSTGRES_URL` set the parity project and the `db` project's PostgreSQL suites too. It runs neither the fault run nor the `pglet-server` leg.

## Release check

A fuz_app or fuz release needs `npm run release:check` to pass here first. From
`main` in both checkouts, with everything committed:

1. `git pull` both.
2. `FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres npm run test:cross`
3. `npm run release:check`
4. Release: fuz_app with `gro publish --no-pull`, since a publish otherwise pulls first and could ship commits nothing tested. When both release, check once, before either version bump moves its commit.

Leave both checkouts alone while the run goes: writing a file in either, even one
put back, voids the run. The rules are in `cross_backend/cross_run_record.ts`, and
`release:check` prints what it doesn't cover.

## Database Tests

Name a test that opens a database `*.db.test.ts`. In the `unit` project the
default database refuses to open (`unit_db_guard.ts`). Take `describe_db` from the
fixture that fits, not a driver of your own:

- `db_fixture.ts` — the auth tables, on every enabled driver. What most query suites use.
- `cell_db_fixture.ts` — auth, cells and facts, on every driver.
- `fact_db_fixture.ts` — auth and facts, on every driver, for the `PgFactStore` suites.
- `auth_db_default.ts` — the auth tables on the default driver alone, for a suite whose subject isn't SQL.
- `create_db_fixture.ts` — what the first three are built with. For another schema on one driver, call `create_default_db_factory` (`#lib/testing/db.ts`).

A suite pins one driver (`create_pglite_factory`, `create_pglet_wasm_factory`)
only when that engine is its subject or its reference, or when one engine's answer
is enough, as in the pair check (§Cell pair check), and says why.

**PostgreSQL only.** Lock waits, races and row order need it, since the in-memory
drivers have one connection and run transactions one after another.

- Build such a suite with `describe_pg` (`db_fixture.ts` or `cell_db_fixture.ts`), or with `create_describe_postgres_only` (`db_fixture.ts`) for another truncate list. It may sit beside the file's `describe_db` suites.
- A test that skips itself at runtime on pglet carries `PGLET_GAP_TAG`.
- The tags (`db_tags.ts`) are how `npm run test:cross` picks what to run on PostgreSQL, so an untagged suite never runs there. `db_tags.test.ts` fails on one, and its module comment lists the accepted forms.

**Choosing drivers**, by environment variable:

- `FUZ_TEST_POSTGRES_URL` — a PostgreSQL server and a role with `CREATEDB`. Adds the `pg` leg and the PostgreSQL-only suites. **Set it for `npx vitest` or `npm test`, never for the gro binary's `gro check` or `gro test`**, whose kernel box can't reach the server, so every connection fails.
- `PGLET_SERVER_BIN` — a built `pglet_server`. Adds the `pglet-server` leg.
- `FUZ_TEST_DB_DEFAULT` — the default driver of the run (`db_default.ts`).

```bash
FUZ_TEST_POSTGRES_URL=postgres://localhost/postgres npx vitest run --project db
```

A killed run leaves `fuz_testing_*` databases behind:
../../docs/testing.md §Every `create()` starts from the migrated schema alone
has the command that drops them.

**An unreleased pglet.** The pglet-wasm legs import `@fuzdev/pglet-wasm` from
`node_modules`. To test a local build, link it there, and `npm install` puts the
published one back:

```bash
(cd ../pglet && npm run build:npm)
rm -rf node_modules/@fuzdev/pglet-wasm
ln -s ../../../pglet/crates/pglet_wasm/pkg-npm node_modules/@fuzdev/pglet-wasm
```

While the link is there, run the tests with `npx vitest`: the gro binary refuses
`gro check` and `gro test` in a project whose `node_modules` links a directory
outside it (../../CLAUDE.md §Testing an Unreleased Change in a Consumer).

## Conventions

- **A test of a whole app uses `create_test_app`** (`#lib/testing/test_app.ts`) and mounts its actions through `rpc_endpoints`, never with a `create_rpc_endpoint` of its own. `rpc_mount_census.test.ts` fails one that does, and says why.
- **A test that logs an error fails** unless it declares it: `expect_logged_error` for one it provokes, `allow_logged_error` with a reason for one its setup causes (../../docs/testing.md §Failing a test on what it logs).
- **A block that emits audit rows any other way than through a `create_test_app` app built in the test** calls `install_audit_drift_guard()` at its top (../lib/testing/CLAUDE.md §`audit_drift_guard.ts`).
- **The auth tables are held to the database invariants after each test.** Suspect the code first. A suite that writes a state the spine never would, such as a tombstone by query, passes `exclude_db_invariants` with its reason (../../docs/testing.md §Database invariants after every test).
- **Never wait for a race with a sleep.** Hold the step with `gated_db.ts`, or see the lock wait with `lock_race.ts`.
- **Fakes are plain objects over `*Deps`**: `create_stub_app_deps` (`#lib/testing/stubs.ts`), `create_mock_runtime` (`#lib/runtime/mock.ts`).

## Shared helpers

A helper used by one directory is there, named `*_test_helpers.ts`, `*_helpers.ts`,
`*_fixtures.ts`, `*.fixtures.ts` or `*_fakes.ts`. Look before writing another.
The ones to know:

- `gated_db.ts` — `create_gated_db`, a `Db` that holds or refuses one query, one `BEGIN` or one commit, to land an event between two steps of a request.
- `lock_race.ts` — `race`, two transactions over one lock, and `until_blocked_by`. PostgreSQL only.
- `auth/admin_rpc_test_helpers.ts`, `auth/role_grant_offer_test_helpers.ts`, `auth/cell_test_helpers.ts` — the test app with that domain's actions mounted.
- `auth/rpc_test_helpers.ts` — reading an RPC refusal's reason, and an `ActionContext` for calling a handler directly.
- `rate_limiter_test_helpers.ts` — a small limiter and a trusted proxy, for driving a handler to its 429.
- `actions/register_action_ws_test_helpers.ts`, `actions/action_environment_helpers.ts` — one fake server socket, and a client environment with no server.
- `fake_timers.ts`, `rtc/rtc_fakes.ts`, `actions/room_client_fakes.ts` — timers fired by hand, a scripted `RTCPeerConnection`, and room verbs the test answers.
- `ui/dom_test_helpers.ts` — mounting a component in a `*.dom.test.ts` file.
- `schema_test_helpers.ts` — a parse's result, in shapes to compare.

## Checks a change to `src/lib` can trip

Each reads the source, the registries or the live schema, and fails on
something new until it is dealt with or listed. An entry in one of these lists
is a decision with a reason, so fix the code first.

- **A new table** — `db/column_projections.db.test.ts`: give it a `*_COLUMNS` const or an exemption in `db/column_projections.ts`. A cell or fact table also goes in its drop list (`db/drop_tables.db.test.ts`), and an auth table in the reset (`testing/db.reset_auth_state.db.test.ts`; the steps are in ../lib/testing/CLAUDE.md §Database).
- **Changed DDL** — the committed column maps, `db/expected_auth_schema.json` and the spine's `expected_schema.json`: run `db/schema_ready.db.test.ts` and `cross_backend/spine_expected_schema.db.test.ts` with `UPDATE_SCHEMA_READY=1`.
- **A migration's `.sql` file** — the steps are in ../../docs/migrations.md §The SQL files, and which migrations may still change in §Schema stability there.
- **The cell rules' SQL** — run `gro gen` and copy `db/cell_access_fragments.sql` to the Rust spine (§Twin files).
- **A new RPC method** — a row in `cross_backend/spine_method_coverage.ts`, naming the suite that covers it when it is off the declared surface. The rest it owes is in ../lib/testing/CLAUDE.md §`testing/cross_backend/spine_suites.ts`.
- **A changed route or action** — §Surface snapshots.
- **Changed client codegen** — `actions/action_codegen.fixture.test.ts` holds the generated text to a committed fixture. Its module comment has the command that regenerates it.
- **A new reader of the caller's identity** — `auth/token_scope_surface_census.test.ts`: it consults the token's scope, or is exempt.
- **A new REST route that mutates or mints a credential** — `http/route_rate_limit_census.test.ts`: it declares a `rate_limit`.
- **A read of the raw request** — `request_reads_census.test.ts`: headers, query and params go through the strict readers it names.
- **An import of `hono` or `vitest`** — `hono_free_modules.test.ts`, `route_modules_hono_free.test.ts` and `vitest_free_modules.test.ts`: only the listed modules may reach `hono`, a route module never does, and what a spawned server loads never reaches `vitest`.
- **`SELECT *` or `RETURNING *`** — `sql_star_census.test.ts`.
- **A new module in `src/lib/testing/`** — `testing/assert_dev_env.coverage.test.ts`: its first import is the production guard.

### Twin files

Most conformance tables, the migrations, `cell_role_scope_cases.json`,
`cell_derived_id_vectors.json` and the generated SQL have a byte-identical copy
in the fuz repo's crates, paired in `cross_backend/conformance_twin_tables.ts`.
Edit both. **`gro test` doesn't compare them**:
`npm run test:cross:rust-spine-stub` does. A new JSON table or `.sql` file fails
`cross_backend/conformance_table_census.test.ts` until it is paired or exempted.

## Composable Test Suites

fuz_app runs on itself the suites it exports to consumers. No test here calls the
`describe_standard_attack_surface_tests` bundle, only its parts.

- Attack surface — `testing/attack_surface.adversarial.test.ts`.
- Adversarial headers — `auth/middleware_stack.test.ts`.
- Rate limiting — `testing/rate_limiting.db.test.ts`.
- Data exposure — `auth/data_exposure.db.test.ts`.
- Integration — `testing/integration.db.test.ts` and `cross_backend/admin_integration_spine.db.test.ts`.
- Audit completeness — `auth/audit_log_completeness.db.test.ts`.

**An opt-in action bundle gets no adversarial or round-trip coverage by itself.**
One that `create_standard_rpc_actions` leaves out needs a
`*.rpc_suites.db.test.ts` file that mounts its `create_*_actions(...)` on an RPC
endpoint and calls `describe_rpc_attack_surface_tests` and
`describe_rpc_round_trip_tests`. Copy `auth/actor_actions.rpc_suites.db.test.ts`.

## Surface snapshots

The spine's routes and actions are committed as JSON in `fixtures/surface/`, a
file per domain. After an intended change, run `gro gen` and review the diff.

- **State the gates and the sensitive fields by hand too**, in `surface_access.test.ts`, which `gro gen` can't rewrite. A dropped gate fails there until someone edits its row.
- **`common_routes.json` is edited by hand**: its routes import `node:` modules, which a genfile can't load in gro's box (`surface_test_helpers.ts`).
- **A new domain** is an entry in `SURFACE_SNAPSHOT_SOURCES` (`surface_snapshots.ts`) and its rows in `surface_access.test.ts`.
- **A green snapshot doesn't cover** the cell, room, presence and protocol actions, an action's `error_reasons`, the paths and middleware an assembled app adds, or a new route that no list in `surface_snapshots.ts` names.

## Cross-backend self-tests (`src/test/cross_backend/`)

The `cross_backend_*` vitest projects spawn real backends and test them over the
wire: fuz_app's TS spine binary (`cross_backend/testing_spine_server.ts`) on Node
and Bun, and the Rust `testing_spine_stub`, built from the fuz checkout. A bare
`gro test` leaves them out. A test's body is the same on every backend. The suites
themselves are in ../lib/testing/CLAUDE.md §Cross-backend integration layer.

```bash
npm run test:cross                     # every project at once, one summary
npm run test:cross -- --jobs=3         # fewer at once, where memory is short
npm run test:cross:ts                  # the TS spine on Node and on Bun
npm run test:cross:rust-spine-stub     # the Rust spine
FUZ_TEST_CROSS_BACKEND=1 npx vitest run --project cross_backend_ts_node   # one project
```

The Rust stub is rebuilt first. The variables that skip or pin the build, or move
its database to PostgreSQL, are in ../../docs/testing.md §Rebuild-by-default workflow.

**One backend at a time** (`cross_backend_ts_node`, `cross_backend_ts_bun`,
`cross_backend_rust_spine_stub`):

- `cross_backend/spine_suites.cross.test.ts` — the exported suites in one `describe_spine_cross_suites` call. A suite added to `SUITE_NAMES` runs here with no file of its own.
- `cross_backend/conformance.cross.test.ts` — the `conformance_*_cases.ts` rows, one request and its answer each. Add a row to the file of its subject, such as `conformance_security_cases.ts` for the credential ceiling, the privilege gates and login enumeration. Import a new file here, in `cross_backend/spine_differential.ts`, and in an in-process leg.
- `cross_backend/frontend_specs.cross.test.ts` — the declared specs against what each spine registers.
- The other `*.cross.test.ts` files each need what that call doesn't carry, such as a second endpoint or a probe before bootstrap.

A file with a gated case ends with `check_declared_skips`, so a skip nobody
declared fails.

**Two backends** — each project has its own `npm run test:cross:<name>`:

- `parity` — TS against Rust, on PostgreSQL only: schema and migrations, the RPC methods, every conformance case and every HTTP suite's traffic compared, and the lock pins.
- `ts-differential` — the same two traffic comparisons between Node and Bun.
- `security` and `timing` — both spines with the limiters on, or the timers shortened, which would break the other suites.
- `swap` and `both-live` — both spines over one database, in turn or at once.

The comparisons are the conformance differential
(`cross_backend/spine_differential.ts`) and the transcript differential
(`cross_backend/transcript_differential.ts`), which compares what a suite sends and
reads but doesn't assert. A failure means the backends differ: fix the one that is
wrong. A difference meant to stay goes in `cross_backend/differential_known_divergences.ts`
or `cross_backend/transcript_known_divergences.ts` with a tracking id. The Node and
Bun runs have no ledger.

**Which suites also run in-process**, and so in `gro test`: a suite's leg is
`<suite>_parity.db.test.ts`, in `auth/` or `cross_backend/`. A suite with none, and
not named here, runs cross-process only.

- `role_grant_offer_lifecycle`, `role_grant_participation` — `cross_backend/conformance_participation.db.test.ts`.
- `identity_parity` — `cross_backend/identity_parity.db.test.ts`.
- `credential_conformance`, `origin_conformance`, `request_header_conformance_wire`, `request_target_conformance_wire` — the table's rows against the TS readers, with no server: the `*conformance.test.ts` files of `auth/` and `http/`.
- `cell_ref_admission`, `cell_gated_create` — cases of their own: `auth/cell_ref_admission.db.test.ts`, `auth/cell_ref_admission.fact_less.db.test.ts` and `auth/cell_create_authorize.db.test.ts`.
- `rpc_adversarial`, `standard`, `standard_auth` — the in-process suites they share cases with (§Composable Test Suites).
- The conformance rows — `cross_backend/conformance.db.test.ts`, and `cross_backend/conformance_off_surface.db.test.ts` for the cell and actor methods.

**To add a project**, three things. `npm run test:cross` then picks it up from the list.

- Its entry and its `CROSS_PROJECT_RESOURCES` row in `cross_backend/cross_backend_projects.ts`.
- A `global_setup_*.ts`. One written by hand is wrapped in `with_legible_setup_failure`, since vitest otherwise hides a setup's error. The setup factories wrap their own.
- An npm script.

A test file that only one backend can run goes in one of the `*_ONLY_CROSS_TESTS`
lists of `cross_backend/cross_backend_projects.ts`.

The parts the TS binary is built from: ../lib/testing/CLAUDE.md §Building a TS test-server binary.

## Cell rules

Who reaches a cell is stated in ../../docs/security.md §Authorization. To change a
rule, change that statement first, then the model, then the SQL and the stated
cases on both spines, then the fault list.

### Cell pair check

`db/cell_access_sql.pairs.db.test.ts` holds every SQL form of the rules to a model
of them, over every case with at most two grants.

- `cell_model.ts` — the model, one short rule per row of "Who reaches a cell".
- `cell_pairs.ts` — the callers, cells and grants the cases are made of, and the failure report.

**The model, the pairs and the role-scope cases import nothing from `src/lib/`**
(`cell_model.imports.test.ts`): an expectation computed by the code under test
agrees with it by construction. Keep the model as short as the statement.

### Cell stated cases

Expectations written out by hand from the statement, for a mistake the model
shares with the code or one made in every form at once:

- `cell_role_scope_cases.json` — which role grant matches which cell grant, read by `cell_role_scope_cases.ts` and run by `db/cell_access_sql.role_scope.db.test.ts`. A twin file.
- `db/cell_queries.for_caller.db.test.ts` — the read the gates decide on, by visibility and caller.
- `db/cell_access_sql.db.test.ts` — no list returns a deleted cell. The rest of the file compares each list with that read, so it holds how a list embeds the rule, not the rule.
- `db/cell_queries.shared_with.db.test.ts` — `shared_with: 'me'` never listing an owned cell.

The `cell_rules` suite holds the deleted-cell, `shared_with` and system-cell rules
over the wire on every spine. The role-scope table runs only against each spine's
own SQL.

### Cell fault list (`auth/cell_faults*.ts`)

`auth/cell_faults.ts` is a list of planted mistakes in the cell rules, which says
whether a check works. **A cell test may be removed only once the checks replacing it
catch every fault it caught.** Its module comment has the forms and the rules of an
edit.

- **`auth/cell_faults.test.ts`, in `gro check`**, fails when the text a fault plants into has changed. Update the fault's `find` and `replace` in the same change. A new fault fails it until a run records it.
- **The replay**, `npm run test:faults -- --replay --jobs=<n>`, checks that a recorded test still catches each fault. Run it after changing a cell test.
- **The full run**, `npm run test:faults -- --cross`, finds every test that catches each fault. Run it after changing a cell rule or a fault, and before removing a cell test.
- **The record**, `auth/cell_faults.expected.json`, tells you which faults a test catches. When a run departs from it, read what moved, then record it with `npm run test:faults -- --cross --write`.

The options and the exit codes are in `auth/cell_faults_run.ts`.
