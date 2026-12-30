/**
 * Tests for `create_app_server` factory.
 *
 * Each `create_config` call takes a fresh database from the default factory
 * (`create_default_db_factory`), avoiding repeated WASM cold starts while
 * keeping tests isolated.
 *
 * @module
 */

import { route_ok } from '#lib/http/route_result.ts';
import { define_route } from '#lib/http/route_spec.ts';
import { describe, test, assert, beforeAll, afterAll, afterEach } from 'vitest';
import { wait } from '@fuzdev/fuz_util/async.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { RecordingLogger } from '@fuzdev/fuz_util/recording_logger.ts';
import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	boolean,
	literal,
	loose_object,
	object,
	parse_or_throw,
	string,
	void as fuz_void,
	with_default
} from '@fuzdev/fuz_schema/schema.ts';

import { create_health_route_spec } from '#lib/http/common_routes.ts';
import {
	create_app_server,
	DEFAULT_BODY_LIMIT_BYTES,
	type AppServerOptions,
	type AppServer
} from '#lib/server/app_server.ts';
import {
	ERROR_INVALID_CONTENT_LENGTH,
	ERROR_PAYLOAD_TOO_LARGE,
	REST_PAYLOAD_TOO_LARGE
} from '#lib/http/error_schemas.ts';
import type { AppBackend } from '#lib/server/app_backend.ts';
import { create_audit_emitter } from '#lib/auth/audit_emitter.ts';
import { create_loopback_app_server_options, stub_password_deps } from '#lib/testing/app_server.ts';
import { TEST_ORIGIN } from '#lib/testing/test_origin.ts';
import { create_default_db_factory } from '#lib/testing/db.ts';
import type { Db } from '#lib/db/db.ts';
import { run_migrations } from '#lib/db/migrate.ts';
import { AUTH_MIGRATION_NS } from '#lib/auth/migrations.ts';
import { BaseServerEnv } from '#lib/server/env.ts';
import { create_realtime_closer } from '#lib/actions/connection_closer.ts';
import { create_realtime_notification_sender } from '#lib/actions/notification_sender.ts';
import { JSONRPC_ERROR_CODES } from '#lib/http/jsonrpc_errors.ts';
import { INBOUND_BYTES_BUDGET_PER_PROCESS, MAX_JSON_TOKENS } from '#lib/http/inbound_budget.ts';
import { create_test_keyring } from '../auth/session_test_helpers.ts';
import {
	create_file_bootstrap_token_store,
	type BootstrapTokenStore
} from '#lib/auth/bootstrap_token_store.ts';
import { create_mock_runtime } from '#lib/runtime/mock.ts';
import { create_request_tracker } from '#lib/http/pending_effects.ts';
import { DAEMON_TOKEN_HEADER, type DaemonTokenState } from '#lib/auth/daemon_token.ts';
import { generate_daemon_token } from '#lib/testing/daemon_token_file.ts';
import { query_create_role_grant } from '#lib/auth/role_grant_queries.ts';
import { ROLE_KEEPER } from '#lib/auth/role_schema.ts';
import { create_test_account_with_actor } from '#lib/testing/db_entities.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

// 32+ char key for keyring
const TEST_KEY = 'test-key-that-is-at-least-32-chars-long!!';
const keyring = create_test_keyring(TEST_KEY);
const session_cookie_name = '__Host-test_session';

const log = new Logger('test', { level: 'off' });

/** A token store over a path with no file — the window reads closed. */
const missing_token_store = (): BootstrapTokenStore =>
	create_file_bootstrap_token_store(create_mock_runtime(), '/nonexistent/token');

// Each factory.create() is a fresh, empty database; the WASM cold start happens
// once per worker thread.
const factory = create_default_db_factory(async () => {
	// No-op: create_config runs migrations manually to capture MigrationResult.
});

/** Shared option fields (everything except backend). */
const base_config: Omit<AppServerOptions, 'backend'> = {
	...create_loopback_app_server_options(),
	session_cookie_name,
	auth_cleanup: 'off',
	create_route_specs: () => [create_health_route_spec()]
};

// the databases `create_config` opened that a hook has yet to close
const open_dbs: Array<Db> = [];

afterEach(async () => {
	await Promise.all(open_dbs.splice(0).map((db) => factory.close(db)));
});

/**
 * Create options over a fresh database, running the auth migrations on it to
 * capture their `MigrationResult`s.
 */
const create_config = async (overrides?: Partial<AppServerOptions>): Promise<AppServerOptions> => {
	const db = await factory.create();
	open_dbs.push(db);
	const migration_results = await run_migrations(db, [AUTH_MIGRATION_NS]);
	const backend: AppBackend = {
		db_type: 'pglet-memory',
		db_name: '(memory)',
		migration_results,
		close: async () => {},
		deps: {
			log,
			keyring,
			password: stub_password_deps,
			db,
			audit: create_audit_emitter({ db, log }),
			connection_closer: create_realtime_closer(),
			notification_sender: create_realtime_notification_sender(),
			request_tracker: create_request_tracker()
		}
	};
	return { backend, ...base_config, ...overrides };
};

describe('create_app_server', () => {
	// Shared instance for read-only assertions (avoids repeated database cold starts)
	let shared: AppServer;
	let shared_db: Db;

	beforeAll(async () => {
		shared = await create_app_server(await create_config());
		// the suite's, so the per-test hook leaves it open
		shared_db = open_dbs.pop()!;
	});

	afterAll(async () => {
		await factory.close(shared_db);
	});

	test('creates a working Hono app with health route', async () => {
		const res = await shared.app.request('/health');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.status, 'ok');
	});

	test('surface contains correct route count', () => {
		// health only — the surface route is opt-in
		assert.strictEqual(shared.surface_spec.surface.routes.length, 1);
		assert.strictEqual(shared.surface_spec.surface.routes[0]!.path, '/health');
	});

	test('surface contains middleware specs', () => {
		// the body limit, the host gate, the proxy, and the auth middleware (origin, session, request_context, bearer_auth)
		assert.isTrue(shared.surface_spec.surface.middleware.length >= 7);
		assert.strictEqual(shared.surface_spec.surface.middleware[0]!.name, 'body_limit');
		assert.strictEqual(shared.surface_spec.surface.middleware[1]!.name, 'host');
		assert.strictEqual(shared.surface_spec.surface.middleware[2]!.name, 'trusted_proxy');
	});

	test('bootstrap_status defaults to unavailable when omitted', () => {
		assert.deepEqual(shared.bootstrap_status, { available: false });
	});

	test('close callback is available', () => {
		assert.isFunction(shared.close);
	});

	// Tests below need custom options — each resets and reuses the cached database.

	test('bootstrap_status is computed when bootstrap is in live mode', async () => {
		const result = await create_app_server(
			await create_config({
				bootstrap: {
					mode: 'live',
					token_store: missing_token_store()
				}
			})
		);
		assert.deepEqual(result.bootstrap_status, { available: false });
	});

	test('create_route_specs receives context with deps', async () => {
		let received_context: unknown = null;
		await create_app_server(
			await create_config({
				create_route_specs: (ctx) => {
					received_context = ctx;
					return [create_health_route_spec()];
				}
			})
		);
		assert.isNotNull(received_context);
		const ctx = received_context as any;
		assert.isDefined(ctx.deps);
		assert.isDefined(ctx.deps.db);
		assert.isDefined(ctx.deps.keyring);
		assert.isDefined(ctx.backend);
		assert.isDefined(ctx.bootstrap_status);
		assert.isDefined(ctx.session_cookie_name);
	});

	test('transform_middleware is applied', async () => {
		let transform_called = false;
		const result = await create_app_server(
			await create_config({
				transform_middleware: (specs) => {
					transform_called = true;
					return [...specs, { name: 'custom', path: '/*', handler: async (_c, next) => next() }];
				}
			})
		);
		assert.isTrue(transform_called);
		const custom = result.surface_spec.surface.middleware.find((m) => m.name === 'custom');
		assert.isDefined(custom);
	});

	test('env_schema is included in surface', async () => {
		// a consumer field the base lacks, so a surface built from `BaseServerEnv` misses it
		const TestEnv = object({
			...BaseServerEnv.def,
			EXTRA_SECRET: meta(with_default(string, 'x'), {
				description: 'A consumer secret',
				sensitivity: 'secret'
			})
		});
		const result = await create_app_server(await create_config({ env_schema: TestEnv }));
		const { env } = result.surface_spec.surface;
		assert.deepStrictEqual(
			env.map((e) => e.name),
			Object.keys(TestEnv.def)
		);
		assert.deepStrictEqual(
			env.find((e) => e.name === 'EXTRA_SECRET'),
			{
				name: 'EXTRA_SECRET',
				description: 'A consumer secret',
				sensitivity: 'secret',
				has_default: true,
				optional: true
			}
		);
	});

	test('surface route is not mounted by default', async () => {
		const result = await create_app_server(await create_config());
		const surface_route = result.surface_spec.surface.routes.find((r) => r.path === '/api/surface');
		assert.isUndefined(surface_route);
	});

	test('surface_route: true mounts the admin-gated surface route after the consumer routes', async () => {
		const result = await create_app_server(await create_config({ surface_route: true }));
		const { routes } = result.surface_spec.surface;
		assert.deepStrictEqual(
			routes.map((r) => r.path),
			['/health', '/api/surface']
		);
		const surface_route = routes[1]!;
		assert.strictEqual(surface_route.method, 'GET');
		assert.deepEqual(surface_route.auth, {
			account: 'required',
			actor: 'required',
			roles: ['admin'],
			required_scope: 'surface:app_surface'
		});
	});

	test('bootstrap routes created when live bootstrap options provided', async () => {
		const result = await create_app_server(
			await create_config({
				bootstrap: {
					mode: 'live',
					token_store: missing_token_store()
				}
			})
		);
		const bootstrap_route = result.surface_spec.surface.routes.find(
			(r) => r.path === '/api/account/bootstrap'
		);
		assert.isDefined(bootstrap_route);
		assert.strictEqual(bootstrap_route.method, 'POST');
	});

	test('bootstrap routes use custom route_prefix in surface_only mode', async () => {
		const result = await create_app_server(
			await create_config({
				bootstrap: {
					mode: 'surface_only',
					route_prefix: '/api/auth'
				}
			})
		);
		const bootstrap_route = result.surface_spec.surface.routes.find(
			(r) => r.path === '/api/auth/bootstrap'
		);
		assert.isDefined(bootstrap_route);
	});

	test('a bootstrap route_prefix outside /api/ is refused at assembly', async () => {
		const error = await assert_rejects(async () =>
			create_app_server(
				await create_config({
					bootstrap: { mode: 'surface_only', route_prefix: '/auth' }
				})
			)
		);
		assert.include(error.message, 'bootstrap.route_prefix path /auth/bootstrap');
	});

	test('a live bootstrap sets the daemon-token keeper once it commits', async () => {
		const token = 'test_token_test_token_test_token_32';
		const token_store: BootstrapTokenStore = {
			path: '/fake/bootstrap_token',
			read_token: async () => new TextEncoder().encode(token),
			burn_token: async () => 'burned'
		};
		const daemon_token_state: DaemonTokenState = {
			current_token: generate_daemon_token(),
			keeper_account_id: null
		};
		const server = await create_app_server(
			await create_config({ daemon_token_state, bootstrap: { mode: 'live', token_store } })
		);
		try {
			const res = await server.app.request('/api/account/bootstrap', {
				method: 'POST',
				headers: { host: 'localhost', origin: TEST_ORIGIN, 'content-type': 'application/json' },
				body: JSON.stringify({ token, username: 'keeper', password: 'secure_password_123' })
			});
			assert.strictEqual(res.status, 200);
			const body = (await res.json()) as { account: { id: string } };
			assert.strictEqual(daemon_token_state.keeper_account_id, body.account.id);
		} finally {
			await server.close();
		}
	});

	test('assembly resolves the keeper of a daemon-token state that has none', async () => {
		const daemon_token_state: DaemonTokenState = {
			current_token: generate_daemon_token(),
			keeper_account_id: null
		};
		const config = await create_config({
			daemon_token_state,
			create_route_specs: () => [
				define_route({
					method: 'GET',
					path: '/api/whoami',
					auth: { account: 'required', actor: 'none' },
					description: 'The authenticated account and its credential',
					input: literal(null),
					output: object({ account_id: string, credential_type: string }),
					handler: async (route) => {
						const auth = route.credential;
						assert.ok(auth);
						return route_ok({
							account_id: auth.account.id,
							credential_type: auth.credential_type
						});
					}
				})
			]
		});
		// a keeper already in the database, as on a restart after bootstrap
		const { account, actor } = await create_test_account_with_actor(config.backend.deps.db, {
			username: 'keeper'
		});
		await query_create_role_grant(config.backend.deps, {
			actor_id: actor.id,
			role: ROLE_KEEPER,
			granted_by: null
		});
		const server = await create_app_server(config);
		try {
			assert.strictEqual(daemon_token_state.keeper_account_id, account.id);
			const res = await server.app.request('/api/whoami', {
				headers: { host: 'localhost', [DAEMON_TOKEN_HEADER]: daemon_token_state.current_token }
			});
			assert.strictEqual(res.status, 200);
			assert.deepStrictEqual(await res.json(), {
				account_id: account.id,
				credential_type: 'daemon_token'
			});
		} finally {
			await server.close();
		}
	});

	test('assembly warns once when the database is bootstrapped and has no live keeper', async () => {
		const config = await create_config();
		const { deps } = config.backend;
		const recording = new RecordingLogger();
		deps.log = recording;
		/** The warnings of one boot over the config's database. */
		const boot_warnings = async (): Promise<Array<string>> => {
			recording.records.length = 0;
			await (await create_app_server(config)).close();
			return recording.texts('warn').filter((text) => text.includes('keeper'));
		};
		const warning =
			"No live account holds the keeper role on a bootstrapped server — bootstrap won't open again; undelete a deleted one or restore one in the database";

		assert.deepStrictEqual(await boot_warnings(), [], 'a fresh database');

		await deps.db.query('UPDATE bootstrap_lock SET bootstrapped = true WHERE id = 1');
		assert.deepStrictEqual(await boot_warnings(), [warning], 'no keeper at all');

		const { account, actor } = await create_test_account_with_actor(deps.db, {
			username: 'keeper'
		});
		await query_create_role_grant(deps, {
			actor_id: actor.id,
			role: ROLE_KEEPER,
			granted_by: null
		});
		assert.deepStrictEqual(await boot_warnings(), [], 'a live keeper');

		await deps.db.query('UPDATE account SET deleted_at = NOW() WHERE id = $1', [account.id]);
		assert.deepStrictEqual(await boot_warnings(), [warning], 'a deleted keeper');

		// a failed read is reported and doesn't stop the boot
		await deps.db.query('ALTER TABLE bootstrap_lock RENAME TO bootstrap_lock_gone');
		const failed = await boot_warnings();
		assert.strictEqual(failed.length, 1);
		assert.match(failed[0]!, /^Checking for a live keeper failed: /);
	});

	test('the request log has the path without its query', async () => {
		const config = await create_config();
		const recording = new RecordingLogger();
		config.backend.deps.log = recording;
		const server = await create_app_server(config);
		try {
			for (const target of ['/health?email=a%40b.fuz.dev', '/missing?q=one?two&x=/three']) {
				recording.records.length = 0;
				await server.app.request(target);
				const path = target.slice(0, target.indexOf('?'));
				const lines = recording.texts('info');
				assert.strictEqual(lines.length, 2, target);
				assert.strictEqual(lines[0], `<-- GET ${path}`);
				assert.match(lines[1]!, new RegExp(`^--> GET ${path} \\S+ \\d+m?s$`));
			}
		} finally {
			await server.close();
		}
	});

	test('on_effect_error is called when a pending effect rejects', async () => {
		expect_logged_error('pending effect rejected: Error: effect failed');
		const errors: Array<{ error: unknown; transport: string; method: string; path: string }> = [];
		const result = await create_app_server(
			await create_config({
				await_pending_effects: false,
				create_route_specs: () => [
					define_route({
						method: 'POST',
						path: '/effect-test',
						auth: { account: 'none', actor: 'none' },
						description: 'Route with failing effect',
						input: literal(null),
						output: object({ ok: boolean }),
						handler: async (route) => {
							route.pending_effects.push(Promise.reject(new Error('effect failed')));
							return route_ok({ ok: true });
						}
					})
				],
				on_effect_error: (error, ctx) => {
					errors.push({ error, transport: ctx.transport, method: ctx.method, path: ctx.path });
				}
			})
		);

		await result.app.request('/effect-test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' }
		});

		// Flush microtask queue — allSettled + .then chain settles in the next macrotask tick
		await wait();

		assert.strictEqual(errors.length, 1);
		const err = errors[0]!.error;
		assert.ok(err instanceof Error);
		assert.strictEqual(err.message, 'effect failed');
		assert.strictEqual(errors[0]!.transport, 'http');
		assert.strictEqual(errors[0]!.method, 'POST');
		assert.strictEqual(errors[0]!.path, '/effect-test');
	});

	test('on_effect_error is called in await_pending_effects mode too, before the response', async () => {
		expect_logged_error('pending effect rejected: Error: effect failed');
		const errors: Array<unknown> = [];
		const result = await create_app_server(
			await create_config({
				await_pending_effects: true,
				create_route_specs: () => [
					define_route({
						method: 'POST',
						path: '/effect-test',
						auth: { account: 'none', actor: 'none' },
						description: 'Route with failing effect',
						input: literal(null),
						output: object({ ok: boolean }),
						handler: async (route) => {
							route.pending_effects.push(Promise.reject(new Error('effect failed')));
							return route_ok({ ok: true });
						}
					})
				],
				on_effect_error: (error) => {
					errors.push(error);
				}
			})
		);

		await result.app.request('/effect-test', {
			method: 'POST',
			headers: { 'content-type': 'application/json' }
		});

		// awaited mode: the flush settled before the response was returned
		assert.strictEqual(errors.length, 1);
	});

	test('bootstrap routes skipped when bootstrap omitted', () => {
		// shared instance has no bootstrap options
		const bootstrap_route = shared.surface_spec.surface.routes.find(
			(r) => r.path === '/api/account/bootstrap'
		);
		assert.isUndefined(bootstrap_route);
	});

	test('body size limit rejects oversized payloads with 413', async () => {
		const result = await create_app_server(
			await create_config({
				max_body_size: 100, // 100 bytes
				create_route_specs: () => [
					define_route({
						method: 'POST',
						path: '/echo',
						auth: { account: 'none', actor: 'none' },
						description: 'Echo input',
						input: loose_object({ data: string }),
						output: loose_object({ ok: boolean }),
						handler: async () => route_ok({ ok: true })
					})
				]
			})
		);

		// Small payload succeeds
		const small_body = JSON.stringify({ data: 'small' });
		const small_res = await result.app.request('/echo', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'content-length': String(new TextEncoder().encode(small_body).length)
			},
			body: small_body
		});
		assert.strictEqual(small_res.status, 200);

		// Oversized payload returns 413
		const large_body = JSON.stringify({ data: 'x'.repeat(200) });
		const large_res = await result.app.request('/echo', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'content-length': String(new TextEncoder().encode(large_body).length)
			},
			body: large_body
		});
		assert.strictEqual(large_res.status, 413);
		const body = await large_res.json();
		assert.strictEqual(body.error, ERROR_PAYLOAD_TOO_LARGE);
		parse_or_throw(REST_PAYLOAD_TOO_LARGE.schema, body);
	});

	test('an oversized Content-Length is refused without reading the request body', async () => {
		const result = await create_app_server(
			await create_config({
				max_body_size: 100, // 100 bytes
				create_route_specs: () => [
					define_route({
						method: 'POST',
						path: '/echo',
						auth: { account: 'none', actor: 'none' },
						description: 'Echo input',
						input: loose_object({ data: string }),
						output: loose_object({ ok: boolean }),
						handler: async () => route_ok({ ok: true })
					})
				]
			})
		);
		// The over-cap reject answers from the header alone: the spy fails the
		// test if anything reads `request.body`, even without consuming it. What
		// the connection does after the 413 is each runtime's, pinned by the
		// cross-backend smuggling probe.
		let body_read = false;
		class BodySpyRequest extends Request {
			override get body(): Request['body'] {
				body_read = true;
				return super.body;
			}
		}
		const large_body = JSON.stringify({ data: 'x'.repeat(200) });
		const res = await result.app.request(
			new BodySpyRequest('http://localhost/echo', {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'content-length': String(new TextEncoder().encode(large_body).length)
				},
				body: large_body
			})
		);
		assert.strictEqual(res.status, 413);
		assert.strictEqual(body_read, false, 'the 413 must not read the request body');
	});

	test('body size limit rejects a streaming (no Content-Length) oversized body', async () => {
		const result = await create_app_server(
			await create_config({
				max_body_size: 100, // 100 bytes
				create_route_specs: () => [
					define_route({
						method: 'POST',
						path: '/echo',
						auth: { account: 'none', actor: 'none' },
						description: 'Echo input',
						input: loose_object({ data: string }),
						output: loose_object({ ok: boolean }),
						handler: async () => route_ok({ ok: true })
					})
				]
			})
		);

		// A ReadableStream body carries no Content-Length, so the request is
		// chunked and takes Hono's *streaming* bodyLimit branch — it reads and
		// counts chunks, rejecting once the cumulative size crosses the cap. The
		// test above exercises the Content-Length-header reject; this one pins the
		// streaming path (the branch that buffers up to the cap before forwarding).
		const stream = new ReadableStream({
			start(controller) {
				controller.enqueue(new TextEncoder().encode('x'.repeat(120)));
				controller.enqueue(new TextEncoder().encode('x'.repeat(120)));
				controller.close();
			}
		});
		const res = await result.app.request('/echo', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: stream,
			duplex: 'half'
		} as RequestInit);
		assert.strictEqual(res.status, 413);
		const body = await res.json();
		assert.strictEqual(body.error, ERROR_PAYLOAD_TOO_LARGE);
		parse_or_throw(REST_PAYLOAD_TOO_LARGE.schema, body);
	});

	test('body size limit defaults to DEFAULT_BODY_LIMIT_BYTES', () => {
		assert.strictEqual(DEFAULT_BODY_LIMIT_BYTES, 1024 * 1024);
	});

	test('a malformed Content-Length is refused with 400 before auth and validation', async () => {
		const result = await create_app_server(
			await create_config({
				max_body_size: 100, // 100 bytes
				create_route_specs: () => [
					define_route({
						method: 'POST',
						path: '/api/echo',
						auth: { account: 'required', actor: 'none' },
						description: 'Echo input',
						input: loose_object({ data: string }),
						output: loose_object({ ok: boolean }),
						handler: async () => route_ok({ ok: true })
					})
				]
			})
		);
		const request = (content_length: string): Response | Promise<Response> =>
			result.app.request('/api/echo', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'Content-Length': content_length },
				body: JSON.stringify({ data: 'x'.repeat(200) })
			});

		// the route alone answers this anonymous caller 401
		const well_formed = await request('2');
		assert.strictEqual(well_formed.status, 401);

		// a length the cap cannot read is refused first, whoever is asking
		for (const content_length of ['abc', '-1', '5, 500']) {
			const res = await request(content_length);
			assert.strictEqual(res.status, 400, content_length);
			assert.deepEqual(await res.json(), { error: ERROR_INVALID_CONTENT_LENGTH });
			assert.strictEqual(res.headers.get('connection'), 'close');
		}
	});

	test('a max_body_size whose one body could pass the process byte budget is refused at assembly', async () => {
		const largest = INBOUND_BYTES_BUDGET_PER_PROCESS - MAX_JSON_TOKENS * 256;
		const error = await assert_rejects(async () =>
			create_app_server(await create_config({ max_body_size: largest + 1 }))
		);
		assert.include(error.message, 'create_app_server: max_body_size');
		assert.include(error.message, "past the process's in-flight budget");
		await create_app_server(await create_config({ max_body_size: largest }));
	});

	test('max_body_size: null disables body size limit', async () => {
		const result = await create_app_server(
			await create_config({
				max_body_size: null,
				create_route_specs: () => [
					define_route({
						method: 'POST',
						path: '/echo',
						auth: { account: 'none', actor: 'none' },
						description: 'Echo input',
						input: loose_object({ data: string }),
						output: loose_object({ ok: boolean }),
						handler: async () => route_ok({ ok: true })
					})
				]
			})
		);

		// Even a larger payload succeeds when limit is disabled
		const body_str = JSON.stringify({ data: 'x'.repeat(5000) });
		const res = await result.app.request('/echo', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: body_str
		});
		assert.strictEqual(res.status, 200);
	});

	// --- Header abuse and path traversal ---

	test('very long URL path does not crash the server', async () => {
		const result = await create_app_server(await create_config());
		const long_path = '/health/' + '../'.repeat(200) + 'etc/passwd';
		const res = await result.app.request(long_path);
		assert.ok(res.status < 500, `expected non-500 for long path, got ${res.status}`);
	});

	test('many repeated headers do not crash the server', async () => {
		const result = await create_app_server(await create_config());
		const headers = new Headers();
		// add many X-Forwarded-For headers
		for (let i = 0; i < 100; i++) {
			headers.append('X-Forwarded-For', `10.0.0.${i % 256}`);
		}
		const res = await result.app.request('/health', { headers });
		assert.ok(res.status < 500, `expected non-500 for many headers, got ${res.status}`);
	});

	test('large cookie header does not crash the server', async () => {
		const result = await create_app_server(await create_config());
		const large_cookie = 'session=' + 'x'.repeat(50_000);
		const res = await result.app.request('/health', {
			headers: { Cookie: large_cookie }
		});
		assert.ok(res.status < 500, `expected non-500 for large cookie, got ${res.status}`);
	});

	test('post_route_middleware appears in surface and is applied', async () => {
		let handler_called = false;
		const result = await create_app_server(
			await create_config({
				post_route_middleware: [
					{
						name: 'mapdata',
						path: '/mapdata/*',
						handler: async (_c, next) => {
							handler_called = true;
							await next();
						}
					}
				]
			})
		);
		const mapdata = result.surface_spec.surface.middleware.find((m) => m.name === 'mapdata');
		assert.isDefined(mapdata);
		assert.strictEqual(mapdata.path, '/mapdata/*');

		// Verify it's actually wired into the Hono app
		await result.app.request('/mapdata/test.pbf');
		assert.isTrue(handler_called);
	});

	test('rpc_endpoints array form is mounted on the app and included in surface', async () => {
		const rpc_spec = {
			method: 'test_noop',
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'none', actor: 'none' },
			side_effects: false,
			input: fuz_void,
			output: object({ ok: literal(true) }),
			async: true,
			description: 'Test action.'
		} as const;
		const result = await create_app_server(
			await create_config({
				rpc_endpoints: [
					{
						path: '/api/rpc',
						actions: [{ spec: rpc_spec, handler: async () => ({ ok: true as const }) }]
					}
				]
			})
		);
		// Surface reflects the endpoint
		const rpc_endpoint = result.surface_spec.surface.rpc_endpoints.find(
			(e) => e.path === '/api/rpc'
		);
		assert.isDefined(rpc_endpoint);
		assert.strictEqual(rpc_endpoint.methods.length, 1);
		assert.strictEqual(rpc_endpoint.methods[0]!.name, 'test_noop');

		// Auto-mounted: the endpoint actually dispatches without the
		// consumer calling create_rpc_endpoint themselves.
		const res = await result.app.request('/api/rpc', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				origin: TEST_ORIGIN
			},
			body: JSON.stringify({ jsonrpc: '2.0', method: 'test_noop', id: 1 })
		});
		const body = await res.json();
		assert.strictEqual(res.status, 200, JSON.stringify(body));
		assert.deepEqual(body, { jsonrpc: '2.0', id: 1, result: { ok: true } });
	});

	test('a void input answers every params shape as pinned', async () => {
		const received: Array<unknown> = [];
		const method = 'void_input';
		const spec = {
			method,
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'none', actor: 'none' },
			side_effects: false,
			input: fuz_void,
			output: object({ ok: literal(true) }),
			async: true,
			description: 'Void-input action.'
		} as const;
		const result = await create_app_server(
			await create_config({
				rpc_endpoints: [
					{
						path: '/api/rpc',
						actions: [
							{
								spec,
								handler: async (input: unknown) => {
									received.push(input);
									return { ok: true as const };
								}
							}
						]
					}
				]
			})
		);
		const surface_methods = result.surface_spec.surface.rpc_endpoints[0]!.methods;
		assert.isNull(surface_methods.find((m) => m.name === method)!.input_schema);

		const post = async (envelope: Record<string, unknown>): Promise<Response> =>
			result.app.request('/api/rpc', {
				method: 'POST',
				headers: { 'content-type': 'application/json', origin: TEST_ORIGIN },
				body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...envelope })
			});
		const get = async (method: string, params?: string): Promise<Response> =>
			result.app.request(
				`/api/rpc?method=${method}&id=1${
					params === undefined ? '' : `&params=${encodeURIComponent(params)}`
				}`,
				{ headers: { origin: TEST_ORIGIN } }
			);
		// each case pins the answer: status and JSON-RPC error code, or the result
		const cases: Array<{
			label: string;
			send: (method: string) => Promise<Response>;
			status: number;
			code: number | null;
		}> = [
			{ label: 'POST absent', send: (m) => post({ method: m }), status: 200, code: null },
			{ label: 'POST {}', send: (m) => post({ method: m, params: {} }), status: 200, code: null },
			{
				label: 'POST null',
				send: (m) => post({ method: m, params: null }),
				status: 400,
				code: JSONRPC_ERROR_CODES.invalid_request
			},
			{
				label: 'POST {nope: 1}',
				send: (m) => post({ method: m, params: { nope: 1 } }),
				status: 400,
				code: JSONRPC_ERROR_CODES.invalid_params
			},
			{ label: 'GET absent', send: (m) => get(m), status: 200, code: null },
			{ label: 'GET {}', send: (m) => get(m, '{}'), status: 200, code: null },
			{ label: 'GET null', send: (m) => get(m, 'null'), status: 200, code: null },
			{
				label: 'GET {"nope":1}',
				send: (m) => get(m, '{"nope":1}'),
				status: 400,
				code: JSONRPC_ERROR_CODES.invalid_params
			}
		];
		for (const { label, send, status, code } of cases) {
			const res = await send(method);
			const body = await res.json();
			const ctx = `${label}: ${JSON.stringify(body)}`;
			assert.strictEqual(res.status, status, ctx);
			if (code === null) {
				assert.deepEqual(body, { jsonrpc: '2.0', id: 1, result: { ok: true } }, ctx);
			} else {
				assert.strictEqual(body.error.code, code, ctx);
			}
		}
		// the handler sees the no-arg call as `undefined` on every accepted shape
		const accepted = cases.filter((c) => c.code === null).length;
		assert.deepEqual(received, Array(accepted).fill(undefined));
	});

	test('rpc_endpoints factory form receives AppServerContext and auto-mounts', async () => {
		let received_ctx: unknown = null;
		const rpc_spec = {
			method: 'test_factory',
			kind: 'request_response',
			initiator: 'frontend',
			auth: { account: 'none', actor: 'none' },
			side_effects: false,
			input: fuz_void,
			output: object({ ok: literal(true) }),
			async: true,
			description: 'Factory-form test action.'
		} as const;
		const result = await create_app_server(
			await create_config({
				rpc_endpoints: (ctx) => {
					received_ctx = ctx;
					return [
						{
							path: '/api/rpc',
							actions: [{ spec: rpc_spec, handler: async () => ({ ok: true as const }) }]
						}
					];
				}
			})
		);
		assert.isNotNull(received_ctx);
		const ctx = received_ctx as any;
		// Context shape matches what create_route_specs receives
		assert.isDefined(ctx.deps);
		assert.isDefined(ctx.deps.db);
		assert.isDefined(ctx.bootstrap_status);
		// Surface reflects the factory-produced endpoint
		const rpc_endpoint = result.surface_spec.surface.rpc_endpoints.find(
			(e) => e.path === '/api/rpc'
		);
		assert.isDefined(rpc_endpoint);
		assert.strictEqual(rpc_endpoint.methods[0]!.name, 'test_factory');
		// Dispatch hits the auto-mounted route
		const res = await result.app.request('/api/rpc', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				origin: TEST_ORIGIN
			},
			body: JSON.stringify({ jsonrpc: '2.0', method: 'test_factory', id: 1 })
		});
		assert.strictEqual(res.status, 200);
	});

	test('rpc_endpoints factory + create_standard_rpc_actions compose', async () => {
		// End-to-end check: the factory form of rpc_endpoints paired with
		// the combined admin+role-grant-offer+account helper should put all 30
		// methods (15 admin + 8 role-grant-offer + 7 account) on the surface
		// and auto-mount them.
		const { create_standard_rpc_actions } = await import('#lib/auth/standard_rpc_actions.ts');
		const result = await create_app_server(
			await create_config({
				rpc_endpoints: (ctx) => [
					{
						path: '/api/rpc',
						actions: create_standard_rpc_actions(ctx.deps, { login_account_rate_limiter: null })
					}
				]
			})
		);
		const rpc_endpoint = result.surface_spec.surface.rpc_endpoints.find(
			(e) => e.path === '/api/rpc'
		);
		assert.isDefined(rpc_endpoint);
		assert.strictEqual(rpc_endpoint.methods.length, 15 + 8 + 7);
		const method_names = new Set(rpc_endpoint.methods.map((m) => m.name));
		// sample a few from each surface
		assert.isTrue(method_names.has('admin_account_find'));
		assert.isTrue(method_names.has('account_delete'));
		assert.isTrue(method_names.has('account_purge'));
		assert.isTrue(method_names.has('account_undelete'));
		assert.isTrue(method_names.has('app_settings_update'));
		assert.isTrue(method_names.has('role_grant_offer_create'));
		assert.isTrue(method_names.has('role_grant_revoke'));
		assert.isTrue(method_names.has('account_verify'));
		assert.isTrue(method_names.has('account_token_create'));
		// Auto-mounted: unauthenticated request to an admin-only method
		// gets the JSON-RPC auth error instead of the Hono 404 we'd see
		// if the route weren't registered.
		const res = await result.app.request('/api/rpc', {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				origin: TEST_ORIGIN
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				method: 'admin_account_find',
				id: 1
			})
		});
		// 401 unauthenticated — the route is mounted and the dispatcher ran
		// the auth check. A 404 would mean the route was never registered;
		// any other non-401 would mean auth landed in the wrong layer.
		assert.strictEqual(res.status, 401);
	});
});
