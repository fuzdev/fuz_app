import './assert_dev_env.ts';

/**
 * Stub factories for auth surface testing.
 *
 * Provides throwing stubs (catch unexpected access), no-op stubs (allow access
 * without side effects), and pre-built bundles for `AppDeps`.
 *
 * @module
 */

import { InboundBytesBudget } from '../http/inbound_budget.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import type { AnySchema } from '@fuzdev/fuz_schema/schema.ts';

import type { MiddlewareCarveOut, MiddlewareSpec } from '../http/middleware_spec.ts';
import { REST_FORBIDDEN_ORIGIN } from '../http/error_schemas.ts';
import { body_limit_middleware_shape } from '../http/body_limit_schema.ts';
import { host_gate_middleware_shape } from '../http/host.ts';
import type { AppDeps } from '../auth/deps.ts';
import type { AuditEmitter } from '../auth/audit_emitter.ts';
import { create_realtime_closer } from '../actions/connection_closer.ts';
import { create_realtime_notification_sender } from '../actions/notification_sender.ts';
import type { AppServerOptions, BootstrapServerOptions } from '../server/app_server.ts';
import { assemble_app_surface } from '../server/app_surface_assembly.ts';
import type { AppServerContext } from '../server/app_server_context.ts';
import type { AppBackend } from '../server/app_backend.ts';
import { Db, no_nested_transaction } from '../db/db.ts';
import { attach_route_handler, type RouteShape, type RouteSpec } from '../http/route_spec.ts';
import { route_raw, type RouteRaw } from '../http/route_result.ts';
import { bootstrap_route_shape } from '../auth/bootstrap_route_schema.ts';
import { type AppSurfaceSpec, type RpcEndpointSpec } from '../http/surface.ts';
import type { WsEndpointSpec } from '../actions/ws_endpoint_spec.ts';
import type { EventSpec, SseNotification } from '../realtime/sse.ts';
import { AUDIT_LOG_SSE_MAX_PER_SCOPE, type AuditLogSse } from '../realtime/audit_log_sse.ts';
import { SseRegistry } from '../realtime/sse_registry.ts';
import { ROLE_ADMIN } from '../auth/role_schema.ts';
import {
	AUTH_MIDDLEWARE_PATH,
	ORIGIN_MIDDLEWARE_PATH,
	assert_origin_carve_outs_valid,
	freeze_origin_carve_outs
} from '../auth/middleware.ts';
import { create_request_tracker } from '../http/pending_effects.ts';

/**
 * Create a Proxy that throws descriptive errors on any property access or method call.
 *
 * Use for deps that should never be reached during a test. If a test accidentally
 * calls through to a throwing stub, the error message identifies exactly which stub
 * was hit, catching test bugs that would silently pass with `{} as any`.
 *
 * JS-internal probes (`Symbol`, `then`, `constructor`, `$$typeof`) return
 * `undefined` so the proxy doesn't crash framework-level identity checks;
 * `toJSON` returns `"[throwing_stub:label]"` so accidental serialization
 * surfaces the stub's identity in console output rather than silent `"{}"`.
 *
 * @param label - descriptive name for error messages (e.g. `'keyring'`, `'db'`)
 * @throws Error on any non-internal property access, labeled with the stub
 *   name and the offending property.
 */
export const create_throwing_stub = <T = any>(label: string): T =>
	new Proxy({} as any, {
		get: (_target, prop) => {
			// allow JS internals that runtime/test frameworks probe
			if (
				typeof prop === 'symbol' ||
				prop === 'then' ||
				prop === 'constructor' ||
				prop === '$$typeof'
			)
				return undefined;
			// Return a sentinel for JSON serialization so accidental serialization
			// is visible in output (e.g. "[throwing_stub:keyring]") rather than
			// silently producing "{}". Does not throw — avoids crashing vitest
			// assertion diffs and console.log output that contain stubs.
			if (prop === 'toJSON') return () => `[throwing_stub:${label}]`;
			throw new Error(
				`Throwing stub '${label}' — unexpected access to '${prop}'. ` +
					`This dep should not be reached in this test.`
			);
		}
	}) as T;

/**
 * Create a Proxy where every method access returns a no-op async function.
 *
 * Use for deps that may be reached during "correct auth passes guard" tests
 * but whose return values don't matter. Unlike the explicit method listing,
 * this auto-updates when interfaces change.
 *
 * A proxy can't tell a method from a plain property, so every property not in
 * `overrides` reads as a no-op async function — pass a non-function property
 * (a string, a count) in `overrides`. `toJSON` returns `"[noop_stub:label]"`,
 * so a serialized stub names itself, as `create_throwing_stub`'s does.
 *
 * @param label - descriptive name, carried by the stub's serialized form
 * @param overrides - explicit properties to set (e.g. `{sign: ...}` on a keyring)
 */
export const create_noop_stub = <T = any>(label: string, overrides?: Record<string, unknown>): T =>
	new Proxy({ ...(overrides ?? {}) } as any, {
		get: (target, prop) => {
			if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
			if (prop === 'toJSON') return () => `[noop_stub:${label}]`;
			if (typeof prop === 'symbol' || prop === 'then') return undefined;
			return async () => undefined;
		}
	}) as T;

/** Throwing stub — use for deps that should never be reached. */
export const stub: any = create_throwing_stub('stub');

/**
 * Create a stub `Db` for handler tests that use `apply_route_specs` with declarative transactions.
 *
 * A no-op stub, not a throwing one: every query answers with no rows, so a
 * handler that reaches the database runs on as though its tables were empty
 * rather than failing the test. Use a real database (`create_describe_db`)
 * where a query's answer matters.
 *
 * Returns a real `Db` instance with:
 * - `query` returns empty rows (safety net for unmocked query functions)
 * - `query_one` returns undefined
 * - `transaction(fn)` calls `fn(tx)` with a stub transaction `Db` (no real
 *   transaction): it reads as one (`in_transaction`) and refuses a nested
 *   transaction, as a production transaction `Db` does
 */
export const create_stub_db = (): Db =>
	new Db({
		client: { query: async () => ({ rows: [] }) },
		transaction: async (fn) =>
			fn(
				new Db({
					client: { query: async () => ({ rows: [] }) },
					transaction: no_nested_transaction
				})
			)
	});

/** Stub handler that answers a 200 `stub` text response, as a raw result. */
export const stub_handler = (): RouteRaw =>
	route_raw({ status: 200, headers: { 'Content-Type': 'text/plain;charset=UTF-8' }, body: 'stub' });

/**
 * A route spec for a surface that is described and never served — a
 * backend's routes declared from their shapes: `shape` with a handler that
 * throws when it is run. Its handler is checked against nothing, as it
 * returns nothing.
 *
 * @param shape - the route minus its handler (`define_route_shape`)
 * @returns the spec, for surface generation
 */
export const stub_route_spec = (shape: RouteShape): RouteSpec =>
	// a handler that never returns fits any route, so the shape's own types are not needed
	attach_route_handler(shape as RouteShape<[]>, () => {
		throw new Error(
			`stub_route_spec: ${shape.method} ${shape.path} is surface-only, its handler never runs`
		);
	});

/** Stub middleware that passes through. */
export const stub_mw = async (_c: any, next: any): Promise<void> => next();

/**
 * Build a no-op `AuditEmitter` for tests that don't assert on audit fan-out.
 *
 * `emit` / `emit_role_grant_target` are no-ops; `emit_pool` resolves
 * immediately; `notify` is a no-op; `add_listener` throws, so a test that
 * wires a listener fails loudly instead of silently never firing
 * (`create_recording_audit_emitter` accepts listeners); `listener_count`
 * returns 0; `drain_inflight` resolves immediately, since nothing is ever
 * written, and `inflight_count` returns 0. Tests asserting on
 * real audit-row persistence (or on listener fan-out) build a real emitter
 * via `create_audit_emitter` against a stub or real DB — `create_test_app`
 * already does this on the test backend.
 */
export const create_test_audit_emitter = (): AuditEmitter => ({
	emit: async () => {},
	emit_role_grant_target: async () => {},
	emit_pool: async () => {},
	notify: () => {},
	add_listener: () => {
		throw new Error(
			'create_test_audit_emitter accepts no listeners — use create_recording_audit_emitter'
		);
	},
	listener_count: () => 0,
	drain_inflight: async () => {},
	inflight_count: () => 0
});

/**
 * Build a no-op `AuditLogSse` for tests that wire `audit_sse` into the
 * surface helper but don't assert on SSE fan-out or subscriber state.
 *
 * `on_audit_event` is a no-op, so nothing is broadcast; the
 * `registry` is a fresh `SseRegistry` instance (call sites that
 * inspect `count` or call `.close_*` see a real registry, so writes are
 * isolated per test). Tests that need real SSE plumbing build it via
 * `create_audit_log_sse` against `create_test_app`.
 */
export const create_stub_audit_sse = (): AuditLogSse => {
	const registry = new SseRegistry<SseNotification>({
		max_per_scope: AUDIT_LOG_SSE_MAX_PER_SCOPE
	});
	return {
		log: new Logger('test:audit_sse', { level: 'off' }),
		on_audit_event: () => {},
		registry,
		required_role: ROLE_ADMIN
	};
};

/**
 * Create no-op `AppDeps` for auth surface testing.
 *
 * The `db` is a fresh `create_stub_db()`: a transaction runs its callback,
 * and the pool-level `Db` reads as outside one, so a handler on stub deps
 * runs the path it runs in production.
 */
export const create_stub_app_deps = (): AppDeps => ({
	// `sign` answers a string, as a keyring does, so a route that signs a
	// session cookie on stub deps writes a line
	keyring: create_noop_stub('keyring', {
		sign: async (value: string): Promise<string> => `${value}.stub_signature`
	}),
	password: create_noop_stub('password'),
	db: create_stub_db(),
	log: new Logger('test', { level: 'off' }),
	audit: create_test_audit_emitter(),
	connection_closer: create_realtime_closer(),
	notification_sender: create_realtime_notification_sender(),
	request_tracker: create_request_tracker()
});

/** Options for `create_stub_app_backend`. */
export interface CreateStubAppBackendOptions {
	/** The backend's deps. Default a fresh `create_stub_app_deps()`. */
	deps?: AppDeps;
	/** The backend's `close`. Default one that does nothing. */
	close?: () => Promise<void>;
}

/**
 * Create a stub `AppBackend` with no database behind it — no migration
 * results, and a `close` that does nothing unless one is passed. For
 * assembling a server (`create_app_server`) in tests that never reach the
 * database; one whose `close` does nothing can host server after server.
 *
 * @param options - the deps and `close` to use in place of the defaults
 */
export const create_stub_app_backend = (options?: CreateStubAppBackendOptions): AppBackend => ({
	db_type: 'pglet-memory',
	db_name: 'test',
	migration_results: [],
	close: options?.close ?? (async () => {}),
	deps: options?.deps ?? create_stub_app_deps()
});

/** A fresh pass-through middleware — a distinct handler per call, unlike the shared `stub_mw`. */
const create_stub_mw = (): MiddlewareSpec['handler'] => async (_c, next) => next();

/**
 * Create the API middleware stub array matching `create_auth_middleware_specs`
 * output — the same names, paths, order, and declared `errors` (the surface
 * merges middleware errors into every route under the path, so a stub that
 * declared more than the real stack would widen the test surface). Like the
 * real factory's, each spec gets its own pass-through handler, so
 * `assert_middleware_stack_mounted` can tell the layers apart by identity.
 */
export const create_stub_api_middleware = (options?: {
	/** Include the daemon_token middleware layer. */
	include_daemon_token?: boolean;
	/** The origin check's carve-outs, as `create_auth_middleware_specs` records them. */
	origin_carve_outs?: ReadonlyArray<MiddlewareCarveOut>;
}): Array<MiddlewareSpec> => {
	const origin_carve_outs = freeze_origin_carve_outs(options?.origin_carve_outs ?? []);
	assert_origin_carve_outs_valid(origin_carve_outs);
	const specs: Array<MiddlewareSpec> = [
		{
			name: 'origin',
			path: ORIGIN_MIDDLEWARE_PATH,
			handler: create_stub_mw(),
			errors: [REST_FORBIDDEN_ORIGIN],
			...(origin_carve_outs.length > 0 && { carve_outs: origin_carve_outs })
		},
		...(options?.include_daemon_token
			? [
					{
						name: 'daemon_token',
						path: AUTH_MIDDLEWARE_PATH,
						handler: create_stub_mw(),
						errors: []
					}
				]
			: []),
		{ name: 'session', path: AUTH_MIDDLEWARE_PATH, handler: create_stub_mw() },
		{ name: 'request_context', path: AUTH_MIDDLEWARE_PATH, handler: create_stub_mw() },
		{
			name: 'bearer_auth',
			path: AUTH_MIDDLEWARE_PATH,
			handler: create_stub_mw(),
			errors: []
		}
	];
	return specs;
};

/**
 * Create a stub `AppServerContext` for attack surface testing.
 *
 * Provides sensible defaults for all fields. Pass `session_cookie_name` since
 * it varies per consumer; other fields use stubs/nulls.
 *
 * @param session_cookie_name - consumer's session cookie name (required — varies per app)
 */
export const create_stub_app_server_context = (
	session_cookie_name: string,
	audit_sse: AuditLogSse | null = null
): AppServerContext => {
	const backend = create_stub_app_backend();
	return {
		deps: backend.deps,
		backend,
		bootstrap_status: { available: false },
		session_cookie_name,
		login_ip_rate_limiter: null,
		signup_ip_rate_limiter: null,
		bootstrap_ip_rate_limiter: null,
		login_account_rate_limiter: null,
		login_success_rate_limiter: null,
		signup_account_rate_limiter: null,
		action_ip_rate_limiter: null,
		action_account_rate_limiter: null,
		action_mutation_rate_limiter: null,
		action_method_rate_limiters: new Map(),
		audit_sse,
		inbound_budget: new InboundBytesBudget()
	};
};

/** Options for `create_test_app_surface_spec`. */
export interface CreateTestAppSurfaceSpecOptions {
	/** The session cookie's name (required — varies per app). */
	session_cookie_name: string;
	/** Consumer's route factory — receives the same `AppServerContext` as production. */
	create_route_specs: (ctx: AppServerContext) => Array<RouteSpec>;
	/** Env schema for surface generation (default: `BaseServerEnv`). */
	env_schema?: AnySchema;
	/** SSE event specs for surface generation. */
	event_specs?: Array<EventSpec>;
	/**
	 * RPC endpoint specs for surface generation.
	 *
	 * Accepts either an array (eager) or a factory
	 * `(ctx: AppServerContext) => Array<RpcEndpointSpec>` — symmetric with
	 * `create_app_server`'s `rpc_endpoints` option, so consumers can pass
	 * the same factory to both entry points. The factory runs once against
	 * the stub `AppServerContext` this helper already builds.
	 */
	rpc_endpoints?: Array<RpcEndpointSpec> | ((ctx: AppServerContext) => Array<RpcEndpointSpec>);
	/**
	 * WebSocket endpoint specs for surface generation. Symmetric with
	 * `create_app_server`'s `ws_endpoints` option — pass the same value
	 * to both entry points so the attack surface tests see the same WS
	 * endpoints production auto-mounts. The factory runs once against
	 * the stub `AppServerContext` this helper already builds. No
	 * `upgrade_websocket` needed — this helper produces an
	 * `AppSurfaceSpec` only, never mounts.
	 */
	ws_endpoints?:
		ReadonlyArray<WsEndpointSpec> | ((ctx: AppServerContext) => ReadonlyArray<WsEndpointSpec>);
	/**
	 * The server's origin allowlist — `AppServerOptions.allowed_origins`.
	 * Read only as the default for a `ws_endpoints` spec that declares no
	 * `allowed_origins`, as `create_app_server` does; required when any spec
	 * omits its own — without it, such a spec throws, since the surface records
	 * the exact patterns the upgrade gate matches.
	 */
	allowed_origins?: ReadonlyArray<RegExp>;
	/**
	 * Transform middleware array — `AppServerOptions.transform_middleware`.
	 * Receives shallow copies of a stub `trusted_proxy` spec (at `'*'`)
	 * followed by the stub auth stack, in a fresh array, as
	 * `create_app_server` passes the real ones. Throws, like
	 * `create_app_server`, if the result doesn't keep each of those specs
	 * mounted once at its original path in its original order
	 * (`assert_middleware_stack_mounted`).
	 */
	transform_middleware?: (specs: Array<MiddlewareSpec>) => Array<MiddlewareSpec>;
	/**
	 * The origin check's carve-outs — `AppServerOptions.origin_carve_outs`.
	 * Recorded on the stub origin spec, so the surface leaves the check's `403`
	 * off the carved-out routes as the live server's does; refused, like
	 * `create_app_server`, when one has no reason or overlaps the auth
	 * middleware's scope.
	 */
	origin_carve_outs?: Array<MiddlewareCarveOut>;
	/**
	 * Bootstrap config — symmetric with `AppServerOptions.bootstrap`. Discriminated
	 * by `mode`: `'disabled'` skips the route (same as omission), `'surface_only'`
	 * mounts the route shape, `'live'` accepts a `token_store` for production
	 * symmetry (surface assembly reads only the shape; the store is a
	 * live-execution concern handled by `create_test_app` → `create_app_server`).
	 *
	 * Surface assembly only reads `route_prefix` (default `'/api/account'`).
	 */
	bootstrap?: BootstrapServerOptions;
	/**
	 * Symmetric with `AppServerOptions.surface_route` — `true` lists the
	 * admin-only `GET /api/surface`, which `create_app_server` mounts only when
	 * opted in. Pass the same value to both entry points so the surface tests
	 * probe the route exactly when the live server serves it.
	 *
	 * @default false
	 */
	surface_route?: boolean;
	/**
	 * List the `daemon_token` middleware layer, as `create_app_server` mounts
	 * it when given a `daemon_token_state`. Pass `true` exactly when the live
	 * server gets one — `create_test_app` always passes one.
	 *
	 * @default false
	 */
	daemon_token?: boolean;
	/**
	 * Symmetric with `AppServerOptions.max_body_size` — `null` leaves out the
	 * body limit's spec, which `create_app_server` mounts ahead of the other
	 * middleware unless the limit is disabled. Only whether it is `null` is
	 * read: the spec's handler here is a stub.
	 */
	max_body_size?: number | null;
	/**
	 * Symmetric with `AppServerOptions.audit_log_sse` — when set, the context's
	 * `audit_sse` is a stub stream (`create_stub_audit_sse`, with `role` as its
	 * `required_role`), so `require_audit_sse` passes in `create_route_specs`,
	 * and the surface lists the audit event specs as the live server's does.
	 */
	audit_log_sse?: AppServerOptions['audit_log_sse'];
	/**
	 * Symmetric with `AppServerOptions.post_route_middleware` — listed in the
	 * surface after the auth stack, as the live server lists it.
	 */
	post_route_middleware?: Array<MiddlewareSpec>;
	/**
	 * Symmetric with `AppServerOptions.host_gate` — `false` leaves out the host
	 * gate's spec, so the stub surface matches a server built without it.
	 * Defaults to `true`.
	 */
	host_gate?: boolean;
}

/**
 * Create an `AppSurfaceSpec` for the standard testing suites.
 *
 * Used by both in-process and cross-process tests as the schema source —
 * the cross-process-ness lives in the transport + per-test fixture, not
 * here. The on-disk `*_attack_surface.json` snapshot is observability
 * (drift detection via `assert_surface_matches_snapshot`); the
 * suites consume the spec object this function returns, not the JSON
 * file.
 *
 * Assembles through `assemble_app_surface`, the function `create_app_server`
 * assembles its routes, middleware list and surface with, so the route order,
 * the middleware list, the event specs and the assembly refusals are the live
 * server's. What differs is only what runs: the middleware and bootstrap
 * handlers are pass-through stubs, and the context is
 * `create_stub_app_server_context`'s (with a stub audit stream when
 * `audit_log_sse` is set). The server's config diagnostics (disabled rate
 * limiters or body limit) and its WS mount checks are not reproduced.
 *
 * @param options - surface spec options, each symmetric with its `AppServerOptions` field
 * @returns the surface spec for the standard suites
 * @throws Error when `assemble_app_surface` refuses the options: an endpoint
 *   path, or a route that reads or mints a credential, outside
 *   `AUTH_MIDDLEWARE_PATH`, a `ws_endpoints` spec with no `allowed_origins`
 *   and no `allowed_origins` option, or a `transform_middleware` that moves,
 *   drops, duplicates, reorders, wraps, or replaces the stub host gate, proxy
 *   or auth spec
 */
export const create_test_app_surface_spec = (
	options: CreateTestAppSurfaceSpecOptions
): AppSurfaceSpec => {
	const audit_sse = options.audit_log_sse
		? {
				...create_stub_audit_sse(),
				...(typeof options.audit_log_sse === 'object' && options.audit_log_sse.role !== undefined
					? { required_role: options.audit_log_sse.role }
					: null)
			}
		: null;
	const ctx = create_stub_app_server_context(options.session_cookie_name, audit_sse);
	// the stack's shape: the host gate at `'*'`, a stub `trusted_proxy` at `'*'`,
	// then the stub auth stack
	const stack_specs: Array<MiddlewareSpec> = [
		...(options.host_gate === false
			? []
			: [{ ...host_gate_middleware_shape, handler: create_stub_mw() }]),
		{ name: 'trusted_proxy', path: '*', handler: create_stub_mw() },
		...create_stub_api_middleware({
			include_daemon_token: options.daemon_token,
			origin_carve_outs: options.origin_carve_outs
		})
	];
	return assemble_app_surface({
		context: ctx,
		create_route_specs: options.create_route_specs,
		// Surface generation reads the route shape only — the live handler never
		// runs here, so a stub stands in for it without pulling the in-process
		// Hono app onto cross-process consumers. Its `available: false` answer
		// is the 403 the surface tests assert on, whatever the mode.
		bootstrap:
			options.bootstrap && options.bootstrap.mode !== 'disabled'
				? {
						route_prefix: options.bootstrap.route_prefix ?? '/api/account',
						routes: [attach_route_handler(bootstrap_route_shape, stub_handler)]
					}
				: null,
		rpc_endpoints: options.rpc_endpoints,
		ws_endpoints: options.ws_endpoints,
		allowed_origins: options.allowed_origins ?? null,
		surface_route: options.surface_route ?? false,
		stack_specs,
		transform_middleware: options.transform_middleware,
		body_limit_spec:
			options.max_body_size === null
				? null
				: { ...body_limit_middleware_shape, handler: create_stub_mw() },
		post_route_middleware: options.post_route_middleware,
		env_schema: options.env_schema,
		event_specs: options.event_specs
	}).surface_spec;
};
