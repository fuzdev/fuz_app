/**
 * The find-page SQL on every driver: a walk over rows that share a
 * `created_at` to the microsecond, and rows apart by one microsecond, visits
 * each row once, in order. Twin of the Rust `fuz_db` `find_page` suite.
 *
 * @module
 */

import { assert, test } from 'vitest';

import {
	find_page_after_sql,
	find_page_micros_sql,
	find_page_order_sql,
	parse_find_page_cursor,
	to_find_page,
	type FindPageCursorGrammar,
	type FindPageRow
} from '#lib/db/find_page.ts';
import type { Db } from '#lib/db/db.ts';
import { create_test_account_with_actor } from '#lib/testing/db_entities.ts';
import { describe_db } from '../db_fixture.ts';

/** A test find's grammar, over accounts. */
const ACCOUNT_PAGE: FindPageCursorGrammar = { tags: ['account_cd'], id_kind: 'uuid' };

/** One page of accounts, newest first. */
const account_page = async (
	db: Db,
	limit: number,
	cursor: string | null
): Promise<{ rows: Array<string>; next_cursor: string | null }> => {
	const after =
		cursor === null ? null : (parse_find_page_cursor(cursor, ACCOUNT_PAGE)?.position ?? null);
	assert.ok(cursor === null || after, 'a minted cursor parses');
	const rows = await db.query<FindPageRow>(
		`SELECT a.id, ${find_page_micros_sql('a')} AS page_micros
		 FROM account a
		 ${after ? `WHERE ${find_page_after_sql('a', 2, 3, 'uuid')}` : ''}
		 ORDER BY ${find_page_order_sql('a')}
		 LIMIT $1`,
		after ? [limit + 1, after.micros, after.id] : [limit + 1]
	);
	return to_find_page(rows, limit, (r) => r.id, ACCOUNT_PAGE.tags[0]!);
};

describe_db('find paging', (get_db) => {
	test('a walk visits every row once, newest first, ties by id', async () => {
		const db = get_db();
		const ids: Array<string> = [];
		for (let i = 0; i < 7; i++) {
			const { account } = await create_test_account_with_actor(db, { username: `pager_${i}` });
			ids.push(account.id);
		}
		// three share one microsecond, two the next, and two one apart below
		const at = ['.000002', '.000002', '.000002', '.000001', '.000001', '', '.000003'];
		for (const [i, id] of ids.entries()) {
			await db.query(`UPDATE account SET created_at = $1 WHERE id = $2`, [
				`2026-01-01T00:00:00${at[i]}Z`,
				id
			]);
		}
		const expected = (
			await db.query<{ id: string }>(`SELECT id FROM account ORDER BY created_at DESC, id DESC`)
		).map((r) => r.id);

		for (const limit of [1, 2, 3, 7, 8]) {
			const seen: Array<string> = [];
			let cursor: string | null = null;
			for (let pages = 0; pages < 10; pages++) {
				const page = await account_page(db, limit, cursor);
				assert.ok(page.rows.length <= limit);
				seen.push(...page.rows);
				cursor = page.next_cursor;
				if (cursor === null) break;
			}
			assert.strictEqual(cursor, null, `limit ${limit}: the walk ends`);
			assert.deepEqual(seen, expected, `limit ${limit}`);
		}
	});
});
