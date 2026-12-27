import './assert_dev_env.ts';

/**
 * Schema-driven SSE route validation test suite.
 *
 * Complements `describe_round_trip_validation` (which skips SSE routes).
 *
 * @module
 */

import { describe, test, beforeAll, afterAll, assert } from 'vitest';
import { parse } from '@fuzdev/fuz_schema/schema.ts';

import type { RouteSpec } from '../http/route_spec.ts';
import type { RouteAuth } from '../http/auth_shape.ts';
import type { AppServerContext } from '../server/app_server_context.ts';
import type { EventSpec, SseNotification } from '../realtime/sse.ts';
import { SSE_CONNECTED_COMMENT } from '../realtime/sse_constants.ts';
import { ROLE_ADMIN } from '../auth/role_schema.ts';
import type { AuditLogEvent } from '../auth/audit_log_schema.ts';
import { create_audit_emitter } from '../auth/audit_emitter.ts';
import type { AuditFactory } from '../server/app_backend.ts';
import {
	create_test_app,
	type SuiteAppOptions,
	type TestApp,
	type TestAccount
} from './test_app.ts';
import { check_db_invariants_after_suite } from './db_invariants.ts';
import { create_default_db_factory, type DbFactory } from './db.ts';
import { init_test_auth_schema } from './app_server.ts';
import { close_after_error } from './close_after_error.ts';
import {
	find_route_spec,
	pick_auth_principal,
	to_principal_headers,
	type AuthPrincipal
} from './integration_helpers.ts';
import {
	rpc_call,
	require_rpc_endpoint_path,
	resolve_rpc_endpoints_for_setup,
	type RpcEndpointsSuiteOption
} from './rpc_helpers.ts';
import type { Db } from '../db/db.ts';
import { account_session_revoke_all_action_spec } from '../auth/account_action_specs.ts';
import { create_sse_frame_reader } from './transports/sse_frame_reader.ts';

export interface SseRouteTestSpec {
	/** Full HTTP path of the SSE endpoint (e.g., `'/api/zap/subscribe'`). */
	path: string;
	/**
	 * Fire an event matching one of the declared `event_specs` that should
	 * reach the open stream. Called after the `: connected` comment is observed.
	 * The triggered frame must be a JSON-serializable `{method, params}` payload.
	 *
	 * `account` is the one whose credential opened the stream, or the keeper on a
	 * public route.
	 */
	trigger: (ctx: { test_app: TestApp; account: TestAccount }) => Promise<void>;
	/**
	 * Event specs to validate the triggered payload against. When omitted,
	 * the payload is only asserted to be well-formed `{method, params}`.
	 */
	event_specs?: ReadonlyArray<EventSpec>;
	/**
	 * Whether to assert the stream closes after `account_session_revoke_all`.
	 * Set `false` for a route whose registry no revocation reaches, neither joined
	 * to the backend's closer nor guarded. Set it too for a stream opened by the
	 * keeper's daemon token or with no credential: left `true`, the test throws
	 * (`pick_sse_route_principal`).
	 *
	 * @default true
	 */
	assert_closes_on_revoke?: boolean;
}

export interface SseRouteTestOptions {
	session_cookie_name: string;
	/** Route spec factory — same shape as production. */
	create_route_specs: (ctx: AppServerContext) => Array<RouteSpec>;
	/** Optional overrides for `AppServerOptions`. */
	app_options?: SuiteAppOptions;
	/**
	 * Database factories to run the tests against, each its own `describe`.
	 *
	 * @default [create_default_db_factory(init_test_auth_schema)]
	 */
	db_factories?: Array<DbFactory>;
	/**
	 * The audit listener of the test app's emitter (`create_audit_emitter`'s
	 * `on_audit_event`). Use it to wire a close-on-revoke guard for a consumer
	 * registry (e.g.
	 * `create_revocation_guard(create_sse_connection_closer(registry), log)`)
	 * so `account_session_revoke_all` closes the tested streams. Not needed for a
	 * registry the route joined to `ctx.deps.connection_closer`, which the
	 * revoking handler closes itself.
	 */
	on_audit_event?: (event: AuditLogEvent) => void;
	/**
	 * The app's one RPC endpoint, serving `account_session_revoke_all`, which the
	 * close-on-revoke assertion calls.
	 *
	 * Pass a factory when the action handlers close over `ctx.deps`. It is called
	 * twice at setup with stub contexts, then once for each test app, and its
	 * paths and methods must not depend on the context
	 * (`resolve_rpc_endpoints_for_setup`).
	 */
	rpc_endpoints: RpcEndpointsSuiteOption;
	routes: Array<SseRouteTestSpec>;
}

/** Validate a decoded SSE `data:` frame as a JSON-RPC-style `{method, params}` payload. */
const parse_and_validate_sse_payload = (
	frame: string,
	event_specs: ReadonlyArray<EventSpec> | undefined,
	route_path: string
): SseNotification => {
	const data_line = frame.split('\n').find((line) => line.startsWith('data: '));
	assert.ok(data_line, `${route_path}: no 'data:' line in frame: ${JSON.stringify(frame)}`);
	const json_str = data_line.slice('data: '.length);
	let payload: unknown;
	try {
		payload = JSON.parse(json_str);
	} catch (e) {
		throw new Error(`${route_path}: data frame not JSON: ${(e as Error).message} — ${json_str}`);
	}
	assert.ok(
		payload && typeof payload === 'object',
		`${route_path}: payload must be an object, got ${typeof payload}`
	);
	const notification = payload as Partial<SseNotification>;
	assert.strictEqual(
		typeof notification.method,
		'string',
		`${route_path}: payload.method must be a string`
	);
	assert.ok('params' in notification, `${route_path}: payload missing 'params'`);

	if (event_specs) {
		const spec = event_specs.find((s) => s.method === notification.method);
		assert.ok(
			spec,
			`${route_path}: no EventSpec declared for method '${
				notification.method
			}' (declared: ${event_specs.map((s) => s.method).join(', ')})`
		);
		const result = parse(spec.params, notification.params);
		if (!result.ok) {
			throw new Error(
				`${route_path}: params mismatch for method '${notification.method}': ${JSON.stringify(
					result.issues
				)}`
			);
		}
	}
	return notification as SseNotification;
};

/**
 * Register the SSE validation tests: for each database factory, one test and one
 * test app per route. The test:
 *
 * 1. Opens the stream as the principal `pick_sse_route_principal` picks.
 * 2. Asserts that the first frame is the `: connected` comment.
 * 3. Fires `trigger`, and validates the next frame against `event_specs`.
 * 4. Calls `account_session_revoke_all` as the account, and asserts that the stream
 *    closes within 2 seconds. Skipped when `assert_closes_on_revoke` is `false`.
 *
 * @throws Error when called, if `options.rpc_endpoints` resolves to no endpoint or
 *   several, or if its factory's two setup calls disagree
 *   (`resolve_rpc_endpoints_for_setup`)
 */
export const describe_sse_route_tests = (options: SseRouteTestOptions): void => {
	// at setup, so a missing endpoint is a clear error rather than a confusing
	// test failure. Only the path is read here: the handlers that serve requests
	// come from the `rpc_endpoints` passed to `create_test_app`
	const rpc_endpoints_for_setup = resolve_rpc_endpoints_for_setup(
		options.rpc_endpoints,
		options.session_cookie_name
	);
	const rpc_path = require_rpc_endpoint_path(rpc_endpoints_for_setup);

	const factories = options.db_factories ?? [create_default_db_factory(init_test_auth_schema)];

	for (const factory of factories) {
		const describe_fn = factory.skip ? describe.skip : describe;
		describe_fn(`SSE validation (${factory.name})`, { tags: factory.tags }, () => {
			for (const route_config of options.routes) {
				describe(`GET ${route_config.path}`, () => {
					let test_app: TestApp;
					let authed_account: TestAccount;
					let admin_account: TestAccount;
					let account: TestAccount;
					let db: Db;

					beforeAll(async () => {
						db = await factory.create();
						const { on_audit_event } = options;
						const audit_factory: AuditFactory | undefined = on_audit_event
							? (params) => create_audit_emitter({ ...params, on_audit_event })
							: undefined;
						test_app = await create_test_app({
							session_cookie_name: options.session_cookie_name,
							create_route_specs: options.create_route_specs,
							db,
							rpc_endpoints: options.rpc_endpoints,
							app_options: options.app_options,
							audit_factory
						});
						authed_account = await test_app.create_account({
							username: 'sse_authed',
							roles: []
						});
						admin_account = await test_app.create_account({
							username: 'sse_admin',
							roles: [ROLE_ADMIN]
						});
					});

					// the app is built in `beforeAll`, outside any test, so it is checked
					// once the describe's tests are done, ahead of the cleanup
					// eslint-disable-next-line no-empty-pattern
					afterAll(async ({}, suite) => {
						// both closes run whatever came before; the first failure leads
						const close = async (): Promise<void> => {
							try {
								await test_app.cleanup();
							} catch (error) {
								return close_after_error(() => factory.close(db), error);
							}
							await factory.close(db);
						};
						try {
							await check_db_invariants_after_suite(suite, test_app);
						} catch (error) {
							return close_after_error(close, error);
						}
						await close();
					});

					test('opens, emits payload, closes on revoke', async () => {
						const spec = find_route_spec(test_app.route_specs, 'GET', route_config.path);
						assert.ok(spec, `no route spec for GET ${route_config.path}`);

						// one principal picks both the stream's credential and the account
						// whose sessions are revoked, so the revoke reaches the stream
						const principal = pick_sse_route_principal(
							`GET ${route_config.path}`,
							spec.auth,
							route_config.assert_closes_on_revoke !== false
						);
						account = to_principal_account(principal, test_app, authed_account, admin_account);
						const headers = to_principal_headers(
							principal,
							test_app,
							authed_account,
							admin_account
						);

						const res = await test_app.app.request(route_config.path, {
							method: 'GET',
							headers
						});
						assert.strictEqual(
							res.status,
							200,
							`expected 200 for ${route_config.path}, got ${res.status}`
						);
						assert.ok(
							res.headers.get('Content-Type')?.includes('text/event-stream'),
							`${route_config.path}: Content-Type must be text/event-stream`
						);
						assert.ok(res.body, `${route_config.path}: response has no body`);

						const reader = res.body.getReader();
						const sse = create_sse_frame_reader(reader);

						try {
							// 1. Connected comment — matches SSE_CONNECTED_COMMENT minus the trailing \n\n.
							const first = await sse.read_frame();
							assert.strictEqual(
								first + '\n\n',
								SSE_CONNECTED_COMMENT,
								`${route_config.path}: first frame must be the connected comment`
							);

							// 2. Trigger → first data frame.
							await route_config.trigger({ test_app, account });
							const data_frame = await sse.read_frame();
							parse_and_validate_sse_payload(
								data_frame,
								route_config.event_specs,
								route_config.path
							);

							// 3. Close-on-revoke.
							if (route_config.assert_closes_on_revoke !== false) {
								const revoke_res = await rpc_call({
									app: test_app.app,
									path: rpc_path,
									method: account_session_revoke_all_action_spec.method,
									headers: account.create_session_headers()
								});
								assert.ok(
									revoke_res.ok,
									`account_session_revoke_all RPC failed (status=${revoke_res.status}): ${
										revoke_res.ok ? '' : JSON.stringify(revoke_res.error)
									}`
								);
								const closed = await sse.wait_for_close(2000);
								assert.ok(
									closed,
									`${route_config.path}: stream did not close within 2s after ${account_session_revoke_all_action_spec.method}`
								);
							}
						} finally {
							await sse.cancel();
						}
					});
				});
			}
		});
	}
};

/**
 * The principal `describe_sse_route_tests` opens a route's stream as:
 * `pick_auth_principal`'s, except that a route admitting both the keeper's daemon
 * token and a session is opened with a session.
 *
 * @param label - names the route in the error
 * @throws Error when the revoke is asserted and the stream opens as the daemon
 *   token or with no credential
 */
export const pick_sse_route_principal = (
	label: string,
	auth: RouteAuth,
	assert_closes_on_revoke: boolean
): AuthPrincipal => {
	let principal = pick_auth_principal(auth);
	if (principal === 'daemon_token' && auth.credential_types?.includes('session')) {
		const { credential_types: _, ...session_auth } = auth;
		principal = pick_auth_principal(session_auth);
	}
	if (assert_closes_on_revoke && (principal === 'daemon_token' || principal === 'public')) {
		throw new Error(
			`${label}: the stream opens as the ${principal} principal, which no session revoke ` +
				'can close — set `assert_closes_on_revoke: false`'
		);
	}
	return principal;
};

/**
 * The `TestAccount` a principal calls as, so the test revokes the sessions of
 * the account whose credential opened the stream. The keeper's principals,
 * and `'public'`, map to the bootstrapped account.
 */
const to_principal_account = (
	principal: AuthPrincipal,
	test_app: TestApp,
	authed_account: TestAccount,
	admin_account: TestAccount
): TestAccount => {
	switch (principal) {
		case 'admin':
			return admin_account;
		case 'authed':
			return authed_account;
		case 'public':
		case 'daemon_token':
		case 'keeper':
			return bootstrap_as_account(test_app);
	}
};

/** The bootstrapped account of a `TestApp`, as a `TestAccount`. */
const bootstrap_as_account = (test_app: TestApp): TestAccount => ({
	account: test_app.backend.account,
	actor: test_app.backend.actor,
	session_cookie: test_app.backend.session_cookie,
	api_token: test_app.backend.api_token,
	create_session_headers: test_app.create_session_headers,
	create_bearer_headers: test_app.create_bearer_headers
});
