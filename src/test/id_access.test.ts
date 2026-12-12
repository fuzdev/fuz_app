/**
 * Tests for id_access.ts — the id-field detector (`find_id_access_fields`),
 * the manifest column it builds (`id_access_column`), the tokens, and the
 * `IdAccess` schema.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { meta } from '@fuzdev/fuz_schema/meta.ts';
import {
	array,
	is,
	keyed_record,
	lazy,
	literal,
	loose_object,
	max_length,
	number,
	object,
	literals,
	optional,
	pipe,
	record,
	regex,
	string,
	union,
	unknown,
	tagged_union,
	void as fuz_void,
	type AnySchema
} from '@fuzdev/fuz_schema/schema.ts';

import {
	ACTING_ID_ACCESS,
	find_id_access_fields,
	ID_ACCESS_TOKEN_REGEX,
	IdAccess,
	id_access_column,
	id_access_token,
	type IdAccessField
} from '#lib/id_access.ts';
import { ActingActor, Blake3Hash, FactHashSchema, Uuid } from '#lib/primitive_schemas.ts';
import { ApiTokenId } from '#lib/auth/api_token.ts';
import { RoomId } from '#lib/actions/room_action_specs.ts';

const VIEW: IdAccess = { kind: 'view' };
const EDIT: IdAccess = { kind: 'edit' };

/** One field record. */
const field = (
	path: string,
	detected: IdAccessField['detected'],
	declared: Array<string> = [],
	undeclared_occurrence = declared.length === 0
): IdAccessField => ({ path, detected, declared, undeclared_occurrence });

describe('classification', () => {
	test('a uuid, a hash, a token id, and an id-named string', () => {
		assert.deepStrictEqual(
			find_id_access_fields(
				object({
					a: Uuid,
					b: Blake3Hash,
					c: FactHashSchema,
					d: ApiTokenId,
					room_id: RoomId,
					quiz_id: string,
					ids: array(string),
					id: string
				})
			),
			[
				field('a', 'uuid'),
				field('b', 'hash'),
				field('c', 'hash'),
				field('d', 'token'),
				field('id', 'name'),
				field('ids[]', 'name'),
				field('quiz_id', 'name'),
				field('room_id', 'name')
			]
		);
	});

	test('a format outranks the name: an id-named uuid is a uuid', () => {
		assert.deepStrictEqual(find_id_access_fields(object({ cell_id: Uuid })), [
			field('cell_id', 'uuid')
		]);
	});

	test('a uuid outranks a hash pattern on the same leaf', () => {
		assert.deepStrictEqual(
			find_id_access_fields(object({ x: pipe(Uuid, regex(/[0-9a-f]{64}/)) })),
			[field('x', 'uuid')]
		);
	});

	test('names other than id, ids, *_id and *_ids are not ids', () => {
		assert.deepStrictEqual(
			find_id_access_fields(
				object({
					ref: string,
					slug: string,
					path: string,
					token: string,
					valid: string,
					idea: string,
					count_id: number,
					kind_id: literals(['a', 'b']),
					tag_id: literal('x'),
					data: unknown
				})
			),
			[]
		);
	});

	test('nothing under unknown is walked', () => {
		assert.deepStrictEqual(find_id_access_fields(object({ data: unknown })), []);
	});
});

describe('paths', () => {
	test('acting is skipped at the top level and walked when nested', () => {
		assert.deepStrictEqual(find_id_access_fields(object({ acting: ActingActor })), []);
		assert.deepStrictEqual(find_id_access_fields(object({ inner: object({ acting: Uuid }) })), [
			field('inner.acting', 'uuid')
		]);
	});

	test('tagged union options are transparent', () => {
		const input = object({
			principal: tagged_union('kind', [
				object({ kind: literal('actor'), actor_id: meta(Uuid, { id_access: VIEW }) }),
				object({ kind: literal('role'), scope_id: meta(optional(Uuid), { id_access: VIEW }) })
			])
		});
		assert.deepStrictEqual(find_id_access_fields(input), [
			field('principal.actor_id', 'uuid', ['view']),
			field('principal.scope_id', 'uuid', ['view'])
		]);
	});

	test('an array under a pipe adds `[]`, nested arrays one per level', () => {
		assert.deepStrictEqual(
			find_id_access_fields(
				object({ ids: optional(pipe(array(Uuid), max_length(3))), x: array(array(Uuid)) })
			),
			[field('ids[]', 'uuid'), field('x[][]', 'uuid')]
		);
	});

	test('a loose object descends like an object', () => {
		assert.deepStrictEqual(
			find_id_access_fields(object({ _meta: optional(loose_object({ progressToken: Uuid })) })),
			[field('_meta.progressToken', 'uuid')]
		);
	});

	test('a record and a keyed record add `{}`', () => {
		assert.deepStrictEqual(
			find_id_access_fields(
				object({ by: record(Uuid), keyed: keyed_record(pipe(string, max_length(4)), Uuid) })
			),
			[field('by{}', 'uuid'), field('keyed{}', 'uuid')]
		);
	});

	test('a lazy recursion ends where it would re-enter itself', () => {
		const Node: AnySchema = lazy(() => object({ node_id: Uuid, children: array(Node) }));
		assert.deepStrictEqual(find_id_access_fields(object({ root: Node })), [
			field('root.node_id', 'uuid')
		]);
		// the same lazy beside itself, not inside, is walked each time
		const Leaf = lazy(() => object({ leaf_id: Uuid }));
		assert.deepStrictEqual(find_id_access_fields(object({ a: Leaf, b: Leaf })), [
			field('a.leaf_id', 'uuid'),
			field('b.leaf_id', 'uuid')
		]);
	});
});

describe('declarations', () => {
	test('outside the array, on the item, and on a pipe step declare the item alike', () => {
		const outside = object({
			ids: meta(optional(pipe(array(Uuid), max_length(3))), { id_access: VIEW })
		});
		const item = object({ ids: optional(array(meta(Uuid, { id_access: VIEW }))) });
		const step = object({ ids: pipe(array(Uuid), meta(max_length(3), { id_access: VIEW })) });
		for (const input of [outside, item, step]) {
			assert.deepStrictEqual(find_id_access_fields(input), [field('ids[]', 'uuid', ['view'])]);
		}
	});

	test('a declaration reaching no id leaf is recorded at its own path', () => {
		assert.deepStrictEqual(
			find_id_access_fields(
				object({
					principal: meta(tagged_union('kind', [object({ kind: literal('a'), x_id: Uuid })]), {
						id_access: VIEW
					}),
					name: meta(string, { id_access: VIEW })
				})
			),
			[
				field('name', null, ['view'], false),
				field('principal', null, ['view'], false),
				field('principal.x_id', 'uuid')
			]
		);
	});

	test('a declaration does not cross an object boundary', () => {
		assert.deepStrictEqual(
			find_id_access_fields(
				object({ outer: meta(object({ inner_id: Uuid }), { id_access: VIEW }) })
			),
			[field('outer', null, ['view'], false), field('outer.inner_id', 'uuid')]
		);
	});

	test('a union option that declares none marks the path', () => {
		// a non-id option is no occurrence
		assert.deepStrictEqual(
			find_id_access_fields(
				object({ x: union([meta(Uuid, { id_access: VIEW }), pipe(string, max_length(3))]) })
			),
			[field('x', 'uuid', ['view'], false)]
		);
		assert.deepStrictEqual(
			find_id_access_fields(object({ x_id: union([meta(Uuid, { id_access: VIEW }), string]) })),
			[field('x_id', 'uuid', ['view'], true)]
		);
	});

	test('two kinds on one path are both listed, sorted', () => {
		assert.deepStrictEqual(
			find_id_access_fields(
				object({ x_id: meta(optional(meta(Uuid, { id_access: VIEW })), { id_access: EDIT }) })
			),
			[field('x_id', 'uuid', ['edit', 'view'], false)]
		);
	});
});

describe('id_access_column', () => {
	test('declared paths in byte order; undeclared, conflicting and non-id ones left out', () => {
		const column = id_access_column(
			object({
				b_id: meta(Uuid, { id_access: { kind: 'own', grain: 'account' } }),
				a_id: meta(Uuid, { id_access: { kind: 'bound', to: 'b_id' } }),
				Z_id: meta(Uuid, { id_access: VIEW }),
				undeclared_id: Uuid,
				both_id: meta(optional(meta(Uuid, { id_access: VIEW })), { id_access: EDIT }),
				name: meta(string, { id_access: VIEW })
			})
		);
		assert.deepStrictEqual(Object.keys(column), ['Z_id', 'a_id', 'b_id']);
		assert.deepStrictEqual(column, { Z_id: 'view', a_id: 'bound:b_id', b_id: 'own:account' });
	});

	test('a void input has none', () => {
		assert.deepStrictEqual(id_access_column(fuz_void), {});
		assert.deepStrictEqual(id_access_column(object({})), {});
	});
});

describe('tokens', () => {
	test('every kind', () => {
		const rows: Array<[IdAccess, string]> = [
			[{ kind: 'view' }, 'view'],
			[{ kind: 'edit' }, 'edit'],
			[{ kind: 'manage' }, 'manage'],
			[{ kind: 'member' }, 'member'],
			[{ kind: 'own', grain: 'account' }, 'own:account'],
			[{ kind: 'own', grain: 'actor' }, 'own:actor'],
			[{ kind: 'own', grain: 'connection' }, 'own:connection'],
			[{ kind: 'self_or_admin' }, 'self_or_admin'],
			[{ kind: 'admin', gate: 'role' }, 'admin:role'],
			[{ kind: 'admin', gate: 'field' }, 'admin:field'],
			[{ kind: 'target' }, 'target'],
			[{ kind: 'public' }, 'public'],
			[{ kind: 'bound', to: 'cord_id' }, 'bound:cord_id'],
			[{ kind: 'delegated' }, 'delegated'],
			[{ kind: 'possession' }, 'possession']
		];
		for (const [access, token] of rows) {
			assert.ok(is(IdAccess, access), token);
			assert.strictEqual(id_access_token(access), token);
			assert.match(token, ID_ACCESS_TOKEN_REGEX);
		}
		assert.strictEqual(id_access_token(ACTING_ID_ACCESS), 'own:actor');
	});

	test('the token grammar takes bound paths and refuses the rest', () => {
		for (const ok of [
			'bound:a.b_id',
			'bound:template.repo_ids[]',
			'bound:by{}.x',
			'bound:_meta.x'
		]) {
			assert.match(ok, ID_ACCESS_TOKEN_REGEX);
		}
		for (const bad of ['own', 'own:other', 'admin', 'bound:', 'bound:a..b', 'bound:a[]x', 'View']) {
			assert.notMatch(bad, ID_ACCESS_TOKEN_REGEX);
		}
	});

	test('IdAccess refuses a parameterized kind without its parameter', () => {
		assert.notOk(is(IdAccess, { kind: 'own' }));
		assert.notOk(is(IdAccess, { kind: 'admin' }));
		assert.notOk(is(IdAccess, { kind: 'bound' }));
		assert.notOk(is(IdAccess, { kind: 'view', grain: 'account' }));
		assert.notOk(is(IdAccess, { kind: 'refused' }));
	});
});
