/**
 * Live-dispatch coverage for the credential-channel gate on
 * `account_*` actions. A bearer (`api_token`) credential hitting any
 * spec that declares `credential_types: ['session']` must be rejected
 * with 403 `ERROR_CREDENTIAL_TYPE_REQUIRED` + `required_credential_types:
 * ['session']` before the handler runs. Closes the threat shapes
 * documented in `docs/security.md` §Credential-channel gating.
 *
 * Positive controls assert (a) session-credential calls still reach the
 * handler on the same gated specs and (b) un-gated specs accept bearer.
 *
 * Dispatcher ordering note: the pipeline is **401 → authz → 403 → 429 → 400 →
 * handler**, so `credential_types` (403) fires *before* input validation
 * (400) and the fixtures below could be any shape. They stay well-formed
 * (`SessionId`-shaped session ids, `tok_`-prefixed token ids, valid
 * `Password` lengths) so each row varies only the credential; § authority
 * gates precede input validation is where the ordering itself is pinned.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { parse_or_throw } from '@fuzdev/fuz_schema/schema.ts';

import { SessionId } from '#lib/auth/account_schema.ts';

import { create_account_route_specs } from '#lib/auth/account_routes.ts';
import { create_account_actions } from '#lib/auth/account_actions.ts';
import {
	account_session_revoke_action_spec,
	account_session_revoke_all_action_spec,
	account_token_create_action_spec,
	account_token_list_action_spec,
	account_token_revoke_action_spec
} from '#lib/auth/account_action_specs.ts';
import { create_rpc_endpoint } from '#lib/actions/action_rpc.ts';
import { create_test_app } from '#lib/testing/test_app.ts';
import { TEST_ORIGIN } from '#lib/testing/test_origin.ts';
import { DEFAULT_TEST_PASSWORD } from '#lib/testing/test_credentials.ts';
import { rpc_call, rpc_call_for_spec } from '#lib/testing/rpc_helpers.ts';
import { find_auth_route } from '#lib/testing/integration_helpers.ts';
import { ERROR_CREDENTIAL_TYPE_REQUIRED } from '#lib/http/error_schemas.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import { prefix_route_specs, type RouteSpec } from '#lib/http/route_spec.ts';

import { describe_db } from '../auth_db_default.ts';

const session_cookie_name = '__Host-test_session';
const RPC_PATH = '/api/rpc';

const create_route_specs = (ctx: AppServerContext): Array<RouteSpec> => [
	...prefix_route_specs(
		'/api/account',
		create_account_route_specs(ctx.deps, {
			session_cookie_name,
			login_ip_rate_limiter: ctx.login_ip_rate_limiter,
			login_account_rate_limiter: ctx.login_account_rate_limiter,
			login_success_rate_limiter: ctx.login_success_rate_limiter,
			login_fail_floor_ms: 0
		})
	),
	...create_rpc_endpoint({
		record_role_snapshot_refusal: null,
		notification_sender: ctx.deps.notification_sender,
		action_ip_rate_limiter: null,
		action_account_rate_limiter: null,
		action_mutation_rate_limiter: null,
		action_method_rate_limiters: new Map(),
		path: RPC_PATH,
		actions: create_account_actions(ctx.deps),
		log: ctx.deps.log
	})
];

const assert_credential_type_required = (res: {
	ok: boolean;
	status: number;
	error?: { data?: unknown };
}): void => {
	assert.strictEqual(res.ok, false, 'expected gated 403');
	assert.strictEqual(res.status, 403);
	assert.isFalse(res.ok);
	const data = (res.error?.data ?? {}) as {
		reason?: string;
		required_credential_types?: ReadonlyArray<string>;
	};
	assert.strictEqual(data.reason, ERROR_CREDENTIAL_TYPE_REQUIRED);
	assert.deepStrictEqual(data.required_credential_types, ['session']);
};

describe_db('credential_channel_gate', (get_db) => {
	describe('bearer rejected on gated RPC methods', () => {
		test('account_token_create — bearer → 403 credential_type_required', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_token_create_action_spec,
				params: {
					name: 'bearer-attempt',
					scope: { kind: 'full' as const },
					lifetime: { kind: 'eternal' as const }
				},
				headers: test_app.create_bearer_headers(),
				suppress_default_origin: true
			});
			assert_credential_type_required(res);
		});

		test('account_token_revoke — bearer → 403 credential_type_required', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_token_revoke_action_spec,
				params: { token_id: 'tok_xxxxxxxxxxxx' },
				headers: test_app.create_bearer_headers(),
				suppress_default_origin: true
			});
			assert_credential_type_required(res);
		});

		test('account_session_revoke — bearer → 403 credential_type_required (closes list+loop gap)', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_session_revoke_action_spec,
				params: { session_id: parse_or_throw(SessionId, '0'.repeat(64)) },
				headers: test_app.create_bearer_headers(),
				suppress_default_origin: true
			});
			assert_credential_type_required(res);
		});

		test('account_session_revoke_all — bearer → 403 credential_type_required', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_session_revoke_all_action_spec,
				params: undefined,
				headers: test_app.create_bearer_headers(),
				suppress_default_origin: true
			});
			assert_credential_type_required(res);
		});
	});

	describe('bearer rejected on gated REST POST /password', () => {
		test('bearer credential → 403 credential_type_required', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const password_route = find_auth_route(test_app.route_specs, '/password', 'POST');
			assert.ok(password_route, 'Expected POST /password route');
			const res = await test_app.app.request(password_route.path, {
				method: 'POST',
				headers: {
					...test_app.create_bearer_headers({ 'content-type': 'application/json' }),
					host: 'localhost'
				},
				body: JSON.stringify({
					current_password: DEFAULT_TEST_PASSWORD,
					new_password: 'never-applied-456'
				})
			});
			assert.strictEqual(res.status, 403);
			const body = (await res.json()) as {
				error?: string;
				required_credential_types?: ReadonlyArray<string>;
			};
			assert.strictEqual(body.error, ERROR_CREDENTIAL_TYPE_REQUIRED);
			assert.deepStrictEqual(body.required_credential_types, ['session']);
		});
	});

	describe('authority gates precede input validation', () => {
		// The dispatcher runs 401 → authz → 403 → 429 → 400, so a caller the authority
		// gates refuse is never told what the action's input looks like. A 400
		// here would confirm the method exists and describe how to call it, to a
		// channel that should have learned neither — the same disclosure argument
		// that puts the credential gate ahead of the scope gate. Both spines run
		// this order; the cross-backend conformance batch carries the wire twin.

		test('bearer + missing required `scope` → 403 credential_type_required, not 400', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: account_token_create_action_spec.method,
				// `scope` is required — a malformed request on a channel the
				// credential gate refuses outright.
				params: {},
				headers: test_app.create_bearer_headers(),
				suppress_default_origin: true
			});
			assert_credential_type_required(res);
		});

		test('anonymous + missing required `scope` → 401, not 400', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: account_token_create_action_spec.method,
				params: {}
			});
			assert.isFalse(res.ok);
			assert.strictEqual(
				res.status,
				401,
				'expected 401 from the auth gate, not 400 from validation'
			);
		});

		test('session + missing required `scope` → 400 (validation still runs once authority passes)', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call({
				app: test_app.app,
				path: RPC_PATH,
				method: account_token_create_action_spec.method,
				params: {},
				headers: test_app.create_session_headers()
			});
			assert.isFalse(res.ok);
			assert.strictEqual(res.status, 400, 'a caller the gates admit still gets the shape error');
		});
	});

	describe('anonymous → 401 not 403 (auth gate fires before credential gate)', () => {
		// Pins the dispatcher's ordering at the rejection paths: an
		// unauthenticated caller must surface `unauthenticated` (401), not
		// `credential_type_required` (403). The latter would leak credential-
		// policy information to callers that haven't even authenticated.

		test('account_token_create', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_token_create_action_spec,
				params: {
					name: 'anonymous',
					scope: { kind: 'full' as const },
					lifetime: { kind: 'eternal' as const }
				}
			});
			assert.strictEqual(
				res.ok,
				false,
				'expected 401 from auth gate, not 403 from credential gate'
			);
			assert.strictEqual(res.status, 401);
		});

		test('account_token_revoke', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_token_revoke_action_spec,
				params: { token_id: 'tok_xxxxxxxxxxxx' }
			});
			assert.strictEqual(res.ok, false);
			assert.strictEqual(res.status, 401);
		});

		test('account_session_revoke', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_session_revoke_action_spec,
				params: { session_id: parse_or_throw(SessionId, '0'.repeat(64)) }
			});
			assert.strictEqual(res.ok, false);
			assert.strictEqual(res.status, 401);
		});

		test('account_session_revoke_all', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_session_revoke_all_action_spec,
				params: undefined
			});
			assert.strictEqual(res.ok, false);
			assert.strictEqual(res.status, 401);
		});

		test('REST POST /password', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const password_route = find_auth_route(test_app.route_specs, '/password', 'POST');
			assert.ok(password_route, 'Expected POST /password route');
			const res = await test_app.app.request(password_route.path, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					host: 'localhost',
					origin: TEST_ORIGIN
				},
				body: JSON.stringify({
					current_password: DEFAULT_TEST_PASSWORD,
					new_password: 'never-applied-456'
				})
			});
			assert.strictEqual(res.status, 401);
		});
	});

	describe('prevention layer is silent (no audit on gate rejection)', () => {
		// Matches the `require_auth` precedent: rejections before the handler
		// runs write no audit. Without this property a leaked bearer could
		// flood the audit log with rejected-attempt rows, eroding retention
		// budget and obscuring legitimate activity.

		test('all five gated attempts via bearer leave audit_log free of gated event types', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const password_route = find_auth_route(test_app.route_specs, '/password', 'POST');
			assert.ok(password_route, 'Expected POST /password route');

			await Promise.all([
				rpc_call_for_spec({
					app: test_app.app,
					path: RPC_PATH,
					spec: account_token_create_action_spec,
					params: {
						name: 'bearer-attempt',
						scope: { kind: 'full' as const },
						lifetime: { kind: 'eternal' as const }
					},
					headers: test_app.create_bearer_headers(),
					suppress_default_origin: true
				}),
				rpc_call_for_spec({
					app: test_app.app,
					path: RPC_PATH,
					spec: account_token_revoke_action_spec,
					params: { token_id: 'tok_xxxxxxxxxxxx' },
					headers: test_app.create_bearer_headers(),
					suppress_default_origin: true
				}),
				rpc_call_for_spec({
					app: test_app.app,
					path: RPC_PATH,
					spec: account_session_revoke_action_spec,
					params: { session_id: parse_or_throw(SessionId, '0'.repeat(64)) },
					headers: test_app.create_bearer_headers(),
					suppress_default_origin: true
				}),
				rpc_call_for_spec({
					app: test_app.app,
					path: RPC_PATH,
					spec: account_session_revoke_all_action_spec,
					params: undefined,
					headers: test_app.create_bearer_headers(),
					suppress_default_origin: true
				}),
				test_app.app.request(password_route.path, {
					method: 'POST',
					headers: {
						...test_app.create_bearer_headers({ 'content-type': 'application/json' }),
						host: 'localhost'
					},
					body: JSON.stringify({
						current_password: DEFAULT_TEST_PASSWORD,
						new_password: 'never-applied-456'
					})
				})
			]);

			const events = await test_app.backend.deps.db.query<{ event_type: string }>(
				'SELECT event_type FROM audit_log'
			);
			const gated_types = new Set([
				'token_create',
				'token_revoke',
				'session_revoke',
				'session_revoke_all',
				'password_change'
			]);
			const leaked = events.filter((e) => gated_types.has(e.event_type));
			assert.strictEqual(
				leaked.length,
				0,
				`expected no gated audit rows from bearer-rejected attempts, got ${JSON.stringify(leaked)}`
			);
		});
	});

	describe('positive controls', () => {
		test('session credential reaches token_create handler (gate accepts session)', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_token_create_action_spec,
				params: {
					name: 'session-allowed',
					scope: { kind: 'full' as const },
					lifetime: { kind: 'eternal' as const }
				},
				headers: test_app.create_session_headers()
			});
			assert.ok(res.ok, `account_token_create should succeed via session: ${JSON.stringify(res)}`);
			assert.strictEqual(res.status, 200);
			assert.match(res.result.token, /^secret_fuz_token_/);
		});

		test('ungated account_token_list accepts bearer (gate is per-method, not blanket)', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs,
				db: get_db()
			});
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_token_list_action_spec,
				params: undefined,
				headers: test_app.create_bearer_headers(),
				suppress_default_origin: true
			});
			assert.ok(res.ok, `account_token_list should accept bearer: ${JSON.stringify(res)}`);
			assert.strictEqual(res.status, 200);
		});
	});
});
