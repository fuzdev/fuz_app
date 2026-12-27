/**
 * Tests for `create_account_status_route_spec` — account status with bootstrap detection.
 *
 * Exercises metadata, authenticated/unauthenticated behavior, bootstrap_available
 * flag presence, and mutable reference tracking.
 *
 * @module
 */

import { describe, assert, test } from 'vitest';
import { Hono } from 'hono';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { create_account_status_route_spec } from '#lib/auth/account_routes.ts';
import { apply_route_specs } from '#lib/http/route_spec.ts';
import { fuz_auth_guard_resolver } from '#lib/auth/auth_guard_resolver.ts';
import { REQUEST_CONTEXT_KEY, type RequestContext } from '#lib/auth/request_context.ts';
import {
	RESOLVED_AUTH_KEY,
	TEST_CONTEXT_PRESET,
	TEST_CONTEXT_PRESET_KEY
} from '#lib/hono_context.ts';
import { create_test_resolved_auth } from '#lib/testing/resolved_auth.ts';
import { token_scope_full, token_scope_methods, type TokenScope } from '#lib/auth/token_scope.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import { Db } from '#lib/db/db.ts';
import { DbCheckoutError } from '#lib/db/db_checkout_error.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';
import { InboundBytesBudget } from '#lib/http/inbound_budget.ts';

const log = new Logger('test', { level: 'off' });

const TEST_ACCOUNT_ID = '00000000-0000-4000-8000-00000000a001' as Uuid;

/** The row `query_account_summary` reads for the test account. */
const TEST_ACCOUNT_SUMMARY = {
	id: TEST_ACCOUNT_ID,
	username: 'alice',
	email: 'alice@example.com',
	email_verified: false,
	created_at: '2025-01-01T00:00:00Z'
};

/**
 * A stub `Db` holding the test account: an account read answers its summary
 * row, every other read (the actor list) answers none — so the route answers
 * account-only, as for an account with no actor to pick.
 */
const create_status_db = (): Db => {
	const stub = create_stub_db();
	return new Db({
		client: {
			query: async <T>(text: string) => ({
				rows: (/\bFROM account\b/.test(text) ? [TEST_ACCOUNT_SUMMARY] : []) as Array<T>
			})
		},
		transaction: (fn) => stub.transaction(fn)
	});
};

/** Create a test request context for an authenticated user. */
const create_test_ctx = (): RequestContext => ({
	account: { id: TEST_ACCOUNT_ID, username: 'alice' },
	actor: {
		id: '00000000-0000-4000-8000-00000000b001' as Uuid,
		account_id: TEST_ACCOUNT_ID,
		name: 'alice',
		created_at: '2025-01-01T00:00:00Z',
		updated_at: null,
		updated_by: null,
		deleted_at: null,
		deleted_by: null
	},
	role_grants: []
});

/** Create a test Hono app with route specs, optional auth context, its token scope, and the database it reads. */
const create_test_app = (
	specs: Parameters<typeof apply_route_specs>[1],
	auth_ctx?: RequestContext,
	scope?: TokenScope,
	db: Db = create_status_db()
): Hono => {
	const app = new Hono();
	if (auth_ctx) {
		app.use('/*', async (c, next) => {
			(c as any).set(
				RESOLVED_AUTH_KEY,
				scope
					? create_test_resolved_auth({
							credential_type: 'api_token',
							account: auth_ctx.account,
							scope
						})
					: create_test_resolved_auth({
							credential_type: 'session',
							account: auth_ctx.account
						})
			);
			(c as any).set(REQUEST_CONTEXT_KEY, auth_ctx);
			(c as any).set(TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET);
			await next();
		});
	}
	apply_route_specs(app, specs, fuz_auth_guard_resolver, log, db, {
		record_role_snapshot_refusal: null,
		inbound_budget: new InboundBytesBudget()
	});
	return app;
};

describe('account status route spec metadata', () => {
	test('defaults to GET /status with auth none', () => {
		const spec = create_account_status_route_spec();
		assert.strictEqual(spec.method, 'GET');
		assert.strictEqual(spec.path, '/status');
		assert.deepStrictEqual(spec.auth, { account: 'none', actor: 'none' });
	});

	test('accepts a custom path', () => {
		const spec = create_account_status_route_spec({ path: '/custom/status' });
		assert.strictEqual(spec.path, '/custom/status');
	});
});

describe('account status unauthenticated', () => {
	test('returns 401 with error', async () => {
		const spec = create_account_status_route_spec();
		const app = create_test_app([spec]);
		const res = await app.request('/status');
		assert.strictEqual(res.status, 401);
		const body = await res.json();
		assert.strictEqual(body.error, 'authentication_required');
		assert.ok(!('bootstrap_available' in body));
	});

	test('includes bootstrap_available when bootstrap_status is available', async () => {
		const spec = create_account_status_route_spec({ bootstrap_status: { available: true } });
		const app = create_test_app([spec]);
		const res = await app.request('/status');
		assert.strictEqual(res.status, 401);
		const body = await res.json();
		assert.strictEqual(body.bootstrap_available, true);
	});

	test('omits bootstrap_available when not available', async () => {
		const spec = create_account_status_route_spec({ bootstrap_status: { available: false } });
		const app = create_test_app([spec]);
		const res = await app.request('/status');
		assert.strictEqual(res.status, 401);
		const body = await res.json();
		assert.ok(!('bootstrap_available' in body));
	});

	test('omits bootstrap_available when bootstrap_status not provided', async () => {
		const spec = create_account_status_route_spec();
		const app = create_test_app([spec]);
		const res = await app.request('/status');
		assert.strictEqual(res.status, 401);
		const body = await res.json();
		assert.ok(!('bootstrap_available' in body));
	});

	test('bootstrap_available reflects the shared mutable reference', async () => {
		const bootstrap_status = { available: true };
		const spec = create_account_status_route_spec({ bootstrap_status });
		const app = create_test_app([spec]);

		const res1 = await app.request('/status');
		const body1 = await res1.json();
		assert.strictEqual(body1.bootstrap_available, true);

		bootstrap_status.available = false;

		const res2 = await app.request('/status');
		const body2 = await res2.json();
		assert.ok(!('bootstrap_available' in body2));
	});
});

describe('account status query shape', () => {
	// The status route declares NO query schema — the handler reads `acting`
	// via Hono's `c.req.query()`, so unknown keys are invisible and a
	// duplicated key reads as its first occurrence. Pinned because the Rust
	// twin's derived-serde extractor used to answer a duplicated `acting`
	// with axum's plain-text "duplicate field" 400 before auth ran — an
	// anonymously observable backend fingerprint (this backend answers 401).
	test('anonymous with a duplicated acting key → 401, never a query 400', async () => {
		const spec = create_account_status_route_spec();
		const app = create_test_app([spec]);
		const res = await app.request('/status?acting=a&acting=b');
		assert.strictEqual(res.status, 401);
		const body = await res.json();
		assert.strictEqual(body.error, 'authentication_required');
	});

	test('anonymous with unknown query keys → 401 (no strict schema, keys ignored)', async () => {
		const spec = create_account_status_route_spec();
		const app = create_test_app([spec]);
		const res = await app.request('/status?foo=1&bar=2');
		assert.strictEqual(res.status, 401);
	});

	test('authenticated with duplicated + unknown query keys → 200 (query never rejects)', async () => {
		const spec = create_account_status_route_spec();
		const ctx = create_test_ctx();
		const app = create_test_app([spec], ctx);
		const res = await app.request('/status?acting=a&acting=b&foo=1');
		assert.strictEqual(res.status, 200);
	});
});

describe('account status authenticated', () => {
	test('returns account with client fields', async () => {
		const spec = create_account_status_route_spec();
		const ctx = create_test_ctx();
		const app = create_test_app([spec], ctx);
		const res = await app.request('/status');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.account.id, TEST_ACCOUNT_ID);
		assert.strictEqual(body.account.username, 'alice');
		assert.strictEqual(body.account.email, 'alice@example.com');
		assert.strictEqual(body.account.created_at, '2025-01-01T00:00:00Z');
	});

	// That the answer carries no hash or audit column is the summary read's
	// projection, which a stub database can't show: `query_account_summary` is
	// pinned in ./account_queries.db.test.ts, and the strict status body by
	// `describe_standard_integration_tests` (`testing/integration.ts`).

	test('does not include bootstrap_available', async () => {
		const spec = create_account_status_route_spec({ bootstrap_status: { available: true } });
		const ctx = create_test_ctx();
		const app = create_test_app([spec], ctx);
		const res = await app.request('/status');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.ok(!('bootstrap_available' in body));
	});
});

describe('account status cache control', () => {
	const read = async (path: string, ctx?: RequestContext, db?: Db) => {
		const res = await create_test_app(
			[create_account_status_route_spec()],
			ctx,
			undefined,
			db
		).request(path);
		return { status: res.status, cache_control: res.headers.get('cache-control') };
	};

	test('every answer is no-store: the account, the 401, and a refused query', async () => {
		assert.deepStrictEqual(await read('/status', create_test_ctx()), {
			status: 200,
			cache_control: 'no-store'
		});
		assert.deepStrictEqual(await read('/status'), { status: 401, cache_control: 'no-store' });
		assert.deepStrictEqual(await read('/status?acting=%FF', create_test_ctx()), {
			status: 400,
			cache_control: 'no-store'
		});
	});

	test('a failed read of its own is no-store too', async () => {
		const stub = create_stub_db();
		for (const [error, status, logged] of [
			[
				new Error('the read failed'),
				500,
				'Unhandled handler error: GET /status Error: the read failed'
			],
			[
				new DbCheckoutError({ cause: new Error('pool exhausted') }),
				503,
				'database unavailable: DbCheckoutError'
			]
		] as const) {
			expect_logged_error(logged);
			const db = new Db({
				client: {
					query: async () => {
						throw error;
					}
				},
				transaction: (fn) => stub.transaction(fn)
			});
			assert.deepStrictEqual(await read('/status', create_test_ctx(), db), {
				status,
				cache_control: 'no-store'
			});
		}
	});
});

describe('account status narrowed token', () => {
	// Rule 3 in the disposition of a route that answers anonymous callers: a
	// scope-narrowed token gets the anonymous answer byte for byte, never the
	// account's email, its verification, or the actor's role grants.
	for (const available of [false, true]) {
		test(`answers as the anonymous caller (bootstrap available: ${available})`, async () => {
			const spec = create_account_status_route_spec({ bootstrap_status: { available } });
			const anonymous = await create_test_app([spec]).request('/status');
			const narrowed = await create_test_app(
				[spec],
				create_test_ctx(),
				token_scope_methods(['account_verify'])
			).request('/status');
			assert.strictEqual(narrowed.status, 401);
			assert.strictEqual(narrowed.status, anonymous.status);
			assert.strictEqual(await narrowed.text(), await anonymous.text());
		});
	}

	test('a full-scope token reads the account', async () => {
		const spec = create_account_status_route_spec({ bootstrap_status: { available: true } });
		const app = create_test_app([spec], create_test_ctx(), token_scope_full());
		const res = await app.request('/status');
		assert.strictEqual(res.status, 200);
		const body = await res.json();
		assert.strictEqual(body.account.email, 'alice@example.com');
	});
});
