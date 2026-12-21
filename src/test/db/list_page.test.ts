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
	encode_list_page_natural_cursor,
	LIST_PAGE_MICROS_MAX,
	list_page_cursor_length_max,
	list_page_cursor_schema,
	parse_list_page_cursor,
	parse_list_page_cursor_admitted,
	parse_list_page_natural_cursor,
	to_list_page,
	to_list_page_natural,
	type ListPageCursorGrammar,
	type ListPageNaturalPosition
} from '#lib/db/list_page.ts';
import { is } from '@fuzdev/fuz_schema/schema.ts';
import { FRACTIONAL_INDEX_LENGTH_MAX } from '@fuzdev/fuz_util/fractional_index.ts';
import { CELL_LIST_CURSOR_GRAMMAR } from '#lib/auth/cell_action_specs.ts';
import {
	CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR,
	CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR
} from '#lib/auth/cell_member_action_specs.ts';
import {
	CELL_FIELD_LIST_FORWARD_CURSOR_GRAMMAR,
	CELL_FIELD_LIST_REVERSE_CURSOR_GRAMMAR,
	CELL_FIELD_NAME_REGEX
} from '#lib/auth/cell_field_action_specs.ts';
import { CELL_GRANT_LIST_CURSOR_GRAMMAR } from '#lib/auth/cell_grant_action_specs.ts';
import { INVITE_LIST_CURSOR_GRAMMAR } from '#lib/auth/invite_schema.ts';
import { ADMIN_SESSION_LIST_CURSOR_GRAMMAR } from '#lib/auth/account_schema.ts';
import { SPINE_LIST_PAGING } from '#lib/testing/cross_backend/list_paging_census.ts';

interface CursorVectors {
	grammars: Record<string, ListPageCursorGrammar>;
	valid: Array<{
		cursor: string;
		list: string;
		tag: string;
		micros?: string;
		id?: string;
		key?: string;
	}>;
	malformed: Array<{ cursor: string; list: string; why: string }>;
}

const VECTORS: CursorVectors = JSON.parse(
	readFileSync(new URL('./list_page_cursor_vectors.json', import.meta.url), 'utf8')
);

const ID = '0b1e9c3a-5d7f-4e21-9a6b-3c8d2f4e5a10';
const HASH = '4f2a9c0e7b1d3856a0c4e9f17b2d6a83c5e0f9a1b7d4c2e8f6a3b0d9c1e5f702';

const ONE: ListPageCursorGrammar = { tags: ['gizmo_cd'], id_kind: 'uuid' };

// each vectors grammar, by its name there, with the method it pages
const SPINE_GRAMMARS: Record<string, [method: string, grammar: ListPageCursorGrammar]> = {
	cell_list: ['cell_list', CELL_LIST_CURSOR_GRAMMAR],
	invite_list: ['invite_list', INVITE_LIST_CURSOR_GRAMMAR],
	admin_session_list: ['admin_session_list', ADMIN_SESSION_LIST_CURSOR_GRAMMAR],
	cell_member_list_forward: ['cell_member_list', CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR],
	cell_member_list_reverse: ['cell_member_list', CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR],
	cell_field_list_forward: ['cell_field_list', CELL_FIELD_LIST_FORWARD_CURSOR_GRAMMAR],
	cell_field_list_reverse: ['cell_field_list', CELL_FIELD_LIST_REVERSE_CURSOR_GRAMMAR],
	cell_grant_list: ['cell_grant_list', CELL_GRANT_LIST_CURSOR_GRAMMAR]
};

test("the vectors' grammars are the spine lists', and the census names their tags", () => {
	assert.deepEqual(
		VECTORS.grammars,
		Object.fromEntries(Object.entries(SPINE_GRAMMARS).map(([name, [, g]]) => [name, g]))
	);
	const tags: Record<string, Array<string>> = {};
	for (const [method, grammar] of Object.values(SPINE_GRAMMARS)) {
		(tags[method] ??= []).push(...grammar.tags);
	}
	for (const [method, method_tags] of Object.entries(tags)) {
		assert.deepEqual(SPINE_LIST_PAGING[method]?.tags, method_tags, method);
	}
});

test('the longest natural cursor of a list is its cap', () => {
	const position = 'z'.repeat(FRACTIONAL_INDEX_LENGTH_MAX);
	assert.strictEqual(list_page_cursor_length_max(CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR), 213);
	assert.strictEqual(
		encode_list_page_natural_cursor({ edge: null, key: position }, 'member_pa', 'position').length,
		213
	);
	assert.strictEqual(list_page_cursor_length_max(CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR), 269);
	assert.strictEqual(
		encode_list_page_natural_cursor(
			{ edge: { micros: LIST_PAGE_MICROS_MAX, id: ID }, key: position },
			'member_ca',
			'position'
		).length,
		269
	);
	assert.strictEqual(list_page_cursor_length_max(CELL_FIELD_LIST_FORWARD_CURSOR_GRAMMAR), 76);
	assert.strictEqual(list_page_cursor_length_max(CELL_FIELD_LIST_REVERSE_CURSOR_GRAMMAR), 132);
	assert.strictEqual(list_page_cursor_length_max(CELL_GRANT_LIST_CURSOR_GRAMMAR), 67);
});

test('a natural position off its grammar mints no cursor', () => {
	for (const key of ['', 'a.b', 'a-b', 'z'.repeat(FRACTIONAL_INDEX_LENGTH_MAX + 1)]) {
		assert.throws(
			() => encode_list_page_natural_cursor({ edge: null, key }, 'member_pa', 'position'),
			/off the cursor grammar/,
			key
		);
	}
	assert.throws(
		() =>
			encode_list_page_natural_cursor(
				{ edge: { micros: '-1', id: ID }, key: 'a0' },
				'member_ca',
				'position'
			),
		/outside the cursor range/
	);
});

test("a name key is the field name grammar, and a verb's schema takes either direction", () => {
	for (const name of ['a', 'tags', 'cover_image_2', 'a'.repeat(64), '', '2tags', 'Tags', 'a.b']) {
		const cursor = `v1.field_na.${name}`;
		assert.strictEqual(
			parse_list_page_natural_cursor(cursor, CELL_FIELD_LIST_FORWARD_CURSOR_GRAMMAR) !== null,
			CELL_FIELD_NAME_REGEX.test(name),
			name
		);
	}
	const either = list_page_cursor_schema([
		CELL_MEMBER_LIST_FORWARD_CURSOR_GRAMMAR,
		CELL_MEMBER_LIST_REVERSE_CURSOR_GRAMMAR
	]);
	assert.ok(is(either, 'v1.member_pa.a0'));
	assert.ok(is(either, `v1.member_ca.1.${ID}.a0`));
	assert.ok(!is(either, 'v1.field_na.a0'));
	assert.ok(!is(either, `v1.member_pa.1.${ID}.a0`));
});

test('a natural page takes `limit` rows and mints its cursor from the last', () => {
	const rows: Array<ListPageNaturalPosition> = ['a0', 'a1', 'a2'].map((key) => ({
		edge: null,
		key
	}));
	assert.deepEqual(
		to_list_page_natural(
			rows,
			2,
			(r) => r.key,
			(r) => r,
			'member_pa',
			'position'
		),
		{ items: ['a0', 'a1'], next_cursor: 'v1.member_pa.a1' }
	);
	assert.deepEqual(
		to_list_page_natural(
			rows,
			3,
			(r) => r.key,
			(r) => r,
			'member_pa',
			'position'
		),
		{ items: ['a0', 'a1', 'a2'], next_cursor: null }
	);
	assert.throws(() =>
		to_list_page_natural(
			[...rows, { edge: null, key: 'a.b' }, { edge: null, key: 'c' }],
			4,
			(r) => r.key,
			(r) => r,
			'member_pa',
			'position'
		)
	);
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
	for (const { cursor, list, tag, micros, id, key } of VECTORS.valid) {
		const grammar = VECTORS.grammars[list]!;
		const edge = micros !== undefined && id !== undefined ? { micros, id } : null;
		if (grammar.natural_kind !== undefined) {
			assert.ok(key !== undefined, cursor);
			const position = { edge, key };
			assert.strictEqual(
				encode_list_page_natural_cursor(position, tag, grammar.natural_kind),
				cursor
			);
			assert.deepEqual(parse_list_page_natural_cursor(cursor, grammar), { tag, position }, cursor);
			assert.strictEqual(parse_list_page_cursor(cursor, grammar), null, cursor);
		} else {
			assert.ok(edge !== null && key === undefined, cursor);
			assert.strictEqual(encode_list_page_cursor(edge, tag), cursor);
			assert.deepEqual(parse_list_page_cursor(cursor, grammar), { tag, position: edge }, cursor);
			assert.strictEqual(parse_list_page_natural_cursor(cursor, grammar), null, cursor);
		}
		assert.ok(cursor.length <= list_page_cursor_length_max(grammar), cursor);
		assert.ok(is(list_page_cursor_schema(grammar), cursor), cursor);
	}
	for (const { cursor, list, why } of VECTORS.malformed) {
		const grammar = VECTORS.grammars[list]!;
		const label = `${list} ${why}: ${JSON.stringify(cursor)}`;
		assert.strictEqual(parse_list_page_cursor(cursor, grammar), null, label);
		assert.strictEqual(parse_list_page_natural_cursor(cursor, grammar), null, label);
		assert.ok(!is(list_page_cursor_schema(grammar), cursor), label);
	}
});

test('a cursor its schema admitted parses, and one that does not throws', () => {
	const cursor = `v1.cell_cd.1.${ID}`;
	assert.deepEqual(parse_list_page_cursor_admitted(cursor, CELL_LIST_CURSOR_GRAMMAR), {
		tag: 'cell_cd',
		position: { micros: '1', id: ID }
	});
	assert.throws(() =>
		parse_list_page_cursor_admitted('v1.invite_cd.1.x', CELL_LIST_CURSOR_GRAMMAR)
	);
});
