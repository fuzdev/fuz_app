/**
 * Orphan-fact query tests — the `older_than` cutoff is a grace window over a
 * fact's own `created_at` and every `fact_holder` row's, so a deduplicated
 * re-put (no new `fact` row) keeps an old orphan alive, and a repeat put by
 * the same holder refreshes its row; the sweep deletes in hash order. Twin of the Rust `fuz_fact` `fact_store`
 * `orphan_cutoff_keeps_a_fact_put_within_the_window` case. Rides the
 * full-spine fixture because the orphan predicate reads `cell.refs`.
 *
 * Also a cell's `refs`: a deleted cell keeps its facts as a live one does. Twin of
 * the Rust `fact_store` `orphan_predicate_tracks_cell_refs` case.
 *
 * And the app's typed references (`FactReferenceColumn`): a fact a
 * referencing row names isn't an orphan, a sweep not told of the table fails on
 * its foreign key, and an invalid identifier is refused before any SQL. Twin of
 * the Rust `fact_store` reference-column cases.
 *
 * @module
 */

import { test, assert } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import { query_cell_create, query_cell_delete } from '#lib/db/cell_queries.ts';
import { PgFactStore } from '#lib/db/fact_store.ts';
import {
	query_orphan_facts_delete,
	query_orphan_facts_find,
	type FactReferenceColumn
} from '#lib/db/fact_queries.ts';
import type { Db } from '#lib/db/db.ts';
import { create_test_account_with_actor } from '#lib/testing/db_entities.ts';
import { describe_db } from '../cell_db_fixture.ts';

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

const HOUR_MS = 3_600_000;

/** Backdate every `fact` and `fact_holder` row two days, past a one-hour cutoff. */
const age_fact_rows = async (db: Db): Promise<void> => {
	const aged = new Date(Date.now() - 48 * HOUR_MS);
	await db.query('UPDATE fact SET created_at = $1', [aged]);
	await db.query('UPDATE fact_holder SET created_at = $1', [aged]);
};

/** Thrown to roll a transaction back once it has answered. */
class Rollback extends Error {}

/**
 * The orphan hashes past a one-hour cutoff, through both the preview and the
 * sweep (asserted to agree), sorted. The sweep runs in a transaction it rolls
 * back, so the rows stay for the next look.
 */
const orphans_past_an_hour = async (db: Db): Promise<Array<string>> => {
	const cutoff = new Date(Date.now() - HOUR_MS);
	const preview = await query_orphan_facts_find({ db }, [], cutoff, 20);
	const listed = preview.sample.map((s) => s.hash).sort();
	let selected: Array<string> = [];
	try {
		await db.transaction(async (tx) => {
			selected = (await query_orphan_facts_delete({ db: tx }, [], cutoff)).map((o) => o.hash);
			throw new Rollback();
		});
	} catch (error) {
		if (!(error instanceof Rollback)) throw error;
	}
	assert.deepEqual(selected, selected.toSorted(), 'the sweep returns its rows in hash order');
	assert.deepEqual(listed, selected, 'the preview and the sweep disagree');
	assert.strictEqual(preview.count, selected.length, 'the preview count and the sweep disagree');
	return selected;
};

describe_db('orphan fact cutoff', (get_db) => {
	test('the cutoff keeps a fact put within the window', async () => {
		const db = get_db();
		const store = new PgFactStore({ deps: { db } });
		const { actor: alice } = await create_test_account_with_actor(db, {
			username: 'orphan_alice'
		});
		const { actor: bob } = await create_test_account_with_actor(db, { username: 'orphan_bob' });
		const reuploaded = await store.put(encode('re-uploaded'), { holder: alice.id });
		const repeated = await store.put(encode('repeated'), { holder: alice.id });
		const stale = await store.put(encode('stale'), { holder: alice.id });
		const seeded = await store.put(encode('seeded'), { holder: null });
		await age_fact_rows(db);

		// every row is old: all four are past the cutoff
		assert.deepEqual(await orphans_past_an_hour(db), [reuploaded, repeated, stale, seeded].sort());

		// A second actor re-uploads one (a dedup hit, a fresh holder row), and
		// the first actor repeats its own put of another (refreshing its row).
		await store.put(encode('re-uploaded'), { holder: bob.id });
		await store.put(encode('repeated'), { holder: alice.id });

		// Both are kept; the old orphan whose holders are all old, and the old
		// system-put orphan, are still swept.
		assert.deepEqual(await orphans_past_an_hour(db), [stale, seeded].sort());

		// the cutoff is the whole grace filter: the unfiltered preview counts all
		assert.strictEqual((await query_orphan_facts_find({ db }, [], null, 20)).count, 4);
	});
});

describe_db('orphan facts and cell refs', (get_db) => {
	test('a deleted cell keeps its facts until its row is gone, in the preview and the sweep', async () => {
		const db = get_db();
		const store = new PgFactStore({ deps: { db } });
		const live = await store.put(encode('live'), { holder: null });
		const deleted = await store.put(encode('deleted'), { holder: null });
		const unreferenced = await store.put(encode('unreferenced'), { holder: null });
		await query_cell_create({ db }, { data: { file: live } });
		const cell = await query_cell_create({ db }, { data: { file: deleted } });
		assert.ok(await query_cell_delete({ db }, cell.id));
		await age_fact_rows(db);

		assert.deepEqual(await orphans_past_an_hour(db), [unreferenced]);

		// the row's removal is what lets the fact go
		await db.query('DELETE FROM cell WHERE id = $1', [cell.id]);
		assert.deepEqual(await orphans_past_an_hour(db), [deleted, unreferenced].sort());
	});
});

/**
 * An app's typed references to facts: two tables, each with the contract
 * `FactReferenceColumn` states (a foreign key to `fact(hash)`, `RESTRICT`, and
 * an index on the column).
 */
const ATTACHMENT_REFERENCES: ReadonlyArray<FactReferenceColumn> = [
	{ table: 'attachment', column: 'hash' },
	{ table: 'avatar', column: 'image_hash' }
];

/**
 * Run `body` with the tables `ATTACHMENT_REFERENCES` names, dropped after it
 * (the fixture truncates only the spine's tables, and `fact` can't truncate
 * under their foreign keys).
 */
const with_reference_tables = async (db: Db, body: () => Promise<void>): Promise<void> => {
	await db.query(`CREATE TABLE attachment (
		id SERIAL PRIMARY KEY,
		hash TEXT NOT NULL REFERENCES fact(hash) ON DELETE RESTRICT
	)`);
	await db.query('CREATE INDEX idx_attachment_hash ON attachment (hash)');
	await db.query(`CREATE TABLE avatar (
		id SERIAL PRIMARY KEY,
		image_hash TEXT REFERENCES fact(hash) ON DELETE RESTRICT
	)`);
	await db.query('CREATE INDEX idx_avatar_image_hash ON avatar (image_hash)');
	try {
		await body();
	} finally {
		await db.query('DROP TABLE avatar');
		await db.query('DROP TABLE attachment');
	}
};

/** The orphan count and sampled hashes under `references`, sorted. */
const listed_orphans = async (
	db: Db,
	references: ReadonlyArray<FactReferenceColumn>
): Promise<{ count: number; hashes: Array<string> }> => {
	const listed = await query_orphan_facts_find({ db }, references, null, 20);
	return { count: listed.count, hashes: listed.sample.map((s) => s.hash).sort() };
};

const FAR_FUTURE = new Date('2999-01-01T00:00:00Z');

describe_db('orphan facts and reference columns', (get_db) => {
	test('a reference column keeps its facts', async () => {
		const db = get_db();
		const store = new PgFactStore({ deps: { db } });
		await with_reference_tables(db, async () => {
			const attached = await store.put(encode('attached'), { holder: null });
			const avatar = await store.put(encode('avatar'), { holder: null });
			const unreferenced = await store.put(encode('unreferenced'), { holder: null });
			await db.query('INSERT INTO attachment (hash) VALUES ($1)', [attached]);
			await db.query('INSERT INTO avatar (image_hash) VALUES ($1), (NULL)', [avatar]);

			// each column keeps its fact: only the fact nothing names is an
			// orphan, in the count, the sample, and the sweep alike
			assert.deepEqual(await listed_orphans(db, ATTACHMENT_REFERENCES), {
				count: 1,
				hashes: [unreferenced]
			});
			// told of one table only, the preview counts the other's fact too
			assert.deepEqual(await listed_orphans(db, ATTACHMENT_REFERENCES.slice(0, 1)), {
				count: 2,
				hashes: [avatar, unreferenced].sort()
			});
			const deleted = await query_orphan_facts_delete({ db }, ATTACHMENT_REFERENCES, FAR_FUTURE);
			assert.deepEqual(
				deleted.map((o) => o.hash),
				[unreferenced]
			);
			assert.ok(await store.has(attached));
			assert.ok(await store.has(avatar));
			assert.ok(!(await store.has(unreferenced)));

			// dropping the reference lets the fact go
			await db.query('DELETE FROM attachment');
			assert.deepEqual(await listed_orphans(db, ATTACHMENT_REFERENCES), {
				count: 1,
				hashes: [attached]
			});
			const swept = await query_orphan_facts_delete({ db }, ATTACHMENT_REFERENCES, FAR_FUTURE);
			assert.deepEqual(
				swept.map((o) => o.hash),
				[attached]
			);
			assert.ok(!(await store.has(attached)));
		});
	});

	// The `RESTRICT` the contract names: a sweep that omits a referencing table
	// selects its fact as an orphan, and the delete refuses on the foreign key
	// — loud, never the app's row cascaded away.
	test('a sweep not told of a reference column fails on its foreign key', async () => {
		const db = get_db();
		const store = new PgFactStore({ deps: { db } });
		await with_reference_tables(db, async () => {
			const attached = await store.put(encode('attached'), { holder: null });
			await db.query('INSERT INTO attachment (hash) VALUES ($1)', [attached]);
			await assert_rejects(() =>
				db.transaction((tx) => query_orphan_facts_delete({ db: tx }, [], FAR_FUTURE))
			);
			assert.ok(await store.has(attached));
		});
	});

	test('an invalid reference identifier is refused before any SQL', async () => {
		const db = get_db();
		const store = new PgFactStore({ deps: { db } });
		const kept = await store.put(encode('kept'), { holder: null });
		// the same cases as the Rust unit test's and integration suite's lists
		const invalid: Array<ReadonlyArray<FactReferenceColumn>> = [
			[{ table: 'attachment; DROP TABLE fact', column: 'hash' }],
			[{ table: 'attachment', column: 'hash = hash OR TRUE' }],
			[{ table: 'public.attachment', column: 'hash' }],
			[{ table: '"attachment"', column: 'hash' }],
			[{ table: '1attachment', column: 'hash' }],
			[{ table: 'attachmént', column: 'hash' }],
			[{ table: '', column: 'hash' }],
			[{ table: 'attachment', column: '' }],
			// one bad reference refuses the whole call, wherever it sits
			[
				{ table: 'cell', column: 'refs' },
				{ table: '', column: 'hash' }
			]
		];
		for (const references of invalid) {
			await assert_rejects(
				() => query_orphan_facts_find({ db }, references, null, 20),
				/Invalid SQL identifier/
			);
			await assert_rejects(
				() => query_orphan_facts_delete({ db }, references, FAR_FUTURE),
				/Invalid SQL identifier/
			);
		}
		// refused before any SQL ran: the fact, an orphan, is still there
		assert.ok(await store.has(kept));
	});

	test("a reference naming the fact store's own table is refused before any SQL", async () => {
		const db = get_db();
		const store = new PgFactStore({ deps: { db } });
		const kept = await store.put(encode('kept'), { holder: null });
		// the same cases as the Rust suite's
		const own: Array<FactReferenceColumn> = [
			{ table: 'fact', column: 'hash' },
			{ table: 'FACT', column: 'hash' },
			{ table: 'fact_ref', column: 'hash' },
			{ table: 'fact_holder', column: 'hash' },
			{ table: 'memo', column: 'hash' }
		];
		for (const reference of own) {
			await assert_rejects(
				() => query_orphan_facts_find({ db }, [reference], null, 20),
				/the fact store's own table/
			);
			await assert_rejects(
				() => query_orphan_facts_delete({ db }, [reference], FAR_FUTURE),
				/the fact store's own table/
			);
		}
		assert.ok(await store.has(kept));
	});
});
