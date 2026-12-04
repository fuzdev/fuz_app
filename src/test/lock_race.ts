/**
 * Two transactions raced on real `pg`: the first held at its commit
 * (`GatedDb.hold_commit`), the second started and watched until it waits on a
 * lock the first holds — the shape of every lock pin that asks "does B wait on
 * an uncommitted A?". Real `pg` only: the in-memory drivers have one
 * connection, so a second transaction would queue behind the held one whatever
 * it locks. Twin of the Rust `fuz_testing::race!`.
 *
 * @module
 */

import { assert } from 'vitest';
import { wait } from '@fuzdev/fuz_util/async.ts';

import type { Db } from '#lib/db/db.ts';

import type { GatedDb } from './gated_db.ts';

/** How long a lock wait the test arranged may take to show, a bound on a hang only. */
export const LOCK_WAIT_DEADLINE_MS = 20_000;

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

/**
 * Run `second` and wait until it waits on a lock `holder_pid` holds, or has
 * settled without waiting. Returns whether it waited, and its promise.
 */
export const start_second = async <B>(
	db: Db,
	holder_pid: number,
	second: () => Promise<B>
): Promise<{ waited: boolean; result: Promise<B> }> => {
	const state = { settled: false };
	const result = second();
	result.then(
		() => (state.settled = true),
		() => (state.settled = true)
	);
	const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
	while (!state.settled) {
		if ((await blocked_by(db, holder_pid)) >= 1) return { waited: true, result };
		assert.ok(Date.now() < deadline, 'the second neither waited nor answered');
		await wait(5);
	}
	return { waited: false, result };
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
	const [holder] = await (await held.transaction).query<{ pid: number }>(
		'SELECT pg_backend_pid() AS pid'
	);
	let started: { waited: boolean; result: Promise<B> };
	try {
		started = await start_second(db, holder!.pid, second);
	} finally {
		// released on a failure too, so no later test waits on its lock
		held.release();
	}
	return { first: await a, second: await started.result, waited: started.waited };
};
