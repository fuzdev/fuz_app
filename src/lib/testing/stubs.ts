import './assert_dev_env.ts';

/**
 * Stub factories for auth surface testing.
 *
 * A throwing stub is for a dep a test must not reach, and a no-op stub for one it
 * reaches without caring what comes back.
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
import {
	AUTH_MIDDLEWARE_PATH,
	ORIGIN_MIDDLEWARE_PATH,
	assert_origin_carve_outs_valid,
	freeze_origin_carve_outs
} from '../auth/middleware.ts';
import { create_request_tracker } from '../http/pending_effects.ts';

/**
 * Create a stub that throws when a property is read, naming the stub and the
 * property, for a dep a test must never reach.
 *
 * These don't throw: symbols, `then`, `constructor` and `$$typeof` read
 * `undefined`, and the stub serializes to `"[throwing_stub:label]"`. Neither does
 * an `in` check or `Object.keys`.
 *
 * @param label - names the stub in its errors (e.g. `'keyring'`, `'db'`)
 */
export const create_throwing_stub = <T = any>(label: string): T =>
	new Proxy({} as any, {
		get: (_target, prop) => {
			if (
				typeof prop === 'symbol' ||
				prop === 'then' ||
				prop === 'constructor' ||
				prop === '$$typeof'
			)
				return undefined;
			// a throw here would crash an assertion diff that contains the stub
			if (prop === 'toJSON') return () => `[throwing_stub:${label}]`;
			throw new Error(
				`Throwing stub '${label}' — unexpected access to '${prop}'. ` +
					`This dep should not be reached in this test.`
			);
		}
	}) as T;

/**
 * Create a stub whose properties read as async functions that resolve
 * `undefined`, for a dep a test reaches without caring what it returns.
 *
 * It can't tell a method from a plain property, so pass a property that isn't an
 * async method (a string, a count, a method called without `await`) in
 * `overrides`. Symbols and `then` read `undefined`, so awaiting the stub doesn't
 * treat it as a thenable, and it serializes to `"[noop_stub:label]"`.
 *
 * @param label - names the stub where it is serialized
 * @param overrides - the properties to answer with (e.g. `{sign: ...}` on a keyring)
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

/** A shared throwing stub (`create_throwing_stub`), for a dep a test must never reach. */
export const stub: any = create_throwing_stub('stub');

/**
 * Create a `Db` with no database behind it. Every query answers with no rows, so a
 * handler that only reads can run on as though its tables were empty, rather than
 * failing the test. An `INSERT … RETURNING` answers none either, and a query that
 * needs its row throws. Use a real database (`create_describe_db`) where a query's
 * answer matters.
 *
 * `transaction` runs its callback with another stub, which reads as a transaction
 * (`Db.in_transaction`) and refuses a nested one, as in production.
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
 * throws when it is run.
 *
 * @param shape - the route minus its handler (`define_route_shape`)
 */
export const stub_route_spec = (shape: RouteShape): RouteSpec =>
	// a handler that never returns fits any route, so the shape's own types are not needed
	attach_route_handler(shape as RouteShape<[]>, () => {
		throw new Error(
			`stub_route_spec: ${shape.method} ${shape.path} is surface-only, its handler never runs`
		);
	});

/** Pass-through middleware. */
export const stub_mw = async (_c: any, next: any): Promise<void> => next();

/**
 * Build a no-op `AuditEmitter` for tests that don't assert on audit fan-out.
 *
 * Its `add_listener` throws, since a listener would never fire. Use
 * `create_recording_audit_emitter` to accept one or to read what was emitted, and
 * `create_audit_emitter`, which `create_test_app` uses by default, to write rows
 * and call listeners.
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
 * Build an `AuditLogSse` that broadcasts nothing: its `on_audit_event` does
 * nothing, and its `registry` is a fresh `SseRegistry`. `create_audit_log_sse`
 * builds a real one.
 */
export const create_stub_audit_sse = (): AuditLogSse => {
	const registry = new SseRegistry<SseNotification>({
		max_per_scope: AUDIT_LOG_SSE_MAX_PER_SCOPE
	});
	return {
		log: new Logger('test:audit_sse', { level: 'off' }),
		on_audit_event: () => {},
		registry
	};
};

/**
 * Create fresh stub `AppDeps` for auth surface testing: a silent log, a
 * `create_stub_db` database, a keyring and password whose methods resolve
 * `undefined`, except the keyring's `sign`, which resolves a string, and a
 * `create_test_audit_emitter` audit, which refuses listeners.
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

export interface CreateStubAppBackendOptions {
	/** @default create_stub_app_deps() */
	deps?: AppDeps;
	/** Does nothing by default. */
	close?: () => Promise<void>;
}

/**
 * Create a stub `AppBackend` with no database behind it — no migration
 * results, and a `close` that does nothing unless one is passed. For
 * assembling a server (`create_app_server`) in tests that never reach the
 * database; one whose `close` does nothing can host server after server.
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
 *
 * @throws Error on an origin carve-out `assert_origin_carve_outs_valid` refuses
 */
export const create_stub_api_middleware = (options?: {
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
 * Create a stub `AppServerContext` for attack surface testing, over a fresh
 * `create_stub_app_backend`: every rate limiter is `null`, and bootstrap reads as
 * unavailable.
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

export interface CreateTestAppSurfaceSpecOptions {
	session_cookie_name: string;
	/** The app's route factory, called once with a stub context (`create_stub_app_server_context`). */
	create_route_specs: (ctx: AppServerContext) => Array<RouteSpec>;
	/** @default BaseServerEnv */
	env_schema?: AnySchema;
	event_specs?: ReadonlyArray<EventSpec>;
	/**
	 * RPC endpoint specs, or a factory of them, called once with the stub
	 * context. Pass the value `create_app_server` gets.
	 */
	rpc_endpoints?: Array<RpcEndpointSpec> | ((ctx: AppServerContext) => Array<RpcEndpointSpec>);
	/**
	 * WebSocket endpoint specs, or a factory of them, called once with the stub
	 * context. Pass the value `create_app_server` gets. Nothing is mounted, so no
	 * `upgrade_websocket` is needed.
	 */
	ws_endpoints?:
		ReadonlyArray<WsEndpointSpec> | ((ctx: AppServerContext) => ReadonlyArray<WsEndpointSpec>);
	/**
	 * The server's `AppServerOptions.allowed_origins`, read only as the default for a
	 * `ws_endpoints` spec that declares none. Such a spec throws without it.
	 */
	allowed_origins?: ReadonlyArray<RegExp>;
	/**
	 * As `AppServerOptions.transform_middleware`, over copies of the stub specs: the
	 * host gate (unless `host_gate` is `false`), `trusted_proxy`, then the auth stack.
	 */
	transform_middleware?: (specs: Array<MiddlewareSpec>) => Array<MiddlewareSpec>;
	/**
	 * The origin check's carve-outs — `AppServerOptions.origin_carve_outs`.
	 * Recorded on the stub origin spec, so the surface leaves the check's `403`
	 * off the carved-out routes as the live server's does. An invalid one throws,
	 * as in `create_app_server` (`assert_origin_carve_outs_valid`).
	 */
	origin_carve_outs?: ReadonlyArray<MiddlewareCarveOut>;
	/**
	 * Symmetric with `AppServerOptions.bootstrap`. `'surface_only'` and `'live'`
	 * both list the bootstrap route under `route_prefix`, and a `token_store` is
	 * ignored. Without it, or with `'disabled'`, there is no route.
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
	 * body limit's spec, as it does on the live server. Any other value, or none,
	 * lists it.
	 */
	max_body_size?: number | null;
	/**
	 * Symmetric with `AppServerOptions.audit_log_sse` — when set, the context's
	 * `audit_sse` is a stub stream (`create_stub_audit_sse`), so
	 * `require_audit_sse` passes in `create_route_specs`, and the surface lists
	 * the audit event specs as the live server's does.
	 */
	audit_log_sse?: AppServerOptions['audit_log_sse'];
	/**
	 * Symmetric with `AppServerOptions.post_route_middleware` — listed in the
	 * surface after the auth stack, as the live server lists it.
	 */
	post_route_middleware?: ReadonlyArray<MiddlewareSpec>;
	/**
	 * Symmetric with `AppServerOptions.host_gate` — `false` leaves out the host
	 * gate's spec, so the stub surface matches a server built without it.
	 *
	 * @default true
	 */
	host_gate?: boolean;
}

/**
 * Create the `AppSurfaceSpec` the standard suites read their schemas from, in
 * process and cross-process.
 *
 * Assembles through `assemble_app_surface`, the function `create_app_server`
 * assembles its routes, middleware list and surface with, so the route order,
 * the middleware list, the event specs and that function's refusals are the live
 * server's. What runs differs: the stack's middleware passes every request
 * through, the bootstrap route answers `stub_handler`'s 200, and the context is
 * `create_stub_app_server_context`'s, with a stub audit stream when
 * `audit_log_sse` is set.
 *
 * Not reproduced: the server's own option checks (such as the session cookie
 * name's), its config diagnostics (disabled rate limiters or body limit), and its
 * WS mount checks.
 *
 * @throws Error on what `assemble_app_surface` or `assert_origin_carve_outs_valid`
 *   refuses, such as an endpoint outside `AUTH_MIDDLEWARE_PATH`, or a
 *   `ws_endpoints` spec with no `allowed_origins` when the option is omitted too
 */
export const create_test_app_surface_spec = (
	options: CreateTestAppSurfaceSpecOptions
): AppSurfaceSpec => {
	const audit_sse = options.audit_log_sse ? create_stub_audit_sse() : null;
	const ctx = create_stub_app_server_context(options.session_cookie_name, audit_sse);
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
		// a stub stands in for the live handler, so the cross-process consumers
		// of this module don't import what it needs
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
