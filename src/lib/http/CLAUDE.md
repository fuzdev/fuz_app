# http/

> The HTTP framework under every fuz_app server: routes as data, the errors they
> declare, JSON-RPC envelopes, the request gates, the effect queues, and the
> attack surface built from all of it.

Read next, by task:

- Writing a route: ../../../docs/usage.md §Writing Route Specs.
- Declared errors, and what is checked only in DEV: ../../../docs/architecture.md §Error Schema System, §DEV-only Output Validation.
- Changing a gate or a limit: ../../../docs/security.md §CSRF Protection, §DNS Rebinding (Host Gate), §Trusted Proxy / Client IP, §Body Size Limiting, §Inbound JSON Bounds.
- The order `create_app_server` mounts the middleware in: ../../../CLAUDE.md §Middleware Ordering.

**No auth logic lives here.** Modules import the auth domain's types only, but
for the credential type names `http/auth_shape.ts` checks a spec against, and
`apply_route_specs` is handed its guards and authorization phase
(`AuthGuardResolver`, `ApplyRouteSpecsOptions.authorize`). What needs to look up
an account, a session or a role goes in `auth/`.

## Module map

Routes:

- `http/route_spec.ts` — `RouteSpec`, `define_route`, `RouteContext`, and `apply_route_specs`, which registers the routes and runs their pipeline.
- `http/route_result.ts` — what a handler returns: `route_ok`, `route_fail`, `route_raw`, `route_sse`.
- `http/auth_shape.ts` — `RouteAuth`, the auth a route or an action declares, with its invariants and the predicates over it (`is_public_auth`, `needs_actor`).
- `http/common_routes.ts` — the health, readiness and server status routes. `http/health_schema.ts` is the part the browser shares.
- `http/db_routes.ts` — the keeper's table browser (§DB Routes).

Errors:

- `http/error_schemas.ts` — the shared `ERROR_*` codes, `rest_error` and the `REST_*` definitions, `derive_route_errors`.
- `http/route_errors.ts` — `resolve_route_error_map` (§The route error map). `http/route_error_check.ts` has `check_route_error`, the rule that DEV and the test suites hold an answer to, and `find_mounted_route`, the test helpers' route lookup.
- `http/dev_route_error_check.ts`, `http/dev_set_cookie_check.ts` — the DEV-only outer middleware that log an undeclared error, and an answer that lost a middleware's `Set-Cookie`.
- `http/service_unavailable.ts` — `ServiceUnavailableError`, for a capability at capacity: throw it and every dispatcher answers `service_unavailable`.
- `http/role_snapshot_refusal.ts` — how a dispatcher recognizes and records a refusal for a role that was revoked mid-request.

JSON-RPC:

- `http/jsonrpc.ts` — the envelope schemas and code constants.
- `http/jsonrpc_errors.ts` — `jsonrpc_errors`, the throwers a handler uses, with the code, name and HTTP status maps. A consumer's own code needs `register_jsonrpc_error_code`, or it answers 500.
- `http/jsonrpc_helpers.ts` — builders, guards, and `classify_jsonrpc_message`, which both transports sort a message with.

Reading a request:

- `http/header_lines.ts` — `get_header_lines`, a header as the lines the client sent. `http/request_headers.ts` reads `Origin`, `Host` and `Content-Type` from those lines, and has `is_browser_context`.
- `http/request_target.ts` — the query and the path params, decoded strictly, and `get_request_path`, the path as sent.
- `http/json_text.ts` — `parse_json_text` and `read_json_body`, the one read of a request's JSON body. `http/inbound_budget.ts` bounds the JSON a server holds in flight.
- `http/client_ip.ts` — `get_client_ip`. `http/ip_canonical.ts` has one spelling per address, and `rate_limit_ip_key`.

Gates and middleware:

- `http/middleware_spec.ts` — `MiddlewareSpec`, what every layer is declared as. A new layer lists its refusals in `errors`, and is mounted twice: in `server/app_server.ts`, and with a stub handler in `create_test_app_surface_spec` (`testing/stubs.ts`).
- `http/body_limit.ts` (its declaration in `http/body_limit_schema.ts`), `http/host.ts`, `http/proxy.ts`, `http/origin.ts` — one layer each. `http/origin_wildcard.ts` decides whether an allowlist with a wildcard may boot.
- `http/simple_request.ts` — the content type check of every `POST` route, a CSRF layer.

Effects and surface:

- `http/pending_effects.ts` — the two effect queues and `RequestTracker` (§Pending Effects).
- `http/surface.ts` — `generate_app_surface` and `create_app_surface_spec`, the attack surface as JSON. `http/surface_query.ts` filters and counts its routes: use it rather than an inline filter.
- `http/schema_helpers.ts` — `schema_to_surface`, the normalizers of RPC params, `scan_json_value`, and which middleware applies to a path. `http/route_spec.ts` and `http/surface.ts` both import it, so it imports neither.

## Rules the tests hold

- **A route module imports nothing from Hono, types included, and builds no `Response`**: ../../test/route_modules_hono_free.test.ts.
- **Read a raw request only through the readers above.** ../../test/request_reads_census.test.ts lists each module that reads one, with its reason. A header that decides access goes through `get_header_lines`, since the Fetch value hides that it was sent twice.
- **Keep a module free of Hono's runtime.** A consumer with a Rust backend installs no `hono`, and one value import anywhere in the graph breaks its build. ../../test/hono_free_modules.test.ts lists the exceptions; split off the part that needs Hono, as `http/client_ip.ts` is split from `http/proxy.ts`, before adding one.
- **A gate or a parser here has a twin in the Rust `fuz_http` crate**, and both must answer alike, so change the two together. Add a case to the table in `testing/cross_backend/`: `origin_conformance.json`, which has no copy, since the Rust spine is held to it over the wire; or `request_header_conformance.json` or `request_target_conformance.json`, which each have a copy in the Rust crate to edit too (`src/test/CLAUDE.md` §Twin files).

## Adding a route

- Mint it with `define_route`. Use `define_route_shape` and `attach_route_handler` when a client or a test needs the declaration without the handler's imports, as the `auth/*_route_schema.ts` modules do.
- **List the handler's own errors in `errors`**, and only those (§The route error map). Answer them with `route_fail`: a thrown `jsonrpc_errors` error isn't type-checked against the route.
- **`rate_limit` limits nothing.** The handler calls its own limiter. ../../test/http/route_rate_limit_census.test.ts wants the declaration on a route that mints a credential or isn't a `GET`, or an exemption with its reason.
- **A route that touches a credential says so**: `mints_credential`, or `reads_credential` when no auth gate runs. Assembly then refuses it outside `/api/*`, where no credential is resolved.
- **Behind no auth gate, read the account with `get_public_account`** (`auth/request_context.ts`), not from `route.credential`, or a scope-narrowed API token passes as its whole account. ../../test/auth/token_scope_surface_census.test.ts lists the sites that read a credential.
- **With `transaction: false`, open a transaction through `transaction_with_post_commit_rollback`**, never `route.db.transaction`.
- A route of fuz_app's own changes the committed surface: `gro gen`, and its row by hand in ../../test/surface_access.test.ts (`src/test/CLAUDE.md` §Surface snapshots).

### `RouteContext` — what a handler gets

The fields are documented on the interface. What the pipeline doesn't validate
has a reader: `query_pairs` (with `query_first`), `header_lines`,
`read_json_body`, and `request` for a `raw_body` route's stream.

A success audit row needs an open transaction:
`await deps.audit.emit(route, …)`, `auth/CLAUDE.md` §Audit emitter.

Middleware, the authorization phase and the WebSocket upgrade have no
`RouteContext`. They read the Hono context through `get_client_ip`,
`get_resolved_auth` and `get_header_lines`.

### Validation pipeline

**415 → params and query → 401 → 403 (credential type, token scope) → authorization phase → 403 (role) → 400 → handler.**
Each stage and its reason is on `apply_route_specs`.

- **Two orders differ on purpose.** A route's credential type and token scope 403s run ahead of the authorization phase, and the dispatcher of actions (`actions/perform_action.ts`) runs them after it, with a rate limit before the 400. The Rust spine has the same two orders, so a change here is a change there.
- **Nothing a handler returned is sent for work that didn't commit, except a `route_fail`**, which itself rolls the route's transaction back. So a check that can refuse a result goes in `prepare_route_response`, inside the transaction, not in `emit_route_response`, after it.
- **A stage that can answer does so through the Hono context**, or its response loses the headers other layers prepared, such as the clear of a stale session cookie.

### The route error map

Each route has one map of the errors it may answer, the union of three layers.
Nothing in one layer replaces another: at the same status, each is a branch.

- **Derived** — what the framework answers for the route's method, auth, schemas and `rate_limit`: `derive_route_errors`.
- **Middleware** — the `errors` of each `MiddlewareSpec` that runs on the route's path.
- **Explicit** — the route's own `errors`.

What reads the map, and the two errors that go undeclared:
../../../docs/architecture.md §Error Schema System.

A new refusal is declared in the layer that answers it. A new `REST_*`
definition takes a row in ../../test/http/error_schemas.declared.test.ts.

## Pending Effects

Every HTTP request, RPC call and WebSocket message carries two queues: the eager
`pending_effects`, whose writes survive a rollback, and the deferred
`post_commit_effects`, which a rollback drops. The module comment of
`http/pending_effects.ts` is their contract.

What goes where:

- **A record that must outlive the failure** is written on the pool: a failure audit row, through `deps.audit.emit`.
- **An announcement of the change** waits for the commit: `emit_after_commit(ctx, fn)`. Never push to the queue directly, and never schedule with a promise, which runs before the `COMMIT` returns.
- **A revocation's effect** goes through the helper for what it ends: `queue_connection_close`, `queue_room_evict`, `queue_presence_evict`, `queue_presence_withdraw` (`actions/CLAUDE.md` §Connection closer, §Rooms, §Presence). A `transaction: false` handler doesn't queue: it revokes directly once its own commit has landed or its commit step has failed (`close_connections_after_commit` for a close), since a later throw would drop what is queued.

A transport has three duties, and a new one takes them all:

- Hold the request on the server's view of `AppDeps.request_tracker` (`create_request_tracker_view`) from before its handler runs, refuse it when `accept` answers `null`, and `finish` it on every path.
- Run the handler in `dispatch_with_post_commit_rollback`, as `http/route_spec.ts` and `actions/perform_action.ts` do.
- End in `flush_request_effects`, as the outer middleware of `server/app_server.ts` does for HTTP and `actions/ws_socket_session.ts` after each message's reply.

Never await `AppServer.close` or `drain_inflight` inside a request: both wait for
every held request, the caller's own included.

## DB Routes

The module comment of `http/db_routes.ts` describes the routes and
`browsable_tables`, the allowlist that gates them. The Rust twin is the
`fuz_db_admin` crate.

- **A new table that holds credentials goes in `NON_BROWSABLE_TABLES`**, and one whose rows a domain verb owns goes in `NON_DELETABLE_TABLES`, with its reason. The Rust crate has its own copy of both lists: change it too.
- **Don't widen the auth.** The daemon token gate is what keeps every API token out, and the reason these routes declare no `required_scope` (../../../docs/security.md §Token scoping).
- A table or column name put into SQL passes `assert_valid_sql_identifier` first, and a table is read and deleted from as `public."<table>"`.
