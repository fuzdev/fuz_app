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
	LIST_PAGE_HASH_CURSOR_LENGTH_MAX,
	parse_list_page_cursor,
	to_list_page
} from '#lib/db/list_page.ts';

const ID = '0b1e9c3a-5d7f-4e21-9a6b-3c8d2f4e5a10';
const HASH = '4f2a9c0e7b1d3856a0c4e9f17b2d6a83c5e0f9a1b7d4c2e8f6a3b0d9c1e5f702';

test('a cursor round-trips its position', () => {
	for (const micros of ['0', '1767225600000001', '999999999999999999']) {
		const cursor = encode_list_page_cursor({ micros, id: ID });
		assert.deepEqual(parse_list_page_cursor(cursor, 'uuid'), { micros, id: ID });
		const hash_cursor = encode_list_page_cursor({ micros, id: HASH });
		assert.deepEqual(parse_list_page_cursor(hash_cursor, 'hash'), { micros, id: HASH });
	}
	assert.strictEqual(
		encode_list_page_cursor({ micros: '999999999999999999', id: ID }).length,
		LIST_PAGE_CURSOR_LENGTH_MAX
	);
	assert.strictEqual(
		encode_list_page_cursor({ micros: '999999999999999999', id: HASH }).length,
		LIST_PAGE_HASH_CURSOR_LENGTH_MAX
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
		assert.strictEqual(parse_list_page_cursor(cursor, 'uuid'), null, JSON.stringify(cursor));
	}
});

/** The Rust twin's hash-cursor cases, word for word: each kind refuses the other's ids. */
test('a malformed hash cursor reads as none', () => {
	for (const cursor of [
		`v1.1.${ID}`,
		`v1.1.${HASH.toUpperCase()}`,
		`v1.1.${HASH.slice(1)}`,
		`v1.1.${HASH}0`,
		`v1.01.${HASH}`,
		`v2.1.${HASH}`,
		`v1.1.${HASH} `
	]) {
		assert.strictEqual(parse_list_page_cursor(cursor, 'hash'), null, JSON.stringify(cursor));
	}
	assert.strictEqual(parse_list_page_cursor(`v1.1.${HASH}`, 'uuid'), null);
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
