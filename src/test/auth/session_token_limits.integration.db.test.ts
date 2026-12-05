/**
 * Integration tests for session and token limit enforcement.
 *
 * Verifies that `max_sessions` evicts oldest sessions on login and
 * `max_tokens` evicts oldest tokens on creation, using a real
 * database via `create_test_app`. Session verification and token creation
 * go through the RPC endpoint; `/login` remains REST.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import { create_account_route_specs } from '#lib/auth/account_routes.ts';
import { create_account_actions } from '#lib/auth/account_actions.ts';
import {
	account_verify_action_spec,
	account_token_create_action_spec
} from '#lib/auth/account_action_specs.ts';
import { create_rpc_endpoint } from '#lib/actions/action_rpc.ts';
import { create_test_app } from '#lib/testing/test_app.ts';
import { create_test_request_headers } from '#lib/testing/test_origin.ts';
import { DEFAULT_TEST_PASSWORD } from '#lib/testing/test_credentials.ts';
import { find_auth_route } from '#lib/testing/integration_helpers.ts';
import { rpc_call_for_spec, rpc_call_non_browser } from '#lib/testing/rpc_helpers.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';
import { prefix_route_specs, type RouteSpec } from '#lib/http/route_spec.ts';
import { DEFAULT_MAX_SESSIONS, DEFAULT_MAX_TOKENS } from '#lib/auth/account_route_schema.ts';
import { generate_api_token } from '#lib/auth/api_token.ts';
import { serialize_token_scope, token_scope_full } from '#lib/auth/token_scope.ts';
import { generate_session_token, hash_session_token } from '#lib/auth/session_queries.ts';

import { describe_db } from '../auth_db_default.ts';

const session_cookie_name = '__Host-test_session';
const cookie_name = session_cookie_name;

const RPC_PATH = '/api/rpc';

/**
 * Build a `create_route_specs` factory that passes custom limits
 * to `create_account_route_specs` (for `/login` max_sessions enforcement)
 * and mounts an RPC endpoint with matching `max_tokens`.
 */
const create_route_factory =
	(limits: { max_sessions?: number | null; max_tokens?: number | null }) =>
	(ctx: AppServerContext): Array<RouteSpec> => [
		...prefix_route_specs(
			'/api/account',
			create_account_route_specs(ctx.deps, {
				session_cookie_name,
				login_ip_rate_limiter: ctx.login_ip_rate_limiter,
				login_account_rate_limiter: ctx.login_account_rate_limiter,
				login_success_rate_limiter: ctx.login_success_rate_limiter,
				login_fail_floor_ms: 0,
				...limits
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
			actions: create_account_actions(ctx.deps, { max_tokens: limits.max_tokens }),
			log: ctx.deps.log
		})
	];

describe_db('session_token_limits', (get_db) => {
	describe('session limit enforcement', () => {
		test('logging in beyond max_sessions evicts oldest session', async () => {
			const max_sessions = 2;
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: create_route_factory({ max_sessions }),
				db: get_db()
			});
			const login_route = find_auth_route(test_app.route_specs, '/login', 'POST');
			assert.ok(login_route, 'Expected POST /api/account/login route');

			const login = async (): Promise<string> => {
				const res = await test_app.app.request(login_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: test_app.backend.account.username,
						password: DEFAULT_TEST_PASSWORD
					})
				});
				assert.strictEqual(res.status, 200);
				const set_cookie = res.headers.get('set-cookie')!;
				const match = new RegExp(`${cookie_name}=([^;]+)`).exec(set_cookie);
				assert.ok(match?.[1], 'Expected session cookie in Set-Cookie header');
				return match[1];
			};

			// Bootstrap already created 1 session. Login twice more (3 total, max is 2).
			const cookie_2 = await login();
			const cookie_3 = await login();

			// Original bootstrap session should be evicted (oldest)
			const oldest_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_verify_action_spec,
				params: undefined,
				headers: { cookie: `${cookie_name}=${test_app.backend.session_cookie}` }
			});
			assert.strictEqual(
				oldest_res.status,
				401,
				'Oldest session should be evicted when limit exceeded'
			);

			// Newest session must work
			const newest_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_verify_action_spec,
				params: undefined,
				headers: { cookie: `${cookie_name}=${cookie_3}` }
			});
			assert.strictEqual(newest_res.status, 200, 'Newest session should survive');

			// Second session should also survive (within limit of 2)
			const second_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_verify_action_spec,
				params: undefined,
				headers: { cookie: `${cookie_name}=${cookie_2}` }
			});
			assert.strictEqual(second_res.status, 200, 'Second newest session should survive');
		});

		test('max_sessions = 1 evicts the bootstrap session on the first additional login', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: create_route_factory({ max_sessions: 1 }),
				db: get_db()
			});
			const login_route = find_auth_route(test_app.route_specs, '/login', 'POST');
			assert.ok(login_route, 'Expected POST /api/account/login route');

			const res = await test_app.app.request(login_route.path, {
				method: 'POST',
				headers: create_test_request_headers({
					'content-type': 'application/json'
				}),
				body: JSON.stringify({
					username: test_app.backend.account.username,
					password: DEFAULT_TEST_PASSWORD
				})
			});
			assert.strictEqual(res.status, 200);
			const set_cookie = res.headers.get('set-cookie')!;
			const match = new RegExp(`${cookie_name}=([^;]+)`).exec(set_cookie);
			assert.ok(match?.[1], 'Expected session cookie in Set-Cookie header');
			const new_cookie = match[1];

			// Bootstrap session is now the oldest of two — evicted by enforce_limit
			const old_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_verify_action_spec,
				params: undefined,
				headers: { cookie: `${cookie_name}=${test_app.backend.session_cookie}` }
			});
			assert.strictEqual(old_res.status, 401, 'Bootstrap session should be evicted');

			// New session is the only survivor
			const new_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_verify_action_spec,
				params: undefined,
				headers: { cookie: `${cookie_name}=${new_cookie}` }
			});
			assert.strictEqual(new_res.status, 200, 'New session should be the sole survivor');
		});

		test('max_sessions null disables enforcement', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: create_route_factory({ max_sessions: null }),
				db: get_db()
			});
			const login_route = find_auth_route(test_app.route_specs, '/login', 'POST');
			assert.ok(login_route, 'Expected POST /api/account/login route');

			// Login several times — no eviction should happen
			for (let i = 0; i < 5; i++) {
				const res = await test_app.app.request(login_route.path, {
					method: 'POST',
					headers: create_test_request_headers({
						'content-type': 'application/json'
					}),
					body: JSON.stringify({
						username: test_app.backend.account.username,
						password: DEFAULT_TEST_PASSWORD
					})
				});
				assert.strictEqual(res.status, 200);
			}

			// Original bootstrap session should still work (no eviction)
			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_verify_action_spec,
				params: undefined,
				headers: { cookie: `${cookie_name}=${test_app.backend.session_cookie}` }
			});
			assert.strictEqual(res.status, 200, 'No sessions should be evicted when limit is null');
		});
	});

	describe('token limit enforcement', () => {
		test('creating tokens beyond max_tokens evicts oldest token', async () => {
			const max_tokens = 2;
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: create_route_factory({ max_tokens }),
				db: get_db()
			});

			const create_token = async (name: string): Promise<string> => {
				const res = await rpc_call_for_spec({
					app: test_app.app,
					path: RPC_PATH,
					spec: account_token_create_action_spec,
					params: {
						name,
						scope: { kind: 'full' as const },
						lifetime: { kind: 'eternal' as const }
					},
					headers: test_app.create_session_headers()
				});
				assert.ok(res.ok, `token_create failed: ${res.ok ? '' : JSON.stringify(res.error)}`);
				return res.result.token;
			};

			// Bootstrap already created 1 token. Create 2 more (3 total, max is 2).
			const token_2 = await create_token('token-2');
			const token_3 = await create_token('token-3');

			// Original bootstrap token should be evicted (oldest)
			const oldest_res = await rpc_call_non_browser({
				app: test_app.app,
				path: RPC_PATH,
				method: account_verify_action_spec.method,
				headers: { authorization: `Bearer ${test_app.backend.api_token}` }
			});
			assert.strictEqual(
				oldest_res.status,
				401,
				'Oldest token should be evicted when limit exceeded'
			);

			// Newest token should work
			const newest_res = await rpc_call_non_browser({
				app: test_app.app,
				path: RPC_PATH,
				method: account_verify_action_spec.method,
				headers: { authorization: `Bearer ${token_3}` }
			});
			assert.strictEqual(newest_res.status, 200, 'Newest token should survive');

			// Second token should also survive (within limit of 2)
			const second_res = await rpc_call_non_browser({
				app: test_app.app,
				path: RPC_PATH,
				method: account_verify_action_spec.method,
				headers: { authorization: `Bearer ${token_2}` }
			});
			assert.strictEqual(second_res.status, 200, 'Second newest token should survive');
		});

		test('max_tokens = 1 evicts the bootstrap token on the first additional create', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: create_route_factory({ max_tokens: 1 }),
				db: get_db()
			});

			const create_res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_token_create_action_spec,
				params: {
					name: 'sole-survivor',
					scope: { kind: 'full' as const },
					lifetime: { kind: 'eternal' as const }
				},
				headers: test_app.create_session_headers()
			});
			assert.ok(create_res.ok, 'token_create should succeed');
			const new_token = create_res.result.token;

			// Bootstrap token is now the oldest of two — evicted
			const old_res = await rpc_call_non_browser({
				app: test_app.app,
				path: RPC_PATH,
				method: account_verify_action_spec.method,
				headers: { authorization: `Bearer ${test_app.backend.api_token}` }
			});
			assert.strictEqual(old_res.status, 401, 'Bootstrap token should be evicted');

			// New token is the only survivor
			const new_res = await rpc_call_non_browser({
				app: test_app.app,
				path: RPC_PATH,
				method: account_verify_action_spec.method,
				headers: { authorization: `Bearer ${new_token}` }
			});
			assert.strictEqual(new_res.status, 200, 'New token should be the sole survivor');
		});

		test('max_tokens null disables enforcement', async () => {
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: create_route_factory({ max_tokens: null }),
				db: get_db()
			});

			// Create several tokens — no eviction should happen
			for (let i = 0; i < 5; i++) {
				const res = await rpc_call_for_spec({
					app: test_app.app,
					path: RPC_PATH,
					spec: account_token_create_action_spec,
					params: {
						name: `token-${i}`,
						scope: { kind: 'full' as const },
						lifetime: { kind: 'eternal' as const }
					},
					headers: test_app.create_session_headers()
				});
				assert.ok(res.ok, `token_create ${i} failed: ${res.ok ? '' : JSON.stringify(res.error)}`);
			}

			// Original bootstrap token should still work (no eviction)
			const res = await rpc_call_non_browser({
				app: test_app.app,
				path: RPC_PATH,
				method: account_verify_action_spec.method,
				headers: { authorization: `Bearer ${test_app.backend.api_token}` }
			});
			assert.strictEqual(res.status, 200, 'No tokens should be evicted when limit is null');
		});
	});

	describe('the minted credential survives a cap of rows newer than it', () => {
		// `created_at` is the transaction's start: a mint whose transaction began
		// before others' but took the account lock after them is the oldest row.
		// Rows created an hour ahead stand in for those mints.

		test('a token create at the default cap answers a live token', async () => {
			const db = get_db();
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: create_route_factory({}),
				db
			});
			const seeded: Array<string> = [];
			for (let i = 0; i < DEFAULT_MAX_TOKENS; i++) {
				const t = generate_api_token();
				seeded.push(t.id);
				await db.query(
					`INSERT INTO api_token (id, account_id, name, token_hash, created_at, scope)
					 VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
					[
						t.id,
						test_app.backend.account.id,
						`ahead-${i}`,
						t.token_hash,
						new Date(Date.now() + 3_600_000 + i * 1000).toISOString(),
						serialize_token_scope(token_scope_full())
					]
				);
			}

			const res = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_token_create_action_spec,
				params: {
					name: 'minted',
					scope: { kind: 'full' as const },
					lifetime: { kind: 'eternal' as const }
				},
				headers: test_app.create_session_headers()
			});
			assert.ok(res.ok, `token_create failed: ${res.ok ? '' : JSON.stringify(res.error)}`);

			const verify = await rpc_call_non_browser({
				app: test_app.app,
				path: RPC_PATH,
				method: account_verify_action_spec.method,
				headers: { authorization: `Bearer ${res.result.token}` }
			});
			assert.strictEqual(verify.status, 200, 'the minted token authenticates');

			const remaining = await db.query<{ id: string }>(
				`SELECT id FROM api_token WHERE account_id = $1`,
				[test_app.backend.account.id]
			);
			const ids = new Set(remaining.map((row) => row.id));
			assert.strictEqual(ids.size, DEFAULT_MAX_TOKENS);
			assert.ok(ids.has(res.result.id), 'the minted row survives');
			assert.ok(!ids.has(seeded[0]!), 'the oldest seeded token is evicted');
		});

		test('a login at the default cap answers a live session', async () => {
			const db = get_db();
			const test_app = await create_test_app({
				session_cookie_name,
				create_route_specs: create_route_factory({}),
				db
			});
			const seeded: Array<string> = [];
			for (let i = 0; i < DEFAULT_MAX_SESSIONS; i++) {
				const id = hash_session_token(generate_session_token());
				seeded.push(id);
				await db.query(
					`INSERT INTO auth_session (id, account_id, created_at, expires_at)
					 VALUES ($1, $2, $3, NOW() + INTERVAL '1 day')`,
					[
						id,
						test_app.backend.account.id,
						new Date(Date.now() + 3_600_000 + i * 1000).toISOString()
					]
				);
			}
			const login_route = find_auth_route(test_app.route_specs, '/login', 'POST');
			assert.ok(login_route, 'Expected POST /api/account/login route');

			const res = await test_app.app.request(login_route.path, {
				method: 'POST',
				headers: create_test_request_headers({ 'content-type': 'application/json' }),
				body: JSON.stringify({
					username: test_app.backend.account.username,
					password: DEFAULT_TEST_PASSWORD
				})
			});
			assert.strictEqual(res.status, 200);
			const match = new RegExp(`${cookie_name}=([^;]+)`).exec(res.headers.get('set-cookie')!);
			assert.ok(match?.[1], 'Expected session cookie in Set-Cookie header');

			const verify = await rpc_call_for_spec({
				app: test_app.app,
				path: RPC_PATH,
				spec: account_verify_action_spec,
				params: undefined,
				headers: { cookie: `${cookie_name}=${match[1]}` }
			});
			assert.strictEqual(verify.status, 200, 'the minted session authenticates');

			const remaining = await db.query<{ id: string }>(
				`SELECT id FROM auth_session WHERE account_id = $1`,
				[test_app.backend.account.id]
			);
			const ids = new Set(remaining.map((row) => row.id));
			assert.strictEqual(ids.size, DEFAULT_MAX_SESSIONS);
			assert.ok(!ids.has(seeded[0]!), 'the oldest seeded session is evicted');
		});
	});
});
