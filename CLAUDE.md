# fuz_app

> fullstack app library — auth, sessions, accounts, DB, SSE, route specs

NOTE: AI-generated

Published as `@fuzdev/fuz_app`, pre-alpha. Its server layers have a Rust twin,
the spine crates in the `fuz` repo (§The Rust twin).

Conventions and standing rules: the [fuz-stack skill](https://docs.fuz.dev/skills/fuz-stack).

```bash
gro check  # typecheck, the `unit` and `db` tests, the gen and format checks
```

It neither builds nor lints, as CI does (`--build --lint`), and locally it runs
no Rust backend and no PostgreSQL. After a change to the wire, the schema, a row
lock, a locking read or the order of a `RETURNING`, also run
`npm run test:cross` with `FUZ_TEST_POSTGRES_URL` set
(./src/test/CLAUDE.md §What each run covers).

Read first, by task:

- **Code in `auth/`, `http/`, `actions/`, `db/`, `ui/` or `testing/`** — that directory's `CLAUDE.md` (§Library Modules).
- **A gate, a limit, a credential, a row lock, or anything a caller could abuse** — ./docs/security.md, what each protection promises and its limits.
- **A route, an action, a typed client, a server's assembly, cells or facts, from the consumer's side** — ./docs/usage.md, with code.
- **Sessions, bootstrap, database initialization, error schemas, the DEV-only checks** — ./docs/architecture.md.
- **A migration, or any change to the schema** — ./docs/migrations.md: which entries may be edited differs by namespace.
- **Accounts, actors and role grants, and why they are separate** — ./docs/identity.md.
- **A test, a check in `src/test/` that a change trips, or a release's checks** — ./src/test/CLAUDE.md. A helper or suite exported to consumers: ./src/lib/testing/CLAUDE.md.
- **Wiring a consumer's tests** — ./docs/testing.md.
- **An app that runs as a local daemon on PGlite** — ./docs/local-daemon.md.
- **The keeper's password is lost or stolen** — ./docs/recovery.md, by hand at the database. A change to the auth tables it names changes its scripts.

## Cleanest architecture takes priority

When two designs are on the table — one narrow and one with cleaner layering
— choose the cleaner one even when it costs churn or breakage. Layered shapes
(e.g. domain code that returns `{status, body}` and lets each transport bind,
vs. domain code emitting transport-shaped responses in-line) compound across
consumers and time; "narrow diff" reasoning ships drift to every dispatcher
and test that extends the surface later. Pay the churn once at the source.

## Test/prod write-semantics parity

A defense-in-depth check that compensates for a test helper writing
differently from production is a smell: make the helper mirror production, so
production code trusts a single signal. Where a test path must diverge (cost,
scope), name the divergence at the symbol (`_unscoped`, `_direct`,
`TEST_CONTEXT_PRESET_KEY`) so the redundancy is explicit, not load-bearing.
Canonical case: `bootstrap_test_keeper` flips `bootstrap_lock` as a real
bootstrap does, so `auth/bootstrap_account.ts` trusts the lock alone.

## Testing an Unreleased Change in a Consumer

A consumer resolves `@fuzdev/fuz_app` from its own `node_modules/`, so a
source edit here is invisible to it until the built output is put there:

```bash
cd ~/dev/fuz_app && gro build
rm -rf ~/dev/{consumer}/node_modules/@fuzdev/fuz_app
mkdir ~/dev/{consumer}/node_modules/@fuzdev/fuz_app
cp package.json ~/dev/{consumer}/node_modules/@fuzdev/fuz_app/
cp -r dist ~/dev/{consumer}/node_modules/@fuzdev/fuz_app/
```

Then run `gro check` in the consumer, its gen step included, since a consumer's
genfiles can call fuz_app's codegen. Add `--no-lockfile` when the copied version
isn't the one its lockfile has.

Copy into a real directory, never symlink the repo: tsc follows a symlink to
fuz_app's own `node_modules/`, and the second copy of `fuz_util`, `hono`, or
`svelte` there surfaces as `Type 'Logger' is not assignable to type 'Logger'`
noise that hides real breaks. With only `package.json` and `dist/`, peers
resolve from the consumer, as npm installs them. Re-copy after each rebuild;
`npm install` in the consumer restores the published version. A failing
demo-site prerender in `gro build` still leaves a fresh library `dist/`.

A symlink would also stop the gro binary: a command that runs in its kernel
box (`gro check`, `gro test`, `gro typecheck`) refuses a project whose
`node_modules` links a directory outside it, until the machine's owner runs
`gro trust` there.

## The Rust twin

**The TS and Rust spines are permanent twins** over one database: identical
migration namespaces, names and partitioning, so a consumer can swap TS↔Rust
without re-bootstrapping. Migration names are descriptive
(`full_auth_schema`, `role_grant_offer_and_scoped_role_grants`), never `_vN`
— `schema_version.sequence` carries order.

Make a change to SQL, a lock, an error code, an audit row, a wire shape or a
credential's format on both sides. `npm run test:cross:parity` (PostgreSQL only)
compares the two, and ./src/test/CLAUDE.md §Twin files lists what has a copy in
the `fuz` repo to edit too.

## Library Modules

fuz_app uses **deep path imports** — no barrel/index exports. Paths here are
relative to `src/lib/`.

### Dense subsystems (see nested CLAUDE.md)

- **auth/** — credentials, accounts, role grants and offers, the audit log, and their queries, middleware, routes and RPC actions; the cell verbs. ./src/lib/auth/CLAUDE.md
- **http/** — the generic framework under every route: specs, results, errors, request gates, effect queues, the attack surface. No auth logic. ./src/lib/http/CLAUDE.md
- **actions/** — SAES (Symmetric Action Event System): action specs, their JSON-RPC and WebSocket endpoints, live connections, rooms, presence, the typed clients. ./src/lib/actions/CLAUDE.md
- **db/** — `Db` over pg, PGlite and pglet, the migration runner, and the tables and queries of cells and facts. ./src/lib/db/CLAUDE.md
- **ui/** — Svelte 5 components for auth, admin and role grant offers, and their state classes. ./src/lib/ui/CLAUDE.md
- **testing/** — test utilities exported to consumers. Every module but `testing/cross_backend/make_cross_backend_project.ts` first imports the production guard `assert_dev_env.ts`. ./src/lib/testing/CLAUDE.md

### Smaller subsystems

These have no index: start from the module comments.

- **server/** — a server's two-step assembly: `create_app_backend` (`server/app_backend.ts`: deps, database, migrations), then `create_app_server` (`server/app_server.ts`: the Hono app). Also the server env (`server/env.ts`), fact serving (`server/serve_fact_route.ts`, `server/x_accel.ts`), and shutdown (`server/shutdown_drain.ts`, and the signal handler in `server/shutdown_signals.ts`).
- **realtime/** — SSE: a stream (`realtime/sse.ts`), the registry of open ones (`realtime/sse_registry.ts`), the audit log's stream (`realtime/audit_log_sse.ts`), and `OutboundBudget`, shared with the WebSocket connection registry.
- **rtc/** — WebRTC over a room, our own code over `RTCPeerConnection` (no WebRTC library), every side effect injected (`RtcPeerDeps`) so it unit-tests in node. The transceiver slot list is protocol: a change bumps `RTC_SIGNAL_VERSION`.
- **runtime/** — the `*Deps` interfaces for env, files and processes (`runtime/deps.ts`), with one implementation for Node and Bun (`runtime/node.ts`) and a mock (`runtime/mock.ts`). Also the types of the handles a composition root passes in, for a program (`runtime/deps.ts`) and a directory (`runtime/dir.ts`), which have only mocks here.
- **env/** — loading env vars through a schema (`env/load.ts`), the value schemas (`env/env_schemas.ts`), masking, dotenv files.
- **dev/** — what a consumer's setup and reset tasks call (`dev/setup.ts`): ./docs/usage.md §Dev Setup Tasks.

Rules for `server/`:

- **The server's route order, middleware list and surface come from `assemble_app_surface`** (`server/app_surface_assembly.ts`), which `testing/stubs.ts`'s `create_test_app_surface_spec` calls too, so the test surface can't drift from the server's. Each caller builds the middleware it passes in, so a new layer is added in both.
- **What `create_app_server` acquires is released, last first**, when assembly throws and on `AppServer.close`. Each acquisition pushes its release onto `releases`, all but the auth cleanup, which starts last.
- **`create_app_backend` stays facts-agnostic**: the consumer assigns `deps.fact_store`.

Shared helpers accept small `*Deps` from `runtime/deps.ts` (not `Pick<GodType, ...>`),
and file access as a directory handle from `runtime/dir.ts`. The servers' file users
(`db/fact_disk_storage.ts`, `auth/bootstrap_token_store.ts`, `env/dotenv.ts`'s
`load_env_file`, the testing daemon files) still take the path-based `Fs*Deps`.
A program is a `Program` or `ProgramFactory` handle from the composition root,
never a `RuntimeDeps` member (the cross-backend test harness spawns directly).

### Root-level modules

- `crypto.ts` — `generate_random_base64url`, the shared randomness source.
- `primitive_schemas.ts` — the validators no one domain owns: usernames, emails, `Uuid`, `Timestamp`, hashes, `bounded_string`.
- `timestamp.ts` — a wire timestamp made in TS: `to_iso8601_seconds`. One read from a row is `iso8601_timestamp_column` (`db/sql_columns.ts`).
- `sensitivity.ts`, `id_access.ts`, `schema_meta.ts` — what a schema field declares beyond its shape: a secret or personal value, how the caller's access to an id is checked, a refusal's reason. Declare `id_access` at the object entry that names the field, never on a shared field schema.
- `schema_issues.ts` — a failed parse's issues, and `WireIssue`, the one shape every error response carries them in.
- `hono_context.ts` — the Hono context's variables and their keys.
- `rate_limiter.ts` — the sliding-window `RateLimiter`. A handler that awaits work reserves an attempt and settles it, never `check` then `record`.
- `periodic.ts` — `start_periodic`, the loop a scheduled sweep runs on. A bare `setInterval` overlaps a slow pass with the next.

### Peer Dependencies

- **`@fuzdev/fuz_schema` has to be one deduped copy**, since `Branded` (behind `Uuid` and fuz_util's `FactHash`) keys on a unique symbol.
- **Keep a module free of `hono`'s runtime** where you can: a consumer with a Rust backend doesn't install it. `src/test/hono_free_modules.test.ts` lists the exceptions.
- **A database driver is an optional peer**, loaded with a dynamic `import` where it is needed.
- **The other optional peers, all but `esm-env`, have one place each**: `@fuzdev/fuz_ui` and `@fuzdev/fuz_css`, for `ui/` alone, `@node-rs/argon2`, for `auth/password_argon2.ts` alone, and `@hono/node-server`, `@hono/bun` and `ws`, for the server adapters and WebSocket client of `testing/`.
- **fuz_app imports no gro type** outside its tests and one genfile in `src/lib`, `testing/db_invariants.gen.sql.ts`. Gro's `SpawnProgram`, `FsDir` and `FsOpenedPath` satisfy `Program` and the interfaces of `runtime/dir.ts` structurally.

## Architecture

### AppDeps Vocabulary

Keep these categories separate:

- Capabilities (`AppDeps`, `auth/deps.ts`) — injectable, swappable per env
- Route caps (`RouteFactoryDeps`) — `Omit<AppDeps, 'db'>` — for route factories (handlers get `db` via `RouteContext`)
- Parameters (`*Options`) — Static startup values, per-factory, such as `session_cookie_name` and the rate limiters
- Runtime state (inline ref) — Mutable values: `bootstrap_status` — NOT in deps; `AppServerContext` carries the reference, and `BootstrapRouteOptions` takes it

The top-level `create_route_specs` callback receives `(ctx: AppServerContext)`.
Individual factories take narrower deps, which `ctx.deps` satisfies.

### Middleware Ordering

`create_app_server` assembles middleware in order:

1. **Hono context augmentation** — side-effect import of `hono_context.ts`
2. **Pending effects** (`*`) — the request's two effect queues, flushed once its handler is over (`http/pending_effects.ts`); the request is held on `deps.request_tracker` from here (503 `service_unavailable` once `AppServer.close` starts draining)
3. **Logging** — each request's method, path without its query, and status, controlled by `deps.log` level
4. **Body size limit** (`http/body_limit.ts`) — `max_body_size`, ahead of every gate and of auth (./docs/security.md §Body Size Limiting). Just ahead of it, limit or not, the request is bound to the in-flight budget on inbound JSON (`bind_inbound_json_budget`)
5. **Host gate** (`*`, `http/host.ts`) — refuses a `Host` that is neither loopback nor named by `allowed_origins` (./docs/security.md §DNS Rebinding (Host Gate)); on by default, `host_gate: false` to turn off
6. **Trusted proxy** (`*`, `http/proxy.ts`) — resolves client IP from XFF; must run before auth/rate-limiting
7. **Origin verification** (`*`, `ORIGIN_MIDDLEWARE_PATH`) — every path, the static fallback included; a request with no `Origin` passes. A path leaves the check only through a named `origin_carve_outs` entry with its reason; assembly throws on a carve-out overlapping `/api/*` (the auth middleware's scope), and on a route outside `/api/*` that reads or mints a credential
8. **Daemon token** (`/api/*`, only with a `daemon_token_state`) — the keeper's loopback credential, the first credential leg. The legs run daemon token → session cookie → bearer, as the Rust spine's `resolve_auth_from_headers` does: the first that authenticates sets `ResolvedAuth`, the later ones skip. A credential header sent on two lines (`Authorization`, `X-Daemon-Token`) is discarded, never resolved to one of them: the request continues without that credential. A daemon token is discarded the same way in a browser context, as a bearer token is (step 11)
9. **Session parsing** (`/api/*`) — verifies the session cookie. One that is present and fails is cleared on every response built through the Hono context; a response built past it, by a consumer's middleware or raw Hono route, or for an accepted WebSocket upgrade, may carry no clear, which DEV logs, upgrades aside (`http/dev_set_cookie_check.ts`)
10. **Request context** (`/api/*`) — validates the session and sets the `session` `ResolvedAuth`. Account-only — does not load actor or role_grants. A session whose account is tombstoned is no credential (the anonymous answer).
11. **Bearer auth** (`/api/*`) — CLI clients; same account-only shape. When the request carries any `Origin` or `Referer` line, an empty one included, the token is discarded, not refused — the request continues with no bearer identity (defense in depth; browser code is expected to use cookie auth). A token whose account is tombstoned is no credential, and records no use.
12. **Routes** — `apply_route_specs` with `fuz_auth_guard_resolver`, per route **415 → params/query → 401 → 403 (credential type, token scope) → authorization phase → 403 (role) → 400 → handler**, then, on a mutation that resolves an acting actor, the pre-commit role snapshot reconfirm (./docs/security.md §Authorization). The RPC dispatcher runs its credential-type and token-scope gates after the authorization phase, and a 429 before the 400 (./src/lib/http/CLAUDE.md §Validation pipeline)
13. **WS endpoints** — each `ws_endpoints` entry's upgrade route, registered right after the routes, so it sits ahead of everything below
14. **Post-route middleware** (optional) — `post_route_middleware`
15. **Static serving** (optional) — SvelteKit static fallback
16. **Unmatched route** (`server/unmatched_route.ts`, the app's `notFound`) — the 405 of a method a routed path doesn't serve, and the 404

In DEV, two checks that only log sit outside all of these
(`http/dev_route_error_check.ts`, `http/dev_set_cookie_check.ts`).

The app routes on the raw path (`new Hono({getPath: get_request_path})`):
nothing is percent-decoded before the router, so `/%61pi/x` is not `/api/x`,
here as on the Rust spine, and every path-keyed scope above reads that same path.
A runtime's own URL handling still runs first — Node and Bun resolve dot segments
before the app sees the request (Node refuses a percent-encoded one), which the Rust spine does not
(./docs/security.md §CSRF Protection, "One spelling per path").

`transform_middleware` receives shallow copies of the host gate (5), the
trusted-proxy spec (6) and the auth stack (7–11) and may add layers anywhere
around them, but each of those specs — matched by `handler`, not `name` — must
stay mounted once at its original path (`'*'` for the host gate, the proxy and
the origin check, `AUTH_MIDDLEWARE_PATH` for the rest of auth) in its original
order: the endpoint auth-scope check assumes the auth stack, and every IP-keyed
rate limiter assumes the proxy ran first (without it `get_client_ip` answers `'unknown'`
for every caller, one shared bucket). Assembly throws
(`assert_middleware_stack_mounted`) on a transform that moves, drops,
duplicates, reorders, wraps, or replaces one. The check pins where those
layers sit, not what added layers do — a layer you add runs with full context
access.

Session parsing is separate from auth enforcement — login and bootstrap routes
run with an absent or invalid session, whose cookie is cleared.

### Routes

Routes are data (`RouteSpec[]`), made by `define_route` and registered by
`apply_route_specs`. A handler takes the route context alone — never the Hono
context — and returns data: `route_ok` / `route_fail` / `route_raw` /
`route_sse` (`http/route_result.ts`), never a `Response`; the spine builds the
response after the commit, and a `route_fail` rolls the route's transaction
back. A mutation runs in a transaction by default. Every `error` is a code
(`rest_error`), and prose goes in `message`.

Audit rows go through `await deps.audit.emit(route, input)`: a success row in the
transaction of its change (`emit` refuses one with none open), a failure row
on the pool, so it survives a rollback.

Input validation always runs; output and error validation are **DEV-only**
(`esm-env`), logging a mismatch and returning the response unchanged
(./docs/architecture.md §DEV-only Output Validation). Import schema helpers
from `http/schema_helpers.ts`, not `surface.ts`.

### Action Registries

One `ActionSpec` binds to JSON-RPC over HTTP and to WebSocket; bind a handler
with `rpc_action(spec, handler)` for a narrowed `ctx.auth`. `ActionContext` is
the one handler context on both.

Admin and self-service surfaces are RPC-first: each registry is a
`*_action_specs.ts` (schemas, specs, registry — what typed-client codegen
imports) beside a `*_actions.ts` (`create_*_actions(deps, options)`). Which are
in `create_standard_rpc_actions` and which are opt-in:
./src/lib/auth/CLAUDE.md §RPC action surfaces.

The server mounts `rpc_endpoints` and `ws_endpoints` itself — consumers never
call `create_rpc_endpoint` / `register_action_ws`, and an endpoint outside
`AUTH_MIDDLEWARE_PATH` throws at assembly.

## Testing

When middleware or public API gains a context variable, header, or field, update
the echo routes and mocks in `src/lib/testing/middleware.ts` with the assertions
in `src/test/auth/*.test.ts`.
