/**
 * Lock waits a test arranged, observed on real `pg`: a session waiting on a
 * lock is read off `pg_stat_activity`, never inferred from a sleep and a call
 * still unsettled. Twin of the Rust `fuz_testing::lock_wait`.
 *
 * Two transactions raced (`race`): the first held at its commit
 * (`GatedDb.hold_commit`), the second started and watched until it waits on a
 * lock the first holds — the shape of every lock pin that asks "does B wait on
 * an uncommitted A?". Twin of the Rust `fuz_testing::race!`.
 *
 * Real `pg` only: the in-memory drivers have one connection, so a second
 * transaction would queue behind the held one whatever it locks, and they
 * have no `pg_stat_activity` to read.
 *
 * @module
 */

import { assert } from 'vitest';
import { wait } from '@fuzdev/fuz_util/async.ts';

import type { Db } from '#lib/db/db.ts';

import type { GatedDb, HeldCommit } from './gated_db.ts';

/**
 * How long a lock wait the test arranged may take to show, a bound on a hang
 * only. Under vitest's default 5 s `testTimeout`, so a wait that never comes
 * fails naming `what`, with the held commit released, rather than as a bare
 * timeout; the Rust twin's is longer because `cargo test` has no per-test
 * timeout.
 */
export const LOCK_WAIT_DEADLINE_MS = 3_000;

/** How often a wait reads the server's view of the sessions. */
const POLL_INTERVAL_MS = 5;

/** Sessions of `db`'s database waiting on a lock. */
export const lock_waiters = async (db: Db): Promise<number> =>
	Number(
		(
			await db.query<{ n: string }>(
				`SELECT COUNT(*) AS n FROM pg_stat_activity
				 WHERE wait_event_type = 'Lock' AND datname = current_database()`
			)
		)[0]!.n
	);

/**
 * Backends waiting on a lock `holder_pid` holds — scoped to the held
 * transaction, so another session's lock wait can't pass for the second's.
 */
export const blocked_by = async (db: Db, holder_pid: number): Promise<number> =>
	Number(
		(
			await db.query<{ n: string }>(
				`SELECT COUNT(*) AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`,
				[holder_pid]
			)
		)[0]!.n
	);

/** The backend pid of the session `db` runs on — a transaction's, say. */
export const backend_pid = async (db: Db): Promise<number> =>
	(await db.query<{ pid: number }>('SELECT pg_backend_pid() AS pid'))[0]!.pid;

/**
 * A flag that turns `true` once `promise` settles, either way — the
 * `finished` of the `_or` waits. Handles the rejection only for the flag:
 * awaiting `promise` still throws.
 */
export const settled_flag = (promise: Promise<unknown>): (() => boolean) => {
	let settled = false;
	const settle = () => {
		settled = true;
	};
	promise.then(settle, settle);
	return () => settled;
};

/**
 * Wait until `n` sessions of `db`'s database wait on a lock.
 *
 * @throws when none comes within `LOCK_WAIT_DEADLINE_MS`, naming `what`
 */
export const until_lock_waiters = async (db: Db, n: number, what: string): Promise<void> => {
	await until_lock_waiters_or(db, n, () => false, what);
};

/**
 * Wait until `n` sessions of `db`'s database wait on a lock, or `finished`
 * returns `true`. Returns whether the waiters came — `false` when `finished`
 * ended the wait first.
 *
 * @throws when neither comes within `LOCK_WAIT_DEADLINE_MS`, naming `what`
 */
export const until_lock_waiters_or = async (
	db: Db,
	n: number,
	finished: () => boolean,
	what: string
): Promise<boolean> => {
	const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
	for (;;) {
		if (finished()) return false;
		if ((await lock_waiters(db)) >= n) return true;
		assert.ok(
			Date.now() < deadline,
			`no lock wait within ${LOCK_WAIT_DEADLINE_MS}ms: ${what} (awaited ${n} waiting session(s) in the test database)`
		);
		await wait(POLL_INTERVAL_MS);
	}
};

/**
 * Wait until a session waits on a lock the backend `holder_pid` holds.
 *
 * @throws when none comes within `LOCK_WAIT_DEADLINE_MS`, naming `what`
 */
export const until_blocked_by = async (db: Db, holder_pid: number, what: string): Promise<void> => {
	await until_blocked_by_or(db, holder_pid, () => false, what);
};

/**
 * Wait until a session waits on a lock the backend `holder_pid` holds, or
 * `finished` returns `true`. Returns whether a session waited — `false` when
 * `finished` ended the wait first.
 *
 * @throws when neither comes within `LOCK_WAIT_DEADLINE_MS`, naming `what`
 */
export const until_blocked_by_or = async (
	db: Db,
	holder_pid: number,
	finished: () => boolean,
	what: string
): Promise<boolean> => {
	const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
	for (;;) {
		if (finished()) return false;
		if ((await blocked_by(db, holder_pid)) >= 1) return true;
		assert.ok(
			Date.now() < deadline,
			`no lock wait within ${LOCK_WAIT_DEADLINE_MS}ms: ${what} (awaited a session blocked by backend ${holder_pid})`
		);
		await wait(POLL_INTERVAL_MS);
	}
};

/**
 * Run `second` and wait until it waits on a lock `holder_pid` holds, or has
 * settled without waiting. Returns whether it waited, and its promise.
 */
export const start_second = async <B>(
	db: Db,
	holder_pid: number,
	second: () => Promise<B>
): Promise<{ waited: boolean; result: Promise<B> }> => {
	const result = second();
	const waited = await until_blocked_by_or(
		db,
		holder_pid,
		settled_flag(result),
		'the second neither waited nor answered'
	);
	return { waited, result };
};

/**
 * Wait until `blocked` waits on a lock the transaction `held` holds at its
 * commit, then release the commit — released on a failure too, so no later
 * test waits on its lock. Fails when `blocked` settles without waiting.
 *
 * @param gated - the gated database `held` was armed on, for the probe
 */
export const assert_waits_on_held_commit = async (
	gated: GatedDb,
	held: HeldCommit,
	blocked: Promise<unknown>
): Promise<void> => {
	try {
		const holder_pid = await backend_pid(await held.transaction);
		const waited = await until_blocked_by_or(
			gated.db,
			holder_pid,
			settled_flag(blocked),
			'the call neither waits on the held transaction nor settles'
		);
		assert.ok(waited, 'settled without waiting on the held transaction');
	} finally {
		held.release();
	}
};

/**
 * Hold `first` at its commit, start `second`, and release the commit once
 * `second` waits on a lock the held transaction holds — or, failing the case,
 * once it has answered without waiting. Returns both answers and whether
 * `second` waited.
 *
 * @param gated - the gated database `first` commits through
 * @param db - a connection for the `pg_stat_activity` probe
 */
export const race = async <A, B>(
	gated: GatedDb,
	db: Db,
	first: () => Promise<A>,
	second: () => Promise<B>
): Promise<{ first: A; second: B; waited: boolean }> => {
	const held = gated.hold_commit();
	const a = first();
	await held.reached;
	const holder_pid = await backend_pid(await held.transaction);
	let started: { waited: boolean; result: Promise<B> };
	try {
		started = await start_second(db, holder_pid, second);
	} finally {
		// released on a failure too, so no later test waits on its lock
		held.release();
	}
	return { first: await a, second: await started.result, waited: started.waited };
};
