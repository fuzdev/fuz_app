/**
 * The list-page cursor codec and page builder. The cursor cases are the Rust
 * `fuz_db::list_page` unit tests' own, so the twins refuse the same strings.
 *
 * @module
 */

import { assert, test } from 'vitest';

import {
	encode_list_page_cursor,
	LIST_PAGE_CURSOR_LENGTH_MAX,
	parse_list_page_cursor,
	to_list_page
} from '#lib/db/list_page.ts';

const ID = '0b1e9c3a-5d7f-4e21-9a6b-3c8d2f4e5a10';

test('a cursor round-trips its position', () => {
	for (const micros of ['0', '1767225600000001', '999999999999999999']) {
		const cursor = encode_list_page_cursor({ micros, id: ID });
		assert.deepEqual(parse_list_page_cursor(cursor), { micros, id: ID });
	}
	assert.strictEqual(
		encode_list_page_cursor({ micros: '999999999999999999', id: ID }).length,
		LIST_PAGE_CURSOR_LENGTH_MAX
	);
});

test('a malformed cursor reads as none', () => {
	for (const cursor of [
		'',
		'v1',
		`v1.1.${ID}.`,
		`v2.1.${ID}`,
		`V1.1.${ID}`,
		`v1..${ID}`,
		`v1.01.${ID}`,
		`v1.-1.${ID}`,
		`v1.+1.${ID}`,
		`v1.1e3.${ID}`,
		`v1.1000000000000000000.${ID}`,
		`v1.1.${ID.toUpperCase()}`,
		`v1.1.${ID.replaceAll('-', '')}`,
		`v1.1.{${ID}}`,
		`v1.1.${ID} `,
		` v1.1.${ID}`,
		`v1.1.${ID}\n`
	]) {
		assert.strictEqual(parse_list_page_cursor(cursor), null, JSON.stringify(cursor));
	}
});

test('a page takes `limit` rows and a cursor only when a row is past them', () => {
	const rows = [3, 2, 1].map((n) => ({ page_micros: String(n), id: ID, n }));
	assert.deepEqual(
		to_list_page(rows, 2, (r) => r.n),
		{ items: [3, 2], next_cursor: `v1.2.${ID}` }
	);
	assert.deepEqual(
		to_list_page(rows, 3, (r) => r.n),
		{ items: [3, 2, 1], next_cursor: null }
	);
	assert.deepEqual(
		to_list_page([], 3, (r: (typeof rows)[number]) => r.n),
		{
			items: [],
			next_cursor: null
		}
	);
});
