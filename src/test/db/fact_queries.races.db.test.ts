/**
 * The orphan sweep (`query_orphan_facts_delete`) against a cell write
 * admitting a ref to a candidate, and against a purge of a candidate's holder,
 * on real `pg` only (`FUZ_TEST_POSTGRES_URL`): each case holds one
 * transaction open while another runs, which the in-memory drivers' one
 * connection can't.
 *
 * The write is cell ref admission (`require_new_refs_held_by_actor`, its lock
 * on the fact row) then the cell insert, in one transaction, as the cell verbs
 * run them. Twin of the Rust `fuz_cell_actions` `cell_authz` sweep races.
 *
 * Also the sweep against an app's typed reference (`FactReferenceColumn`), whose
 * insert's foreign key check is the lock the sweep meets. Twin of the Rust
 * `fuz_fact` `fact_store` reference races.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { wait } from '@fuzdev/fuz_util/async.ts';

import {
	query_account_lock_for_purge,
	query_create_account_with_actor,
	query_purge_account
} from '#lib/auth/account_queries.ts';
import { require_new_refs_held_by_actor } from '#lib/auth/cell_ref_admission.ts';
import { ERROR_CELL_REF_NOT_HELD } from '#lib/auth/cell_action_specs.ts';
import { query_cell_create } from '#lib/db/cell_queries.ts';
import { CELL_DROP_TABLES } from '#lib/db/cell_ddl.ts';
import { FACT_DROP_TABLES } from '#lib/db/fact_ddl.ts';
import { query_orphan_facts_delete, type FactReferenceColumn } from '#lib/db/fact_queries.ts';
import { PgFactStore } from '#lib/db/fact_store.ts';
import { ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';
import { auth_integration_truncate_tables } from '#lib/testing/db.ts';
import { create_describe_db } from '#lib/testing/describe_db.ts';
import type { Db } from '#lib/db/db.ts';
import type { Uuid } from '#lib/primitive_schemas.ts';

import { pg_factory } from '../cell_db_fixture.ts';

/** How long a lock wait the test arranged may take to show, a bound on a hang only. */
const LOCK_WAIT_DEADLINE_MS = 20_000;

const HOUR_MS = 3_600_000;

const lock_waiters = async (db: Db): Promise<number> =>
	Number(
		(
			await db.query<{ n: string }>(
				`SELECT COUNT(*) AS n FROM pg_stat_activity
				 WHERE wait_event_type = 'Lock' AND datname = current_database()`
			)
		)[0]!.n
	);

/** Wait until a session waits on a lock, or `settled` says the awaited call ended first. */
const until_lock_waiter = async (
	db: Db,
	settled: { value: boolean },
	what: string
): Promise<boolean> => {
	const deadline = Date.now() + LOCK_WAIT_DEADLINE_MS;
	while (!settled.value) {
		if ((await lock_waiters(db)) >= 1) return true;
		assert.ok(Date.now() < deadline, `no lock wait: ${what}`);
		await wait(5);
	}
	return false;
};

/** `promise` as a settled outcome, flagging `settled` when it ends. */
const outcome = <T>(
	promise: Promise<T>,
	settled: { value: boolean }
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> =>
	promise
		.then(
			(value) => ({ ok: true as const, value }),
			(error: unknown) => ({ ok: false as const, error })
		)
		.finally(() => {
			settled.value = true;
		});

/**
 * Run `body` in a transaction held open after it answers, until `release`:
 * returns the answer and the transaction's commit.
 */
const hold_transaction = async <T>(
	db: Db,
	body: (tx: Db) => Promise<T>
): Promise<{ answer: T; release: () => void; committed: Promise<void> }> => {
	const answered = Promise.withResolvers<T>();
	const released = Promise.withResolvers<void>();
	const committed = db.transaction(async (tx) => {
		answered.resolve(await body(tx));
		await released.promise;
	});
	committed.catch((error: unknown) => answered.reject(error));
	return { answer: await answered.promise, release: () => released.resolve(), committed };
};

const sweep_past_an_hour = async (db: Db): Promise<Array<string>> =>
	(await query_orphan_facts_delete({ db }, [], new Date(Date.now() - HOUR_MS))).map((o) => o.hash);

const fact_exists = async (db: Db, hash: string): Promise<boolean> =>
	(
		await db.query<{ e: boolean }>('SELECT EXISTS (SELECT 1 FROM fact WHERE hash = $1) AS e', [
			hash
		])
	)[0]!.e;

/** An account and actor holding one old fact, past the sweep's one-hour cutoff. */
const seed_old_holding = async (
	db: Db
): Promise<{ account_id: Uuid; actor_id: Uuid; hash: string }> => {
	const { account, actor } = await query_create_account_with_actor(
		{ db },
		{ username: 'sweep_race_alice', password_hash: 'hash' }
	);
	const hash = await new PgFactStore({ deps: { db } }).put(
		new TextEncoder().encode("alice's old photo"),
		{ holder: actor.id }
	);
	const aged = new Date(Date.now() - 48 * HOUR_MS);
	await db.query('UPDATE fact SET created_at = $1', [aged]);
	await db.query('UPDATE fact_holder SET created_at = $1', [aged]);
	return { account_id: account.id, actor_id: actor.id, hash };
};

const describe_pg = create_describe_db(pg_factory, [
	...CELL_DROP_TABLES,
	...FACT_DROP_TABLES,
	...auth_integration_truncate_tables
]);

describe_pg('the orphan sweep across a cell write and a purge', (get_db) => {
	// The write holds its lock across its insert, as the verb's transaction
	// does, and the sweep runs between the two. Without admission's lock on the
	// fact row the sweep deleted the fact under the admitted write, which then
	// committed a ref to it.
	test('a sweep skips a fact a write is admitting', async () => {
		const db = get_db();
		const alice = await seed_old_holding(db);
		const data = { cover: alice.hash };

		let cell_refs: Array<string> | null = null;
		const between = Promise.withResolvers<void>();
		const swept = Promise.withResolvers<void>();
		const write = db.transaction(async (tx) => {
			await require_new_refs_held_by_actor({ db: tx }, alice.actor_id, null, data);
			between.resolve();
			await swept.promise;
			cell_refs = (await query_cell_create({ db: tx }, { data, created_by: alice.actor_id })).refs;
		});
		write.catch((error: unknown) => between.reject(error));
		await between.promise;
		try {
			assert.deepEqual(await sweep_past_an_hour(db), [], 'the sweep skips the admitted fact');
		} finally {
			swept.resolve();
			await write;
		}
		assert.deepEqual(cell_refs, [alice.hash]);
		assert.ok(await fact_exists(db, alice.hash), 'the referenced fact is live');
	}, 30_000);

	// Without admission's lock the write read the uncommitted sweep's holder
	// rows as still there, admitted the ref, and committed it after the sweep
	// deleted the fact.
	test('a write waits out a sweep and is refused its fact', async () => {
		const db = get_db();
		const alice = await seed_old_holding(db);
		const data = { cover: alice.hash };

		const sweep = await hold_transaction(db, (tx) =>
			query_orphan_facts_delete({ db: tx }, [], new Date(Date.now() - HOUR_MS))
		);
		const settled = { value: false };
		let written = null as Promise<
			{ ok: true; value: unknown } | { ok: false; error: unknown }
		> | null;
		try {
			assert.deepEqual(
				sweep.answer.map((o) => o.hash),
				[alice.hash]
			);
			written = outcome(
				db.transaction(async (tx) => {
					await require_new_refs_held_by_actor({ db: tx }, alice.actor_id, null, data);
					return query_cell_create({ db: tx }, { data, created_by: alice.actor_id });
				}),
				settled
			);
			const waited = await until_lock_waiter(
				db,
				settled,
				'the write waits on the fact row the sweep deleted'
			);
			if (!waited)
				assert.fail(`the write didn't wait on the sweep: ${JSON.stringify(await written)}`);
		} finally {
			sweep.release();
			await sweep.committed;
		}
		const result = await written;
		assert.ok(!result.ok, 'the write is refused');
		assert.ok(result.error instanceof ThrownJsonrpcError, String(result.error));
		assert.strictEqual(
			(result.error.data as { reason?: string } | undefined)?.reason,
			ERROR_CELL_REF_NOT_HELD
		);
		assert.strictEqual(
			(await db.query<{ n: number }>('SELECT count(*)::int AS n FROM cell'))[0]!.n,
			0,
			'nothing was written'
		);
		assert.ok(!(await fact_exists(db, alice.hash)));
	}, 30_000);

	// The sweep's delete cascades into `fact_holder` rows a purge's actor
	// cascade also deletes, in another order: it waits the purge out.
	test('a sweep waits out a purge of a holder', async () => {
		const db = get_db();
		const alice = await seed_old_holding(db);

		const locked = Promise.withResolvers<void>();
		const waited_out = Promise.withResolvers<void>();
		const purge = db.transaction(async (tx) => {
			assert.ok(await query_account_lock_for_purge({ db: tx }, alice.account_id));
			locked.resolve();
			await waited_out.promise;
			assert.ok(await query_purge_account({ db: tx }, alice.account_id), 'the purge');
		});
		purge.catch((error: unknown) => locked.reject(error));
		await locked.promise;
		const settled = { value: false };
		let swept = null as Promise<
			{ ok: true; value: Array<string> } | { ok: false; error: unknown }
		> | null;
		try {
			swept = outcome(sweep_past_an_hour(db), settled);
			const waited = await until_lock_waiter(
				db,
				settled,
				"the sweep waits on the purged holder's account"
			);
			if (!waited)
				assert.fail(`the sweep didn't wait on the purge: ${JSON.stringify(await swept)}`);
		} finally {
			waited_out.resolve();
			await purge;
		}
		// the purge took the holder row; the orphan still goes
		const result = await swept;
		assert.ok(result.ok, String(!result.ok && result.error));
		assert.deepEqual(result.value, [alice.hash], 'the orphan still goes');
		assert.ok(!(await fact_exists(db, alice.hash)));
	}, 30_000);
});

/**
 * Run `body` with an `attachment` table referencing facts under the
 * `FactReferenceColumn` contract, dropped after it.
 */
const with_attachment_table = async (db: Db, body: () => Promise<void>): Promise<void> => {
	await db.query(`CREATE TABLE attachment (
		id SERIAL PRIMARY KEY,
		hash TEXT NOT NULL REFERENCES fact(hash) ON DELETE RESTRICT
	)`);
	await db.query('CREATE INDEX idx_attachment_hash ON attachment (hash)');
	try {
		await body();
	} finally {
		await db.query('DROP TABLE attachment');
	}
};

const ATTACHMENT_REFERENCES: ReadonlyArray<FactReferenceColumn> = [
	{ table: 'attachment', column: 'hash' }
];

describe_pg('the orphan sweep across a typed reference', (get_db) => {
	// An uncommitted row referencing a fact holds the `fact` row `FOR KEY SHARE`
	// through its foreign key check, so the sweep's `FOR UPDATE SKIP LOCKED`
	// skips it: the row isn't visible to the predicate yet, and the lock is
	// what keeps the fact.
	test('a sweep skips a fact an uncommitted reference holds', async () => {
		const db = get_db();
		const alice = await seed_old_holding(db);
		await with_attachment_table(db, async () => {
			const insert = await hold_transaction(db, (tx) =>
				tx.query('INSERT INTO attachment (hash) VALUES ($1)', [alice.hash])
			);
			try {
				const swept = await query_orphan_facts_delete(
					{ db },
					ATTACHMENT_REFERENCES,
					new Date(Date.now() - HOUR_MS)
				);
				assert.deepEqual(swept, [], 'the sweep skips the held fact');
			} finally {
				insert.release();
				await insert.committed;
			}
			// committed, the predicate keeps it
			assert.deepEqual(
				await query_orphan_facts_delete(
					{ db },
					ATTACHMENT_REFERENCES,
					new Date(Date.now() - HOUR_MS)
				),
				[]
			);
			assert.ok(await fact_exists(db, alice.hash));
		});
	}, 30_000);

	// A fact a committed reference names is never a sweep candidate, so the
	// sweep leaves it unlocked: a write referencing it meanwhile doesn't wait.
	// Pins the reference predicate in the sweep's lock step; the recheck's copy
	// has no deterministic test, and `RESTRICT` makes a miss there fail loudly.
	test('a sweep leaves a referenced fact unlocked', async () => {
		const db = get_db();
		const alice = await seed_old_holding(db);
		await with_attachment_table(db, async () => {
			await db.query('INSERT INTO attachment (hash) VALUES ($1)', [alice.hash]);
			const sweep = await hold_transaction(db, (tx) =>
				query_orphan_facts_delete({ db: tx }, ATTACHMENT_REFERENCES, new Date(Date.now() - HOUR_MS))
			);
			try {
				assert.deepEqual(sweep.answer, [], 'the sweep keeps the referenced fact');
				await db.query('SELECT hash FROM fact WHERE hash = $1 FOR KEY SHARE NOWAIT', [alice.hash]);
			} finally {
				sweep.release();
				await sweep.committed;
			}
			assert.ok(await fact_exists(db, alice.hash));
		});
	}, 30_000);

	// An insert reaching a fact a sweep has deleted but not committed waits on
	// the fact row through its foreign key check, then fails it once the delete
	// commits: the app's write is refused, never left naming a missing fact.
	test('a reference insert waits out a sweep and fails its foreign key', async () => {
		const db = get_db();
		const alice = await seed_old_holding(db);
		await with_attachment_table(db, async () => {
			const sweep = await hold_transaction(db, (tx) =>
				query_orphan_facts_delete({ db: tx }, ATTACHMENT_REFERENCES, new Date(Date.now() - HOUR_MS))
			);
			const settled = { value: false };
			let inserted = null as Promise<
				{ ok: true; value: unknown } | { ok: false; error: unknown }
			> | null;
			try {
				assert.deepEqual(
					sweep.answer.map((o) => o.hash),
					[alice.hash]
				);
				inserted = outcome(
					db.query('INSERT INTO attachment (hash) VALUES ($1)', [alice.hash]),
					settled
				);
				const waited = await until_lock_waiter(
					db,
					settled,
					"the insert's foreign key check waits on the sweep's lock"
				);
				if (!waited)
					assert.fail(`the insert didn't wait on the sweep: ${JSON.stringify(await inserted)}`);
			} finally {
				sweep.release();
				await sweep.committed;
			}
			const result = await inserted;
			assert.ok(!result.ok, 'the insert is refused');
			assert.strictEqual((result.error as { code?: string }).code, '23503', String(result.error));
			assert.ok(!(await fact_exists(db, alice.hash)));
		});
	}, 30_000);
});
