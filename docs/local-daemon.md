# PGlite Local Daemon Pattern

NOTE: AI-generated

How to use fuz_app's auth stack with PGlite for local-first daemons
and single-user applications. See ./security.md for security
properties, credential types, and known limitations. See
./architecture.md for DB initialization and session details. See
./migrations.md for the schema-stability declaration and operator
recipes that govern local-daemon upgrade flow.

## Overview

fuz_app's auth modules work with any database that satisfies the `Db`
interface (duck-typed for both `pg` and `@electric-sql/pglite`). For
local daemons that don't need a full Postgres server, PGlite provides
an embedded Postgres engine via WASM.

```
create_db('file:///path/to/db/')  →  PGlite file-based
create_db('memory://')            →  pglet in-memory (tests)
create_db('postgres://...')       →  pg Pool (production servers)
```

## Setup

Use `create_app_backend` + `create_app_server` — the same two-step pattern
as full server apps. PGlite is auto-detected from the `database_url`:

```ts
import { getConnInfo } from '@hono/node-server/conninfo';
import { create_app_backend, default_audit_factory } from '@fuzdev/fuz_app/server/app_backend.ts';
import { create_app_server } from '@fuzdev/fuz_app/server/app_server.ts';
import { argon2_password_deps } from '@fuzdev/fuz_app/auth/password_argon2.ts';
import { create_keyring } from '@fuzdev/fuz_app/auth/keyring.ts';
import { parse_allowed_origins } from '@fuzdev/fuz_app/http/origin.ts';
import {
	DEFAULT_AUTH_CLEANUP_INTERVAL_MS,
	default_audit_retention
} from '@fuzdev/fuz_app/auth/cleanup.ts';
import { BaseServerEnv } from '@fuzdev/fuz_app/server/env.ts';
import { create_health_route_spec } from '@fuzdev/fuz_app/http/common_routes.ts';
import { prefix_route_specs } from '@fuzdev/fuz_app/http/route_spec.ts';
import { create_node_runtime } from '@fuzdev/fuz_app/runtime/node.ts';
import { create_file_bootstrap_token_store } from '@fuzdev/fuz_app/auth/bootstrap_token_store.ts';

const runtime = create_node_runtime();

// 1. Init backend — PGlite file-based DB, auth migrations run automatically
const keyring_result = create_keyring(cookie_secret);
if (!keyring_result.ok) {
	throw new Error(`Invalid keyring: ${keyring_result.errors.join(', ')}`);
}
const backend = await create_app_backend({
	keyring: keyring_result.keyring,
	password: argon2_password_deps,
	database_url: `file://${db_dir}`,
	audit_factory: default_audit_factory
});

// 2. Assemble Hono app (auth middleware, routes, bootstrap — all handled)
const origins = parse_allowed_origins('http://localhost:5173');
if (!origins.ok) throw new Error('invalid allowed origins');
const { app, close } = await create_app_server({
	backend,
	session_cookie_name: '__Host-my_session',
	allowed_origins: origins.origins,
	proxy: {
		trusted_proxies: ['127.0.0.1', '::1'],
		get_connection_ip: (c) => getConnInfo(c).remote.address
	},
	bootstrap: {
		mode: 'live',
		// the hardened read and the burn of the token file
		token_store: create_file_bootstrap_token_store(runtime, `${app_dir}/secret_bootstrap_token`)
	},
	create_route_specs: (ctx) => [
		create_health_route_spec(),
		...prefix_route_specs('/api', my_routes(ctx))
	],
	env_schema: BaseServerEnv,
	// sweep expired sessions (closing their live connections), audit expired
	// offers, and delete audit rows past their retention on a schedule —
	// required; `close` stops it
	auth_cleanup: {
		every_ms: DEFAULT_AUTH_CLEANUP_INTERVAL_MS,
		audit_retention: default_audit_retention
	}
	// event_specs defaults to [] when omitted
});
```

This gives you the full auth table set: `account`, `actor`, `role_grant`,
`role_grant_offer`, `auth_session`, `api_token`, `invite`, `app_settings`,
`bootstrap_lock`, `audit_log`, plus the `schema_version` tracking table.
Migrations are identity-tracked (one tracker row per applied migration,
name-prefix-verified at boot) — safe to call on every startup.

## Bootstrap Flow

Local daemons typically use a file-based bootstrap token:

1. **Init**: Write a random token to a file at a known path (e.g., `~/.myapp/secret_bootstrap_token`), owned by the server's user, at mode `0600`. `setup_bootstrap_token` does it (./usage.md §Dev Setup Tasks). The server refuses a file owned by another user (root's is accepted) or one that any group or other user has access to: bootstrap then answers 403 `already_bootstrapped` until a restart, and only the log says why
2. **First run**: User opens the web UI, sees the bootstrap form
3. **Bootstrap**: User pastes the token + credentials → account created with keeper and admin role_grants, session cookie set
4. **Token consumed**: The file is deleted inside the bootstrap transaction, before it commits — bootstrap is one-shot, and the server needs write access to the token's directory

A server given a `daemon_token_state` (only the cross-process test harness
wires one; ./security.md §Daemon Token) gets the new account as its keeper once
the bootstrap commits, so the keeper's daemon token authenticates from the next
request. The daemon leg never re-reads the keeper: one seeded by another process
(`seed_dev_account`) authenticates after a restart, as on the Rust spine.

## Testing

`create_test_app` runs on a cached in-memory pglet database
(`@fuzdev/pglet-wasm`):

```ts
import { create_test_app } from '@fuzdev/fuz_app/testing/test_app.ts';

const { app, create_session_headers, create_account, cleanup } = await create_test_app({
	session_cookie_name: '__Host-test_session',
	create_route_specs: (ctx) => my_routes(ctx)
});

// create_test_app handles the in-memory database, migrations, and test defaults
afterAll(() => cleanup());
```

## When to Use This Pattern

**Good fit:**

- Local-first daemons with embedded auth
- Single-user desktop applications with a web UI
- Development/testing without a Postgres server
- CLI tools that serve a local web UI alongside their main process

**Not a good fit:**

- Multi-user production servers — use PostgreSQL for durability and concurrent access
- Horizontally scaled deployments — PGlite is single-process, in-memory rate limiters don't share state
- Workloads requiring concurrent writes from multiple processes

**Limitations:**

- PGlite's WASM cold start adds a noticeable delay to the first connection
  (cached after)
- No WAL-based replication or point-in-time recovery
- The host gate (`forbidden_host`, on by default) refuses a page on a name
  rebound to `127.0.0.1`; a daemon reached by a name its allowlist doesn't
  hold (a LAN address) lists that origin or sets `host_gate: false`
  (./security.md §DNS Rebinding (Host Gate))
- In-memory rate limiter state resets on restart
