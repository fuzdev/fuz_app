/**
 * The list-page cursor codec and page builder. The cursor cases are the Rust
 * `fuz_db::list_page` unit tests' own, so the twins refuse the same strings,
 * and `list_page_cursor_vectors.json` beside this file is a table both twins
 * read (a byte-identical copy in the Rust `fuz_db` crate).
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import { assert, test } from 'vitest';

import {
	encode_list_page_cursor,
	LIST_PAGE_MICROS_MAX,
	list_page_cursor_length_max,
	list_page_cursor_schema,
	parse_list_page_cursor,
	to_list_page,
	type ListPageCursorGrammar
} from '#lib/db/list_page.ts';
import { is } from '@fuzdev/fuz_schema/schema.ts';
import { CELL_LIST_CURSOR_GRAMMAR } from '#lib/auth/cell_action_specs.ts';
import { INVITE_LIST_CURSOR_GRAMMAR } from '#lib/auth/invite_schema.ts';
import { ADMIN_SESSION_LIST_CURSOR_GRAMMAR } from '#lib/auth/account_schema.ts';
import { SPINE_LIST_PAGING } from '#lib/testing/cross_backend/list_paging_census.ts';

interface CursorVectors {
	grammars: Record<string, ListPageCursorGrammar>;
	valid: Array<{ cursor: string; list: string; tag: string; micros: string; id: string }>;
	malformed: Array<{ cursor: string; list: string; why: string }>;
}

const VECTORS: CursorVectors = JSON.parse(
	readFileSync(new URL('./list_page_cursor_vectors.json', import.meta.url), 'utf8')
);

const ID = '0b1e9c3a-5d7f-4e21-9a6b-3c8d2f4e5a10';
const HASH = '4f2a9c0e7b1d3856a0c4e9f17b2d6a83c5e0f9a1b7d4c2e8f6a3b0d9c1e5f702';

const ONE: ListPageCursorGrammar = { tags: ['gizmo_cd'], id_kind: 'uuid' };

test("the vectors' grammars are the spine lists', and the census names their tags", () => {
	assert.deepEqual(VECTORS.grammars, {
		cell_list: CELL_LIST_CURSOR_GRAMMAR,
		invite_list: INVITE_LIST_CURSOR_GRAMMAR,
		admin_session_list: ADMIN_SESSION_LIST_CURSOR_GRAMMAR
	});
	for (const [list, grammar] of Object.entries(VECTORS.grammars)) {
		assert.deepEqual(SPINE_LIST_PAGING[list]?.tags, grammar.tags, list);
	}
});

test('the longest cursor of a list is its cap, per id kind', () => {
	const uuid_cap = encode_list_page_cursor({ micros: LIST_PAGE_MICROS_MAX, id: ID }, 'gizmo_cd');
	assert.strictEqual(uuid_cap.length, list_page_cursor_length_max(ONE));
	assert.strictEqual(list_page_cursor_length_max(CELL_LIST_CURSOR_GRAMMAR), 66);
	assert.strictEqual(list_page_cursor_length_max(INVITE_LIST_CURSOR_GRAMMAR), 68);
	assert.strictEqual(list_page_cursor_length_max(ADMIN_SESSION_LIST_CURSOR_GRAMMAR), 97);
	assert.strictEqual(
		encode_list_page_cursor({ micros: LIST_PAGE_MICROS_MAX, id: HASH }, 'session_cd').length,
		97
	);
});

test('a position outside the range mints no cursor', () => {
	for (const micros of ['253402300800000000', '-1', '01']) {
		assert.throws(
			() => encode_list_page_cursor({ micros, id: ID }, 'gizmo_cd'),
			/outside the cursor range/,
			micros
		);
	}
});

test('a grammar off the tag grammar throws', () => {
	for (const tags of [[], ['cd'], ['gizmo.cd'], ['Gizmo_cd'], ['gizmo_cdx']]) {
		assert.throws(
			() => list_page_cursor_schema({ tags, id_kind: 'uuid' }),
			undefined,
			String(tags)
		);
	}
});

test('a page takes `limit` rows and a cursor only when a row is past them', () => {
	const rows = [3, 2, 1].map((n) => ({ page_micros: String(n), id: ID, n }));
	assert.deepEqual(
		to_list_page(rows, 2, (r) => r.n, 'gizmo_ud'),
		{ items: [3, 2], next_cursor: `v1.gizmo_ud.2.${ID}` }
	);
	assert.deepEqual(
		to_list_page(rows, 3, (r) => r.n, 'gizmo_ud'),
		{ items: [3, 2, 1], next_cursor: null }
	);
	assert.deepEqual(
		to_list_page([], 3, (r: (typeof rows)[number]) => r.n, 'gizmo_ud'),
		{ items: [], next_cursor: null }
	);
});

test('the shared cursor vectors: each valid one round-trips, each malformed one reads as none', () => {
	assert.ok(VECTORS.valid.length > 0 && VECTORS.malformed.length > 0);
	for (const { cursor, list, tag, micros, id } of VECTORS.valid) {
		const grammar = VECTORS.grammars[list]!;
		assert.strictEqual(encode_list_page_cursor({ micros, id }, tag), cursor);
		assert.deepEqual(
			parse_list_page_cursor(cursor, grammar),
			{ tag, position: { micros, id } },
			cursor
		);
		assert.ok(is(list_page_cursor_schema(grammar), cursor), cursor);
	}
	for (const { cursor, list, why } of VECTORS.malformed) {
		const grammar = VECTORS.grammars[list]!;
		const label = `${list} ${why}: ${JSON.stringify(cursor)}`;
		assert.strictEqual(parse_list_page_cursor(cursor, grammar), null, label);
		assert.ok(!is(list_page_cursor_schema(grammar), cursor), label);
	}
});
