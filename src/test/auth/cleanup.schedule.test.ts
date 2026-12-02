/**
 * Tests for the scheduler in `auth/cleanup.ts` — `start_auth_cleanup`, the
 * auth cleanup on the `start_periodic` loop.
 *
 * Driven on fake timers over a `Db` that answers every query with no rows, so
 * a pass is real (`run_auth_cleanup`, every sweep) and what the session
 * and audit retention deletes return is the test's. The loop's own rules — no overlap, a slow
 * pass delaying the schedule, `stop` waiting on a pass, the unref'd timer —
 * are `periodic.test.ts`; the sweeps are `cleanup.db.test.ts` and
 * `cleanup.sessions.db.test.ts`.
 *
 * Covers:
 * - The startup pass starts before the call returns and passes follow on the
 *   interval given, `DEFAULT_AUTH_CLEANUP_INTERVAL_MS` by default.
 * - A pass that swept something closes for it and logs its counts; one that
 *   swept nothing logs nothing.
 * - The retention sweep runs third, each outcome by its own days, in bounded
 *   batches.
 * - A failed pass is logged as the auth cleanup's, with its error, and the
 *   next interval retries.
 * - `stop` ends it.
 * - An invalid interval or retention is refused before any pass.
 *
 * Twin of the scheduler case in the Rust spine's `fuz_auth`
 * `tests/auth_cleanup.rs`.
 *
 * @module
 */

import { afterEach, assert, beforeEach, describe, test, vi } from 'vitest';
import { Logger, type LogConsole } from '@fuzdev/fuz_util/log.ts';

import {
	AUDIT_RETENTION_BATCH_SIZE,
	AUDIT_RETENTION_MAX_BATCHES_PER_PASS,
	AUDIT_RETENTION_MAX_DAYS,
	cleanup_expired_audit_log,
	run_auth_cleanup,
	DEFAULT_AUTH_CLEANUP_INTERVAL_MS,
	default_audit_retention,
	start_auth_cleanup,
	type AuthCleanupDeps
} from '#lib/auth/cleanup.ts';
import { PERIODIC_INTERVAL_MS_MAX } from '#lib/periodic.ts';
import { Db, no_nested_transaction } from '#lib/db/db.ts';
import { create_test_audit_emitter } from '#lib/testing/stubs.ts';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

const INTERVAL_MS = 10_000;
const audit_retention = default_audit_retention;

/** What the session delete does on one pass — its return is the pass's swept ids. */
type OnPass = (index: number) => Promise<Array<string>> | Array<string>;

/** What one audit retention delete answers — how many rows it deleted. */
type OnAuditDelete = (values: Array<unknown>) => number;

interface Harness {
	deps: AuthCleanupDeps;
	/** Fake-clock offset of each pass's start, in order. */
	starts: Array<number>;
	/** How many times the offer sweep's claim ran — a pass's second half. */
	offer_sweeps: () => number;
	/** Session ids the closer was asked to close. */
	closed: Array<string>;
	warns: Array<Array<unknown>>;
	infos: Array<Array<unknown>>;
	/** Replace what the session delete does; default sweeps nothing at once. */
	on_pass: (fn: OnPass) => void;
	/** The bound values of each audit retention delete, in order. */
	audit_deletes: Array<Array<unknown>>;
	/** Replace what an audit retention delete answers; default deletes nothing. */
	on_audit_delete: (fn: OnAuditDelete) => void;
}

/**
 * Cleanup deps over a database with nothing in it: every query answers no
 * rows, except the session delete, which runs the test's `on_pass`.
 */
const create_harness = (): Harness => {
	const started_at = Date.now();
	const starts: Array<number> = [];
	let offer_sweeps = 0;
	let on_pass: OnPass = () => [];
	const audit_deletes: Array<Array<unknown>> = [];
	let on_audit_delete: OnAuditDelete = () => 0;
	const client = {
		query: async <T>(text: string, values?: Array<unknown>): Promise<{ rows: Array<T> }> => {
			if (text.includes('role_grant_offer')) offer_sweeps++;
			if (text.startsWith('DELETE FROM audit_log')) {
				const bound = values ?? [];
				audit_deletes.push(bound);
				const deleted = on_audit_delete(bound);
				return { rows: Array.from({ length: deleted }, (_, i) => ({ id: String(i) })) as Array<T> };
			}
			if (!text.includes('DELETE FROM auth_session')) return { rows: [] };
			const index = starts.length;
			starts.push(Date.now() - started_at);
			const ids = await on_pass(index);
			return { rows: ids.map((id) => ({ id })) as Array<T> };
		}
	};
	const db = new Db({
		client,
		transaction: async (fn) => fn(new Db({ client, transaction: no_nested_transaction }))
	});
	const warns: Array<Array<unknown>> = [];
	const infos: Array<Array<unknown>> = [];
	const recording_console: LogConsole = {
		error: () => {},
		warn: (...args: Array<unknown>) => {
			warns.push(args);
		},
		log: (...args: Array<unknown>) => {
			infos.push(args);
		}
	};
	const closed: Array<string> = [];
	const sessions_only = (): number => {
		throw new Error('the sweep closes sessions only');
	};
	return {
		deps: {
			db,
			log: new Logger('cleanup-schedule-test', {
				level: 'info',
				console: recording_console,
				colors: false
			}),
			audit: create_test_audit_emitter(),
			connection_closer: {
				close_connections: (target) => {
					if (target.kind !== 'session') return sessions_only();
					closed.push(target.session_hash);
					return 1;
				},
				close_all_connections: sessions_only
			}
		},
		starts,
		offer_sweeps: () => offer_sweeps,
		closed,
		warns,
		infos,
		on_pass: (fn) => {
			on_pass = fn;
		},
		audit_deletes,
		on_audit_delete: (fn) => {
			on_audit_delete = fn;
		}
	};
};

describe('start_auth_cleanup', () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	test('the startup pass runs both sweeps at once, then one pass per interval', async () => {
		const h = create_harness();
		const schedule = start_auth_cleanup(h.deps, { interval_ms: INTERVAL_MS, audit_retention });
		assert.deepEqual(h.starts, [0], 'the startup pass starts before the call returns');
		await vi.advanceTimersByTimeAsync(0);
		assert.strictEqual(h.offer_sweeps(), 1, 'the offer sweep follows the session sweep');

		await vi.advanceTimersByTimeAsync(INTERVAL_MS - 1);
		assert.deepEqual(h.starts, [0], 'no pass ahead of the interval');
		await vi.advanceTimersByTimeAsync(1);
		assert.deepEqual(h.starts, [0, INTERVAL_MS]);
		await vi.advanceTimersByTimeAsync(INTERVAL_MS);
		assert.deepEqual(h.starts, [0, INTERVAL_MS, INTERVAL_MS * 2]);
		assert.strictEqual(h.offer_sweeps(), 3);

		await schedule.stop();
	});

	test('the default interval is ten minutes', async () => {
		assert.strictEqual(DEFAULT_AUTH_CLEANUP_INTERVAL_MS, 10 * 60 * 1000);
		const h = create_harness();
		const schedule = start_auth_cleanup(h.deps, { audit_retention });
		await vi.advanceTimersByTimeAsync(DEFAULT_AUTH_CLEANUP_INTERVAL_MS - 1);
		assert.deepEqual(h.starts, [0]);
		await vi.advanceTimersByTimeAsync(1);
		assert.deepEqual(h.starts, [0, DEFAULT_AUTH_CLEANUP_INTERVAL_MS]);
		await schedule.stop();
	});

	test('a pass that swept something closes for it and logs its counts', async () => {
		const h = create_harness();
		h.on_pass((index) => (index === 0 ? ['swept-session'] : []));
		const schedule = start_auth_cleanup(h.deps, { interval_ms: INTERVAL_MS, audit_retention });
		await vi.advanceTimersByTimeAsync(INTERVAL_MS);
		assert.deepEqual(h.starts, [0, INTERVAL_MS]);

		assert.deepEqual(h.closed, ['swept-session']);
		const swept_logs = h.infos.filter((args) =>
			args.some((arg) => typeof arg === 'string' && arg.includes('auth cleanup swept expired rows'))
		);
		assert.strictEqual(swept_logs.length, 1, 'the pass that swept nothing logs nothing');
		assert.ok(
			swept_logs[0]!.some(
				(arg) =>
					typeof arg === 'object' &&
					arg !== null &&
					(arg as { expired_sessions?: number }).expired_sessions === 1 &&
					(arg as { expired_offers?: number }).expired_offers === 0 &&
					(arg as { expired_audit_rows?: number }).expired_audit_rows === 0
			)
		);
		assert.deepEqual(h.warns, []);

		await schedule.stop();
	});

	test('a failed pass is logged under the auth cleanup name and the next interval retries', async () => {
		const h = create_harness();
		const failure = new Error('the database is unreachable');
		h.on_pass((index) => {
			if (index === 0) throw failure;
			return [];
		});
		const schedule = start_auth_cleanup(h.deps, { interval_ms: INTERVAL_MS, audit_retention });
		await vi.advanceTimersByTimeAsync(INTERVAL_MS);
		assert.deepEqual(h.starts, [0, INTERVAL_MS], 'the next interval retries');
		assert.strictEqual(h.warns.length, 1);
		assert.ok(
			h.warns[0]!.some(
				(arg) => typeof arg === 'string' && arg.includes('auth cleanup pass failed')
			),
			'the warning names the auth cleanup'
		);
		assert.ok(
			h.warns[0]!.some((arg) => arg === failure),
			'the warning carries the error'
		);
		// the failed session sweep ended its pass: no offer sweep ran in it
		assert.strictEqual(h.offer_sweeps(), 1);

		await schedule.stop();
	});

	test('the retention sweep runs third, each outcome by its days, until a short batch', async () => {
		const h = create_harness();
		const schedule = start_auth_cleanup(h.deps, {
			interval_ms: INTERVAL_MS,
			audit_retention: { failure_days: 7, success_days: 30 }
		});
		await vi.advanceTimersByTimeAsync(0);
		assert.strictEqual(h.offer_sweeps(), 1);
		assert.deepEqual(h.audit_deletes, [
			['failure', 7, AUDIT_RETENTION_BATCH_SIZE],
			['success', 30, AUDIT_RETENTION_BATCH_SIZE]
		]);
		await schedule.stop();
	});

	test('a full batch is followed by another, up to the per-pass cap, and the count is logged', async () => {
		const h = create_harness();
		// failures: a backlog past the cap; successes: two full batches and a short one
		let success_batches = 0;
		h.on_audit_delete(([outcome]) => {
			if (outcome === 'failure') return AUDIT_RETENTION_BATCH_SIZE;
			success_batches++;
			return success_batches <= 2 ? AUDIT_RETENTION_BATCH_SIZE : 5;
		});
		const schedule = start_auth_cleanup(h.deps, { interval_ms: INTERVAL_MS, audit_retention });
		await vi.advanceTimersByTimeAsync(0);
		const outcomes = h.audit_deletes.map(([outcome]) => outcome);
		assert.deepEqual(outcomes, [
			...Array<string>(AUDIT_RETENTION_MAX_BATCHES_PER_PASS).fill('failure'),
			'success',
			'success',
			'success'
		]);
		const expected_rows =
			AUDIT_RETENTION_MAX_BATCHES_PER_PASS * AUDIT_RETENTION_BATCH_SIZE +
			2 * AUDIT_RETENTION_BATCH_SIZE +
			5;
		assert.ok(
			h.infos.some((args) =>
				args.some(
					(arg) =>
						typeof arg === 'object' &&
						arg !== null &&
						(arg as { expired_audit_rows?: number }).expired_audit_rows === expected_rows
				)
			),
			'the pass logs the rows it deleted'
		);
		await schedule.stop();
	});

	test('stop ends the schedule', async () => {
		const h = create_harness();
		const schedule = start_auth_cleanup(h.deps, { interval_ms: INTERVAL_MS, audit_retention });
		await vi.advanceTimersByTimeAsync(INTERVAL_MS);
		assert.deepEqual(h.starts, [0, INTERVAL_MS]);

		await schedule.stop();
		assert.strictEqual(vi.getTimerCount(), 0, 'no timer is left pending');
		await vi.advanceTimersByTimeAsync(INTERVAL_MS * 10);
		assert.deepEqual(h.starts, [0, INTERVAL_MS], 'no pass after stop');
	});

	test('an invalid interval is refused before any pass', () => {
		for (const interval_ms of [0, -1, Number.NaN, PERIODIC_INTERVAL_MS_MAX + 1]) {
			const h = create_harness();
			assert.throws(
				() => start_auth_cleanup(h.deps, { interval_ms, audit_retention }),
				/auth cleanup.*interval_ms must be a positive number/
			);
			assert.deepEqual(h.starts, [], `no pass for interval_ms ${interval_ms}`);
			assert.strictEqual(vi.getTimerCount(), 0, `no timer for interval_ms ${interval_ms}`);
		}
	});

	test('an invalid audit retention is refused before any pass', () => {
		for (const retention of [
			{ failure_days: 0, success_days: 365 },
			{ failure_days: 90, success_days: -1 },
			{ failure_days: 1.5, success_days: 365 },
			{ failure_days: AUDIT_RETENTION_MAX_DAYS + 1, success_days: 365 },
			{ failure_days: 90, success_days: 36501 },
			{ failure_days: Number.NaN, success_days: 365 },
			{ failure_days: 90 },
			{ failure_days: 90, success_days: 365, extra: 1 },
			null
		]) {
			const h = create_harness();
			assert.throws(
				() =>
					start_auth_cleanup(h.deps, {
						interval_ms: INTERVAL_MS,
						audit_retention: retention as never
					}),
				/audit_retention must be/
			);
			assert.deepEqual(h.starts, [], `no pass for ${JSON.stringify(retention)}`);
			assert.strictEqual(vi.getTimerCount(), 0);
		}
	});

	test('a retention at the day cap is admitted', async () => {
		assert.strictEqual(AUDIT_RETENTION_MAX_DAYS, 36500);
		const h = create_harness();
		const schedule = start_auth_cleanup(h.deps, {
			interval_ms: INTERVAL_MS,
			audit_retention: { failure_days: 1, success_days: AUDIT_RETENTION_MAX_DAYS }
		});
		await vi.advanceTimersByTimeAsync(0);
		assert.deepEqual(
			h.audit_deletes.map(([, days]) => days),
			[1, AUDIT_RETENTION_MAX_DAYS]
		);
		await schedule.stop();
	});

	test('a direct pass refuses a retention past the cap before any sweep', async () => {
		const h = create_harness();
		const audit_retention = { failure_days: 90, success_days: 36501 };
		await assert_rejects(
			() => run_auth_cleanup(h.deps, { audit_retention }),
			/run_auth_cleanup: audit_retention must be/
		);
		await assert_rejects(
			() => cleanup_expired_audit_log(h.deps, audit_retention),
			/cleanup_expired_audit_log: audit_retention must be/
		);
		assert.deepEqual(h.starts, [], 'no session sweep');
		assert.deepEqual(h.audit_deletes, [], 'no audit delete');
	});
});
