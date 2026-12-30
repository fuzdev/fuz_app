/**
 * The find-page SQL on every driver: a walk over rows that share a
 * `created_at` to the microsecond, and rows apart by one microsecond, visits
 * each row once, in order, up to the last instant a cursor carries. Twin of the
 * Rust `fuz_db` `find_page` suite.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import {
	FIND_PAGE_MICROS_MAX,
	find_page_key_after_sql,
	find_page_key_order_sql,
	find_page_micros_sql,
	find_page_natural_after_sql,
	find_page_natural_order_sql,
	parse_find_page_cursor,
	parse_find_page_natural_cursor,
	to_find_page,
	to_find_page_natural,
	type FindPage,
	type FindPageCursorGrammar,
	type FindPageDirection,
	type FindPageRow
} from '#lib/db/find_page.ts';
import type { Db } from '#lib/db/db.ts';
import { create_test_account_with_actor } from '#lib/testing/db_entities.ts';
import { describe_db } from '../db_fixture.ts';

/** One page of rows after a cursor, each named by what its cursor ends in. */
type ReadPage = (
	db: Db,
	direction: FindPageDirection,
	limit: number,
	cursor: string | null
) => Promise<FindPage<string>>;

/** A test find's grammar, over accounts. */
const ACCOUNT_PAGE: FindPageCursorGrammar = { tags: ['account_cd'], id_kind: 'uuid' };

/** Accounts by `created_at`, then id. */
const account_page: ReadPage = async (db, direction, limit, cursor) => {
	const after =
		cursor === null ? null : (parse_find_page_cursor(cursor, ACCOUNT_PAGE)?.position ?? null);
	assert.ok(cursor === null || after, 'a minted cursor parses');
	const rows = await db.query<FindPageRow>(
		`SELECT a.id, ${find_page_micros_sql('a')} AS page_micros
		 FROM account a
		 ${after ? `WHERE ${find_page_key_after_sql('a.created_at', 'a.id', 2, 3, 'uuid', direction)}` : ''}
		 ORDER BY ${find_page_key_order_sql('a.created_at', 'a.id', direction)}
		 LIMIT $1`,
		after ? [limit + 1, after.micros, after.id] : [limit + 1]
	);
	return to_find_page(rows, limit, (r) => r.id, ACCOUNT_PAGE.tags[0]!);
};

/** A test edge find's grammar, over `ACCOUNT_EDGES`. */
const ACCOUNT_EDGE_PAGE: FindPageCursorGrammar = {
	tags: ['account_cd'],
	id_kind: 'uuid',
	natural_kind: 'name'
};

/** Two edges an account, so some share both their instant and their id, and only the key tells them apart. */
const ACCOUNT_EDGES = `account a CROSS JOIN (VALUES ('ab'), ('a_b')) AS k(name)`;

/** `ACCOUNT_EDGES` by `created_at`, id, then name, as an edge find pages. */
const account_edge_page: ReadPage = async (db, direction, limit, cursor) => {
	const after =
		cursor === null
			? null
			: (parse_find_page_natural_cursor(cursor, ACCOUNT_EDGE_PAGE)?.position ?? null);
	assert.ok(cursor === null || after?.edge, 'a minted cursor parses');
	const columns = { created_at: 'a.created_at', id: 'a.id', key: 'k.name' };
	const rows = await db.query<FindPageRow & { name: string }>(
		`SELECT a.id, k.name, ${find_page_micros_sql('a')} AS page_micros
		 FROM ${ACCOUNT_EDGES}
		 ${after ? `WHERE ${find_page_natural_after_sql(columns, { micros: 2, id: 3, key: 4 }, direction)}` : ''}
		 ORDER BY ${find_page_natural_order_sql(columns.created_at, columns.id, columns.key, direction)}
		 LIMIT $1`,
		after ? [limit + 1, after.edge!.micros, after.edge!.id, after.key] : [limit + 1]
	);
	return to_find_page_natural(
		rows,
		limit,
		(r) => `${r.id}.${r.name}`,
		(r) => ({ edge: { micros: r.page_micros, id: r.id }, key: r.name }),
		ACCOUNT_EDGE_PAGE.tags[0]!,
		'name'
	);
};

/** Create an account at each instant. */
const seed = async (db: Db, instants: ReadonlyArray<string>): Promise<void> => {
	for (const [i, at] of instants.entries()) {
		const { account } = await create_test_account_with_actor(db, { username: `pager_${i}` });
		await db.query(`UPDATE account SET created_at = $1 WHERE id = $2`, [at, account.id]);
	}
};

/** Every row of a find, named and ordered as its pages are. */
type ReadAll = (db: Db, direction: FindPageDirection) => Promise<Array<string>>;

const all_accounts: ReadAll = async (db, direction) =>
	(
		await db.query<{ row: string }>(
			`SELECT id::text AS row FROM account ORDER BY created_at ${direction}, id ${direction}`
		)
	).map((r) => r.row);

const all_account_edges: ReadAll = async (db, direction) =>
	(
		await db.query<{ row: string }>(
			`SELECT a.id::text || '.' || k.name AS row FROM ${ACCOUNT_EDGES}
			 ORDER BY a.created_at ${direction}, a.id ${direction}, k.name COLLATE "C" ${direction}`
		)
	).map((r) => r.row);

/** Rows that share a microsecond, and rows one apart, at points in the cursor's range. */
const INSTANTS: ReadonlyArray<[when: string, instants: ReadonlyArray<string>]> = [
	[
		'in a present year',
		['.000002', '.000002', '.000002', '.000001', '.000001', '', '.000003'].map(
			(fraction) => `2026-01-01T00:00:00${fraction}Z`
		)
	],
	[
		// .740992 is 2^53 microseconds, and a double holds only the even ones after it
		'where a double stops holding every microsecond',
		['.740991', '.740992', '.740993', '.740993', '.740994', '.740995', '.740997'].map(
			(fraction) => `2255-06-05T23:47:34${fraction}Z`
		)
	],
	[
		'at the last instant a cursor carries',
		['.999999', '.999999', '.999998', '.999984', '.999983', '.999967', '.999966'].map(
			(fraction) => `9999-12-31T23:59:59${fraction}Z`
		)
	]
];

describe_db('find paging', (get_db) => {
	describe.each([
		['by id', account_page, all_accounts, 1],
		['by an edge', account_edge_page, all_account_edges, 2]
	] as const)('%s', (_name, read_page, read_all, rows_per_account) => {
		test.each(INSTANTS)('a walk visits every row once, in order, %s', async (_when, instants) => {
			const db = get_db();
			await seed(db, instants);
			for (const direction of ['desc', 'asc'] as const) {
				const expected = await read_all(db, direction);
				assert.strictEqual(expected.length, instants.length * rows_per_account);
				for (const limit of [1, 2, 3, 7, 8]) {
					const seen: Array<string> = [];
					let cursor: string | null = null;
					for (let pages = 0; pages <= expected.length; pages++) {
						const page = await read_page(db, direction, limit, cursor);
						assert.ok(page.rows.length <= limit);
						seen.push(...page.rows);
						cursor = page.next_cursor;
						if (cursor === null) break;
					}
					assert.strictEqual(cursor, null, `${direction}, limit ${limit}: the walk ends`);
					assert.deepEqual(seen, expected, `${direction}, limit ${limit}`);
				}
			}
		});

		test('past the largest cursor an ascending page is empty, and a descending one holds the rest', async () => {
			const db = get_db();
			await seed(db, ['2026-01-01T00:00:00Z', '9999-12-31T23:59:59.999999Z']);
			const [last, ...rest] = await read_all(db, 'desc');
			const largest = `v1.account_cd.${FIND_PAGE_MICROS_MAX}.${last}`;
			assert.deepEqual(await read_page(db, 'asc', 5, largest), { rows: [], next_cursor: null });
			assert.deepEqual(await read_page(db, 'desc', 5, largest), { rows: rest, next_cursor: null });
		});
	});
});
