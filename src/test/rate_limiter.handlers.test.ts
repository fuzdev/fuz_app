/**
 * Integration tests for rate limiting through the login and signup HTTP handlers.
 *
 * Uses vi.mock to stub query functions — no real database needed.
 * Focuses on verifying that handlers correctly integrate with the RateLimiter:
 * checking before work, recording failures, forgiving the *account-grain*
 * bucket on success while the per-IP aggregate keeps accumulating, and using
 * the trusted proxy middleware for IP extraction. The bearer group is the
 * inverse — it pins that the bearer path carries no limiter at all.
 *
 * @module
 */

import { describe, test, assert, vi, afterEach } from 'vitest';
import { Hono } from 'hono';

import {
	IN_FLIGHT_RETRY_AFTER_SECONDS,
	RateLimiter,
	RESERVATION_WAIT_MAX_MS
} from '#lib/rate_limiter.ts';
import { create_account_route_specs } from '#lib/auth/account_routes.ts';
import { login_account_rate_key, login_name_rate_key } from '#lib/auth/account_rate_keys.ts';
import { create_signup_route_specs } from '#lib/auth/signup_routes.ts';
import { apply_route_specs } from '#lib/http/route_spec.ts';
import { fuz_auth_guard_resolver } from '#lib/auth/auth_guard_resolver.ts';
import { PASSWORD_LENGTH_MAX } from '#lib/auth/password.ts';
import { create_bearer_auth_middleware } from '#lib/auth/bearer_auth.ts';
import {
	create_test_raw_api_token,
	create_test_validated_api_token
} from '#lib/testing/entities.ts';
import { ERROR_RATE_LIMIT_EXCEEDED, ERROR_INVALID_CREDENTIALS } from '#lib/http/error_schemas.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { Db } from '#lib/db/db.ts';
import { create_stub_db, create_test_audit_emitter } from '#lib/testing/stubs.ts';
import { create_realtime_closer } from '#lib/actions/connection_closer.ts';
import { create_realtime_notification_sender } from '#lib/actions/notification_sender.ts';
import {
	create_test_limiter,
	TEST_CONNECTION_IP,
	TEST_LIMITER_MAX_ATTEMPTS,
	TEST_LIMITER_WINDOW_MS,
	test_proxy_middleware
} from './rate_limiter_test_helpers.ts';
import { create_test_keyring } from './auth/session_test_helpers.ts';
import { create_request_tracker } from '#lib/http/pending_effects.ts';
import { InboundBytesBudget } from '#lib/http/inbound_budget.ts';
import { expect_logged_error } from '#lib/testing/logged_errors.ts';

const log = new Logger('test', { level: 'off' });

// --- Mock wrappers for module-level query functions ---
const {
	mock_account_with_password_hash,
	mock_session_create,
	mock_session_enforce_limit,
	mock_validate_api_token,
	mock_account_by_id,
	mock_resolve_actor,
	mock_role_grant_find_active,
	mock_invite_find_unclaimed_match,
	mock_invite_claim,
	mock_create_account_with_actor,
	mock_app_settings_load,
	mock_lock_verified,
	created_account_with_actor
} = vi.hoisted(() => ({
	mock_lock_verified: vi.fn((..._args: Array<any>): Promise<boolean> => Promise.resolve(true)),
	mock_account_with_password_hash: vi.fn((..._args: Array<any>) => Promise.resolve(null)),
	mock_session_create: vi.fn((..._args: Array<any>) => Promise.resolve()),
	mock_session_enforce_limit: vi.fn((..._args: Array<any>) => Promise.resolve([])),
	mock_validate_api_token: vi.fn((..._args: Array<any>) => Promise.resolve(undefined)),
	mock_account_by_id: vi.fn((..._args: Array<any>): Promise<any> => Promise.resolve(null)),
	mock_resolve_actor: vi.fn((..._args: Array<any>): Promise<any> => Promise.resolve(null)),
	mock_role_grant_find_active: vi.fn((..._args: Array<any>): Promise<any> => Promise.resolve([])),
	mock_invite_find_unclaimed_match: vi.fn((..._args: Array<any>): Promise<any> =>
		Promise.resolve(null)
	),
	mock_invite_claim: vi.fn((..._args: Array<any>): Promise<any> => Promise.resolve(true)),
	mock_create_account_with_actor: vi.fn((..._args: Array<any>): Promise<any> =>
		Promise.reject(new Error('set per test'))
	),
	/**
	 * What `query_create_account_with_actor` returns, as far as signup reads
	 * it: the new rows' ids and the account's username, the one it was given.
	 */
	created_account_with_actor: (
		_deps: unknown,
		input: { username: string }
	): Promise<{ account: { id: string; username: string }; actor: { id: string } }> =>
		Promise.resolve({
			account: { id: '00000000-0000-4000-8000-00000000a001', username: input.username },
			actor: { id: '00000000-0000-4000-8000-00000000b001' }
		}),
	mock_app_settings_load: vi.fn((..._args: Array<any>): Promise<any> =>
		Promise.resolve({ open_signup: false, updated_at: null, updated_by: null })
	)
}));

vi.mock('#lib/auth/account_queries.ts', () => ({
	query_account_with_password_hash: (...a: Array<any>) => mock_account_with_password_hash(...a),
	query_account_by_id: (...a: Array<any>) => mock_account_by_id(...a),
	query_actor_by_id: (...a: Array<any>) => mock_resolve_actor(...a),
	query_active_actors_by_account: async (..._a: Array<any>) => {
		const actor = await mock_resolve_actor(..._a);
		return actor ? [actor] : [];
	},
	query_create_account_with_actor: (...a: Array<any>) => mock_create_account_with_actor(...a),
	// the login's locked re-read finds the account as its verify read it
	query_account_lock_verified: (...a: Array<any>) => mock_lock_verified(...a)
}));

vi.mock('#lib/auth/invite_queries.ts', () => ({
	query_invite_find_unclaimed_match_for_update: (...a: Array<any>) =>
		mock_invite_find_unclaimed_match(...a),
	query_invite_claim_unscoped: (...a: Array<any>) => mock_invite_claim(...a)
}));

// The signup handler reads `open_signup` fresh on every request; these tests
// run against mocked queries (no DB), so stub the load — the closed default,
// reset per signup app; the open-signup cases override it.
vi.mock('#lib/auth/app_settings_queries.ts', () => ({
	query_app_settings_load: (...a: Array<any>) => mock_app_settings_load(...a)
}));

vi.mock('#lib/auth/session_queries.ts', async (importOriginal) => {
	const actual = await importOriginal<typeof import('#lib/auth/session_queries.ts')>();
	return {
		...actual,
		query_create_session: (...a: Array<any>) => mock_session_create(...a),
		query_session_enforce_limit: (...a: Array<any>) => mock_session_enforce_limit(...a)
	};
});

vi.mock('#lib/auth/api_token_queries.ts', () => ({
	query_validate_api_token: (...a: Array<any>) => mock_validate_api_token(...a),
	query_api_token_touch: async () => {}
}));

// Audit fan-out is mocked via the `audit` slot on the deps factory below
// (see `create_test_audit_emitter()`) — the bound `AuditEmitter` is the
// single seam for fan-out.

vi.mock('#lib/auth/role_grant_queries.ts', () => ({
	query_role_grant_find_active_for_actor: (...a: Array<any>) => mock_role_grant_find_active(...a)
}));

// --- Shared fixtures ---

const keyring = create_test_keyring('integration-test-key-at-least-32-chars');
const session_cookie_name = '__Host-test_session';

/**
 * Transactions open on `db` right now — to pin that a request waiting for a
 * rate-limit slot, or in its Argon2 work, holds none.
 */
const transactions = { open: 0 };
const db = new Db({
	client: { query: async () => ({ rows: [] }) },
	transaction: async (fn) => {
		transactions.open++;
		try {
			return await fn(create_stub_db());
		} finally {
			transactions.open--;
		}
	}
});

/** What the login lookup (`query_account_with_password_hash`) answers. */
const fake_account = {
	id: 'acc_test',
	username: 'testuser',
	password_hash: 'fake_hash'
};

// --- Login helpers ---

interface LoginTestApp {
	app: Hono;
	find_account_with_password_hash: ReturnType<typeof vi.fn>;
	session_create: ReturnType<typeof vi.fn>;
	mock_verify_password: ReturnType<typeof vi.fn>;
	mock_verify_dummy: ReturnType<typeof vi.fn>;
	/** The audit emitter's `emit`, spied. */
	audit_emit: ReturnType<typeof vi.fn>;
}

const create_login_app = (
	login_ip_rate_limiter: RateLimiter | null,
	login_account_rate_limiter: RateLimiter | null = null,
	login_success_rate_limiter: RateLimiter | null = null
): LoginTestApp => {
	// Reset module-level mocks for login tests
	mock_account_with_password_hash.mockReset().mockImplementation(() => Promise.resolve(null));
	mock_lock_verified.mockReset().mockImplementation(() => Promise.resolve(true));
	mock_session_create.mockReset().mockImplementation(() => Promise.resolve());
	mock_session_enforce_limit.mockReset().mockImplementation(() => Promise.resolve([]));
	// Login itself is account-only, but the request_context middleware that
	// runs on any subsequent /api request resolves the acting actor on the
	// authenticated account. Default to a valid actor so the post-login path
	// works in tests that exercise it; tests of the missing-actor branch
	// override per-test.
	mock_resolve_actor
		.mockReset()
		.mockImplementation(() => Promise.resolve({ id: 'actor_login_test' }));

	const mock_verify_password = vi.fn(() => Promise.resolve(false));
	const mock_verify_dummy = vi.fn(() => Promise.resolve(false));
	const audit = create_test_audit_emitter();
	const audit_emit = vi.fn(audit.emit);
	audit.emit = audit_emit;

	const route_specs = create_account_route_specs(
		{
			log,
			keyring,
			password: {
				hash_password: vi.fn(),
				verify_password: mock_verify_password,
				verify_dummy: mock_verify_dummy
			},
			audit,
			connection_closer: create_realtime_closer(),
			notification_sender: create_realtime_notification_sender(),
			request_tracker: create_request_tracker()
		},
		{
			session_cookie_name,
			login_ip_rate_limiter,
			login_account_rate_limiter,
			login_success_rate_limiter,
			// disable the 401 minimum-delay floor so failure tests don't wait
			// ~250ms × N attempts
			login_fail_floor_ms: 0
		}
	);

	const app = new Hono();
	app.use('*', test_proxy_middleware);
	apply_route_specs(app, route_specs, fuz_auth_guard_resolver, log, db, {
		record_role_snapshot_refusal: null,
		inbound_budget: new InboundBytesBudget()
	});

	return {
		app,
		find_account_with_password_hash: mock_account_with_password_hash,
		session_create: mock_session_create,
		mock_verify_password,
		mock_verify_dummy,
		audit_emit
	};
};

const login_request = (app: Hono, headers?: Record<string, string>): Response | Promise<Response> =>
	app.request('/login', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: JSON.stringify({ username: 'testuser', password: 'valid_password_123' })
	});

// --- Bearer auth helpers ---

interface BearerTestApp {
	app: Hono;
	mock_validate: ReturnType<typeof vi.fn>;
}

const create_bearer_app = (): BearerTestApp => {
	const mock_validate = vi.fn(() => Promise.resolve(undefined));
	mock_validate_api_token.mockReset().mockImplementation(mock_validate);
	mock_account_by_id.mockReset().mockImplementation(() => Promise.resolve(null));
	mock_resolve_actor.mockReset().mockImplementation(() => Promise.resolve(null));
	mock_role_grant_find_active.mockReset().mockImplementation(() => Promise.resolve([]));

	const bearer_middleware = create_bearer_auth_middleware({ db }, log);

	const app = new Hono();
	app.use('*', test_proxy_middleware);
	app.use('/api/*', bearer_middleware);
	app.get('/api/test', (c) => c.json({ ok: true }));

	return { app, mock_validate };
};

const bearer_request = (
	app: Hono,
	token = create_test_raw_api_token('invalid'),
	headers?: Record<string, string>
): Response | Promise<Response> =>
	app.request('/api/test', {
		method: 'GET',
		headers: { Authorization: `Bearer ${token}`, ...headers }
	});

// --- Tests ---

afterEach(() => {
	vi.restoreAllMocks();
});

describe('login handler rate limiting', () => {
	test('returns 429 with rate_limit_exceeded when limit exhausted', async () => {
		const limiter = create_test_limiter();
		const { app } = create_login_app(limiter);

		// Exhaust the limit with failed login attempts
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			const res = await login_request(app);
			assert.strictEqual(res.status, 401);
		}

		// Next request should be rate-limited
		const res = await login_request(app);
		assert.strictEqual(res.status, 429);
		const body = await res.json();
		assert.strictEqual(body.error, ERROR_RATE_LIMIT_EXCEEDED);
		assert.strictEqual(typeof body.retry_after, 'number');
		assert.ok(body.retry_after > 0);

		limiter.dispose();
	});

	test('429 response contains only error and retry_after (no sensitive data)', async () => {
		const limiter = create_test_limiter();
		const { app } = create_login_app(limiter);

		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			await login_request(app);
		}

		const res = await login_request(app);
		const body = await res.json();
		const keys = Object.keys(body);
		assert.deepStrictEqual(keys.sort(), ['error', 'retry_after']);

		// No session cookie set on rate-limited response
		assert.strictEqual(res.headers.get('Set-Cookie'), null, '429 should not set a session cookie');

		limiter.dispose();
	});

	test('blocked request skips auth queries and password verification', async () => {
		const limiter = create_test_limiter();
		const { app, find_account_with_password_hash, mock_verify_password, mock_verify_dummy } =
			create_login_app(limiter);

		// Exhaust the limit
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			await login_request(app);
		}

		const db_calls = find_account_with_password_hash.mock.calls.length;
		const pw_calls = mock_verify_password.mock.calls.length;
		const dummy_calls = mock_verify_dummy.mock.calls.length;

		// Blocked request — rate limit check short-circuits before any auth work
		const res = await login_request(app);
		assert.strictEqual(res.status, 429);

		assert.strictEqual(
			find_account_with_password_hash.mock.calls.length,
			db_calls,
			'should not query DB when rate-limited'
		);
		assert.strictEqual(
			mock_verify_password.mock.calls.length,
			pw_calls,
			'should not verify password when rate-limited'
		);
		assert.strictEqual(
			mock_verify_dummy.mock.calls.length,
			dummy_calls,
			'should not call verify_dummy when rate-limited'
		);

		limiter.dispose();
	});

	test('a concurrent burst gets at most the cap past the limiter', async () => {
		// Every request of the burst would pass a check made before the lookup;
		// the reservation counts each one in flight, so exactly the cap gets
		// through.
		const limiter = create_test_limiter();
		const { app, mock_verify_dummy } = create_login_app(limiter);

		const responses = await Promise.all(
			Array.from({ length: TEST_LIMITER_MAX_ATTEMPTS * 2 }, async () => login_request(app))
		);

		const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
		assert.deepStrictEqual(statuses, [
			...Array<number>(TEST_LIMITER_MAX_ATTEMPTS).fill(401),
			...Array<number>(TEST_LIMITER_MAX_ATTEMPTS).fill(429)
		]);
		assert.strictEqual(mock_verify_dummy.mock.calls.length, TEST_LIMITER_MAX_ATTEMPTS);
		assert.strictEqual(limiter.check(TEST_CONNECTION_IP).remaining, 0);

		limiter.dispose();
	});

	test('a concurrent burst of correct logins past the cap all succeed, later', async () => {
		// Attempts count while in flight whatever their outcome, so a burst of
		// correct logins meets the cap too. The ones past it wait for a slot (at
		// most the cap of them) rather than being refused.
		const limiter = create_test_limiter();
		const { app, find_account_with_password_hash, mock_verify_password } =
			create_login_app(limiter);
		find_account_with_password_hash.mockImplementation(() => Promise.resolve(fake_account));
		mock_verify_password.mockImplementation(() => Promise.resolve(true));

		const responses = await Promise.all(
			Array.from({ length: TEST_LIMITER_MAX_ATTEMPTS * 2 }, async () => login_request(app))
		);

		assert.deepStrictEqual(
			responses.map((r) => r.status),
			Array<number>(TEST_LIMITER_MAX_ATTEMPTS * 2).fill(200)
		);
		assert.strictEqual(limiter.check(TEST_CONNECTION_IP).remaining, TEST_LIMITER_MAX_ATTEMPTS);

		limiter.dispose();
	});

	test('a login waiting for a slot, or in its verify, holds no database transaction', async () => {
		const limiter = create_test_limiter();
		const { app, find_account_with_password_hash, mock_verify_password } =
			create_login_app(limiter);
		find_account_with_password_hash.mockImplementation(() => Promise.resolve(fake_account));
		const verifies: Array<(valid: boolean) => void> = [];
		mock_verify_password.mockImplementation(
			() => new Promise<boolean>((resolve) => verifies.push(resolve))
		);
		const requests = Array.from({ length: TEST_LIMITER_MAX_ATTEMPTS * 2 }, async () =>
			login_request(app)
		);
		while (verifies.length < TEST_LIMITER_MAX_ATTEMPTS) await new Promise((r) => setImmediate(r));
		await new Promise((r) => setImmediate(r));

		// the cap's worth in the verify, as many again parked on the limiter
		assert.strictEqual(verifies.length, TEST_LIMITER_MAX_ATTEMPTS);
		assert.strictEqual(transactions.open, 0, 'a parked or verifying login holds no transaction');

		mock_verify_password.mockImplementation(() => Promise.resolve(true));
		for (const resolve of verifies) resolve(true);
		for (const res of await Promise.all(requests)) assert.strictEqual(res.status, 200);
		limiter.dispose();
	});

	test('a login that waits out RESERVATION_WAIT_MAX_MS answers 429 with retry_after 1', async () => {
		vi.useFakeTimers();
		try {
			const limiter = create_test_limiter();
			const { app, find_account_with_password_hash, mock_verify_password } =
				create_login_app(limiter);
			find_account_with_password_hash.mockImplementation(() => Promise.resolve(fake_account));
			// The first logins hold their slots in the verify until released.
			const verifies: Array<(valid: boolean) => void> = [];
			mock_verify_password.mockImplementation(
				() => new Promise<boolean>((resolve) => verifies.push(resolve))
			);
			const holding = Array.from({ length: TEST_LIMITER_MAX_ATTEMPTS }, async () =>
				login_request(app)
			);
			await vi.advanceTimersByTimeAsync(0);
			assert.strictEqual(verifies.length, TEST_LIMITER_MAX_ATTEMPTS);

			const waiting = Promise.resolve(login_request(app));
			await vi.advanceTimersByTimeAsync(RESERVATION_WAIT_MAX_MS);
			const res = await waiting;
			assert.strictEqual(res.status, 429);
			assert.deepStrictEqual(await res.json(), {
				error: ERROR_RATE_LIMIT_EXCEEDED,
				retry_after: IN_FLIGHT_RETRY_AFTER_SECONDS
			});

			for (const resolve of verifies) resolve(true);
			for (const res of await Promise.all(holding)) assert.strictEqual(res.status, 200);
			limiter.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	test('failed login (account not found) records an attempt', async () => {
		const limiter = create_test_limiter();
		const { app } = create_login_app(limiter);

		// find_account_with_password_hash returns null by default (account not found)
		const res = await login_request(app);
		assert.strictEqual(res.status, 401);

		// IP is the test connection IP (no X-Forwarded-For) — one attempt consumed
		assert.strictEqual(limiter.check(TEST_CONNECTION_IP).remaining, TEST_LIMITER_MAX_ATTEMPTS - 1);

		limiter.dispose();
	});

	test('failed login (wrong password) records an attempt', async () => {
		const limiter = create_test_limiter();
		const { app, find_account_with_password_hash } = create_login_app(limiter);

		// Account exists but password verification fails (mock default is false)
		find_account_with_password_hash.mockResolvedValueOnce(fake_account);

		const res = await login_request(app);
		assert.strictEqual(res.status, 401);

		assert.strictEqual(limiter.check(TEST_CONNECTION_IP).remaining, TEST_LIMITER_MAX_ATTEMPTS - 1);

		limiter.dispose();
	});

	test('IP budget survives interleaved successes (distributed-spray backstop)', async () => {
		// The invariant stated adversarially: failed guesses from one IP,
		// interleaved with the attacker's own successful logins, must still 429
		// within a bounded total-request budget.
		//
		// The `budget` bound is what makes this adversarial rather than a
		// behavior snapshot. A "decrement instead of zero" implementation still
		// loops to the iteration cap and fails here — which is the point, since
		// that alternative reads as a moderate compromise and is not one: at the
		// cap the attacker just cycles success/guess forever.
		//
		// Scope: only the per-IP limiter is wired here, so every request can use
		// the one `login_request` username without the account bucket
		// confounding the count. The full shape — guesses against *distinct*
		// victim usernames, which is what makes the attack worth mounting — is
		// pinned over real HTTP on both spines by the `login_security`
		// cross-backend suite.
		const limiter = create_test_limiter();
		const { app, find_account_with_password_hash, mock_verify_password } =
			create_login_app(limiter);

		let budget = 0;
		let limited = false;

		/** One request. Returns `true` once the IP bucket trips. */
		const spend = async (expected: number): Promise<boolean> => {
			const res = await login_request(app);
			budget++;
			// Either leg may trip: the aggregate governs the *address*, so once
			// it fills the attacker's own login is refused too. That is the
			// property — no move from this IP buys more attempts.
			if (res.status === 429) {
				// Pin *which* limiter answered. Only the IP one is wired here,
				// so a 429 can't come from anywhere else — assert it anyway, so
				// a future test that wires a second limiter can't quietly turn
				// this into a pass for the wrong reason.
				assert.strictEqual(
					limiter.check(TEST_CONNECTION_IP).allowed,
					false,
					'the 429 must come from the per-IP bucket'
				);
				return true;
			}
			assert.strictEqual(res.status, expected);
			return false;
		};

		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS * 4; i++) {
			// The attacker's own successful login — the move that used to refund
			// the whole IP window.
			find_account_with_password_hash.mockResolvedValueOnce(fake_account);
			mock_verify_password.mockResolvedValueOnce(true);
			if (await spend(200)) {
				limited = true;
				break;
			}
			// Then one failed guess (default mocks: account not found).
			if (await spend(401)) {
				limited = true;
				break;
			}
		}

		assert.ok(limited, 'the per-IP aggregate must eventually 429 the spray');
		assert.ok(
			budget <= TEST_LIMITER_MAX_ATTEMPTS * 2 + 2,
			`interleaved successes must not extend the per-IP budget (spent ${budget})`
		);

		limiter.dispose();
	});

	test('successful login does NOT reset the per-IP counter', async () => {
		const limiter = create_test_limiter();
		const { app, find_account_with_password_hash, mock_verify_password } =
			create_login_app(limiter);

		// Accumulate failures
		await login_request(app);
		await login_request(app);
		assert.strictEqual(limiter.check(TEST_CONNECTION_IP).remaining, 1);

		// Succeed: account found + password valid
		find_account_with_password_hash.mockResolvedValueOnce(fake_account);
		mock_verify_password.mockResolvedValueOnce(true);

		const res = await login_request(app);
		assert.strictEqual(res.status, 200);

		// The IP aggregate stands. Refunding it here is what let an attacker
		// holding any one credential spray arbitrary victims indefinitely from
		// a single address — see `RateLimiter.reset`. Only the account-grain
		// bucket is forgiven on success.
		assert.strictEqual(
			limiter.check(TEST_CONNECTION_IP).remaining,
			1,
			'a success must not refund the shared per-IP budget'
		);

		// Session cookie set on success
		const cookies = res.headers.get('Set-Cookie');
		assert.ok(cookies, 'successful login should set session cookie');
		assert.ok(
			cookies.includes('__Host-test_session='),
			'cookie name should match the session cookie name'
		);

		// The window keeps accumulating across the success — a further failure
		// exhausts it rather than starting a fresh budget. This is the bound the
		// spray relied on being resettable.
		await login_request(app);
		assert.strictEqual(
			limiter.check(TEST_CONNECTION_IP).remaining,
			0,
			'failures keep accumulating across a success'
		);

		limiter.dispose();
	});

	test('rate_limiter null allows unlimited failed attempts', async () => {
		const { app } = create_login_app(null);

		// Well beyond TEST_LIMITER_MAX_ATTEMPTS — should never see 429
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS + 5; i++) {
			const res = await login_request(app);
			assert.strictEqual(res.status, 401, `request ${i + 1} should be 401, not 429`);
		}
	});

	test('X-Forwarded-For determines rate limit bucket', async () => {
		const limiter = create_test_limiter();
		const { app } = create_login_app(limiter);

		// Exhaust limit for 10.0.0.1
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			await login_request(app, { 'X-Forwarded-For': '10.0.0.1' });
		}

		// 10.0.0.1 blocked
		assert.strictEqual((await login_request(app, { 'X-Forwarded-For': '10.0.0.1' })).status, 429);

		// 10.0.0.2 unaffected — different rate limit bucket
		assert.strictEqual((await login_request(app, { 'X-Forwarded-For': '10.0.0.2' })).status, 401);

		limiter.dispose();
	});

	test('an IPv6 client buckets with its /64', async () => {
		const limiter = create_test_limiter();
		const { app } = create_login_app(limiter);

		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			await login_request(app, { 'X-Forwarded-For': '2001:db8:1:2::1' });
		}

		// another address in the same /64 draws the same budget
		assert.strictEqual(
			(await login_request(app, { 'X-Forwarded-For': '2001:db8:1:2:8000::2' })).status,
			429
		);
		// the next /64 has its own
		assert.strictEqual(
			(await login_request(app, { 'X-Forwarded-For': '2001:db8:1:3::1' })).status,
			401
		);

		limiter.dispose();
	});

	test('different IPs are rate-limited independently', async () => {
		const limiter = create_test_limiter();
		const { app } = create_login_app(limiter);

		// Exhaust limit for two different IPs
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			await login_request(app, { 'X-Forwarded-For': '10.0.0.1' });
			await login_request(app, { 'X-Forwarded-For': '10.0.0.2' });
		}

		// Both blocked
		assert.strictEqual((await login_request(app, { 'X-Forwarded-For': '10.0.0.1' })).status, 429);
		assert.strictEqual((await login_request(app, { 'X-Forwarded-For': '10.0.0.2' })).status, 429);

		// Third IP unaffected
		assert.strictEqual((await login_request(app, { 'X-Forwarded-For': '10.0.0.3' })).status, 401);

		limiter.dispose();
	});
});

describe('login handler per-account rate limiting', () => {
	test('returns 429 when per-account limit exhausted', async () => {
		const account_limiter = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app } = create_login_app(null, account_limiter);

		// Exhaust the per-account limit
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			const res = await login_request(app);
			assert.strictEqual(res.status, 401);
		}

		// Next request should be rate-limited by account
		const res = await login_request(app);
		assert.strictEqual(res.status, 429);
		const body = await res.json();
		assert.strictEqual(body.error, ERROR_RATE_LIMIT_EXCEEDED);
		assert.strictEqual(typeof body.retry_after, 'number');
		assert.ok(body.retry_after > 0);

		account_limiter.dispose();
	});

	test('blocked request skips expensive auth work (password hashing)', async () => {
		const account_limiter = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app, mock_verify_password, mock_verify_dummy } = create_login_app(
			null,
			account_limiter
		);

		// Exhaust the limit
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			await login_request(app);
		}

		const pw_calls = mock_verify_password.mock.calls.length;
		const dummy_calls = mock_verify_dummy.mock.calls.length;

		// Blocked request — the per-account rate limit check runs after the DB
		// lookup (so the bucket can be keyed by canonical account.id), so the
		// DB is still queried. Password hashing / dummy verification is the
		// expensive work, and it must be skipped on blocked requests.
		const res = await login_request(app);
		assert.strictEqual(res.status, 429);

		assert.strictEqual(
			mock_verify_password.mock.calls.length,
			pw_calls,
			'should not verify password when account rate-limited'
		);
		assert.strictEqual(
			mock_verify_dummy.mock.calls.length,
			dummy_calls,
			'should not call verify_dummy when account rate-limited'
		);

		account_limiter.dispose();
	});

	test('a concurrent burst gets at most the per-account cap past the limiter', async () => {
		const account_limiter = create_test_limiter();
		const { app } = create_login_app(null, account_limiter);

		const responses = await Promise.all(
			Array.from({ length: TEST_LIMITER_MAX_ATTEMPTS * 2 }, async () => login_request(app))
		);

		const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
		assert.deepStrictEqual(statuses, [
			...Array<number>(TEST_LIMITER_MAX_ATTEMPTS).fill(401),
			...Array<number>(TEST_LIMITER_MAX_ATTEMPTS).fill(429)
		]);

		account_limiter.dispose();
	});

	test('failure paths record against canonical key (account.id if found, normalized input otherwise)', async () => {
		const account_limiter = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app, find_account_with_password_hash } = create_login_app(null, account_limiter);

		// Path 1: account not found — keyed by normalized input 'testuser'
		await login_request(app);
		assert.strictEqual(
			account_limiter.check(login_name_rate_key('testuser')).remaining,
			TEST_LIMITER_MAX_ATTEMPTS - 1
		);
		// fake_account.id bucket is untouched
		assert.strictEqual(
			account_limiter.check(login_account_rate_key(fake_account.id)).remaining,
			TEST_LIMITER_MAX_ATTEMPTS
		);

		// Path 2: account found, wrong password — keyed by account.id, NOT by
		// the submitted identifier. This is the security fix: alternating
		// username/email for the same account can no longer double the bucket.
		find_account_with_password_hash.mockResolvedValueOnce(fake_account);
		await login_request(app);
		assert.strictEqual(
			account_limiter.check(login_account_rate_key(fake_account.id)).remaining,
			TEST_LIMITER_MAX_ATTEMPTS - 1
		);
		// 'testuser' bucket still holds only path-1's record
		assert.strictEqual(
			account_limiter.check(login_name_rate_key('testuser')).remaining,
			TEST_LIMITER_MAX_ATTEMPTS - 1
		);

		account_limiter.dispose();
	});

	test("misses submitting an account's id leave that account's bucket alone", async () => {
		const account_limiter = create_test_limiter();
		const { app, find_account_with_password_hash } = create_login_app(null, account_limiter);

		// no account has this username, so each misses — keyed by the string
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			const res = await app.request('/login', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ username: fake_account.id, password: 'valid_password_123' })
			});
			assert.strictEqual(res.status, 401);
		}

		// a login that resolves to the account still has its whole budget
		find_account_with_password_hash.mockResolvedValueOnce(fake_account);
		assert.strictEqual((await login_request(app)).status, 401, 'not 429');

		account_limiter.dispose();
	});

	test('successful login resets the canonical per-account counter (account.id)', async () => {
		const account_limiter = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app, find_account_with_password_hash, mock_verify_password } = create_login_app(
			null,
			account_limiter
		);

		// Accumulate failures while the account exists — keyed by account.id.
		find_account_with_password_hash.mockResolvedValueOnce(fake_account);
		await login_request(app);
		find_account_with_password_hash.mockResolvedValueOnce(fake_account);
		await login_request(app);
		assert.strictEqual(account_limiter.check(login_account_rate_key(fake_account.id)).remaining, 1);

		// Succeed
		find_account_with_password_hash.mockResolvedValueOnce(fake_account);
		mock_verify_password.mockResolvedValueOnce(true);

		const res = await login_request(app);
		assert.strictEqual(res.status, 200);

		// Per-account counter fully reset for canonical account.id key
		assert.strictEqual(
			account_limiter.check(login_account_rate_key(fake_account.id)).remaining,
			TEST_LIMITER_MAX_ATTEMPTS
		);

		account_limiter.dispose();
	});

	test('account_rate_limiter null allows unlimited attempts', async () => {
		const { app } = create_login_app(null, null);

		// Well beyond TEST_LIMITER_MAX_ATTEMPTS — should never see 429
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS + 5; i++) {
			const res = await login_request(app);
			assert.strictEqual(res.status, 401, `request ${i + 1} should be 401, not 429`);
		}
	});

	test('different usernames have independent account rate limit buckets', async () => {
		const account_limiter = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app } = create_login_app(null, account_limiter);

		// Exhaust limit for 'testuser'
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			await login_request(app);
		}

		// 'testuser' blocked
		assert.strictEqual((await login_request(app)).status, 429);

		// Different username is unaffected
		const res = await app.request('/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: 'otheruser', password: 'valid_password_123' })
		});
		assert.strictEqual(res.status, 401);

		account_limiter.dispose();
	});

	test('case variants share the same per-account rate limit bucket', async () => {
		const account_limiter = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app } = create_login_app(null, account_limiter);

		// Send requests with mixed-case usernames — all should count against the same bucket
		const cases = ['TestUser', 'TESTUSER', 'testuser'];
		for (const username of cases) {
			await app.request('/login', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ username, password: 'valid_password_123' })
			});
		}

		// All 3 count against 'testuser' (lowercased) — max_attempts exhausted
		assert.strictEqual(account_limiter.check(login_name_rate_key('testuser')).remaining, 0);

		// Next request with any case variant should be rate-limited
		const res = await app.request('/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: 'TestUser', password: 'valid_password_123' })
		});
		assert.strictEqual(res.status, 429);

		account_limiter.dispose();
	});

	test('email-format login with mixed case shares rate limit bucket', async () => {
		const account_limiter = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app } = create_login_app(null, account_limiter);

		// Email-format logins with different casing — all normalize to same key
		await app.request('/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: 'Alice@Example.COM', password: 'valid_password_123' })
		});
		await app.request('/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: 'alice@example.com', password: 'valid_password_123' })
		});

		// Both count against the same lowercased key
		assert.strictEqual(
			account_limiter.check(login_name_rate_key('alice@example.com')).remaining,
			TEST_LIMITER_MAX_ATTEMPTS - 2
		);

		account_limiter.dispose();
	});

	test('whitespace-padded username normalizes for rate limiting', async () => {
		const account_limiter = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app } = create_login_app(null, account_limiter);

		// Whitespace-padded username should trim then lowercase
		await app.request('/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: '  TestUser  ', password: 'valid_password_123' })
		});

		assert.strictEqual(
			account_limiter.check(login_name_rate_key('testuser')).remaining,
			TEST_LIMITER_MAX_ATTEMPTS - 1
		);

		account_limiter.dispose();
	});

	test('account enumeration: locked-out responses are identical for existing vs non-existing username', async () => {
		// After the Fix 1 bypass patch, existing accounts are keyed by account.id
		// (canonical) while non-existing identifiers are keyed by normalized
		// input. Different buckets — but once either is locked, the 429
		// response must be indistinguishable to prevent enumeration.

		// App A: exhaust the account.id bucket (always return fake_account)
		const limiter_a = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app: app_a, find_account_with_password_hash: find_a } = create_login_app(
			null,
			limiter_a
		);
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			find_a.mockResolvedValueOnce(fake_account);
			await login_request(app_a);
		}
		find_a.mockResolvedValueOnce(fake_account);
		const res_existing = await login_request(app_a);
		const body_existing = await res_existing.json();

		// App B: exhaust the 'testuser' bucket (never found — default mock returns null)
		const limiter_b = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app: app_b } = create_login_app(null, limiter_b);
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			await login_request(app_b);
		}
		const res_nonexisting = await login_request(app_b);
		const body_nonexisting = await res_nonexisting.json();

		// Both 429s must be identical in shape and error code
		assert.strictEqual(res_existing.status, 429);
		assert.strictEqual(res_nonexisting.status, 429);
		assert.deepStrictEqual(Object.keys(body_existing).sort(), ['error', 'retry_after']);
		assert.deepStrictEqual(Object.keys(body_nonexisting).sort(), ['error', 'retry_after']);
		assert.strictEqual(body_existing.error, body_nonexisting.error);

		limiter_a.dispose();
		limiter_b.dispose();
	});

	test('IP and account limiters are independent', async () => {
		const ip_limiter = create_test_limiter();
		const account_limiter = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS + 2,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app } = create_login_app(ip_limiter, account_limiter);

		// Exhaust IP limiter (3 attempts), account limiter still has capacity (5)
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			await login_request(app);
		}

		// IP-blocked — short-circuits before account check
		const res = await login_request(app);
		assert.strictEqual(res.status, 429);

		// Account limiter should have recorded the 3 failures
		assert.strictEqual(account_limiter.check(login_name_rate_key('testuser')).remaining, 2);

		ip_limiter.dispose();
		account_limiter.dispose();
	});

	test('an account-limited 429 gives back the per-IP reservation', async () => {
		const ip_limiter = create_test_limiter();
		const account_limiter = new RateLimiter({
			max_attempts: 1,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const { app } = create_login_app(ip_limiter, account_limiter);
		const headers = { 'X-Forwarded-For': '10.0.0.30' };

		// One failure spends the account bucket and one IP attempt.
		assert.strictEqual((await login_request(app, headers)).status, 401);
		// Each of these reserves an IP attempt, then answers the account 429;
		// a leaked reservation would leave the IP bucket full after the cap.
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS + 1; i++) {
			assert.strictEqual((await login_request(app, headers)).status, 429);
		}
		assert.strictEqual(ip_limiter.check('10.0.0.30').remaining, TEST_LIMITER_MAX_ATTEMPTS - 1);

		ip_limiter.dispose();
		account_limiter.dispose();
	});
});

describe('login handler per-account success rate limiting', () => {
	/** A login that finds `fake_account` and verifies `correct`. */
	const login_as = (
		t: LoginTestApp,
		correct: boolean,
		headers?: Record<string, string>
	): Response | Promise<Response> => {
		t.find_account_with_password_hash.mockResolvedValueOnce(fake_account);
		t.mock_verify_password.mockResolvedValueOnce(correct);
		return login_request(t.app, headers);
	};

	test('a full success bucket refuses the next correct login 429 with Retry-After, before the verify', async () => {
		const success_limiter = create_test_limiter();
		const t = create_login_app(null, null, success_limiter);

		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			assert.strictEqual((await login_as(t, true)).status, 200);
		}
		const verifies = t.mock_verify_password.mock.calls.length;
		const audits = t.audit_emit.mock.calls.length;

		const res = await login_as(t, true);
		assert.strictEqual(res.status, 429);
		const body = await res.json();
		assert.strictEqual(body.error, ERROR_RATE_LIMIT_EXCEEDED);
		assert.ok(body.retry_after > 0);
		assert.strictEqual(res.headers.get('Retry-After'), String(Math.ceil(body.retry_after)));
		assert.strictEqual(t.mock_verify_password.mock.calls.length, verifies, 'no verify');
		assert.strictEqual(t.audit_emit.mock.calls.length, audits, 'no audit row');

		success_limiter.dispose();
	});

	test('a wrong password does not charge the success bucket', async () => {
		const success_limiter = create_test_limiter();
		const t = create_login_app(null, null, success_limiter);

		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS * 2; i++) {
			assert.strictEqual((await login_as(t, false)).status, 401);
		}
		assert.strictEqual(success_limiter.check(fake_account.id).remaining, TEST_LIMITER_MAX_ATTEMPTS);
		assert.strictEqual((await login_as(t, true)).status, 200);
		assert.strictEqual(
			success_limiter.check(fake_account.id).remaining,
			TEST_LIMITER_MAX_ATTEMPTS - 1
		);

		success_limiter.dispose();
	});

	test('a wrong password at a full success bucket gets the 429', async () => {
		const success_limiter = create_test_limiter();
		const t = create_login_app(null, null, success_limiter);

		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			assert.strictEqual((await login_as(t, true)).status, 200);
		}
		const audits = t.audit_emit.mock.calls.length;
		const res = await login_as(t, false);
		assert.strictEqual(res.status, 429);
		assert.strictEqual((await res.json()).error, ERROR_RATE_LIMIT_EXCEEDED);
		assert.strictEqual(t.audit_emit.mock.calls.length, audits, 'no failure audit row');

		success_limiter.dispose();
	});

	test('a right password whose account changed under it does not charge the success bucket', async () => {
		const success_limiter = create_test_limiter();
		const t = create_login_app(null, null, success_limiter);

		// the verify passed, but the account row no longer holds the verified hash
		mock_lock_verified.mockResolvedValueOnce(false);
		assert.strictEqual((await login_as(t, true)).status, 401);
		assert.strictEqual(success_limiter.check(fake_account.id).remaining, TEST_LIMITER_MAX_ATTEMPTS);

		success_limiter.dispose();
	});

	test('a mint that fails does not charge the success bucket', async () => {
		const success_limiter = create_test_limiter();
		const t = create_login_app(null, null, success_limiter);

		// a correct login's first audit row is its success row, written last in
		// the mint's transaction: refusing it rolls the session back
		expect_logged_error('the success audit row failed');
		t.audit_emit.mockRejectedValueOnce(new Error('the success audit row failed'));
		assert.strictEqual((await login_as(t, true)).status, 500);
		assert.strictEqual(success_limiter.check(fake_account.id).remaining, TEST_LIMITER_MAX_ATTEMPTS);
		assert.strictEqual((await login_as(t, true)).status, 200, 'the next login mints');
		assert.strictEqual(
			success_limiter.check(fake_account.id).remaining,
			TEST_LIMITER_MAX_ATTEMPTS - 1
		);

		success_limiter.dispose();
	});

	test('an unknown username reserves nothing in the success bucket', async () => {
		const success_limiter = new RateLimiter({
			max_attempts: 0,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const t = create_login_app(null, null, success_limiter);

		// a zero-cap bucket refuses any key it is asked about, so a 401 here
		// means the not-found path never asked
		assert.strictEqual((await login_request(t.app)).status, 401);

		success_limiter.dispose();
	});

	test('a success charges neither failure bucket, and resets the account one', async () => {
		const ip_limiter = create_test_limiter();
		const account_limiter = create_test_limiter();
		const success_limiter = create_test_limiter();
		const t = create_login_app(ip_limiter, account_limiter, success_limiter);
		const headers = { 'X-Forwarded-For': '10.0.0.40' };

		assert.strictEqual((await login_as(t, false, headers)).status, 401);
		assert.strictEqual((await login_as(t, true, headers)).status, 200);

		assert.strictEqual(ip_limiter.check('10.0.0.40').remaining, TEST_LIMITER_MAX_ATTEMPTS - 1);
		assert.strictEqual(
			account_limiter.check(login_account_rate_key(fake_account.id)).remaining,
			TEST_LIMITER_MAX_ATTEMPTS
		);
		assert.strictEqual(
			success_limiter.check(fake_account.id).remaining,
			TEST_LIMITER_MAX_ATTEMPTS - 1
		);

		ip_limiter.dispose();
		account_limiter.dispose();
		success_limiter.dispose();
	});

	test('a success-limited 429 gives back the per-IP and per-account reservations', async () => {
		const ip_limiter = create_test_limiter();
		const account_limiter = create_test_limiter();
		const success_limiter = new RateLimiter({
			max_attempts: 1,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const t = create_login_app(ip_limiter, account_limiter, success_limiter);
		const headers = { 'X-Forwarded-For': '10.0.0.41' };

		assert.strictEqual((await login_as(t, true, headers)).status, 200);
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS + 1; i++) {
			assert.strictEqual((await login_as(t, false, headers)).status, 429);
		}
		assert.strictEqual(ip_limiter.check('10.0.0.41').remaining, TEST_LIMITER_MAX_ATTEMPTS);
		assert.strictEqual(
			account_limiter.check(login_account_rate_key(fake_account.id)).remaining,
			TEST_LIMITER_MAX_ATTEMPTS
		);

		ip_limiter.dispose();
		account_limiter.dispose();
		success_limiter.dispose();
	});

	test('a concurrent burst of correct logins mints at most the cap', async () => {
		const success_limiter = create_test_limiter();
		const t = create_login_app(null, null, success_limiter);
		t.find_account_with_password_hash.mockImplementation(() => Promise.resolve(fake_account));
		t.mock_verify_password.mockImplementation(() => Promise.resolve(true));

		const statuses = await Promise.all(
			Array.from({ length: TEST_LIMITER_MAX_ATTEMPTS * 2 }, async () => login_request(t.app))
		).then((responses) => responses.map((r) => r.status));
		assert.strictEqual(statuses.filter((s) => s === 200).length, TEST_LIMITER_MAX_ATTEMPTS);
		assert.strictEqual(statuses.filter((s) => s === 429).length, TEST_LIMITER_MAX_ATTEMPTS);

		success_limiter.dispose();
	});
});

describe('login error response consistency (account enumeration prevention)', () => {
	test('account-not-found and wrong-password produce identical responses', async () => {
		const { app, find_account_with_password_hash } = create_login_app(null);

		// Path 1: account not found (find_account_with_password_hash returns null by default)
		const no_account = await login_request(app);
		const no_account_body = await no_account.json();

		// Path 2: account found, wrong password
		find_account_with_password_hash.mockResolvedValueOnce(fake_account);
		const wrong_pw = await login_request(app);
		const wrong_pw_body = await wrong_pw.json();

		// Status codes must be identical
		assert.strictEqual(no_account.status, 401);
		assert.strictEqual(wrong_pw.status, 401);

		// Response bodies must be byte-identical — different messages enable account enumeration
		assert.deepStrictEqual(no_account_body, wrong_pw_body);

		// Neither should set a session cookie
		assert.strictEqual(no_account.headers.get('Set-Cookie'), null);
		assert.strictEqual(wrong_pw.headers.get('Set-Cookie'), null);
	});

	test('error response contains only generic error field', async () => {
		const { app } = create_login_app(null);

		const res = await login_request(app);
		const body = await res.json();

		// Only an 'error' key — no 'username', 'account', 'reason', or other detail
		assert.deepStrictEqual(Object.keys(body), ['error']);
		assert.strictEqual(body.error, ERROR_INVALID_CREDENTIALS);
	});

	test('account-not-found calls verify_dummy, wrong-password calls verify_password', async () => {
		const { app, find_account_with_password_hash, mock_verify_password, mock_verify_dummy } =
			create_login_app(null);

		// Path 1: account not found → verify_dummy called, verify_password not called
		await login_request(app);
		assert.strictEqual(
			mock_verify_dummy.mock.calls.length,
			1,
			'verify_dummy must be called when account not found (timing resistance)'
		);
		assert.strictEqual(
			mock_verify_password.mock.calls.length,
			0,
			'verify_password must not be called when account not found'
		);

		// Path 2: account found, wrong password → verify_password called, verify_dummy not called again
		find_account_with_password_hash.mockResolvedValueOnce(fake_account);
		await login_request(app);
		assert.strictEqual(
			mock_verify_password.mock.calls.length,
			1,
			'verify_password must be called when account exists'
		);
		assert.strictEqual(
			mock_verify_dummy.mock.calls.length,
			1,
			'verify_dummy must not be called again when account exists'
		);
	});

	test('email-format and plain username produce identical 401 responses', async () => {
		const { app } = create_login_app(null);

		// Plain username (not found)
		const plain_res = await login_request(app);
		const plain_body = await plain_res.json();

		// Email-format username (not found) — exercises the @-branch in find_account_with_password_hash
		const email_res = await app.request('/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: 'user@example.com', password: 'valid_password_123' })
		});
		const email_body = await email_res.json();

		assert.strictEqual(plain_res.status, 401);
		assert.strictEqual(email_res.status, 401);
		assert.deepStrictEqual(plain_body, email_body);
	});
});

describe('bearer auth has no rate limiter', () => {
	// The bearer path deliberately carries no limiter and can never 429 — an API
	// token is 32 bytes of CSPRNG output resolved by a hash lookup, so entropy
	// bounds guessing and throttling adds nothing. These two pin that: the first
	// is the inverse of the old exhaustion test, the second is the availability
	// bug the limiter caused, since check/record had to precede the async lookup.

	// well past any limiter threshold the old bearer path would have enforced
	const BURST = TEST_LIMITER_MAX_ATTEMPTS * 4;

	test('invalid tokens never 429, however many are tried', async () => {
		const { app, mock_validate } = create_bearer_app();

		for (let i = 0; i < BURST; i++) {
			// well-formed, so every attempt reaches the lookup rather than the shape precheck
			const res = await bearer_request(app, create_test_raw_api_token(`invalid${i}`));
			assert.strictEqual(res.status, 200, 'soft-fails to "no credential", never throttled');
		}
		assert.strictEqual(mock_validate.mock.calls.length, BURST, 'every attempt was looked up');
	});

	test('concurrent requests with a valid token all succeed', async () => {
		const { app, mock_validate } = create_bearer_app();
		mock_validate.mockImplementation(() =>
			Promise.resolve(create_test_validated_api_token({ id: 'tok_1', account_id: 'acc_1' }))
		);

		// `Array.from` fires every request before any is awaited, so they are all
		// mid-flight together — the shape that used to trip the limiter.
		// `Promise.resolve` normalizes `bearer_request`'s `Response | Promise<Response>`.
		const results = await Promise.all(
			Array.from({ length: BURST }, () =>
				Promise.resolve(bearer_request(app, create_test_raw_api_token('valid')))
			)
		);

		for (const res of results) {
			assert.strictEqual(res.status, 200, 'a valid token must not be throttled by its own burst');
		}
	});
});

// --- Cookie security tests (GAP-16) ---

describe('session cookie security attributes', () => {
	test('successful login sets cookie with HttpOnly, Secure, SameSite=Strict, Path=/', async () => {
		const { app, find_account_with_password_hash, mock_verify_password } = create_login_app(null);
		find_account_with_password_hash.mockResolvedValueOnce(fake_account);
		mock_verify_password.mockResolvedValueOnce(true);

		const res = await login_request(app);
		assert.strictEqual(res.status, 200);

		const cookie = res.headers.get('Set-Cookie')!;
		assert.ok(cookie, 'successful login must set a cookie');
		assert.ok(cookie.includes('HttpOnly'), 'cookie must be HttpOnly');
		assert.ok(cookie.includes('Secure'), 'cookie must be Secure');
		assert.ok(cookie.includes('SameSite=Strict'), 'cookie must be SameSite=Strict');
		assert.ok(cookie.includes('Path=/'), 'cookie must have Path=/');
	});

	test('failed login does not set session cookie', async () => {
		const { app } = create_login_app(null);

		const res = await login_request(app);
		assert.strictEqual(res.status, 401);
		assert.strictEqual(res.headers.get('Set-Cookie'), null, 'failed login must not set a cookie');
	});
});

describe('password max length validation', () => {
	const oversized_password = 'a'.repeat(PASSWORD_LENGTH_MAX + 1);

	test('login rejects password exceeding max length', async () => {
		const { app } = create_login_app(null);
		const res = await app.request('/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: 'testuser', password: oversized_password })
		});
		assert.strictEqual(res.status, 400);
	});

	test('login accepts password at max length', async () => {
		const { app } = create_login_app(null);
		const res = await app.request('/login', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: 'testuser', password: 'a'.repeat(PASSWORD_LENGTH_MAX) })
		});
		// 401 (invalid credentials), not 400 — schema accepted it
		assert.strictEqual(res.status, 401);
	});
});

// --- Signup handler rate limiting ---

const create_signup_app = (
	signup_ip_rate_limiter: RateLimiter | null,
	signup_account_rate_limiter: RateLimiter | null = null
): Hono => {
	// Reset signup-related mocks
	mock_app_settings_load
		.mockReset()
		.mockImplementation(() =>
			Promise.resolve({ open_signup: false, updated_at: null, updated_by: null })
		);
	mock_invite_find_unclaimed_match.mockReset().mockImplementation(() => Promise.resolve(null));
	mock_invite_claim.mockReset().mockImplementation(() => Promise.resolve(true));
	mock_create_account_with_actor.mockReset().mockImplementation(created_account_with_actor);
	mock_session_create.mockReset().mockImplementation(() => Promise.resolve());
	mock_session_enforce_limit.mockReset().mockImplementation(() => Promise.resolve([]));

	const route_specs = create_signup_route_specs(
		{
			log,
			keyring,
			password: {
				hash_password: vi.fn().mockResolvedValue('hashed_pw'),
				verify_password: vi.fn(),
				verify_dummy: vi.fn()
			},
			audit: create_test_audit_emitter(),
			connection_closer: create_realtime_closer(),
			notification_sender: create_realtime_notification_sender(),
			request_tracker: create_request_tracker()
		},
		{
			session_cookie_name,
			signup_ip_rate_limiter,
			signup_account_rate_limiter,
			// disable the denial-time floor so failure tests don't wait
			// ~250ms × N attempts
			signup_fail_floor_ms: 0
		}
	);

	const app = new Hono();
	app.use('*', async (c, next) => {
		c.set('pending_effects', []);
		c.set('post_commit_effects', []);
		await next();
	});
	app.use('*', test_proxy_middleware);
	apply_route_specs(app, route_specs, fuz_auth_guard_resolver, log, db, {
		record_role_snapshot_refusal: null,
		inbound_budget: new InboundBytesBudget()
	});

	return app;
};

const signup_request = (
	app: Hono,
	username = 'newuser',
	headers?: Record<string, string>
): Response | Promise<Response> =>
	app.request('/signup', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...headers },
		body: JSON.stringify({ username, password: 'securepassword123' })
	});

describe('signup handler per-account rate limiting', () => {
	test('returns 429 when per-account limit exhausted', async () => {
		const account_limiter = create_test_limiter();
		const app = create_signup_app(null, account_limiter);

		// No invite match → 403, but records against account limiter
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			const res = await signup_request(app);
			assert.strictEqual(res.status, 403);
		}

		// Next request should be rate-limited by account
		const res = await signup_request(app);
		assert.strictEqual(res.status, 429);
		const body = await res.json();
		assert.strictEqual(body.error, ERROR_RATE_LIMIT_EXCEEDED);

		account_limiter.dispose();
	});

	test('exhausting limit for one username does not block a different username', async () => {
		const account_limiter = create_test_limiter();
		const app = create_signup_app(null, account_limiter);

		// Exhaust limit for 'newuser'
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			await signup_request(app);
		}

		// 'newuser' blocked
		assert.strictEqual((await signup_request(app)).status, 429);

		// Different username is unaffected
		const res = await signup_request(app, 'otheruser');
		assert.strictEqual(res.status, 403);

		account_limiter.dispose();
	});

	test('success resets the per-account limiter', async () => {
		const account_limiter = create_test_limiter();
		const app = create_signup_app(null, account_limiter);

		// Accumulate failures
		await signup_request(app);
		await signup_request(app);
		assert.strictEqual(account_limiter.check('newuser').remaining, TEST_LIMITER_MAX_ATTEMPTS - 2);

		// Make signup succeed: invite found + claim succeeds
		mock_invite_find_unclaimed_match.mockResolvedValueOnce({ id: 'inv_1' });
		mock_invite_claim.mockResolvedValueOnce(true);

		const res = await signup_request(app);
		assert.strictEqual(res.status, 200);

		// Per-account counter fully reset
		assert.strictEqual(account_limiter.check('newuser').remaining, TEST_LIMITER_MAX_ATTEMPTS);

		account_limiter.dispose();
	});

	test('successful signup does NOT reset the per-IP counter', async () => {
		// The cheapest version of the refund path `RateLimiter.reset` forbids:
		// where login at least costs the attacker a credential, an open-signup
		// deployment let an *unauthenticated* caller zero this bucket by
		// creating throwaway accounts — and the per-account limiter never
		// applies to the attacker's own signups, so the IP bucket is the only
		// thing bounding them.
		const ip_limiter = create_test_limiter();
		const app = create_signup_app(ip_limiter, null);

		// Accumulate failures (no invite match → 403, records the IP bucket)
		await signup_request(app);
		await signup_request(app);
		assert.strictEqual(
			ip_limiter.check(TEST_CONNECTION_IP).remaining,
			TEST_LIMITER_MAX_ATTEMPTS - 2
		);

		// Make signup succeed: invite found + claim succeeds
		mock_invite_find_unclaimed_match.mockResolvedValueOnce({ id: 'inv_1' });
		mock_invite_claim.mockResolvedValueOnce(true);

		const res = await signup_request(app);
		assert.strictEqual(res.status, 200);

		assert.strictEqual(
			ip_limiter.check(TEST_CONNECTION_IP).remaining,
			1,
			'a success must not refund the per-IP budget'
		);

		// The window keeps accumulating across the success — a further failure
		// exhausts it rather than starting fresh.
		await signup_request(app);
		assert.strictEqual(
			ip_limiter.check(TEST_CONNECTION_IP).remaining,
			0,
			'failures keep accumulating across a success'
		);

		ip_limiter.dispose();
	});

	test('case variants share the same signup rate limit bucket', async () => {
		const account_limiter = create_test_limiter();
		const app = create_signup_app(null, account_limiter);

		// Mixed-case usernames should all count against the same lowercased key
		await signup_request(app, 'NewUser');
		await signup_request(app, 'NEWUSER');
		await signup_request(app, 'newuser');

		// All 3 count against 'newuser' (lowercased) — max_attempts exhausted
		assert.strictEqual(account_limiter.check('newuser').remaining, 0);

		// Next request with any case variant should be rate-limited
		const res = await signup_request(app, 'NewUser');
		assert.strictEqual(res.status, 429);

		account_limiter.dispose();
	});

	test('IP and account limiters are independent', async () => {
		const ip_limiter = create_test_limiter();
		const account_limiter = new RateLimiter({
			max_attempts: TEST_LIMITER_MAX_ATTEMPTS + 2,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const app = create_signup_app(ip_limiter, account_limiter);

		// Exhaust IP limiter (3 attempts), account limiter still has capacity (5)
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			await signup_request(app);
		}

		// IP-blocked — short-circuits before account check
		const res = await signup_request(app);
		assert.strictEqual(res.status, 429);

		// Account limiter should NOT have recorded the 3 failures (IP check is first,
		// but failures after input parsing do record on both)
		// The 3 failed attempts reached the invite check (past IP check), so both recorded
		assert.strictEqual(account_limiter.check('newuser').remaining, 2);

		ip_limiter.dispose();
		account_limiter.dispose();
	});
});

describe('signup handler per-IP rate limiting', () => {
	const open_signup = () =>
		mock_app_settings_load.mockImplementation(() =>
			Promise.resolve({ open_signup: true, updated_at: null, updated_by: null })
		);

	test('successful open signups count toward the per-IP limit', async () => {
		// With no invite to spend, an open signup is charged to the IP bucket
		// like a failure — otherwise one address mints accounts without bound.
		const ip_limiter = create_test_limiter();
		const app = create_signup_app(ip_limiter, null);
		open_signup();

		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			const res = await signup_request(app, `open_user_${i}`);
			assert.strictEqual(res.status, 200);
		}
		const res = await signup_request(app, 'open_user_last');
		assert.strictEqual(res.status, 429);
		assert.strictEqual(mock_create_account_with_actor.mock.calls.length, TEST_LIMITER_MAX_ATTEMPTS);

		ip_limiter.dispose();
	});

	test('a successful invite-gated signup does not count toward the per-IP limit', async () => {
		// An invite-gated success spends an invite an admin minted, so it
		// charges nothing — a class signing up on invites from one address
		// keeps going.
		const ip_limiter = create_test_limiter();
		const app = create_signup_app(ip_limiter, null);
		mock_invite_find_unclaimed_match.mockImplementation(() => Promise.resolve({ id: 'inv_1' }));

		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS + 1; i++) {
			const res = await signup_request(app, `invited_user_${i}`);
			assert.strictEqual(res.status, 200);
		}
		assert.strictEqual(ip_limiter.check(TEST_CONNECTION_IP).remaining, TEST_LIMITER_MAX_ATTEMPTS);

		ip_limiter.dispose();
	});

	test('an IPv6 client buckets with its /64', async () => {
		// Invite-gated with no invite: each attempt fails `no_matching_invite`
		// and records the bucket.
		const ip_limiter = create_test_limiter();
		const app = create_signup_app(ip_limiter, null);

		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) {
			const res = await signup_request(app, `v6_user_${i}`, {
				'X-Forwarded-For': '2001:db8:1:2::1'
			});
			assert.strictEqual(res.status, 403);
		}

		// another address in the same /64 draws the same budget
		const same = await signup_request(app, 'v6_user_same', {
			'X-Forwarded-For': '2001:db8:1:2:8000::2'
		});
		assert.strictEqual(same.status, 429);
		// the next /64 has its own
		const other = await signup_request(app, 'v6_user_other', {
			'X-Forwarded-For': '2001:db8:1:3::1'
		});
		assert.strictEqual(other.status, 403);

		ip_limiter.dispose();
	});

	test('a concurrent burst gets at most the cap past the limiter', async () => {
		// Invite-gated with no invite: every attempt hashes, then fails
		// `no_matching_invite`. A check before the hash let the whole burst
		// through; the reservation lets exactly the cap through.
		const ip_limiter = create_test_limiter();
		const app = create_signup_app(ip_limiter, null);

		const responses = await Promise.all(
			Array.from({ length: TEST_LIMITER_MAX_ATTEMPTS * 2 }, async (_, i) =>
				signup_request(app, `burst_user_${i}`)
			)
		);

		const statuses = responses.map((r) => r.status).sort((a, b) => a - b);
		assert.deepStrictEqual(statuses, [
			...Array<number>(TEST_LIMITER_MAX_ATTEMPTS).fill(403),
			...Array<number>(TEST_LIMITER_MAX_ATTEMPTS).fill(429)
		]);

		ip_limiter.dispose();
	});
});
