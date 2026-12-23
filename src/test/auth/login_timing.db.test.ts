/**
 * Login timing-hardening tests.
 *
 * Two aspects, both guarding against username-enumeration timing oracles:
 *
 * - **Branch behavior** (`login verify_dummy behavior`) — the login handler
 *   calls the correct password verification branch:
 *   - Non-existent username → `verify_dummy` called (Argon2id timing equalized)
 *   - Existing username, wrong password → `verify_password` called
 * - **Wall-clock floor** (`login denial timing floor`) — every 401 elapses at
 *   least the configured `login_fail_floor_ms`, so the not-found path and the
 *   found-wrong-password path converge in observed time. This is the login twin of the signup floor asserted in
 *   `invite_signup.integration.db.test.ts`, and pins the floor mechanism that
 *   `docs/security.md` §Account Enumeration Prevention advertises.
 *
 * @module
 */

import { describe, test, assert, beforeAll, afterAll, beforeEach } from 'vitest';

import { stub_password_deps } from '#lib/testing/app_server.ts';
import { create_test_app, type TestApp } from '#lib/testing/test_app.ts';
import { check_db_invariants_after_suite } from '#lib/testing/db_invariants.ts';
import { TEST_ORIGIN } from '#lib/testing/test_origin.ts';
import { create_account_route_specs } from '#lib/auth/account_routes.ts';
import { prefix_route_specs, type RouteSpec } from '#lib/http/route_spec.ts';
import type { PasswordHashDeps } from '#lib/auth/password.ts';
import { ServiceUnavailableError } from '#lib/http/service_unavailable.ts';
import { ARGON2_BUSY_MESSAGE } from '#lib/auth/password_argon2.ts';
import type { AppServerContext } from '#lib/server/app_server_context.ts';

const session_cookie_name = '__Host-test_session';

const login_headers = {
	'Content-Type': 'application/json',
	host: 'localhost',
	origin: TEST_ORIGIN
};

interface TrackingPasswordDeps {
	deps: PasswordHashDeps;
	verify_password_count: number;
	verify_dummy_count: number;
	reset: () => void;
}

const create_tracking_password_deps = (): TrackingPasswordDeps => {
	const state = { verify_password_count: 0, verify_dummy_count: 0 };
	const deps: PasswordHashDeps = {
		hash_password: stub_password_deps.hash_password,
		verify_password: async (p, h) => {
			state.verify_password_count++;
			return stub_password_deps.verify_password(p, h);
		},
		verify_dummy: async (p) => {
			state.verify_dummy_count++;
			return stub_password_deps.verify_dummy(p);
		}
	};
	return {
		deps,
		get verify_password_count() {
			return state.verify_password_count;
		},
		get verify_dummy_count() {
			return state.verify_dummy_count;
		},
		reset() {
			state.verify_password_count = 0;
			state.verify_dummy_count = 0;
		}
	};
};

describe('login verify_dummy behavior', () => {
	let test_app: TestApp;
	const tracking = create_tracking_password_deps();

	beforeAll(async () => {
		test_app = await create_test_app({
			session_cookie_name,
			password: tracking.deps,
			create_route_specs: (ctx) =>
				prefix_route_specs(
					'/api/account',
					create_account_route_specs(ctx.deps, {
						session_cookie_name,
						login_ip_rate_limiter: ctx.login_ip_rate_limiter,
						login_account_rate_limiter: ctx.login_account_rate_limiter,
						login_success_rate_limiter: ctx.login_success_rate_limiter,
						// these tests assert the verify-branch, not timing — skip the
						// ~250ms denial floor so they stay fast (the floor has its own
						// describe block below)
						login_fail_floor_ms: 0
					})
				)
		});
	});

	// the app is built in `beforeAll`, outside any test, so it is checked
	// once the describe's tests are done, ahead of the cleanup
	// eslint-disable-next-line no-empty-pattern
	afterAll(async ({}, suite) => {
		try {
			await check_db_invariants_after_suite(suite, test_app);
		} finally {
			await test_app.cleanup();
		}
	});

	beforeEach(() => {
		tracking.reset();
	});

	test('non-existent username calls verify_dummy, not verify_password', async () => {
		const res = await test_app.app.request('/api/account/login', {
			method: 'POST',
			headers: login_headers,
			body: JSON.stringify({ username: 'nonexistent', password: 'any-password-1234' })
		});
		assert.strictEqual(res.status, 401);
		assert.strictEqual(tracking.verify_dummy_count, 1, 'verify_dummy should be called once');
		assert.strictEqual(tracking.verify_password_count, 0, 'verify_password should not be called');
	});

	test('a whitespace-only username is a 400 with the trim message, verifying nothing', async () => {
		for (const username of [' ', '﻿', '  ', '\t\n']) {
			const res = await test_app.app.request('/api/account/login', {
				method: 'POST',
				headers: login_headers,
				body: JSON.stringify({ username, password: 'any-password-1234' })
			});
			assert.strictEqual(res.status, 400, JSON.stringify(username));
			const body = await res.json();
			assert.strictEqual(body.error, 'invalid_request_body');
			// the issue's `message` is its `format_issue` line, the path ahead of the text
			assert.deepStrictEqual(
				body.issues.map((i: { path: Array<string>; message: string }) => [i.path, i.message]),
				[[['username'], 'username: Username must not be empty after trimming whitespace']]
			);
		}
		assert.strictEqual(tracking.verify_dummy_count, 0);
		assert.strictEqual(tracking.verify_password_count, 0);
	});

	test('existing username with wrong password calls verify_password, not verify_dummy', async () => {
		const res = await test_app.app.request('/api/account/login', {
			method: 'POST',
			headers: login_headers,
			body: JSON.stringify({ username: 'keeper', password: 'wrong-password-1234' })
		});
		assert.strictEqual(res.status, 401);
		assert.strictEqual(tracking.verify_password_count, 1, 'verify_password should be called once');
		assert.strictEqual(tracking.verify_dummy_count, 0, 'verify_dummy should not be called');
	});
});

// --- Denial timing floor ---
//
// `verify_dummy` equalizes Argon2id on the not-found path. Without a floor, the
// rest of the work could still tell it from the found-wrong-password path by
// response time, a username-enumeration oracle. The handler starts the floor timer
// before the account lookup and awaits it after the verify, so a 401 takes
// `max(work, delay)`.
// The default stub password deps make the work fast, so elapsed ≈ the floor.
// Mirrors `invite_signup.integration.db.test.ts` §"signup denial timing floor".
describe('login denial timing floor', () => {
	const FLOOR_MS = 80;
	// Dedicated factory with a non-zero floor and no jitter (determinism); the
	// behavioral suite above disables the floor so it stays fast.
	const create_route_specs_floored = (ctx: AppServerContext): Array<RouteSpec> =>
		prefix_route_specs(
			'/api/account',
			create_account_route_specs(ctx.deps, {
				session_cookie_name,
				login_ip_rate_limiter: ctx.login_ip_rate_limiter,
				login_account_rate_limiter: ctx.login_account_rate_limiter,
				login_success_rate_limiter: ctx.login_success_rate_limiter,
				login_fail_floor_ms: FLOOR_MS,
				login_fail_jitter_ms: 0
			})
		);

	test('non-existent username (401) takes at least the floor', async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs: create_route_specs_floored
		});
		const t0 = performance.now();
		const res = await test_app.app.request('/api/account/login', {
			method: 'POST',
			headers: login_headers,
			body: JSON.stringify({ username: 'nonexistent-floor', password: 'any-password-1234' })
		});
		const elapsed = performance.now() - t0;
		await test_app.cleanup();
		assert.strictEqual(res.status, 401);
		// Generous lower bound — setTimeout granularity is ~1-15ms across
		// platforms and `performance.now()` is bucketed.
		assert.ok(
			elapsed >= FLOOR_MS - 10,
			`expected elapsed (${elapsed.toFixed(1)}ms) >= ${FLOOR_MS - 10}ms (floor=${FLOOR_MS})`
		);
	});

	test('existing username with wrong password (401) takes at least the floor', async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs: create_route_specs_floored
		});
		const t0 = performance.now();
		const res = await test_app.app.request('/api/account/login', {
			method: 'POST',
			headers: login_headers,
			body: JSON.stringify({
				username: test_app.backend.account.username,
				password: 'wrong-password-1234'
			})
		});
		const elapsed = performance.now() - t0;
		await test_app.cleanup();
		assert.strictEqual(res.status, 401);
		assert.ok(
			elapsed >= FLOOR_MS - 10,
			`expected elapsed (${elapsed.toFixed(1)}ms) >= ${FLOOR_MS - 10}ms (floor=${FLOOR_MS})`
		);
	});

	test('a slow account lookup counts toward the floor', async () => {
		const floor_ms = 600;
		const lookup_ms = 500;
		// `Object.create` keeps every other member of the route and its `db` as they are
		const with_slow_lookup = (spec: RouteSpec): RouteSpec => ({
			...spec,
			handler: (route) => {
				const slow_db = Object.create(route.db, {
					query_one: {
						value: async (text: string, values?: Array<unknown>) => {
							await new Promise((resolve) => setTimeout(resolve, lookup_ms));
							return route.db.query_one(text, values);
						}
					}
				});
				return spec.handler(Object.create(route, { db: { value: slow_db } }));
			}
		});
		const test_app = await create_test_app({
			session_cookie_name,
			create_route_specs: (ctx) =>
				prefix_route_specs(
					'/api/account',
					create_account_route_specs(ctx.deps, {
						session_cookie_name,
						login_ip_rate_limiter: ctx.login_ip_rate_limiter,
						login_account_rate_limiter: ctx.login_account_rate_limiter,
						login_success_rate_limiter: ctx.login_success_rate_limiter,
						login_fail_floor_ms: floor_ms,
						login_fail_jitter_ms: 0
					}).map((spec) => (spec.path === '/login' ? with_slow_lookup(spec) : spec))
				)
		});
		try {
			for (const username of ['nonexistent-slow', test_app.backend.account.username]) {
				const t0 = performance.now();
				const res = await test_app.app.request('/api/account/login', {
					method: 'POST',
					headers: login_headers,
					body: JSON.stringify({ username, password: 'wrong-password-1234' })
				});
				const elapsed = performance.now() - t0;
				assert.strictEqual(res.status, 401, username);
				assert.ok(
					elapsed >= floor_ms - 10,
					`${username}: ${elapsed.toFixed(1)}ms, under the floor`
				);
				// a floor started after the lookup would take the sum of the two
				assert.ok(
					elapsed < floor_ms + lookup_ms - 100,
					`${username}: ${elapsed.toFixed(1)}ms, the lookup added to the floor`
				);
			}
		} finally {
			await test_app.cleanup();
		}
	});
});

describe('login refused at password admission', () => {
	const busy = (): Promise<never> =>
		Promise.reject(new ServiceUnavailableError(ARGON2_BUSY_MESSAGE));

	test('answers the flat 503 on the found and the missed account alike, writing no row', async () => {
		const test_app = await create_test_app({
			session_cookie_name,
			password: { ...stub_password_deps, verify_password: busy, verify_dummy: busy },
			create_route_specs: (ctx) =>
				prefix_route_specs(
					'/api/account',
					create_account_route_specs(ctx.deps, {
						session_cookie_name,
						login_ip_rate_limiter: ctx.login_ip_rate_limiter,
						login_account_rate_limiter: ctx.login_account_rate_limiter,
						login_success_rate_limiter: ctx.login_success_rate_limiter,
						login_fail_floor_ms: 0
					})
				)
		});
		for (const username of ['keeper', 'nonexistent']) {
			const res = await test_app.app.request('/api/account/login', {
				method: 'POST',
				headers: login_headers,
				body: JSON.stringify({ username, password: 'any-password-1234' })
			});
			assert.strictEqual(res.status, 503, username);
			assert.deepStrictEqual(await res.json(), { error: 'service_unavailable' });
		}
		const rows = await test_app.backend.deps.db.query<{ count: number }>(
			"SELECT count(*)::int AS count FROM audit_log WHERE event_type = 'login'"
		);
		assert.strictEqual(rows[0]!.count, 0);
	});
});
