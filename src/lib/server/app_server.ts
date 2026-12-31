/**
 * The second half of a server's assembly: `create_app_server` builds the Hono app over
 * the backend `create_app_backend` initialized.
 *
 * @module
 */

import { create_role_snapshot_refusal_recorder } from '../auth/role_snapshot_refused.ts';
import { Hono, type Context } from 'hono';
import { logger } from 'hono/logger';
import type { UpgradeWebSocket } from 'hono/ws';
import type { AnySchema } from '@fuzdev/fuz_schema/schema.ts';
import type { Logger } from '@fuzdev/fuz_util/log.ts';

import { HOST_COOKIE_PREFIX, is_cookie_name } from '../auth/session_cookie.ts';
import type { BootstrapTokenStore } from '../auth/bootstrap_token_store.ts';
import { create_sse_stream, type EventSpec } from '../realtime/sse.ts';
import {
	create_audit_log_sse,
	create_sse_connection_closer,
	type AuditLogSse
} from '../realtime/audit_log_sse.ts';
import {
	RateLimiter,
	announce_rate_limiters_disabled,
	default_login_ip_rate_limit,
	default_login_account_rate_limit,
	default_login_success_rate_limit,
	default_action_account_rate_limit,
	default_action_mutation_rate_limit,
	default_action_ip_rate_limit,
	type RateLimitKey,
	type RateLimiterMode,
	type RateLimiterOptions
} from '../rate_limiter.ts';
import type { DaemonTokenState } from '../auth/daemon_token.ts';
import { resolve_keeper_account_id } from '../auth/daemon_token_middleware.ts';
import type { MigrationResult } from '../db/migrate.ts';
import type { AppBackend } from './app_backend.ts';
import type { AppServerContext } from './app_server_context.ts';
// Side-effect import: augments Hono's ContextVariableMap so consumers
// that import app_server get type-safe c.get('auth_session_id') etc.
import '../hono_context.ts';
import { create_proxy_middleware_spec } from '../http/proxy.ts';
import { create_static_middleware, type ServeStaticFactory } from './static.ts';
import { create_unmatched_route_handler } from './unmatched_route.ts';
import { get_request_path } from '../http/request_target.ts';
import { log_startup_summary } from './startup.ts';
import { create_app_error_handler } from './app_error_handler.ts';
import {
	type AppSurfaceSpec,
	type AppSurfaceDiagnostic,
	type RpcEndpointSpec
} from '../http/surface.ts';
import { create_dev_route_error_check } from '../http/dev_route_error_check.ts';
import { create_dev_set_cookie_check } from '../http/dev_set_cookie_check.ts';
import { apply_middleware_specs, apply_route_specs, type RouteSpec } from '../http/route_spec.ts';
import type { MiddlewareCarveOut, MiddlewareSpec } from '../http/middleware_spec.ts';
import {
	is_bootstrap_available,
	create_bootstrap_route_specs,
	warn_on_missing_keeper,
	type BootstrapStatus
} from '../auth/bootstrap_routes.ts';
import { assemble_app_surface } from './app_surface_assembly.ts';
import { ERROR_SERVICE_UNAVAILABLE } from '../http/error_schemas.ts';
import {
	create_request_tracker_view,
	flush_request_effects,
	seal_post_commit_effects,
	type EffectErrorContext
} from '../http/pending_effects.ts';
import { create_auth_middleware_specs } from '../auth/middleware.ts';
import { fuz_auth_guard_resolver } from '../auth/auth_guard_resolver.ts';
import { create_fuz_authorization_handler } from '../auth/request_context.ts';
import { create_body_limit_middleware_spec } from '../http/body_limit.ts';
import { bind_inbound_json_budget } from '../http/json_text.ts';
import {
	assert_inbound_cap_fits_process_budget,
	InboundBytesBudget
} from '../http/inbound_budget.ts';
import { admit_origin_wildcards, ALLOWED_ORIGINS_VAR } from '../http/origin_wildcard.ts';
import { create_host_gate_middleware_spec } from '../http/host.ts';
import { register_action_ws } from '../actions/register_action_ws.ts';
import { type ResolvedWsEndpointSpec, type WsEndpointSpec } from '../actions/ws_endpoint_spec.ts';
import { create_revocation_guard } from '../actions/connection_closer.ts';
import type { ConnectionRegistry } from '../actions/connection_registry.ts';
import {
	AUDIT_RETENTION_MAX_DAYS,
	audit_retention_is_valid,
	start_auth_cleanup,
	type AuditRetention,
	type AuthCleanupSchedule
} from '../auth/cleanup.ts';
import { PERIODIC_INTERVAL_MS_MAX } from '../periodic.ts';
import {
	DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS,
	drain_effects_on_shutdown,
	type ShutdownDrainGivenUp
} from './shutdown_drain.ts';

/**
 * Whether `create_app_server` mounts the bootstrap routes, and whether they work
 * (`AppServerOptions.bootstrap`).
 *
 * - `disabled` — no route, the same as omitting `bootstrap`
 * - `surface_only` — the route is mounted and in the surface, but permanently closed: a
 *   well-formed request answers 403. For tests of that shape.
 * - `live` — a request holding the token creates the first account. With no readable
 *   token at assembly, or an account already bootstrapped by then, every well-formed
 *   request answers 403.
 */
export type BootstrapServerOptions =
	BootstrapDisabledOptions | BootstrapSurfaceOnlyOptions | BootstrapLiveOptions;

export interface BootstrapDisabledOptions {
	mode: 'disabled';
}

export interface BootstrapSurfaceOnlyOptions {
	mode: 'surface_only';
	/**
	 * Prefix of the bootstrap routes, under `/api/`.
	 *
	 * @default '/api/account'
	 */
	route_prefix?: string;
}

export interface BootstrapLiveOptions {
	mode: 'live';
	/**
	 * The one-shot token. Production passes
	 * `create_file_bootstrap_token_store(runtime, path)` over
	 * `FUZ_BOOTSTRAP_TOKEN_PATH`.
	 */
	token_store: BootstrapTokenStore;
	/**
	 * Prefix of the bootstrap routes, under `/api/`.
	 *
	 * @default '/api/account'
	 */
	route_prefix?: string;
}

export interface AppServerOptions {
	/** The initialized backend, from `create_app_backend`. */
	backend: AppBackend;
	/**
	 * The session cookie's name (`SESSION_COOKIE_NAME` is the spine default).
	 * Assembly throws on a name that is no RFC 6265 cookie-name, which the
	 * `Set-Cookie` grammar cannot carry, and on one that doesn't start with
	 * `HOST_COOKIE_PREFIX` (`__Host-`).
	 */
	session_cookie_name: string;
	/**
	 * Parsed allowed origin patterns, as `parse_allowed_origins` returns them
	 * (`validate_server_env`'s `allowed_origins`); assembly throws on a matcher
	 * built any other way, since its wildcards can't be checked. Must not be
	 * empty — an empty list would refuse every browser request, so assembly
	 * throws.
	 */
	allowed_origins: ReadonlyArray<RegExp>;
	/**
	 * Admit a wildcard `allowed_origins` entry (`:*`, a `*` label): the operator's
	 * `FUZ_ALLOW_ORIGIN_WILDCARDS=true`, as `validate_server_env` reads it. Without it
	 * assembly throws on one, naming each entry and what it admits. With it each is
	 * logged at `warn`, on every assembly. Covers each `ws_endpoints` spec's own
	 * `allowed_origins` too.
	 *
	 * @default false
	 */
	allow_origin_wildcards?: boolean;
	/**
	 * Mount the `Host` check (`http/host.ts`), the DNS-rebinding gate, on every
	 * path ahead of the origin check: a request whose `Host` is neither a
	 * loopback name nor a host `allowed_origins` names is refused `403`
	 * `forbidden_host`, and logged at `warn` (rate-limited). `false` is for a server
	 * reached by names its allowlist doesn't hold, which then accepts the rebinding
	 * exposure. Twin of the Rust spine's `StackOptions::host_gate`.
	 *
	 * @default true
	 */
	host_gate?: boolean;
	/**
	 * Paths the origin check skips, each with its reason. The check covers every other
	 * path, and a request with no `Origin` passes it anyway, so probes and CLI clients
	 * need no carve-out. One is for a path that refuses browser callers by other means.
	 *
	 * Assembly throws on a carve-out that `assert_origin_carve_outs_valid` refuses, such
	 * as one with no reason or one that overlaps `AUTH_MIDDLEWARE_PATH`. The array is
	 * copied, so a later change to it does nothing.
	 */
	origin_carve_outs?: ReadonlyArray<MiddlewareCarveOut>;

	/**
	 * Trusted proxy options (`ProxyOptions`), which decide the client IP that every
	 * per-IP limiter keys on.
	 */
	proxy: {
		trusted_proxies: ReadonlyArray<string>;
		get_connection_ip: (c: Context) => string | undefined;
	};

	/**
	 * What an omitted `*_rate_limiter` option becomes: a default instance under
	 * `'enforced'`, `null` under `'disabled_for_testing'`, which is never for production
	 * (`RateLimiterMode`). An instance or `null` passed explicitly wins over the mode.
	 *
	 * @default 'enforced'
	 */
	rate_limiters?: RateLimiterMode;
	/**
	 * Limits failed logins and password changes by client IP, so one address can't guess
	 * across many accounts. `null` disables it.
	 *
	 * Signup and bootstrap have limiters of their own, so a failure there doesn't spend this
	 * budget. Pass one instance to several options to share one.
	 *
	 * @default a default_login_ip_rate_limit limiter, 5 per 15 minutes (rate_limiters)
	 */
	login_ip_rate_limiter?: RateLimiter | null;
	/**
	 * Limits failed signups by client IP. A successful open signup is charged too, an
	 * invite-gated one isn't. `null` disables it.
	 *
	 * @default a default_login_ip_rate_limit limiter, 5 per 15 minutes (rate_limiters)
	 */
	signup_ip_rate_limiter?: RateLimiter | null;
	/**
	 * Limits bootstrap attempts by client IP. `null` disables it.
	 *
	 * @default a default_login_ip_rate_limit limiter, 5 per 15 minutes (rate_limiters)
	 */
	bootstrap_ip_rate_limiter?: RateLimiter | null;
	/**
	 * Limits failed logins and failed password changes by account, in separate buckets
	 * (`auth/account_rate_keys.ts`). `null` disables it.
	 *
	 * @default a default_login_account_rate_limit limiter, 10 per 30 minutes (rate_limiters)
	 */
	login_account_rate_limiter?: RateLimiter | null;
	/**
	 * Limits successful logins by account id. It is charged only when a login mints a
	 * session, and never reset, so it bounds the sessions and `login` audit rows one
	 * account's credentials can mint. `null` disables it.
	 *
	 * @default a default_login_success_rate_limit limiter, 30 per 15 minutes (rate_limiters)
	 */
	login_success_rate_limiter?: RateLimiter | null;
	/**
	 * Limits signup attempts by submitted username. `null` disables it.
	 *
	 * @default a default_login_account_rate_limit limiter, 10 per 30 minutes (rate_limiters)
	 */
	signup_account_rate_limiter?: RateLimiter | null;
	/**
	 * Limits the actions whose spec declares `rate_limit: 'ip'` or `'both'` by client IP:
	 * one budget for each address (an IPv6 client's `/64`), shared by those actions over HTTP
	 * RPC and WebSocket. `null` disables it.
	 *
	 * @default a default_action_ip_rate_limit limiter, 600 per 15 minutes (rate_limiters)
	 */
	action_ip_rate_limiter?: RateLimiter | null;
	/**
	 * Limits the actions whose spec declares `rate_limit: 'account'` or `'both'` by
	 * account id: one budget for each account, shared by those actions over HTTP RPC and
	 * WebSocket, and by the account's actors and credentials. `null` disables it.
	 *
	 * @default a default_action_account_rate_limit limiter, 1200 per 15 minutes (rate_limiters)
	 */
	action_account_rate_limiter?: RateLimiter | null;
	/**
	 * Limits the actions whose spec declares `rate_limit: 'mutation'`, the content
	 * writes, by account id. Their budget is apart from `action_account_rate_limiter`'s,
	 * and shared over HTTP RPC and WebSocket. `null` disables it.
	 *
	 * @default a default_action_mutation_rate_limit limiter, 2400 per 15 minutes (rate_limiters)
	 */
	action_mutation_rate_limiter?: RateLimiter | null;
	/**
	 * A tighter cap on single actions, by method. An action's budget is charged in
	 * addition to its class limiter, on the key its `rate_limit` class uses: the client IP
	 * for `'ip'`, the account id for `'account'` and `'mutation'`. A refusal looks the same
	 * as the class limiter's.
	 *
	 * Options build a limiter under `rate_limiters: 'enforced'`, and none under
	 * `'disabled_for_testing'`. A `RateLimiter` instance applies in either mode, and is
	 * the caller's to dispose.
	 *
	 * Each method must be mounted on an RPC or WS endpoint, with one `rate_limit` class that
	 * isn't `'both'`, or assembly throws. The surface doesn't list these budgets.
	 */
	action_method_rate_limits?: Readonly<Record<string, RateLimiterOptions | RateLimiter>>;
	/**
	 * Largest accepted request body, in bytes: a whole number from `0` to 124 MiB
	 * (`assert_inbound_cap_fits_process_budget`), or assembly throws. A larger body is
	 * refused with 413 before auth.
	 *
	 * With `null` the server mounts no limit, so a middleware or each route has to cap the
	 * body, and the surface's diagnostics carry a security warning, whether or not one does.
	 * On Bun, `Bun.serve`'s own `maxRequestBodySize` still applies.
	 *
	 * @default DEFAULT_BODY_LIMIT_BYTES
	 */
	max_body_size?: number | null;
	/**
	 * Daemon token state for keeper auth. Omit to disable.
	 *
	 * A null `keeper_account_id` is resolved from the database once, at assembly, and a
	 * live bootstrap sets it when its account commits. No request re-reads it, so a keeper
	 * that another process seeds (`seed_dev_account`) needs a restart. If the read fails,
	 * assembly logs a warning and goes on with the keeper unset, so no daemon token
	 * authenticates.
	 */
	daemon_token_state?: DaemonTokenState;

	/** The bootstrap routes for the first account (`BootstrapServerOptions`). Omit for none. */
	bootstrap?: BootstrapServerOptions;

	/**
	 * Mount `GET /api/surface`, which serves this server's generated `AppSurface`, a map
	 * of every route, its auth and its schemas, to an admin UI such as
	 * `AdminSurface.svelte`. The route is for admins, and refuses a narrowed API token
	 * (`server/surface_route.ts`).
	 *
	 * @default false
	 */
	surface_route?: boolean;

	/**
	 * Build the consumer's route specs. Called once, at assembly, over the initialized
	 * backend. A route that reads or mints a credential must sit under `/api/`, or
	 * assembly throws (`assert_credential_routes_in_auth_scope`).
	 */
	create_route_specs: (context: AppServerContext) => Array<RouteSpec>;

	/**
	 * Add middleware around the server's own, returning the list to mount.
	 *
	 * Receives shallow copies of the host gate (when on), the trusted-proxy spec, then the
	 * auth stack, in a fresh array. Add layers anywhere, but keep each of those specs, its
	 * `handler` and not just its `name`, mounted once at its original path and in its
	 * original order. Assembly throws otherwise (`assert_middleware_stack_mounted`), since
	 * the endpoint auth-scope check and client-IP rate limiting assume it.
	 *
	 * What an added layer does isn't checked: it runs with full context access.
	 */
	transform_middleware?: (specs: Array<MiddlewareSpec>) => Array<MiddlewareSpec>;

	/**
	 * Build the audit log's SSE stream and wire it. Audit rows are broadcast to it,
	 * revocations close its streams, and `audit_log_event_specs` join the surface.
	 *
	 * It mounts no route. Pass it to `create_audit_log_route_specs` from the context, as
	 * `require_audit_sse` shows. It is `audit_sse` on `AppServerContext` and `AppServer`,
	 * `null` when this is omitted.
	 *
	 * `true` takes the defaults. `keep_alive_ms` sets the streams' keep-alive interval
	 * (`SSE_KEEP_ALIVE_INTERVAL_MS` by default), and `null` turns keep-alives off.
	 */
	audit_log_sse?: true | { keep_alive_ms?: number | null };

	/**
	 * Whether the auth cleanup runs beside the server.
	 *
	 * **A production server passes
	 * `{every_ms: DEFAULT_AUTH_CLEANUP_INTERVAL_MS, audit_retention: default_audit_retention}`.**
	 * A pass runs as assembly finishes, then one per `every_ms`. Each deletes expired
	 * sessions and closes the connections they opened, audits expired role_grant offers,
	 * and deletes audit rows past `audit_retention` (`auth/cleanup.ts`).
	 *
	 * With `'off'` nothing sweeps: expired session rows accumulate, an offer's expiry is
	 * never audited, and the audit log grows without bound. It is for an in-process test
	 * harness, where a background pass would change rows mid-test, and for a process that
	 * runs `run_auth_cleanup` on a schedule of its own.
	 */
	auth_cleanup: AuthCleanupSchedule;

	/** SSE event specs to list in the surface. `audit_log_sse` adds its own. */
	event_specs?: ReadonlyArray<EventSpec>;

	/**
	 * The RPC endpoints to mount and list in the surface. The server calls
	 * `create_rpc_endpoint` for each, so `create_route_specs` doesn't.
	 *
	 * Pass a factory when the actions depend on `ctx.deps`, as
	 * `create_standard_rpc_actions(ctx.deps, …)` does.
	 *
	 * Each path must sit inside `AUTH_MIDDLEWARE_PATH` (`'/api/*'`). Assembly throws
	 * otherwise, since an endpoint outside it would see every caller as unauthenticated.
	 */
	rpc_endpoints?: Array<RpcEndpointSpec> | ((context: AppServerContext) => Array<RpcEndpointSpec>);

	/**
	 * The Hono runtime adapter's `upgradeWebSocket` helper, which services
	 * every mounted `ws_endpoints` entry. Required when `ws_endpoints`
	 * resolves non-empty — assembly throws without it — and unused otherwise.
	 *
	 * Bun's is `upgradeWebSocket` from `@hono/bun`, whose `websocket` goes
	 * to `Bun.serve`. Node's is `upgradeWebSocket` from `@hono/node-server`,
	 * which upgrades only on a server given a `ws` `WebSocketServer` built
	 * with `noServer: true`; cap its `maxPayload` near the endpoint's
	 * `max_message_bytes`, since `ws` defaults to 100 MiB:
	 *
	 * ```ts
	 * import {serve, upgradeWebSocket} from '@hono/node-server';
	 * import {WebSocketServer} from 'ws';
	 * const server = await create_app_server({..., upgrade_websocket: upgradeWebSocket});
	 * const wss = new WebSocketServer({noServer: true, maxPayload: 2 * max_message_bytes});
	 * serve({fetch: server.app.fetch, port, websocket: {server: wss}});
	 * ```
	 *
	 * Test harnesses pass `stub.upgradeWebSocket` with
	 * `create_stub_upgrade` from `testing/ws_round_trip.ts`.
	 */
	upgrade_websocket?: UpgradeWebSocket;

	/**
	 * The WebSocket endpoints to mount and list in the surface. The server calls
	 * `register_action_ws` for each, so the consumer doesn't. Pass a factory when the
	 * actions depend on `ctx.deps`.
	 *
	 * An entry that omits `actions` serves the sole `rpc_endpoints` entry's
	 * (`to_ws_actions`), so one action set runs on both transports.
	 *
	 * Every endpoint gets what the RPC endpoints get: the auth middleware, the same
	 * `action_*` rate limiters and method budgets, so a budget spans both transports, and
	 * the server's `allowed_origins` unless its spec narrows them. Its registry joins
	 * `deps.connection_closer` and `deps.notification_sender`, so revocations close its
	 * sockets and notifications reach them, until `AppServer.close`.
	 *
	 * Assembly throws on a path outside `AUTH_MIDDLEWARE_PATH`, used twice, or already a
	 * `GET` route's, and on an entry that omits `actions` when there isn't exactly one RPC
	 * endpoint.
	 */
	ws_endpoints?:
		ReadonlyArray<WsEndpointSpec> | ((context: AppServerContext) => ReadonlyArray<WsEndpointSpec>);

	/**
	 * Env schema for the surface and the startup log. A consumer with env vars of its own
	 * passes an extended one, typically `object({...BaseServerEnv.def, ...})`.
	 *
	 * @default BaseServerEnv
	 */
	env_schema?: AnySchema;

	/**
	 * Middleware mounted after the routes and WebSocket endpoints, ahead of static serving,
	 * so it runs only for a request none of them answered. Included in the surface.
	 */
	post_route_middleware?: ReadonlyArray<MiddlewareSpec>;

	/** Static file serving. Omit if not serving static files. */
	static_serving?: {
		serve_static: ServeStaticFactory;
		/**
		 * Root directory of the static files.
		 *
		 * @default './build'
		 */
		root?: string;
		/** File served for client-side routes, relative to `root`. Omit for no fallback. */
		spa_fallback?: string;
		/**
		 * Whether a path gets the SPA fallback. Only read when `spa_fallback` is set. By
		 * default every path does but `/api` and those under `/api/`.
		 */
		is_spa_route?: (path: string) => boolean;
	};

	/**
	 * Wait for a request's effects, such as failure audit rows and notifications, before
	 * returning its HTTP response, so a test can assert on them without polling. A
	 * WebSocket reply never waits for them.
	 *
	 * @default false
	 */
	await_pending_effects?: boolean;

	/**
	 * How long `AppServer.close` waits for the work still in flight before it closes the
	 * database, a positive finite number of ms.
	 *
	 * @default DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS
	 */
	shutdown_drain_timeout_ms?: number;

	/**
	 * Called with the error when a promise pushed to a request's `pending_effects` rejects,
	 * over HTTP or WebSocket. A failed post-commit effect, such as a notification, and a
	 * failure audit row the database refused are only logged.
	 */
	on_effect_error?: (error: unknown, context: EffectErrorContext) => void;

	/**
	 * Env values to print in the startup log, those `env_schema` names. A value prints in
	 * full unless its schema's `sensitivity` is `'secret'`.
	 */
	env_values?: Record<string, unknown>;
}

export interface AppServer {
	app: Hono;
	/** The generated surface, and the specs it was built from. */
	surface_spec: AppSurfaceSpec;
	bootstrap_status: BootstrapStatus;
	/** The backend's (`AppBackend.migration_results`). */
	migration_results: ReadonlyArray<MigrationResult>;
	/** The audit log's SSE stream, `null` unless `AppServerOptions.audit_log_sse` is set. */
	audit_sse: AuditLogSse | null;
	/**
	 * Each mounted WS endpoint's connection registry, by path: the one its spec passed, or
	 * the one built for it. Keep it to send to the endpoint's connections:
	 *
	 * ```ts
	 * app_server.ws_endpoints['/api/ws'].send_to_account(account_id, msg);
	 * ```
	 */
	ws_endpoints: Readonly<Record<string, ConnectionRegistry>>;
	/**
	 * Shut the server down. Stop accepting new HTTP connections first, without awaiting
	 * the listener's full drain, since live WebSockets hold it open until `close` ends
	 * them. Then, in order:
	 *
	 * 1. Stop the auth cleanup schedule. A pass in progress is waited for in step 3.
	 * 2. Close every live connection on `deps.connection_closer`, including those of a
	 *    registry the consumer passed in or added by hand. Each registry stays closing for
	 *    good: it refuses what registers later, and can serve no other server.
	 * 3. Wait for the work in flight, up to `shutdown_drain_timeout_ms` for all of it: a
	 *    cleanup pass, each HTTP request and WS message accepted, until its handler has
	 *    returned and its effects have flushed, each WebSocket still opening, and the audit
	 *    emitter's pool writes. An HTTP request that arrives from here on is refused with
	 *    503 `service_unavailable`. What is still running at the bound is logged and left to
	 *    run against the closing database.
	 * 4. Release what assembly acquired: its audit listeners, its members of
	 *    `deps.connection_closer` and `deps.notification_sender`, and the rate limiters it
	 *    built. A limiter passed in is its caller's to dispose.
	 * 5. Close the database (`AppBackend.close`). `close` rejects if that fails.
	 *
	 * A close in step 2 or a release in step 4 that throws is logged, and the shutdown goes
	 * on.
	 *
	 * Resolves what step 3 gave up on, every count `0` when it drained everything. A
	 * process that serves the app should report a give-up as a failed exit
	 * (`shutdown_gave_up`).
	 *
	 * A second call settles with the first one's outcome, a rejection included. Never await
	 * it from a handler: the drain waits on that handler's own request, until the bound.
	 */
	close: () => Promise<ShutdownDrainGivenUp>;
}

/**
 * The `audit_sse` of an `AppServerContext` or `AppServer`, for a route factory that
 * depends on the audit stream:
 *
 * ```ts
 * create_route_specs: (ctx) => create_audit_log_route_specs({
 *   stream: require_audit_sse(ctx),
 * }),
 * ```
 *
 * @throws Error when `AppServerOptions.audit_log_sse` was not set
 */
export const require_audit_sse = (source: { audit_sse: AuditLogSse | null }): AuditLogSse => {
	if (!source.audit_sse) {
		throw new Error('audit_sse is null — pass `audit_log_sse: true` in `AppServerOptions`');
	}
	return source.audit_sse;
};

/**
 * Default maximum request body size: 1 MiB. Twin of the Rust spine's
 * `fuz_http` `DEFAULT_BODY_LIMIT_BYTES`.
 */
export const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024;

/**
 * Each `AppServerOptions` rate-limiter field, with the defaults an omitted one
 * is built from under `rate_limiters: 'enforced'` and the name its
 * explicitly-null diagnostic uses. Insertion order is the order limiters are
 * built and their diagnostics are listed.
 */
const rate_limiter_slots = {
	login_ip_rate_limiter: { label: 'login IP', defaults: default_login_ip_rate_limit },
	signup_ip_rate_limiter: { label: 'signup IP', defaults: default_login_ip_rate_limit },
	bootstrap_ip_rate_limiter: { label: 'bootstrap IP', defaults: default_login_ip_rate_limit },
	login_account_rate_limiter: {
		label: 'login account',
		defaults: default_login_account_rate_limit
	},
	login_success_rate_limiter: {
		label: 'login success',
		defaults: default_login_success_rate_limit
	},
	signup_account_rate_limiter: {
		label: 'signup account',
		defaults: default_login_account_rate_limit
	},
	action_ip_rate_limiter: { label: 'action IP', defaults: default_action_ip_rate_limit },
	action_account_rate_limiter: {
		label: 'action account',
		defaults: default_action_account_rate_limit
	},
	action_mutation_rate_limiter: {
		label: 'action mutation',
		defaults: default_action_mutation_rate_limit
	}
} as const satisfies Record<string, { label: string; defaults: RateLimiterOptions }>;

/**
 * Name of an `AppServerOptions` rate-limiter field — also the
 * `AppServerContext` field its resolved limiter lands on.
 *
 * @internal
 */
export type AppServerRateLimiterKey = keyof typeof rate_limiter_slots;

/**
 * Every `AppServerOptions` rate-limiter field, in build order.
 *
 * @internal
 */
export const APP_SERVER_RATE_LIMITER_KEYS = Object.keys(
	rate_limiter_slots
) as ReadonlyArray<AppServerRateLimiterKey>;

/**
 * The rate limiters `create_app_server` resolved from its options.
 *
 * @internal
 */
export interface ResolvedRateLimiters {
	/** The `rate_limiters` mode, defaulted to `'enforced'`. */
	mode: RateLimiterMode;
	/** Each limiter by option name — `null` when off. */
	limiters: Record<AppServerRateLimiterKey, RateLimiter | null>;
	/**
	 * The limiters built here for omitted options, in build order — the
	 * server's to dispose. Never one passed in, which its caller owns.
	 */
	built: Array<RateLimiter>;
}

/**
 * Resolve each rate-limiter option as `AppServerOptions.rate_limiters` says. An option
 * left out under `'disabled_for_testing'` also announces the mode on stderr
 * (`announce_rate_limiters_disabled`).
 *
 * @internal
 */
export const resolve_rate_limiters = (
	options: Pick<AppServerOptions, AppServerRateLimiterKey | 'rate_limiters'>
): ResolvedRateLimiters => {
	const mode: RateLimiterMode = options.rate_limiters ?? 'enforced';
	const limiters = {} as Record<AppServerRateLimiterKey, RateLimiter | null>;
	const built: Array<RateLimiter> = [];
	for (const key of APP_SERVER_RATE_LIMITER_KEYS) {
		const option = options[key];
		if (option !== undefined) {
			limiters[key] = option;
		} else if (mode === 'disabled_for_testing') {
			announce_rate_limiters_disabled();
			limiters[key] = null;
		} else {
			const limiter = new RateLimiter({ ...rate_limiter_slots[key].defaults });
			built.push(limiter);
			limiters[key] = limiter;
		}
	}
	return { mode, limiters, built };
};

/**
 * The per-method budgets `create_app_server` resolved from
 * `AppServerOptions.action_method_rate_limits`.
 *
 * @internal
 */
export interface ResolvedActionMethodRateLimiters {
	/** Each live budget by method. */
	limiters: Map<string, RateLimiter>;
	/** The limiters built here from options — the server's to dispose. */
	built: Array<RateLimiter>;
}

/**
 * Resolve each per-method budget as `AppServerOptions.action_method_rate_limits` says.
 *
 * @param method_rate_limits - `AppServerOptions.action_method_rate_limits`
 * @param mode - the resolved `rate_limiters` mode
 * @throws RangeError under `'enforced'`, when options are out of range
 *   (`RateLimiterOptions`), after disposing the limiters already built
 * @internal
 */
export const resolve_action_method_rate_limiters = (
	method_rate_limits: Readonly<Record<string, RateLimiterOptions | RateLimiter>> | undefined,
	mode: RateLimiterMode
): ResolvedActionMethodRateLimiters => {
	const limiters: Map<string, RateLimiter> = new Map();
	const built: Array<RateLimiter> = [];
	if (!method_rate_limits) return { limiters, built };
	try {
		for (const [method, value] of Object.entries(method_rate_limits)) {
			if (value instanceof RateLimiter) {
				limiters.set(method, value);
			} else if (mode === 'enforced') {
				const limiter = new RateLimiter({ ...value });
				built.push(limiter);
				limiters.set(method, limiter);
			}
		}
	} catch (error) {
		// the caller never gets `built`, so nothing else would stop their timers
		for (const limiter of built) limiter.dispose();
		throw error;
	}
	return { limiters, built };
};

/**
 * Refuse a per-method budget the server can't charge: one naming a method no
 * endpoint mounts (a stale or misspelled name would silently budget nothing),
 * or one on a spec with no `rate_limit` class or `'both'` (the budget takes
 * its key from a single class), or one whose method the endpoints mount with
 * specs of different classes (the one limiter would key IPs on one transport
 * and accounts on another). Checked against every declared budget, in either
 * `rate_limiters` mode.
 *
 * @param method_rate_limits - `AppServerOptions.action_method_rate_limits`
 * @param specs - the spec of every action the RPC and WS endpoints mount
 * @throws Error naming the first budget refused
 * @internal
 */
export const assert_action_method_rate_limits_mounted = (
	method_rate_limits: Readonly<Record<string, unknown>> | undefined,
	specs: Iterable<{ method: string; rate_limit?: RateLimitKey }>
): void => {
	if (!method_rate_limits) return;
	const classes: Map<string, Set<RateLimitKey | undefined>> = new Map();
	for (const spec of specs) {
		let set = classes.get(spec.method);
		if (!set) classes.set(spec.method, (set = new Set()));
		set.add(spec.rate_limit);
	}
	for (const method of Object.keys(method_rate_limits)) {
		const mounted = classes.get(method);
		if (!mounted) {
			throw new Error(
				`create_app_server: action_method_rate_limits: method rate limit names '${method}', ` +
					'which the action registry does not mount'
			);
		}
		for (const rate_limit of mounted) {
			if (rate_limit === undefined) {
				throw new Error(
					`create_app_server: action_method_rate_limits: method rate limit on '${method}' ` +
						'needs a rate-limit class on its spec to key the budget (ip, account or mutation)'
				);
			}
			if (rate_limit === 'both') {
				throw new Error(
					`create_app_server: action_method_rate_limits: method rate limit on '${method}': ` +
						"the spec's class 'both' keys two buckets, so the budget has no single key " +
						'(use ip, account or mutation)'
				);
			}
		}
		if (mounted.size > 1) {
			throw new Error(
				`create_app_server: action_method_rate_limits: method rate limit on '${method}': ` +
					`its endpoints mount specs of different classes (${[...mounted].join(', ')}), ` +
					'so the budget has no single key'
			);
		}
	}
};

/**
 * Inputs to `collect_config_diagnostics`.
 *
 * @internal
 */
export interface ConfigDiagnosticsInput {
	/** The `rate_limiters` mode, defaulted. */
	rate_limiter_mode: RateLimiterMode;
	/** The resolved limiters, from `resolve_rate_limiters`. */
	rate_limiters: Record<AppServerRateLimiterKey, RateLimiter | null>;
	/** `AppServerOptions.max_body_size` as passed; `null` disables the body size limit. */
	max_body_size: number | null | undefined;
}

/**
 * The config-level diagnostics `create_app_server` appends to the surface's own. Each is
 * a warning for a protection that is off:
 *
 * - the `'disabled_for_testing'` mode, or otherwise each explicitly-null limiter by name
 * - a disabled request body size limit (`max_body_size: null`)
 *
 * @internal
 */
export const collect_config_diagnostics = (
	input: ConfigDiagnosticsInput
): Array<AppSurfaceDiagnostic> => {
	const diagnostics: Array<AppSurfaceDiagnostic> = [];
	if (input.rate_limiter_mode === 'disabled_for_testing') {
		// one warning for the mode rather than one per limiter it nulled
		diagnostics.push({
			level: 'warning',
			category: 'security',
			message:
				"rate limiters disabled for testing (rate_limiters: 'disabled_for_testing') — " +
				'every limiter not passed explicitly is off; never use in production'
		});
	} else {
		for (const key of APP_SERVER_RATE_LIMITER_KEYS) {
			if (input.rate_limiters[key] === null) {
				diagnostics.push({
					level: 'warning',
					category: 'security',
					message: `${rate_limiter_slots[key].label} rate limiter explicitly disabled (null)`
				});
			}
		}
	}
	if (input.max_body_size === null) {
		diagnostics.push({
			level: 'warning',
			category: 'security',
			message:
				'the server mounts no request body cap (max_body_size: null) — ' +
				'a middleware or each route has to cap the body'
		});
	}
	return diagnostics;
};

/**
 * Assemble the Hono app over an initialized backend: the middleware, the routes, the RPC
 * and WebSocket endpoints, the surface, and static serving. Migrations have already run,
 * in `create_app_backend`.
 *
 * The app routes on the raw request path (`get_request_path`), and nothing is
 * percent-decoded before the router. A request nothing answers is a 405 with `Allow` or a
 * 404 (`create_unmatched_route_handler`).
 *
 * When assembly throws, the listeners and members it added to `backend.deps` are removed
 * and the limiters it built are disposed. The backend stays open, so assembly can be
 * retried on it, or its `close` called.
 *
 * Once it resolves, shut down with `AppServer.close`, which closes the backend too.
 *
 * @throws Error when an option is refused, a consumer's factory throws, or a live bootstrap's availability can't be read
 */
export const create_app_server = async (options: AppServerOptions): Promise<AppServer> => {
	const releases: Array<() => void> = [];
	try {
		return await assemble_app_server(options, releases);
	} catch (error) {
		run_releases(releases, options.backend.deps.log, 'a failed assembly');
		throw error;
	}
};

/**
 * Read `auth_cleanup`: `null` for `'off'`, else its `every_ms` and
 * `audit_retention`.
 *
 * @throws Error on anything `AppServerOptions.auth_cleanup` refuses
 */
const parse_auth_cleanup = (
	auth_cleanup: unknown
): { every_ms: number; audit_retention: AuditRetention } | null => {
	if (auth_cleanup === 'off') return null;
	const fields: Record<string, unknown> | null =
		typeof auth_cleanup === 'object' && auth_cleanup !== null
			? (auth_cleanup as Record<string, unknown>)
			: null;
	const every_ms = fields && Object.hasOwn(fields, 'every_ms') ? fields.every_ms : undefined;
	const audit_retention =
		fields && Object.hasOwn(fields, 'audit_retention') ? fields.audit_retention : undefined;
	if (
		typeof every_ms === 'number' &&
		Number.isFinite(every_ms) &&
		every_ms > 0 &&
		every_ms <= PERIODIC_INTERVAL_MS_MAX &&
		audit_retention_is_valid(audit_retention)
	) {
		return { every_ms, audit_retention };
	}
	throw new Error(
		`create_app_server: auth_cleanup must be 'off' or {every_ms, audit_retention} with every_ms a positive finite number of ms no greater than ${PERIODIC_INTERVAL_MS_MAX} and audit_retention {failure_days, success_days}, each an integer of days from 1 to ${AUDIT_RETENTION_MAX_DAYS}, got ${
			typeof auth_cleanup === 'object' && auth_cleanup !== null
				? JSON.stringify(auth_cleanup, (_key, value: unknown) =>
						typeof value === 'number' && !Number.isFinite(value) ? String(value) : value
					)
				: String(auth_cleanup)
		}`
	);
};

/**
 * Run `releases` last-first and empty it. Each runs in its own `try`, so one
 * that throws is logged and the rest still run.
 */
const run_releases = (releases: Array<() => void>, log: Logger, during: string): void => {
	for (const release of releases.splice(0).reverse()) {
		try {
			release();
		} catch (error) {
			log.error(`create_app_server: a release during ${during} failed:`, error);
		}
	}
};

/**
 * The body of `create_app_server`. Every acquisition that outlives assembly, but the auth
 * cleanup, pushes its release onto `releases` as it happens, so a throw at any later step
 * unwinds what was acquired. The cleanup starts last, with nothing after it that can throw.
 */
const assemble_app_server = async (
	options: AppServerOptions,
	releases: Array<() => void>
): Promise<AppServer> => {
	const { backend } = options;
	const { deps } = backend;
	const { log } = deps;

	// option checks first, before anything is acquired
	if (!is_cookie_name(options.session_cookie_name)) {
		// the cookie formatter throws on such a name, so every login would fail:
		// refused at boot instead
		throw new Error(
			`create_app_server: session cookie name ${JSON.stringify(
				options.session_cookie_name
			)} is not an RFC 6265 cookie-name`
		);
	}
	if (!options.session_cookie_name.startsWith(HOST_COOKIE_PREFIX)) {
		// a `__Host-` cookie can't be set or shadowed by another host, a sibling
		// subdomain included; the attributes the spine writes always qualify
		throw new Error(
			`create_app_server: session cookie name ${JSON.stringify(
				options.session_cookie_name
			)} must start with ${JSON.stringify(HOST_COOKIE_PREFIX)}: the session cookie is host-only (Secure, Path=/, no Domain)`
		);
	}
	if (options.allowed_origins.length === 0) {
		throw new Error(
			'create_app_server: allowed_origins is empty — list at least one origin pattern ' +
				'(an empty list refuses every browser request)'
		);
	}
	const host_gate = options.host_gate ?? true;
	const wildcards = admit_origin_wildcards(
		options.allowed_origins,
		options.allow_origin_wildcards ?? false,
		ALLOWED_ORIGINS_VAR,
		{ host_gate }
	);
	if (!wildcards.ok) throw new Error(`create_app_server: ${wildcards.message}`);
	for (const { entry, warning } of wildcards.wildcards) {
		log.warn(`${ALLOWED_ORIGINS_VAR}: ${warning} (origin ${entry})`);
	}
	// body size limit — rejects oversized payloads before auth/validation; the
	// middleware throws on a cap that is not a safe integer 0 or more. A spec,
	// so the surface and each route's error map declare its 413 and 400.
	const body_limit_spec: MiddlewareSpec | null =
		options.max_body_size === null
			? null
			: create_body_limit_middleware_spec(options.max_body_size ?? DEFAULT_BODY_LIMIT_BYTES);
	// fail loud: a body cap whose one body can't fit the process's in-flight
	// budget would answer such a body 503 even on an idle server. No cap
	// (`max_body_size: null`) is its own diagnostic.
	if (options.max_body_size != null) {
		assert_inbound_cap_fits_process_budget(
			options.max_body_size,
			'create_app_server: max_body_size'
		);
	}
	// the process's in-flight budget on inbound JSON — one per server, shared
	// by every route and WebSocket endpoint it mounts (`http/inbound_budget.ts`)
	const inbound_budget = new InboundBytesBudget();

	const shutdown_drain_timeout_ms =
		options.shutdown_drain_timeout_ms ?? DEFAULT_SHUTDOWN_DRAIN_TIMEOUT_MS;
	if (!(shutdown_drain_timeout_ms > 0 && Number.isFinite(shutdown_drain_timeout_ms))) {
		throw new Error(
			`create_app_server: shutdown_drain_timeout_ms must be a positive number of ms, got ${shutdown_drain_timeout_ms}`
		);
	}
	// the schedule starts last, so its interval is refused here, before
	// anything is acquired — as the Rust backend build refuses a zero `Every`
	// first.
	const auth_cleanup_schedule = parse_auth_cleanup(options.auth_cleanup);

	// Rate limiters — the ones built here are the server's to dispose, on
	// close or when assembly fails.
	const {
		mode: rate_limiter_mode,
		limiters: rate_limiters,
		built: built_rate_limiters
	} = resolve_rate_limiters(options);
	for (const limiter of built_rate_limiters) {
		releases.push(() => limiter.dispose());
	}
	const {
		bootstrap_ip_rate_limiter,
		action_ip_rate_limiter,
		action_account_rate_limiter,
		action_mutation_rate_limiter
	} = rate_limiters;
	const { limiters: action_method_rate_limiters, built: built_method_rate_limiters } =
		resolve_action_method_rate_limiters(options.action_method_rate_limits, rate_limiter_mode);
	for (const limiter of built_method_rate_limiters) {
		releases.push(() => limiter.dispose());
	}

	// Factory-managed audit SSE — registers a listener on the bound emitter
	// so SSE fan-out runs alongside the consumer's `on_audit_event`
	// without rebuilding `AppDeps`, and adds the registry to the backend's
	// closer so revocations close its streams. The closer membership is added
	// here rather than through `create_audit_log_sse`'s option, so its remover
	// is the server's.
	const audit_sse: AuditLogSse | null = options.audit_log_sse
		? create_audit_log_sse({
				log,
				...(typeof options.audit_log_sse === 'object'
					? { keep_alive_ms: options.audit_log_sse.keep_alive_ms }
					: null),
				connection_closer: null
			})
		: null;
	if (audit_sse) {
		releases.push(deps.connection_closer.add(create_sse_connection_closer(audit_sse.registry)));
		releases.push(deps.audit.add_listener(audit_sse.on_audit_event));
	}

	// Host gate — after the body cap, ahead of the origin check, as on the Rust stack
	const host_spec: MiddlewareSpec | null = host_gate
		? create_host_gate_middleware_spec({ allowed_origins: options.allowed_origins, log })
		: null;

	// Proxy middleware
	const proxy_spec = create_proxy_middleware_spec({ ...options.proxy, log });

	// Auth middleware
	const auth_middleware = await create_auth_middleware_specs(deps, {
		allowed_origins: options.allowed_origins,
		session_cookie_name: options.session_cookie_name,
		daemon_token_state: options.daemon_token_state,
		origin_carve_outs: options.origin_carve_outs
	});
	const stack_specs: Array<MiddlewareSpec> = [
		...(host_spec ? [host_spec] : []),
		proxy_spec,
		...auth_middleware
	];

	// The daemon-token keeper, after the migrations and before the bootstrap
	// check, as the Rust spine's boot runs `resolve_keeper_into`: a live
	// bootstrap sets it on a fresh database once it commits, and this covers
	// one already bootstrapped. Best-effort, as there: a failed read warns
	// (the same message as the Rust twin's) and leaves it unset, and a
	// keeper-less state authenticates no daemon token.
	const daemon_token_state = options.daemon_token_state;
	if (daemon_token_state && daemon_token_state.keeper_account_id === null) {
		try {
			const keeper_account_id = await resolve_keeper_account_id(deps);
			if (keeper_account_id !== null) {
				daemon_token_state.keeper_account_id = keeper_account_id;
				log.info('daemon token: keeper account resolved', { account_id: keeper_account_id });
			}
		} catch (error) {
			log.warn('daemon token: resolving the keeper account failed', error);
		}
	}

	await warn_on_missing_keeper(deps);

	const bootstrap_status: BootstrapStatus =
		options.bootstrap?.mode === 'live'
			? {
					available: await is_bootstrap_available(deps, {
						token_store: options.bootstrap.token_store
					})
				}
			: { available: false };

	// The context the consumer's route and endpoint factories run against
	const context: AppServerContext = {
		deps,
		backend,
		bootstrap_status,
		session_cookie_name: options.session_cookie_name,
		...rate_limiters,
		action_method_rate_limiters,
		audit_sse,
		inbound_budget
	};

	// Bootstrap routes — mounted for 'surface_only' and 'live'; omitted for
	// 'disabled' / undefined. The route handler short-circuits to 403 when
	// `bootstrap_status.available === false`, which is the steady state for
	// 'surface_only' and the post-bootstrap state for 'live'.
	const bootstrap =
		options.bootstrap && options.bootstrap.mode !== 'disabled'
			? {
					route_prefix: options.bootstrap.route_prefix ?? '/api/account',
					routes: create_bootstrap_route_specs(deps, {
						session_cookie_name: options.session_cookie_name,
						bootstrap_status,
						token_store: options.bootstrap.mode === 'live' ? options.bootstrap.token_store : null,
						// a successful bootstrap sets its keeper here, after its commit
						daemon_token_state: options.daemon_token_state ?? null,
						bootstrap_ip_rate_limiter
					})
				}
			: null;

	// Routes, middleware list and surface — shared with the test surface
	// (`create_test_app_surface_spec`), so the two can't drift. The surface
	// route, when mounted, serves the surface generated here.
	const {
		route_specs,
		middleware_specs,
		rpc_endpoints: resolved_rpc_endpoints,
		ws_endpoints: resolved_ws_endpoints,
		surface_spec
	} = assemble_app_surface({
		context,
		create_route_specs: options.create_route_specs,
		bootstrap,
		rpc_endpoints: options.rpc_endpoints,
		ws_endpoints: options.ws_endpoints,
		allowed_origins: options.allowed_origins,
		surface_route: options.surface_route ?? false,
		stack_specs,
		transform_middleware: options.transform_middleware,
		body_limit_spec,
		post_route_middleware: options.post_route_middleware,
		env_schema: options.env_schema,
		event_specs: options.event_specs
	});

	// Every per-method budget names a mounted method whose class keys it
	assert_action_method_rate_limits_mounted(options.action_method_rate_limits, [
		...(resolved_rpc_endpoints ?? []).flatMap((endpoint) => endpoint.actions.map((a) => a.spec)),
		...(resolved_ws_endpoints ?? []).flatMap((endpoint) => endpoint.actions.map((a) => a.spec))
	]);

	// The WS endpoints to mount and the adapter helper they need — null when
	// none resolve. The mount runs after `apply_route_specs` below, since
	// `register_action_ws` mutates the live Hono `app`; the endpoints were
	// resolved above, so the mount and the surface read the same values.
	let ws_mount: {
		endpoints: Array<ResolvedWsEndpointSpec>;
		upgrade_websocket: UpgradeWebSocket;
	} | null = null;
	if (resolved_ws_endpoints?.length) {
		const upgrade_websocket = options.upgrade_websocket;
		if (upgrade_websocket === undefined) {
			throw new Error(
				'create_app_server: ws_endpoints resolved non-empty but upgrade_websocket is missing. ' +
					"Pass the Hono adapter's upgradeWebSocket helper."
			);
		}
		ws_mount = { endpoints: resolved_ws_endpoints, upgrade_websocket };
	}

	// The one revocation listener, registered when a WS endpoint or the audit
	// stream is mounted — on the backend's closer, so it reaches every member:
	// each WS connection registry the mount below adds, the audit stream registry, and any
	// the consumer added by hand. After the audit stream's listener, so a
	// revocation's row reaches the stream before the guard can close it.
	if (audit_sse || ws_mount) {
		releases.push(deps.audit.add_listener(create_revocation_guard(deps.connection_closer, log)));
	}

	// WS path checks — pure data, so they run before anything mounts.
	// `register_action_ws` mounts a `GET path` upgrade route: a duplicate
	// path, or one a `RouteSpec` already registered as `GET path`, would be
	// silently shadowed, since Hono runs the first one registered. An
	// endpoint's own empty `allowed_origins` would refuse every browser upgrade.
	if (ws_mount) {
		const route_spec_get_paths: Set<string> = new Set();
		for (const r of route_specs) {
			if (r.method === 'GET') route_spec_get_paths.add(r.path);
		}
		const seen_paths: Set<string> = new Set();
		for (const endpoint of ws_mount.endpoints) {
			if (seen_paths.has(endpoint.path)) {
				throw new Error(`create_app_server: duplicate ws_endpoints path: ${endpoint.path}`);
			}
			if (route_spec_get_paths.has(endpoint.path)) {
				throw new Error(
					`create_app_server: ws_endpoints path collides with a GET RouteSpec: ${endpoint.path}`
				);
			}
			if (endpoint.allowed_origins.length === 0) {
				throw new Error(
					`create_app_server: ws_endpoints allowed_origins is empty for ${endpoint.path} — ` +
						'list at least one origin pattern, or omit it to take the server list ' +
						'(an empty list refuses every browser upgrade)'
				);
			}
			// an endpoint's own list gets the server list's wildcard check (one
			// that took the server list was checked above)
			if (endpoint.allowed_origins !== options.allowed_origins) {
				const label = `ws_endpoints allowed_origins for ${endpoint.path}`;
				// the host gate reads the server list, not this one
				const endpoint_wildcards = admit_origin_wildcards(
					endpoint.allowed_origins,
					options.allow_origin_wildcards ?? false,
					label,
					{ host_gate: false }
				);
				if (!endpoint_wildcards.ok) {
					throw new Error(`create_app_server: ${endpoint_wildcards.message}`);
				}
				for (const { entry, warning } of endpoint_wildcards.wildcards) {
					log.warn(`${label}: ${warning} (origin ${entry})`);
				}
			}
			seen_paths.add(endpoint.path);
		}
	}

	// Config-level diagnostics (concatenated after spec-level from generate_app_surface)
	const config_diagnostics = collect_config_diagnostics({
		rate_limiter_mode,
		rate_limiters,
		max_body_size: options.max_body_size
	});
	if (config_diagnostics.length) {
		surface_spec.surface.diagnostics = [...surface_spec.surface.diagnostics, ...config_diagnostics];
	}

	log_startup_summary(surface_spec.surface, log, options.env_values);

	// Hono app assembly, routing on the raw path: nothing is percent-decoded
	// before the router, so every path-keyed layer reads the spelling it matched
	const app = new Hono({ getPath: get_request_path });
	// A throw that escapes every route catch — a credential leg's failed read
	// above all — answers here.
	app.onError(create_app_error_handler(log));

	// DEV only, and outermost, so it sees what every layer answers: logs a JSON
	// error at a status its route's error map doesn't declare, or off its schema
	const dev_route_error_check = create_dev_route_error_check({
		route_specs,
		route_error_maps: surface_spec.route_error_maps,
		log
	});
	if (dev_route_error_check) app.use('*', dev_route_error_check);
	// DEV only, beside it: logs a response that does not lead with the
	// `Set-Cookie` line the session middleware put on the context — one built
	// past the context, by a layer the route system doesn't own
	const dev_set_cookie_check = create_dev_set_cookie_check({ log });
	if (dev_set_cookie_check) app.use('*', dev_set_cookie_check);

	// Both side-effect queues (`http/pending_effects.ts`) drain here, after the handler and
	// any wrapping transaction, through the flush the WS dispatcher shares. Awaited only
	// under `await_pending_effects`.
	const on_effect_error = options.on_effect_error;
	// Every request, HTTP and WS, is held on the backend's tracker from
	// acceptance until its handler has returned and its flush settled — what
	// shutdown waits on before the database closes. The WS endpoints mounted
	// below hold their messages there too. Through this server's own view, so
	// its shutdown refuses what arrives after it starts draining and leaves
	// the backend's tracker open for a later server.
	const request_tracker = create_request_tracker_view(deps.request_tracker);
	app.use('*', async (c, next) => {
		const accepted = request_tracker.accept();
		// the server is shutting down: refused, never run against a closing
		// database — the shape of a failed pool checkout (`app_error_handler.ts`)
		if (!accepted) return c.json({ error: ERROR_SERVICE_UNAVAILABLE }, 503);
		c.set('pending_effects', []);
		c.set('post_commit_effects', []);
		let flushed: Promise<void> | null = null;
		try {
			await next();
		} finally {
			const eager = c.var.pending_effects;
			const deferred = c.var.post_commit_effects;
			if (eager.length || deferred.length) {
				const error_ctx: EffectErrorContext = {
					transport: 'http',
					method: c.req.method,
					path: c.req.path
				};
				flushed = flush_request_effects(
					eager,
					deferred,
					log,
					on_effect_error ? (reason) => on_effect_error(reason, error_ctx) : undefined
				);
			} else {
				// nothing to flush, but the handler is over all the same: an
				// unawaited fence must see it (`is_post_commit_effects_sealed`)
				seal_post_commit_effects(deferred);
			}
			accepted.finish(flushed);
			if (flushed && options.await_pending_effects) await flushed;
		}
		return;
	});

	if (log.level !== 'off') {
		// the path without its query, which holds a `GET`'s params: a search term, an
		// email. A URL has no space, so the query ends at the first one
		app.use(logger((msg) => log.info(msg.replace(/\?[^ ]*/, ''))));
	}

	// ahead of the body limit, which charges a body it buffers;
	// `apply_route_specs` finds the request already bound
	app.use('*', async (c, next) => {
		const release = bind_inbound_json_budget(c.req.raw, inbound_budget);
		try {
			await next();
		} finally {
			release();
		}
	});

	// body size limit, built with the option checks above
	if (body_limit_spec) {
		apply_middleware_specs(app, [body_limit_spec]);
	}

	apply_middleware_specs(app, middleware_specs);
	const authorize = create_fuz_authorization_handler({ db: deps.db }, log);
	const record_role_snapshot_refusal = create_role_snapshot_refusal_recorder(deps.audit);
	apply_route_specs(app, route_specs, fuz_auth_guard_resolver, log, deps.db, {
		authorize,
		open_sse: create_sse_stream,
		inbound_budget,
		record_role_snapshot_refusal
	});

	// WS endpoints — after `apply_route_specs`, and ahead of `post_route_middleware` and
	// static serving
	const mounted_ws_endpoints: Record<string, ConnectionRegistry> = {};
	if (ws_mount) {
		const { upgrade_websocket } = ws_mount;
		for (const endpoint of ws_mount.endpoints) {
			const { registry: endpoint_registry } = register_action_ws({
				app,
				path: endpoint.path,
				upgradeWebSocket: upgrade_websocket,
				allowed_origins: endpoint.allowed_origins,
				db: deps.db,
				actions: endpoint.actions,
				registry: endpoint.registry,
				// added below instead, so the remover is the server's
				connection_closer: null,
				max_connections_per_account: endpoint.max_connections_per_account,
				outbound_queue_bytes: endpoint.outbound_queue_bytes,
				receive_timeout: endpoint.receive_timeout,
				max_message_bytes: endpoint.max_message_bytes,
				inbound_budget,
				on_socket_open: endpoint.on_socket_open,
				on_socket_close: endpoint.on_socket_close,
				log,
				required_roles: endpoint.required_roles,
				action_ip_rate_limiter,
				action_account_rate_limiter,
				action_mutation_rate_limiter,
				action_method_rate_limiters,
				notification_sender: deps.notification_sender,
				record_role_snapshot_refusal,
				on_effect_error,
				request_tracker
			});
			mounted_ws_endpoints[endpoint.path] = endpoint_registry;
			// every revocation's close — the handlers' and the guard's — reaches
			// this registry
			releases.push(deps.connection_closer.add(endpoint_registry));
			// and so does every action's notification, from either transport; a
			// registry two endpoints share is one member, so no socket hears a
			// notification twice
			releases.push(deps.notification_sender.add(endpoint_registry));
		}
	}

	// Post-route middleware (before static serving)
	if (options.post_route_middleware) {
		apply_middleware_specs(app, options.post_route_middleware);
	}

	// Static file serving
	if (options.static_serving) {
		const { serve_static, root, spa_fallback, is_spa_route } = options.static_serving;
		for (const mw of create_static_middleware(serve_static, { root, spa_fallback, is_spa_route })) {
			app.use('/*', mw);
		}
	}

	// What nothing answers: a 405 or a 404, read from the app's own router
	app.notFound(create_unmatched_route_handler(app.router));

	// Auth cleanup — last: nothing after it can throw, so a failed assembly
	// never leaves a schedule running, and its interval was checked with the
	// other options, so it cannot throw either. Its closes go through
	// `deps.connection_closer`, which the mounts above have filled.
	const auth_cleanup =
		auth_cleanup_schedule === null
			? null
			: start_auth_cleanup(deps, {
					interval_ms: auth_cleanup_schedule.every_ms,
					audit_retention: auth_cleanup_schedule.audit_retention
				});

	// One shutdown, shared by every call — see `AppServer.close` for the order.
	let closing: Promise<ShutdownDrainGivenUp> | null = null;
	const shutdown = async (): Promise<ShutdownDrainGivenUp> => {
		// the schedule first: no pass starts from here, and the one in progress
		// is waited for in the drain below, under its bound
		const upkeep = auth_cleanup ? [auth_cleanup.stop()] : [];
		// then the connections, so none outlives the server — a failure here
		// must not keep the database open
		try {
			deps.connection_closer.close_all_connections();
		} catch (error) {
			log.error('create_app_server: closing live connections on shutdown failed:', error);
		}
		// then the work still in flight, up to the bound. The Rust drain differs for a
		// WS message (`RequestTracker`)
		request_tracker.close();
		const given_up = await drain_effects_on_shutdown(
			request_tracker,
			deps.audit,
			upkeep,
			shutdown_drain_timeout_ms,
			log
		);
		// then what assembly acquired — the audit listeners and closer members
		// this server added, and the limiters it built
		run_releases(releases, log, 'shutdown');
		await backend.close();
		return given_up;
	};

	return {
		app,
		surface_spec,
		bootstrap_status,
		migration_results: backend.migration_results,
		audit_sse,
		ws_endpoints: mounted_ws_endpoints,
		close: () => (closing ??= shutdown())
	};
};
