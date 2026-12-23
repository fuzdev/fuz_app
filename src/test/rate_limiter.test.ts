/**
 * Tests for backend_rate_limiter.ts - In-memory sliding window rate limiter.
 *
 * @module
 */

import { inspect } from 'node:util';
import { describe, assert, test, vi } from 'vitest';
import { Hono } from 'hono';

import {
	RateLimiter,
	IN_FLIGHT_RETRY_AFTER_SECONDS,
	try_reserve_optional,
	reserve_optional,
	create_rate_limiter,
	default_login_ip_rate_limit,
	default_login_account_rate_limit,
	DEFAULT_RATE_LIMITER_MAX_KEYS
} from '#lib/rate_limiter.ts';
import { PERIODIC_INTERVAL_MS_MAX } from '#lib/periodic.ts';
import { get_client_ip } from '#lib/http/client_ip.ts';

import {
	create_test_limiter,
	TEST_LIMITER_MAX_ATTEMPTS,
	TEST_LIMITER_WINDOW_MS
} from './rate_limiter_test_helpers.ts';

describe('RateLimiter', () => {
	describe('construction', () => {
		test('uses provided options', () => {
			const limiter = create_test_limiter();
			assert.strictEqual(limiter.options.max_attempts, TEST_LIMITER_MAX_ATTEMPTS);
			assert.strictEqual(limiter.options.window_ms, TEST_LIMITER_WINDOW_MS);
			assert.strictEqual(limiter.options.cleanup_interval_ms, 0);
			limiter.dispose();
		});

		test('create_rate_limiter uses defaults', () => {
			const limiter = create_rate_limiter({ cleanup_interval_ms: 0 });
			assert.strictEqual(limiter.options.max_attempts, default_login_ip_rate_limit.max_attempts);
			assert.strictEqual(limiter.options.window_ms, default_login_ip_rate_limit.window_ms);
			limiter.dispose();
		});

		test('create_rate_limiter allows overrides', () => {
			const limiter = create_rate_limiter({ max_attempts: 10, cleanup_interval_ms: 0 });
			assert.strictEqual(limiter.options.max_attempts, 10);
			assert.strictEqual(limiter.options.window_ms, default_login_ip_rate_limit.window_ms);
			limiter.dispose();
		});

		test('size starts at 0', () => {
			const limiter = create_test_limiter();
			assert.strictEqual(limiter.size, 0);
			limiter.dispose();
		});

		test('refuses options that are not safe integers in range', () => {
			const base = { max_attempts: 3, window_ms: TEST_LIMITER_WINDOW_MS, cleanup_interval_ms: 0 };
			for (const bad of [
				{ max_attempts: -1 },
				{ max_attempts: 1.5 },
				{ max_attempts: NaN },
				{ max_attempts: Infinity },
				{ window_ms: -1 },
				{ window_ms: 0.5 },
				{ cleanup_interval_ms: -1 },
				{ cleanup_interval_ms: NaN },
				// past the largest delay a timer honours, `setInterval` fires every millisecond
				{ cleanup_interval_ms: 2 ** 31 },
				{ max_keys: 0 },
				{ max_keys: -1 },
				{ max_keys: 2.5 }
			]) {
				assert.throws(
					() => new RateLimiter({ ...base, ...bad }),
					RangeError,
					undefined,
					JSON.stringify(bad)
				);
			}
			for (const ok of [
				{ max_attempts: 0 },
				{ window_ms: 0 },
				{ cleanup_interval_ms: 2 ** 31 - 1 },
				{ max_keys: null },
				{ max_keys: 1 }
			]) {
				new RateLimiter({ ...base, ...ok }).dispose();
			}
		});

		test('max_attempts 0 refuses a fresh key and tracks nothing', () => {
			const limiter = new RateLimiter({
				max_attempts: 0,
				window_ms: TEST_LIMITER_WINDOW_MS,
				cleanup_interval_ms: 0
			});
			const fresh = limiter.check('ip1');
			assert.strictEqual(fresh.allowed, false);
			assert.strictEqual(fresh.remaining, 0);
			assert.strictEqual(fresh.retry_after, TEST_LIMITER_WINDOW_MS / 1000);
			assert.deepStrictEqual(limiter.try_reserve('ip1'), {
				ok: false,
				retry_after: TEST_LIMITER_WINDOW_MS / 1000
			});
			assert.strictEqual(limiter.size, 0);
			// a recorded attempt changes nothing
			limiter.record('ip1');
			assert.strictEqual(limiter.check('ip1').allowed, false);
			limiter.dispose();
		});

		test('max_attempts 0 waits at least a second', () => {
			for (const [window_ms, retry_after] of [
				[0, 1],
				[1, 1],
				[1_500, 2]
			] as const) {
				const limiter = new RateLimiter({ max_attempts: 0, window_ms, cleanup_interval_ms: 0 });
				assert.strictEqual(limiter.check('k').retry_after, retry_after);
				limiter.dispose();
			}
		});

		test('max_attempts 0 reserve refuses at once without parking', async () => {
			const limiter = new RateLimiter({
				max_attempts: 0,
				window_ms: TEST_LIMITER_WINDOW_MS,
				cleanup_interval_ms: 0
			});
			const started = Date.now();
			const result = await limiter.reserve('k', { max_wait_ms: 60_000 });
			assert.deepStrictEqual(result, { ok: false, retry_after: TEST_LIMITER_WINDOW_MS / 1000 });
			assert.ok(Date.now() - started < 1000, 'refused without waiting');
			assert.strictEqual(limiter.waiter_keys, 0);
			assert.strictEqual(limiter.size, 0);
			limiter.dispose();
		});

		test('max_attempts 0 with an attempt in flight never reports NaN', () => {
			// an in-flight-only entry made under a cap of one, read under zero
			const limiter = new RateLimiter({
				max_attempts: 1,
				window_ms: TEST_LIMITER_WINDOW_MS,
				cleanup_interval_ms: 0
			});
			const held = limiter.try_reserve('k');
			assert.ok(held.ok);
			(limiter.options as { max_attempts: number }).max_attempts = 0;
			const checked = limiter.check('k');
			assert.strictEqual(checked.allowed, false);
			assert.strictEqual(checked.retry_after, TEST_LIMITER_WINDOW_MS / 1000);
			held.reservation.release();
			limiter.dispose();
		});

		test('max_attempts 1 still admits one', () => {
			const limiter = new RateLimiter({
				max_attempts: 1,
				window_ms: TEST_LIMITER_WINDOW_MS,
				cleanup_interval_ms: 0
			});
			assert.ok(limiter.check('k').allowed);
			const reserved = limiter.try_reserve('k');
			assert.ok(reserved.ok);
			reserved.reservation.record();
			assert.ok(!limiter.check('k').allowed);
			limiter.dispose();
		});
	});

	describe('inspect privacy', () => {
		test('inspect exposes options and size but never the tracked keys', () => {
			const limiter = create_test_limiter();
			limiter.record('secret-user@example.com');
			limiter.record('10.1.2.3');

			const output = inspect(limiter);
			assert.ok(output.includes('size'), 'inspect should surface size');
			assert.ok(output.includes('max_attempts'), 'inspect should surface options');
			assert.ok(!output.includes('secret-user@example.com'), 'inspect must not leak keys');
			assert.ok(!output.includes('10.1.2.3'), 'inspect must not leak keys');

			// The custom inspect method takes precedence even with showHidden, so the
			// sensitive key set stays out regardless of inspect depth/options.
			const hidden = inspect(limiter, { showHidden: true, depth: null });
			assert.ok(!hidden.includes('secret-user@example.com'), 'showHidden must not leak keys');
			assert.ok(!hidden.includes('10.1.2.3'), 'showHidden must not leak keys');

			limiter.dispose();
		});
	});

	describe('default_login_account_rate_limit', () => {
		test('has expected values', () => {
			assert.strictEqual(default_login_account_rate_limit.max_attempts, 10);
			assert.strictEqual(default_login_account_rate_limit.window_ms, 30 * 60_000);
			assert.strictEqual(default_login_account_rate_limit.cleanup_interval_ms, 5 * 60_000);
			assert.strictEqual(default_login_account_rate_limit.max_keys, DEFAULT_RATE_LIMITER_MAX_KEYS);
		});
	});

	describe('default_login_ip_rate_limit', () => {
		test('has expected values', () => {
			assert.strictEqual(default_login_ip_rate_limit.max_attempts, 5);
			assert.strictEqual(default_login_ip_rate_limit.window_ms, 15 * 60_000);
			assert.strictEqual(default_login_ip_rate_limit.cleanup_interval_ms, 5 * 60_000);
			assert.strictEqual(default_login_ip_rate_limit.max_keys, DEFAULT_RATE_LIMITER_MAX_KEYS);
		});
	});

	describe('DEFAULT_RATE_LIMITER_MAX_KEYS', () => {
		test('is 100_000', () => {
			assert.strictEqual(DEFAULT_RATE_LIMITER_MAX_KEYS, 100_000);
		});
	});

	describe('check', () => {
		test('allows requests when no attempts recorded', () => {
			const limiter = create_test_limiter();
			const result = limiter.check('1.2.3.4');
			assert.strictEqual(result.allowed, true);
			assert.strictEqual(result.remaining, TEST_LIMITER_MAX_ATTEMPTS);
			assert.strictEqual(result.retry_after, 0);
			limiter.dispose();
		});

		test('does not record an attempt', () => {
			const limiter = create_test_limiter();
			limiter.check('1.2.3.4');
			limiter.check('1.2.3.4');
			limiter.check('1.2.3.4');
			limiter.check('1.2.3.4');
			// Still allowed because check doesn't record
			const result = limiter.check('1.2.3.4');
			assert.strictEqual(result.allowed, true);
			assert.strictEqual(result.remaining, TEST_LIMITER_MAX_ATTEMPTS);
			limiter.dispose();
		});

		test('reflects recorded attempts', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			limiter.record('1.2.3.4', now);
			limiter.record('1.2.3.4', now + 1000);
			const result = limiter.check('1.2.3.4', now + 2000);
			assert.strictEqual(result.allowed, true);
			assert.strictEqual(result.remaining, 1);
			limiter.dispose();
		});
	});

	describe('record', () => {
		test('allows requests under limit', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			const r1 = limiter.record('ip1', now);
			assert.strictEqual(r1.allowed, true);
			assert.strictEqual(r1.remaining, 2);

			const r2 = limiter.record('ip1', now + 1000);
			assert.strictEqual(r2.allowed, true);
			assert.strictEqual(r2.remaining, 1);

			const r3 = limiter.record('ip1', now + 2000);
			assert.strictEqual(r3.allowed, true);
			assert.strictEqual(r3.remaining, 0);
			limiter.dispose();
		});

		test('blocks after max_attempts', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			limiter.record('ip1', now);
			limiter.record('ip1', now + 1000);
			limiter.record('ip1', now + 2000);
			const r4 = limiter.record('ip1', now + 3000);
			assert.strictEqual(r4.allowed, false);
			assert.strictEqual(r4.remaining, 0);
			// Oldest attempt at `now`, expires at now + 60_000, checked at now + 3000
			// retry_after = ceil((100_000 + 60_000 - 103_000) / 1000) = 57
			assert.strictEqual(r4.retry_after, 57);
			limiter.dispose();
		});

		test('remaining decrements correctly', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			assert.strictEqual(limiter.record('k', now).remaining, 2);
			assert.strictEqual(limiter.record('k', now + 100).remaining, 1);
			assert.strictEqual(limiter.record('k', now + 200).remaining, 0);
			assert.strictEqual(limiter.record('k', now + 300).remaining, 0);
			limiter.dispose();
		});

		test('tracks size correctly', () => {
			const limiter = create_test_limiter();
			limiter.record('a');
			assert.strictEqual(limiter.size, 1);
			limiter.record('b');
			assert.strictEqual(limiter.size, 2);
			limiter.record('a');
			assert.strictEqual(limiter.size, 2);
			limiter.dispose();
		});
	});

	describe('retry_after', () => {
		test('reports seconds until oldest attempt expires', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			limiter.record('ip1', now);
			limiter.record('ip1', now + 1000);
			limiter.record('ip1', now + 2000);
			// Now blocked — check retry_after
			const result = limiter.record('ip1', now + 3000);
			// Oldest attempt at `now`, window is 60_000ms
			// retry_after = ceil((100_000 + 60_000 - 103_000) / 1000) = ceil(57_000/1000) = 57
			assert.strictEqual(result.retry_after, 57);
			limiter.dispose();
		});

		test('retry_after is 0 when allowed', () => {
			const limiter = create_test_limiter();
			const result = limiter.record('ip1');
			assert.strictEqual(result.retry_after, 0);
			limiter.dispose();
		});
	});

	describe('sliding window', () => {
		test('timestamp exactly at cutoff is pruned', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			limiter.record('ip1', now);
			limiter.record('ip1', now + 1000);
			limiter.record('ip1', now + 2000);

			// Check at exactly window_ms after the first attempt — t > cutoff uses strict >,
			// so the attempt at `now` equals the cutoff and is pruned.
			const result = limiter.check('ip1', now + TEST_LIMITER_WINDOW_MS);
			assert.strictEqual(result.allowed, true);
			assert.strictEqual(result.remaining, 1);
			limiter.dispose();
		});

		test('expired attempts do not count', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			// Fill up the limit
			limiter.record('ip1', now);
			limiter.record('ip1', now + 1000);
			limiter.record('ip1', now + 2000);

			// Blocked now
			const blocked = limiter.check('ip1', now + 3000);
			assert.strictEqual(blocked.allowed, false);

			// After the window passes, the oldest timestamps expire
			const after_window = limiter.check('ip1', now + TEST_LIMITER_WINDOW_MS + 1);
			assert.strictEqual(after_window.allowed, true);
			assert.strictEqual(after_window.remaining, 1); // 2 attempts still active
			limiter.dispose();
		});

		test('partial window expiry frees some capacity', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			limiter.record('ip1', now);
			limiter.record('ip1', now + 10_000);
			limiter.record('ip1', now + 20_000);

			// Move past first attempt's expiry but not second
			const check_time = now + TEST_LIMITER_WINDOW_MS + 1;
			const result = limiter.check('ip1', check_time);
			assert.strictEqual(result.allowed, true);
			assert.strictEqual(result.remaining, 1);
			limiter.dispose();
		});
	});

	describe('record while blocked', () => {
		test('blocked attempts are still tracked and delay full recovery', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			// Fill the limit
			limiter.record('ip1', now);
			limiter.record('ip1', now + 1000);
			limiter.record('ip1', now + 2000);

			// Blocked — but the attempt is still recorded
			const blocked = limiter.record('ip1', now + 3000);
			assert.strictEqual(blocked.allowed, false);

			// At now + TEST_LIMITER_WINDOW_MS + 1, the first attempt (now) expires but the
			// blocked attempt (now+3000) is still active — so 3 active timestamps
			// remain and the key is STILL blocked.
			const still_blocked = limiter.check('ip1', now + TEST_LIMITER_WINDOW_MS + 1);
			assert.strictEqual(still_blocked.allowed, false);

			// Only after enough time passes for 2 of the 4 to expire does capacity open
			const recovered = limiter.check('ip1', now + TEST_LIMITER_WINDOW_MS + 1001);
			assert.strictEqual(recovered.allowed, true);
			assert.strictEqual(recovered.remaining, 1); // 2 active: now+2000 and now+3000
			limiter.dispose();
		});
	});

	describe('retry_after progression', () => {
		test('retry_after decreases as time passes', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			limiter.record('ip1', now);
			limiter.record('ip1', now + 1000);
			limiter.record('ip1', now + 2000);

			const r1 = limiter.check('ip1', now + 3000);
			assert.strictEqual(r1.allowed, false);
			const retry1 = r1.retry_after;

			// 10 seconds later, retry_after should be 10 less
			const r2 = limiter.check('ip1', now + 13_000);
			assert.strictEqual(r2.allowed, false);
			assert.strictEqual(r2.retry_after, retry1 - 10);
			limiter.dispose();
		});
	});

	describe('max_attempts boundary', () => {
		test('max_attempts of 1 blocks on second attempt', () => {
			const limiter = new RateLimiter({
				max_attempts: 1,
				window_ms: TEST_LIMITER_WINDOW_MS,
				cleanup_interval_ms: 0
			});
			const now = 100_000;
			const r1 = limiter.record('ip1', now);
			assert.strictEqual(r1.allowed, true);
			assert.strictEqual(r1.remaining, 0);

			const r2 = limiter.record('ip1', now + 1000);
			assert.strictEqual(r2.allowed, false);
			assert.ok(r2.retry_after > 0);
			limiter.dispose();
		});
	});

	describe('key independence', () => {
		test('different keys are tracked independently', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			// Fill up ip1
			limiter.record('ip1', now);
			limiter.record('ip1', now + 1000);
			limiter.record('ip1', now + 2000);

			// ip2 should still be allowed
			const result = limiter.check('ip2', now + 3000);
			assert.strictEqual(result.allowed, true);
			assert.strictEqual(result.remaining, TEST_LIMITER_MAX_ATTEMPTS);
			limiter.dispose();
		});
	});

	describe('reset', () => {
		test('clears attempts for a key', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			limiter.record('ip1', now);
			limiter.record('ip1', now + 1000);
			limiter.record('ip1', now + 2000);

			// Blocked
			assert.strictEqual(limiter.check('ip1', now + 3000).allowed, false);

			// Reset
			limiter.reset('ip1');

			// Now allowed
			const result = limiter.check('ip1', now + 4000);
			assert.strictEqual(result.allowed, true);
			assert.strictEqual(result.remaining, TEST_LIMITER_MAX_ATTEMPTS);
			limiter.dispose();
		});

		test('does not affect other keys', () => {
			const limiter = create_test_limiter();
			limiter.record('ip1');
			limiter.record('ip2');
			limiter.reset('ip1');
			assert.strictEqual(limiter.size, 1);
			limiter.dispose();
		});

		test('reset on unknown key is safe', () => {
			const limiter = create_test_limiter();
			limiter.reset('nonexistent');
			assert.strictEqual(limiter.size, 0);
			limiter.dispose();
		});
	});

	describe('cleanup', () => {
		test('removes entries with all expired timestamps', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			limiter.record('old', now);
			limiter.record('new', now + TEST_LIMITER_WINDOW_MS);

			// Cleanup at a time when "old" is expired but "new" is active
			limiter.cleanup(now + TEST_LIMITER_WINDOW_MS + 1);
			assert.strictEqual(limiter.size, 1);

			// "new" should still be tracked
			const result = limiter.check('new', now + TEST_LIMITER_WINDOW_MS + 1);
			assert.strictEqual(result.remaining, 2);
			limiter.dispose();
		});

		test('keeps entries with active timestamps', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			limiter.record('ip1', now);
			limiter.record('ip1', now + TEST_LIMITER_WINDOW_MS - 1000);

			// Only the first one should be expired
			limiter.cleanup(now + TEST_LIMITER_WINDOW_MS + 1);
			assert.strictEqual(limiter.size, 1);
			const result = limiter.check('ip1', now + TEST_LIMITER_WINDOW_MS + 1);
			assert.strictEqual(result.remaining, 2); // only 1 active attempt
			limiter.dispose();
		});

		test('removes all entries when all are expired', () => {
			const limiter = create_test_limiter();
			const now = 100_000;
			limiter.record('a', now);
			limiter.record('b', now + 1000);
			assert.strictEqual(limiter.size, 2);

			limiter.cleanup(now + TEST_LIMITER_WINDOW_MS + 2000);
			assert.strictEqual(limiter.size, 0);
			limiter.dispose();
		});
	});

	describe('dispose', () => {
		test('is safe to call multiple times', () => {
			const limiter = create_test_limiter();
			limiter.dispose();
			limiter.dispose();
			// Should not throw
		});

		test('cleans up interval timer', () => {
			const limiter = new RateLimiter({
				max_attempts: 5,
				window_ms: 60_000,
				cleanup_interval_ms: 100
			});
			limiter.dispose();
			// No assertion needed — just verify it doesn't throw or leak
		});
	});
});

describe('get_client_ip', () => {
	test('returns unknown without proxy middleware', async () => {
		const app = new Hono();
		let captured_ip = '';
		app.get('/test', (c) => {
			captured_ip = get_client_ip(c);
			return c.text('ok');
		});
		await app.fetch(new Request('http://localhost/test'));
		assert.strictEqual(captured_ip, 'unknown');
	});

	test('returns client_ip set by middleware', async () => {
		const app = new Hono();
		let captured_ip = '';
		app.use('*', async (c, next) => {
			c.set('client_ip', '10.0.0.1');
			await next();
		});
		app.get('/test', (c) => {
			captured_ip = get_client_ip(c);
			return c.text('ok');
		});
		await app.fetch(new Request('http://localhost/test'));
		assert.strictEqual(captured_ip, '10.0.0.1');
	});
});

// --- Cleanup timer ---

describe('cleanup timer', () => {
	test('fires after cleanup_interval_ms', () => {
		vi.useFakeTimers();
		try {
			const limiter = new RateLimiter({
				max_attempts: 1,
				window_ms: 1000,
				cleanup_interval_ms: 500
			});
			limiter.record('key', 0);
			assert.strictEqual(limiter.size, 1);

			// advance past both cleanup interval and window expiry
			vi.advanceTimersByTime(1500);
			assert.strictEqual(limiter.size, 0, 'cleanup timer should have removed expired entry');

			limiter.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	test('cleanup_interval_ms 0 disables timer', () => {
		const limiter = new RateLimiter({
			max_attempts: 5,
			window_ms: 1000,
			cleanup_interval_ms: 0
		});
		limiter.record('key', 0);
		assert.strictEqual(limiter.size, 1);

		// no timer fires, but manual cleanup works
		limiter.cleanup(2000);
		assert.strictEqual(limiter.size, 0);

		// dispose is a safe no-op
		limiter.dispose();
	});
});

// --- Boundary and race edge cases ---

describe('retry_after boundary', () => {
	const boundary_cases = [
		{ name: 'exactly at window expiry', offset: 0, expected_retry: 0 },
		{ name: '1ms before expiry', offset: -1, expected_retry: 1 },
		{ name: '999ms before expiry', offset: -999, expected_retry: 1 },
		{ name: '1001ms before expiry', offset: -1001, expected_retry: 2 },
		{ name: '1ms after expiry', offset: 1, expected_retry: 0 },
		{ name: 'at half window before expiry', offset: -5000, expected_retry: 5 }
	];

	for (const tc of boundary_cases) {
		test(`retry_after ${tc.name}`, () => {
			const limiter = new RateLimiter({
				max_attempts: 1,
				window_ms: 10_000,
				cleanup_interval_ms: 0
			});
			limiter.record('k', 1000);
			const result = limiter.check('k', 1000 + 10_000 + tc.offset);
			assert.strictEqual(result.retry_after, tc.expected_retry);
			limiter.dispose();
		});
	}
});

describe('check-then-record race window', () => {
	test('concurrent checks all pass before any records (why handlers reserve instead)', () => {
		const limiter = new RateLimiter({
			max_attempts: 2,
			window_ms: 60_000,
			cleanup_interval_ms: 0
		});

		// simulate N concurrent checks before any records — all pass
		const checks = Array.from({ length: 5 }, () => limiter.check('ip'));
		assert.ok(
			checks.every((c) => c.allowed),
			'all concurrent checks should pass'
		);

		// then all record — exceeds max_attempts
		for (const _check of checks) {
			limiter.record('ip');
		}

		// now blocked with 5 records (well over max_attempts of 2)
		const final = limiter.check('ip');
		assert.strictEqual(final.allowed, false);
		assert.strictEqual(final.remaining, 0);

		limiter.dispose();
	});
});

describe('try_reserve', () => {
	const reserve = (limiter: RateLimiter, key: string, now?: number) => {
		const result = limiter.try_reserve(key, now);
		assert.ok(result.ok, `expected ${key} to be admitted`);
		return result.reservation;
	};

	test('reservations count against the cap until settled', () => {
		const limiter = create_test_limiter(); // max 3
		const first = reserve(limiter, 'alice');
		const second = reserve(limiter, 'alice');
		const third = reserve(limiter, 'alice');
		// nothing recorded yet: the cap is reached by attempts in flight
		assert.deepStrictEqual(limiter.try_reserve('alice'), {
			ok: false,
			retry_after: IN_FLIGHT_RETRY_AFTER_SECONDS
		});
		const checked = limiter.check('alice');
		assert.strictEqual(checked.allowed, false, 'check counts in-flight attempts too');
		assert.strictEqual(checked.retry_after, IN_FLIGHT_RETRY_AFTER_SECONDS);
		// releasing gives the slot back
		first.release();
		const fourth = reserve(limiter, 'alice');
		second.record();
		third.record();
		fourth.record();
		// three recorded: limited until the oldest expires, not for one second
		const limited = limiter.try_reserve('alice');
		assert.ok(!limited.ok);
		assert.ok(limited.retry_after > 1, `retry_after ${limited.retry_after}`);
		assert.ok(limiter.try_reserve('bob').ok, 'other keys are unaffected');
		limiter.dispose();
	});

	test('settling is idempotent — the first settle wins', () => {
		const limiter = create_test_limiter();
		const recorded = reserve(limiter, 'alice');
		recorded.record();
		recorded.release();
		recorded.record();
		assert.strictEqual(limiter.check('alice').remaining, TEST_LIMITER_MAX_ATTEMPTS - 1);

		const released = reserve(limiter, 'alice');
		released.release();
		released.record();
		assert.strictEqual(limiter.check('alice').remaining, TEST_LIMITER_MAX_ATTEMPTS - 1);
		limiter.dispose();
	});

	test('a released, empty key is not left behind', () => {
		const limiter = create_test_limiter();
		for (let i = 0; i < 10; i++) reserve(limiter, 'alice').release();
		assert.strictEqual(limiter.size, 0);
		limiter.dispose();
	});

	test('a key with attempts in flight survives pruning and cleanup', () => {
		const limiter = new RateLimiter({ max_attempts: 2, window_ms: 1000, cleanup_interval_ms: 0 });
		limiter.record('k', 2000);
		const held = reserve(limiter, 'k', 2100);
		// every recorded attempt has expired, but one is still in flight
		assert.ok(limiter.check('k', 5000).allowed);
		limiter.cleanup(5000);
		assert.strictEqual(limiter.size, 1, 'the entry must stay, or its count would be lost');
		reserve(limiter, 'k', 5000);
		assert.strictEqual(limiter.check('k', 5000).allowed, false, 'both in-flight attempts count');
		held.record(5100);
		limiter.dispose();
	});

	test('reset keeps attempts in flight', () => {
		const limiter = create_test_limiter(); // max 3
		limiter.record('alice');
		limiter.record('alice');
		const held = reserve(limiter, 'alice');
		limiter.reset('alice');
		// the recorded two are forgiven; the in-flight one still counts
		const a = reserve(limiter, 'alice');
		const b = reserve(limiter, 'alice');
		assert.ok(!limiter.try_reserve('alice').ok, 'three in flight is the cap');
		held.release();
		a.release();
		b.release();
		assert.ok(limiter.check('alice').allowed);
		limiter.dispose();
	});

	test('a reservation outliving its entry settles safely', () => {
		// max_keys 1: reserving a second key evicts the first, in-flight count and all
		const limiter = new RateLimiter({
			max_attempts: 2,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: 1
		});
		const evicted = reserve(limiter, 'a');
		reserve(limiter, 'b'); // evicts a
		const newer = reserve(limiter, 'a'); // a newer entry, evicting b
		// releasing the stale reservation must not free the newer entry's slot
		evicted.release();
		const second = reserve(limiter, 'a');
		assert.ok(!limiter.try_reserve('a').ok, 'the stale release must not have freed a slot');
		newer.record();
		second.record();
		assert.strictEqual(limiter.check('a').allowed, false);
		limiter.dispose();

		// a stale record still counts, against the key's current entry
		const one = new RateLimiter({
			max_attempts: 1,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: 1
		});
		const stale = reserve(one, 'a');
		reserve(one, 'b').release(); // evicts a
		stale.record();
		assert.strictEqual(one.check('a').allowed, false, 'the stale record still counts');
		one.dispose();
	});

	test('try_reserve_optional hands out an inert reservation without a limiter or a key', async () => {
		const limiter = create_test_limiter();
		for (const reserved of [
			try_reserve_optional(null, 'ip'),
			try_reserve_optional(limiter, null),
			await reserve_optional(null, 'ip'),
			await reserve_optional(limiter, null)
		]) {
			assert.ok(reserved.ok);
			reserved.reservation.record();
			reserved.reservation.release();
		}
		assert.strictEqual(limiter.size, 0, 'an inert reservation touches no limiter');
		const reserved = try_reserve_optional(limiter, 'ip');
		assert.ok(reserved.ok);
		assert.strictEqual(limiter.check('ip').remaining, TEST_LIMITER_MAX_ATTEMPTS - 1);
		reserved.reservation.release();
		limiter.dispose();
	});

	test('record counts attempts in flight in what it returns', () => {
		const limiter = create_test_limiter(); // max 3
		const held = reserve(limiter, 'alice');
		assert.strictEqual(limiter.record('alice').remaining, 1);
		assert.strictEqual(limiter.record('alice').remaining, 0, 'two recorded + one in flight');
		held.release();
		limiter.dispose();
	});

	test('record past the cap by attempts in flight answers the in-flight retry_after', () => {
		const limiter = create_test_limiter(); // max 3
		const held = Array.from({ length: TEST_LIMITER_MAX_ATTEMPTS }, () => reserve(limiter, 'alice'));
		const refused = { allowed: false, remaining: 0, retry_after: IN_FLIGHT_RETRY_AFTER_SECONDS };
		assert.deepStrictEqual(limiter.record('alice', 1000), refused);
		assert.deepStrictEqual(limiter.check('alice', 1000), refused);
		limiter.record('alice', 1000);
		// the third recorded attempt reaches the cap by itself: the oldest's expiry
		assert.strictEqual(limiter.record('alice', 1000).retry_after, TEST_LIMITER_WINDOW_MS / 1000);
		for (const reservation of held) reservation.release();
		limiter.dispose();
	});

	test('record past the cap with a zero window answers as check does', () => {
		const limiter = new RateLimiter({ max_attempts: 1, window_ms: 0, cleanup_interval_ms: 0 });
		const held = reserve(limiter, 'alice');
		const refused = { allowed: false, remaining: 0, retry_after: IN_FLIGHT_RETRY_AFTER_SECONDS };
		assert.deepStrictEqual(limiter.record('alice', 1000), refused);
		assert.deepStrictEqual(limiter.check('alice', 1000), refused);
		held.release();
		limiter.dispose();
	});

	test('record at a zero cap answers the whole window each time', () => {
		const limiter = new RateLimiter({
			max_attempts: 0,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const refused = { allowed: false, remaining: 0, retry_after: TEST_LIMITER_WINDOW_MS / 1000 };
		assert.deepStrictEqual(limiter.record('alice', 1000), refused);
		assert.deepStrictEqual(limiter.record('alice', 1000 + TEST_LIMITER_WINDOW_MS / 2), refused);
		limiter.dispose();
	});
});

describe('reserve (waiting for an in-flight slot)', () => {
	const hold = (limiter: RateLimiter, key: string, n: number) =>
		Array.from({ length: n }, () => {
			const result = limiter.try_reserve(key);
			assert.ok(result.ok, 'the holds fit under the cap');
			return result.reservation;
		});

	/** `'pending'` when `promise` has not settled within `ms`. */
	const settled_within = <T>(promise: Promise<T>, ms: number): Promise<T | 'pending'> =>
		Promise.race([promise, new Promise<'pending'>((r) => setTimeout(() => r('pending'), ms))]);

	test('a reservation past the in-flight cap waits for a slot', async () => {
		const limiter = create_test_limiter(); // max 3
		const [first] = hold(limiter, 'k', TEST_LIMITER_MAX_ATTEMPTS);
		const waiting = limiter.reserve('k', { max_wait_ms: 10_000 });
		assert.strictEqual(await settled_within(waiting, 20), 'pending', 'it waits');
		first!.release();
		const admitted = await waiting;
		assert.ok(admitted.ok, 'the freed slot goes to the waiter');
		admitted.reservation.release();
		limiter.dispose();
	});

	test('failures filling the cap refuse a waiter at once with the real retry_after', async () => {
		const limiter = create_test_limiter();
		const held = hold(limiter, 'k', TEST_LIMITER_MAX_ATTEMPTS);
		const waiting = limiter.reserve('k', { max_wait_ms: 10_000 });
		assert.strictEqual(await settled_within(waiting, 20), 'pending');
		for (const reservation of held) reservation.record();
		const refused = await settled_within(waiting, 20);
		assert.ok(refused !== 'pending' && !refused.ok, 'refused as soon as the cap is recorded');
		assert.ok(refused.retry_after > 1, `retry_after ${refused.retry_after}`);
		limiter.dispose();
	});

	test('a plain record refuses a waiter at once', async () => {
		const limiter = create_test_limiter();
		const held = hold(limiter, 'k', TEST_LIMITER_MAX_ATTEMPTS);
		const waiting = limiter.reserve('k', { max_wait_ms: 10_000 });
		assert.strictEqual(await settled_within(waiting, 20), 'pending');
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) limiter.record('k');
		const refused = await settled_within(waiting, 20);
		assert.ok(refused !== 'pending' && !refused.ok, 'refused as soon as the cap is recorded');
		for (const reservation of held) reservation.release();
		limiter.dispose();
	});

	test('a reset wakes a waiter its forgiven attempts held out', async () => {
		const limiter = create_test_limiter();
		limiter.record('k');
		const held = hold(limiter, 'k', TEST_LIMITER_MAX_ATTEMPTS - 1);
		const waiting = limiter.reserve('k', { max_wait_ms: 10_000 });
		assert.strictEqual(await settled_within(waiting, 20), 'pending');
		limiter.reset('k');
		const admitted = await settled_within(waiting, 20);
		assert.ok(admitted !== 'pending' && admitted.ok, 'the forgiven slot goes to the waiter');
		admitted.reservation.release();
		for (const reservation of held) reservation.release();
		limiter.dispose();
	});

	test("a settle wakes only its own key's waiters", async () => {
		// A woken waiter re-parks with a fresh timer, so a wake on another key
		// would show as a `setTimeout` call.
		const limiter = new RateLimiter({
			max_attempts: 1,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const [held_b] = hold(limiter, 'b', 1);
		const waiting = limiter.reserve('b', { max_wait_ms: 10_000 });
		assert.strictEqual(await settled_within(waiting, 20), 'pending');
		const set_timeout = vi.spyOn(globalThis, 'setTimeout');
		try {
			for (let i = 0; i < 20; i++) {
				const a = limiter.try_reserve('a');
				assert.ok(a.ok);
				a.reservation.release();
				const a2 = limiter.try_reserve('a');
				assert.ok(a2.ok);
				a2.reservation.record();
				limiter.reset('a');
				limiter.record('a');
				limiter.reset('a');
			}
			// let a wrongly woken waiter run its re-check
			await new Promise((resolve) => setImmediate(resolve));
			assert.strictEqual(
				set_timeout.mock.calls.length,
				0,
				'settles on another key woke the waiter'
			);
		} finally {
			set_timeout.mockRestore();
		}
		held_b!.release();
		const admitted = await waiting;
		assert.ok(admitted.ok);
		admitted.reservation.release();
		limiter.dispose();
	});

	test('a key at its recorded cap refuses without waiting', async () => {
		const limiter = create_test_limiter();
		for (let i = 0; i < TEST_LIMITER_MAX_ATTEMPTS; i++) limiter.record('k');
		const refused = await settled_within(limiter.reserve('k', { max_wait_ms: 10_000 }), 20);
		assert.ok(refused !== 'pending' && !refused.ok);
		limiter.dispose();
	});

	test('a wait that times out refuses with the in-flight retry_after and leaves no residue', async () => {
		const limiter = create_test_limiter();
		const held = hold(limiter, 'k', TEST_LIMITER_MAX_ATTEMPTS);
		assert.deepStrictEqual(await limiter.reserve('k', { max_wait_ms: 30 }), {
			ok: false,
			retry_after: IN_FLIGHT_RETRY_AFTER_SECONDS
		});
		assert.strictEqual(limiter.waiter_keys, 0, "the timed-out waiter took the key's slot with it");
		for (const reservation of held) reservation.release();
		assert.strictEqual(limiter.size, 0, 'nothing is left on the key');
		limiter.dispose();
	});

	test.each([
		['past the longest timer delay', PERIODIC_INTERVAL_MS_MAX + 1],
		['of Infinity', Infinity]
	])('a max_wait_ms %s waits', async (_label, max_wait_ms) => {
		const limiter = create_test_limiter();
		const held = hold(limiter, 'k', TEST_LIMITER_MAX_ATTEMPTS);
		const waiting = limiter.reserve('k', { max_wait_ms });
		assert.strictEqual(await settled_within(waiting, 20), 'pending', 'it waits');
		for (const reservation of held) reservation.release();
		const admitted = await waiting;
		assert.ok(admitted.ok);
		admitted.reservation.release();
		limiter.dispose();
	});

	test('at most max_attempts reservations wait on a key', async () => {
		const limiter = create_test_limiter();
		const held = hold(limiter, 'k', TEST_LIMITER_MAX_ATTEMPTS);
		const waiters = Array.from({ length: TEST_LIMITER_MAX_ATTEMPTS }, () =>
			limiter.reserve('k', { max_wait_ms: 10_000 })
		);
		// one more is refused without waiting
		const refused = await settled_within(limiter.reserve('k', { max_wait_ms: 10_000 }), 20);
		assert.deepStrictEqual(refused, { ok: false, retry_after: IN_FLIGHT_RETRY_AFTER_SECONDS });
		for (const reservation of held) reservation.release();
		for (const waiter of waiters) {
			const admitted = await waiter;
			assert.ok(admitted.ok, 'the parked waiters are admitted as slots free');
			admitted.reservation.release();
		}
		assert.strictEqual(limiter.size, 0);
		limiter.dispose();
	});

	test('an aborted wait refuses and leaves no residue', async () => {
		const limiter = new RateLimiter({
			max_attempts: 1,
			window_ms: TEST_LIMITER_WINDOW_MS,
			cleanup_interval_ms: 0
		});
		const [held] = hold(limiter, 'k', 1);
		const controller = new AbortController();
		const aborted = limiter.reserve('k', { max_wait_ms: 10_000, signal: controller.signal });
		assert.strictEqual(await settled_within(aborted, 20), 'pending');
		controller.abort();
		assert.deepStrictEqual(await aborted, {
			ok: false,
			retry_after: IN_FLIGHT_RETRY_AFTER_SECONDS
		});
		assert.strictEqual(limiter.waiter_keys, 0, "the aborted waiter took the key's slot with it");
		// The aborted waiter left the count: with a waiter cap of one, a new
		// waiter parks rather than being refused at once.
		const next = limiter.reserve('k', { max_wait_ms: 10_000 });
		assert.strictEqual(await settled_within(next, 20), 'pending', 'the waiter slot is free');
		held!.release();
		const admitted = await next;
		assert.ok(admitted.ok);
		admitted.reservation.release();
		assert.strictEqual(limiter.size, 0, 'nothing is left on the key');
		limiter.dispose();
	});
});

// --- State machine transitions ---

describe('state machine transitions', () => {
	const transitions = [
		{
			name: 'fresh → allowed on first record',
			prior_records: 0,
			expected_allowed: true,
			expected_remaining: 2
		},
		{
			name: 'partial → allowed with decreasing remaining',
			prior_records: 1,
			expected_allowed: true,
			expected_remaining: 1
		},
		{
			name: 'at limit → allowed on last attempt',
			prior_records: 2,
			expected_allowed: true,
			expected_remaining: 0
		},
		{
			name: 'full → blocked on next attempt',
			prior_records: 3,
			expected_allowed: false,
			expected_remaining: 0
		},
		{
			name: 'over limit → still blocked',
			prior_records: 5,
			expected_allowed: false,
			expected_remaining: 0
		}
	];

	for (const tc of transitions) {
		test(tc.name, () => {
			const limiter = new RateLimiter({
				max_attempts: 3,
				window_ms: 60_000,
				cleanup_interval_ms: 0
			});
			const now = 100_000;
			for (let i = 0; i < tc.prior_records; i++) {
				limiter.record('ip', now + i * 100);
			}
			const result = limiter.record('ip', now + tc.prior_records * 100);
			assert.strictEqual(result.allowed, tc.expected_allowed);
			assert.strictEqual(result.remaining, tc.expected_remaining);
			limiter.dispose();
		});
	}
});

// --- Multi-key interactions ---

describe('multi-key interactions', () => {
	test('two IPs sharing the same limiter instance are independent', () => {
		const limiter = new RateLimiter({ max_attempts: 3, window_ms: 60_000, cleanup_interval_ms: 0 });
		const now = 100_000;
		// Fill up ip_a to the limit
		limiter.record('ip_a', now);
		limiter.record('ip_a', now + 100);
		limiter.record('ip_a', now + 200);
		const blocked = limiter.record('ip_a', now + 300);
		assert.strictEqual(blocked.allowed, false);

		// ip_b should still be fully available
		const result = limiter.check('ip_b', now + 400);
		assert.strictEqual(result.allowed, true);
		assert.strictEqual(result.remaining, 3);
		limiter.dispose();
	});

	test('same IP in different limiters are independent', () => {
		const limiter_a = new RateLimiter({
			max_attempts: 3,
			window_ms: 60_000,
			cleanup_interval_ms: 0
		});
		const limiter_b = new RateLimiter({
			max_attempts: 3,
			window_ms: 60_000,
			cleanup_interval_ms: 0
		});
		const now = 100_000;
		// Fill up ip in limiter_a
		limiter_a.record('ip', now);
		limiter_a.record('ip', now + 100);
		limiter_a.record('ip', now + 200);
		const blocked = limiter_a.record('ip', now + 300);
		assert.strictEqual(blocked.allowed, false);

		// ip in limiter_b should still be available
		const result = limiter_b.check('ip', now + 400);
		assert.strictEqual(result.allowed, true);
		assert.strictEqual(result.remaining, 3);
		limiter_a.dispose();
		limiter_b.dispose();
	});

	test('recording on one key does not affect size tracking of another', () => {
		const limiter = new RateLimiter({ max_attempts: 3, window_ms: 60_000, cleanup_interval_ms: 0 });
		const now = 100_000;
		limiter.record('key_a', now);
		limiter.record('key_b', now + 100);
		limiter.record('key_c', now + 200);
		assert.strictEqual(limiter.size, 3);

		limiter.reset('key_b');
		assert.strictEqual(limiter.size, 2);
		limiter.dispose();
	});
});

// --- max_keys cap (LRU eviction) ---

describe('max_keys cap', () => {
	test('evicts the least-recently-used key when capacity is exceeded', () => {
		const limiter = new RateLimiter({
			max_attempts: 3,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: 2
		});
		const now = 100_000;
		limiter.record('a', now); // LRU
		limiter.record('b', now + 100);
		assert.strictEqual(limiter.size, 2);

		// Inserting a third key evicts 'a' (the LRU).
		limiter.record('c', now + 200);
		assert.strictEqual(limiter.size, 2);

		// 'a' is gone — fresh budget restored.
		const after_evict = limiter.check('a', now + 300);
		assert.strictEqual(after_evict.allowed, true);
		assert.strictEqual(after_evict.remaining, 3);
		limiter.dispose();
	});

	test('`record` on an existing key marks it MRU and protects it from eviction', () => {
		const limiter = new RateLimiter({
			max_attempts: 3,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: 2
		});
		const now = 100_000;
		limiter.record('a', now);
		limiter.record('b', now + 100);
		// Refresh 'a' — now 'b' is the LRU.
		limiter.record('a', now + 200);

		// Inserting a new key should evict 'b', not 'a'.
		limiter.record('c', now + 300);

		const a_after = limiter.check('a', now + 400);
		assert.strictEqual(a_after.remaining, 1, "'a' should retain its 2 attempts");
		const b_after = limiter.check('b', now + 400);
		assert.strictEqual(b_after.remaining, 3, "'b' should have been evicted (fresh budget)");
		limiter.dispose();
	});

	test('`check` on an existing key marks it MRU and protects it from eviction', () => {
		const limiter = new RateLimiter({
			max_attempts: 3,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: 2
		});
		const now = 100_000;
		limiter.record('a', now);
		limiter.record('b', now + 100);
		// Refresh 'a' via check — now 'b' is the LRU.
		limiter.check('a', now + 200);

		// Inserting a new key should evict 'b', not 'a'.
		limiter.record('c', now + 300);

		const a_after = limiter.check('a', now + 400);
		assert.strictEqual(a_after.remaining, 2, "'a' should retain its 1 recorded attempt");
		const b_after = limiter.check('b', now + 400);
		assert.strictEqual(b_after.remaining, 3, "'b' should have been evicted (fresh budget)");
		limiter.dispose();
	});

	test('repeated enumeration of unique keys stays bounded by max_keys', () => {
		const max_keys = 10;
		const limiter = new RateLimiter({
			max_attempts: 5,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys
		});
		for (let i = 0; i < 100; i++) {
			limiter.record(`ip_${i}`);
		}
		assert.strictEqual(limiter.size, max_keys);
		limiter.dispose();
	});

	test('max_keys defaults to DEFAULT_RATE_LIMITER_MAX_KEYS when unset', () => {
		const limiter = new RateLimiter({
			max_attempts: 3,
			window_ms: 60_000,
			cleanup_interval_ms: 0
		});
		assert.strictEqual(limiter.options.max_keys, undefined);
		// The cap is applied even when the option is left unset — recording
		// many unique keys cannot exceed the default cap. The check is coarse
		// (we don't insert 100_000 keys here) — we verify the option shape
		// and rely on the evict tests above to cover eviction behavior.
		limiter.record('a');
		assert.strictEqual(limiter.size, 1);
		limiter.dispose();
	});

	test('max_keys: null disables the cap (unbounded Map)', () => {
		const limiter = new RateLimiter({
			max_attempts: 5,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: null
		});
		// With the cap disabled, inserting many keys does not evict.
		for (let i = 0; i < 100; i++) {
			limiter.record(`ip_${i}`);
		}
		assert.strictEqual(limiter.size, 100);
		// First key is still tracked.
		const result = limiter.check('ip_0');
		assert.strictEqual(result.remaining, 4); // one attempt recorded
		limiter.dispose();
	});

	test('`cleanup` still prunes expired entries under the LRU backing', () => {
		const limiter = new RateLimiter({
			max_attempts: 3,
			window_ms: 1000,
			cleanup_interval_ms: 0,
			max_keys: 10
		});
		const now = 100_000;
		limiter.record('old', now);
		limiter.record('new', now + 500);
		assert.strictEqual(limiter.size, 2);

		// Cleanup at a time when 'old' is expired but 'new' is active.
		limiter.cleanup(now + 1001);
		assert.strictEqual(limiter.size, 1);

		// 'new' is still tracked with one attempt.
		const result = limiter.check('new', now + 1001);
		assert.strictEqual(result.remaining, 2);
		limiter.dispose();
	});

	test('`reset` on an LRU-backed limiter removes the entry', () => {
		const limiter = new RateLimiter({
			max_attempts: 3,
			window_ms: 60_000,
			cleanup_interval_ms: 0,
			max_keys: 10
		});
		limiter.record('a');
		limiter.record('b');
		assert.strictEqual(limiter.size, 2);

		limiter.reset('a');
		assert.strictEqual(limiter.size, 1);
		// Fresh budget on reset.
		const result = limiter.check('a');
		assert.strictEqual(result.remaining, 3);
		limiter.dispose();
	});
});
