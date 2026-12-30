/**
 * The find-page cursor codec and page builder. The cursor cases are the Rust
 * `fuz_db::find_page` unit tests' own, so the twins refuse the same strings,
 * and `find_page_cursor_vectors.json` beside this file is a table both twins
 * read (a byte-identical copy in the Rust `fuz_db` crate).
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import { assert, test } from 'vitest';

import {
	encode_find_page_cursor,
	encode_find_page_natural_cursor,
	FIND_PAGE_MICROS_MAX,
	find_page_cursor_length_max,
	find_page_cursor_schema,
	find_page_key_after_sql,
	find_page_natural_after_sql,
	parse_find_page_cursor,
	parse_find_page_cursor_admitted,
	parse_find_page_natural_cursor,
	to_find_page,
	to_find_page_natural,
	type FindPageCursorGrammar,
	type FindPageNaturalPosition
} from '#lib/db/find_page.ts';
import { is } from '@fuzdev/fuz_schema/schema.ts';
import { FRACTIONAL_INDEX_LENGTH_MAX } from '@fuzdev/fuz_util/fractional_index.ts';
import { CELL_FIND_CURSOR_GRAMMAR } from '#lib/auth/cell_action_specs.ts';
import {
	CELL_ITEM_FIND_REVERSE_CURSOR_GRAMMAR,
	CELL_ITEM_FIND_FORWARD_CURSOR_GRAMMAR
} from '#lib/auth/cell_item_action_specs.ts';
import {
	CELL_FIELD_FIND_FORWARD_CURSOR_GRAMMAR,
	CELL_FIELD_FIND_REVERSE_CURSOR_GRAMMAR,
	CELL_FIELD_NAME_REGEX
} from '#lib/auth/cell_field_action_specs.ts';
import { CELL_GRANT_FIND_CURSOR_GRAMMAR } from '#lib/auth/cell_grant_action_specs.ts';
import { INVITE_FIND_CURSOR_GRAMMAR } from '#lib/auth/invite_schema.ts';
import { ADMIN_SESSION_FIND_CURSOR_GRAMMAR } from '#lib/auth/account_schema.ts';
import { SPINE_FIND_PAGING } from '#lib/testing/cross_backend/find_paging_census.ts';

interface CursorVectors {
	grammars: Record<string, FindPageCursorGrammar>;
	valid: Array<{
		cursor: string;
		find: string;
		tag: string;
		micros?: string;
		id?: string;
		key?: string;
	}>;
	malformed: Array<{ cursor: string; find: string; why: string }>;
}

const VECTORS: CursorVectors = JSON.parse(
	readFileSync(new URL('./find_page_cursor_vectors.json', import.meta.url), 'utf8')
);

const ID = '0b1e9c3a-5d7f-4e21-9a6b-3c8d2f4e5a10';
const HASH = '4f2a9c0e7b1d3856a0c4e9f17b2d6a83c5e0f9a1b7d4c2e8f6a3b0d9c1e5f702';

const ONE: FindPageCursorGrammar = { tags: ['gizmo_cd'], id_kind: 'uuid' };

// each vectors grammar, by its name there, with the method it pages
const SPINE_GRAMMARS: Record<string, [method: string, grammar: FindPageCursorGrammar]> = {
	cell_find: ['cell_find', CELL_FIND_CURSOR_GRAMMAR],
	invite_find: ['invite_find', INVITE_FIND_CURSOR_GRAMMAR],
	admin_session_find: ['admin_session_find', ADMIN_SESSION_FIND_CURSOR_GRAMMAR],
	cell_item_find_forward: ['cell_item_find', CELL_ITEM_FIND_FORWARD_CURSOR_GRAMMAR],
	cell_item_find_reverse: ['cell_item_find', CELL_ITEM_FIND_REVERSE_CURSOR_GRAMMAR],
	cell_field_find_forward: ['cell_field_find', CELL_FIELD_FIND_FORWARD_CURSOR_GRAMMAR],
	cell_field_find_reverse: ['cell_field_find', CELL_FIELD_FIND_REVERSE_CURSOR_GRAMMAR],
	cell_grant_find: ['cell_grant_find', CELL_GRANT_FIND_CURSOR_GRAMMAR]
};

test("the vectors' grammars are the spine finds', and the census names their tags", () => {
	assert.deepEqual(
		VECTORS.grammars,
		Object.fromEntries(Object.entries(SPINE_GRAMMARS).map(([name, [, g]]) => [name, g]))
	);
	const tags: Record<string, Array<string>> = {};
	for (const [method, grammar] of Object.values(SPINE_GRAMMARS)) {
		(tags[method] ??= []).push(...grammar.tags);
	}
	for (const [method, method_tags] of Object.entries(tags)) {
		assert.deepEqual(SPINE_FIND_PAGING[method]?.tags, method_tags, method);
	}
});

test('the longest natural cursor of a find is its cap', () => {
	const position = 'z'.repeat(FRACTIONAL_INDEX_LENGTH_MAX);
	assert.strictEqual(find_page_cursor_length_max(CELL_ITEM_FIND_FORWARD_CURSOR_GRAMMAR), 211);
	assert.strictEqual(
		encode_find_page_natural_cursor({ edge: null, key: position }, 'item_pa', 'position').length,
		211
	);
	assert.strictEqual(find_page_cursor_length_max(CELL_ITEM_FIND_REVERSE_CURSOR_GRAMMAR), 267);
	assert.strictEqual(
		encode_find_page_natural_cursor(
			{ edge: { micros: FIND_PAGE_MICROS_MAX, id: ID }, key: position },
			'item_ca',
			'position'
		).length,
		267
	);
	assert.strictEqual(find_page_cursor_length_max(CELL_FIELD_FIND_FORWARD_CURSOR_GRAMMAR), 76);
	assert.strictEqual(find_page_cursor_length_max(CELL_FIELD_FIND_REVERSE_CURSOR_GRAMMAR), 132);
	assert.strictEqual(find_page_cursor_length_max(CELL_GRANT_FIND_CURSOR_GRAMMAR), 67);
});

test('a natural position off its grammar mints no cursor', () => {
	for (const key of ['', 'a.b', 'a-b', 'z'.repeat(FRACTIONAL_INDEX_LENGTH_MAX + 1)]) {
		assert.throws(
			() => encode_find_page_natural_cursor({ edge: null, key }, 'item_pa', 'position'),
			/off the cursor grammar/,
			key
		);
	}
	assert.throws(
		() =>
			encode_find_page_natural_cursor(
				{ edge: { micros: '-1', id: ID }, key: 'a0' },
				'item_ca',
				'position'
			),
		/outside the cursor range/
	);
});

test("a name key is the field name grammar, and a verb's schema takes either direction", () => {
	for (const name of ['a', 'tags', 'cover_image_2', 'a'.repeat(64), '', '2tags', 'Tags', 'a.b']) {
		const cursor = `v1.field_na.${name}`;
		assert.strictEqual(
			parse_find_page_natural_cursor(cursor, CELL_FIELD_FIND_FORWARD_CURSOR_GRAMMAR) !== null,
			CELL_FIELD_NAME_REGEX.test(name),
			name
		);
	}
	const either = find_page_cursor_schema([
		CELL_ITEM_FIND_FORWARD_CURSOR_GRAMMAR,
		CELL_ITEM_FIND_REVERSE_CURSOR_GRAMMAR
	]);
	assert.ok(is(either, 'v1.item_pa.a0'));
	assert.ok(is(either, `v1.item_ca.1.${ID}.a0`));
	assert.ok(!is(either, 'v1.field_na.a0'));
	assert.ok(!is(either, `v1.item_pa.1.${ID}.a0`));
});

test('a natural page takes `limit` rows and mints its cursor from the last', () => {
	const rows: Array<FindPageNaturalPosition> = ['a0', 'a1', 'a2'].map((key) => ({
		edge: null,
		key
	}));
	assert.deepEqual(
		to_find_page_natural(
			rows,
			2,
			(r) => r.key,
			(r) => r,
			'item_pa',
			'position'
		),
		{ rows: ['a0', 'a1'], next_cursor: 'v1.item_pa.a1' }
	);
	assert.deepEqual(
		to_find_page_natural(
			rows,
			3,
			(r) => r.key,
			(r) => r,
			'item_pa',
			'position'
		),
		{ rows: ['a0', 'a1', 'a2'], next_cursor: null }
	);
	assert.throws(() =>
		to_find_page_natural(
			[...rows, { edge: null, key: 'a.b' }, { edge: null, key: 'c' }],
			4,
			(r) => r.key,
			(r) => r,
			'item_pa',
			'position'
		)
	);
});

test('the longest cursor of a find is its cap, per id kind', () => {
	const uuid_cap = encode_find_page_cursor({ micros: FIND_PAGE_MICROS_MAX, id: ID }, 'gizmo_cd');
	assert.strictEqual(uuid_cap.length, find_page_cursor_length_max(ONE));
	assert.strictEqual(find_page_cursor_length_max(CELL_FIND_CURSOR_GRAMMAR), 66);
	assert.strictEqual(find_page_cursor_length_max(INVITE_FIND_CURSOR_GRAMMAR), 68);
	assert.strictEqual(find_page_cursor_length_max(ADMIN_SESSION_FIND_CURSOR_GRAMMAR), 97);
	assert.strictEqual(
		encode_find_page_cursor({ micros: FIND_PAGE_MICROS_MAX, id: HASH }, 'session_cd').length,
		97
	);
});

test('a position outside the range mints no cursor', () => {
	for (const micros of ['253402300800000000', '-1', '01']) {
		assert.throws(
			() => encode_find_page_cursor({ micros, id: ID }, 'gizmo_cd'),
			/outside the cursor range/,
			micros
		);
	}
});

test('a grammar off the tag grammar throws', () => {
	for (const tags of [[], ['cd'], ['gizmo.cd'], ['Gizmo_cd'], ['gizmo_cdx']]) {
		assert.throws(
			() => find_page_cursor_schema({ tags, id_kind: 'uuid' }),
			undefined,
			String(tags)
		);
	}
});

test('a page takes `limit` rows and a cursor only when a row is past them', () => {
	const rows = [3, 2, 1].map((n) => ({ page_micros: String(n), id: ID, n }));
	assert.deepEqual(
		to_find_page(rows, 2, (r) => r.n, 'gizmo_ud'),
		{ rows: [3, 2], next_cursor: `v1.gizmo_ud.2.${ID}` }
	);
	assert.deepEqual(
		to_find_page(rows, 3, (r) => r.n, 'gizmo_ud'),
		{ rows: [3, 2, 1], next_cursor: null }
	);
	assert.deepEqual(
		to_find_page([], 3, (r: (typeof rows)[number]) => r.n, 'gizmo_ud'),
		{ rows: [], next_cursor: null }
	);
});

test('the shared cursor vectors: each valid one round-trips, each malformed one reads as none', () => {
	assert.ok(VECTORS.valid.length > 0 && VECTORS.malformed.length > 0);
	for (const { cursor, find, tag, micros, id, key } of VECTORS.valid) {
		const grammar = VECTORS.grammars[find]!;
		const edge = micros !== undefined && id !== undefined ? { micros, id } : null;
		if (grammar.natural_kind !== undefined) {
			assert.ok(key !== undefined, cursor);
			const position = { edge, key };
			assert.strictEqual(
				encode_find_page_natural_cursor(position, tag, grammar.natural_kind),
				cursor
			);
			assert.deepEqual(parse_find_page_natural_cursor(cursor, grammar), { tag, position }, cursor);
			assert.strictEqual(parse_find_page_cursor(cursor, grammar), null, cursor);
		} else {
			assert.ok(edge !== null && key === undefined, cursor);
			assert.strictEqual(encode_find_page_cursor(edge, tag), cursor);
			assert.deepEqual(parse_find_page_cursor(cursor, grammar), { tag, position: edge }, cursor);
			assert.strictEqual(parse_find_page_natural_cursor(cursor, grammar), null, cursor);
		}
		assert.ok(cursor.length <= find_page_cursor_length_max(grammar), cursor);
		assert.ok(is(find_page_cursor_schema(grammar), cursor), cursor);
	}
	for (const { cursor, find, why } of VECTORS.malformed) {
		const grammar = VECTORS.grammars[find]!;
		const label = `${find} ${why}: ${JSON.stringify(cursor)}`;
		assert.strictEqual(parse_find_page_cursor(cursor, grammar), null, label);
		assert.strictEqual(parse_find_page_natural_cursor(cursor, grammar), null, label);
		assert.ok(!is(find_page_cursor_schema(grammar), cursor), label);
	}
});

test('a cursor its schema admitted parses, and one that does not throws', () => {
	const cursor = `v1.cell_cd.1.${ID}`;
	assert.deepEqual(parse_find_page_cursor_admitted(cursor, CELL_FIND_CURSOR_GRAMMAR), {
		tag: 'cell_cd',
		position: { micros: '1', id: ID }
	});
	assert.throws(() =>
		parse_find_page_cursor_admitted('v1.invite_cd.1.x', CELL_FIND_CURSOR_GRAMMAR)
	);
});

test('a position is a bound on the sort key, then the ties', () => {
	const at = `('1970-01-01T00:00:00Z'::timestamptz + $1::bigint / 1000000 * interval '1 second' + $1::bigint % 1000000 * interval '1 microsecond')`;
	const columns = { created_at: 'e.created_at', id: 'e.far_id', key: 'e.name' };
	for (const [direction, op] of [
		['desc', '<'],
		['asc', '>']
	] as const) {
		assert.strictEqual(
			find_page_key_after_sql('g.key', 'g.id', 1, 2, 'uuid', direction),
			`(g.key ${op}= ${at} AND (g.key ${op} ${at} OR g.id ${op} $2::text::uuid))`
		);
		assert.strictEqual(
			find_page_natural_after_sql(columns, { micros: 1, id: 2, key: 3 }, direction),
			`(e.created_at ${op}= ${at} AND (e.created_at ${op} ${at} OR e.far_id ${op} $2::text::uuid OR (e.far_id = $2::text::uuid AND e.name COLLATE "C" ${op} $3)))`
		);
	}
});
