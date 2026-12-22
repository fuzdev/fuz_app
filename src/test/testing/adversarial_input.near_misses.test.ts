/**
 * The values `generate_input_test_cases` derives one edit from a valid one: a
 * UUID's permissive spellings, a pattern's near-misses, an array with one bad
 * item, a null on an optional field, and an undeclared `acting`. Each table is
 * exact, so a value the schema accepts showing up fails as one that went
 * missing does.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import * as s from '@fuzdev/fuz_schema/schema.ts';

import {
	generate_input_test_cases,
	type InputTestCase
} from '#lib/testing/adversarial_input_cases.ts';
import { ApiTokenId } from '#lib/auth/api_token.ts';
import { ActingActor, FactHashSchema, Uuid } from '#lib/primitive_schemas.ts';

const NIL = '00000000-0000-0000-0000-000000000000';

const UUID_VIOLATIONS: Record<string, string> = {
	'malformed uuid': 'not-a-uuid',
	'uuid without hyphens': '3f8a1c2e12344abc9def0123456789ab',
	'braced uuid': '{3f8a1c2e-1234-4abc-9def-0123456789ab}',
	'urn uuid': 'urn:uuid:3f8a1c2e-1234-4abc-9def-0123456789ab',
	'uuid version nibble': '3f8a1c2e-1234-9abc-9def-0123456789ab',
	'uuid variant nibble': '3f8a1c2e-1234-4abc-cdef-0123456789ab'
};

/** The values of the cases labeled `<kind>: <field> (…)`, keyed by what the parentheses hold. */
const values_of = (
	cases: Array<InputTestCase>,
	kind: 'format' | 'item',
	field: string
): Record<string, unknown> => {
	const prefix = `${kind}: ${field} (`;
	return Object.fromEntries(
		cases
			.filter((c) => c.label.startsWith(prefix))
			.map((c) => [c.label.slice(prefix.length, -1), (c.body as Record<string, unknown>)[field]])
	);
};

const has = (cases: Array<InputTestCase>, label: string): boolean =>
	cases.some((c) => c.label === label);

describe('generate_input_test_cases — near-misses', () => {
	test('a uuid field, optional or not, gets every permissive spelling', () => {
		const cases = generate_input_test_cases(s.object({ id: Uuid, acting: ActingActor }));
		assert.deepEqual(values_of(cases, 'format', 'id'), UUID_VIOLATIONS);
		assert.deepEqual(values_of(cases, 'format', 'acting'), UUID_VIOLATIONS);
	});

	test('a fixed-length hex pattern gets its length either side and an uppercase digit', () => {
		const zeros = '0'.repeat(64);
		const cases = generate_input_test_cases(s.object({ hash: FactHashSchema }));
		assert.deepEqual(values_of(cases, 'format', 'hash'), {
			'pattern violation': "'; DROP TABLE --",
			empty: '',
			'one character short': `blake3:${zeros.slice(1)}`,
			'one character long': `blake3:${zeros}0`,
			'first letter in the other case': `Blake3:${zeros.slice(1)}a`,
			'last letter in the other case': `blake3:${zeros.slice(1)}A`
		});
	});

	test('a case the class admits is no case', () => {
		const cases = generate_input_test_cases(s.object({ token_id: ApiTokenId }));
		assert.deepEqual(values_of(cases, 'format', 'token_id'), {
			'pattern violation': "'; DROP TABLE --",
			empty: '',
			'one character short': `tok_${'x'.repeat(11)}`,
			'one character long': `tok_${'x'.repeat(13)}`,
			'first letter in the other case': `Tok_${'x'.repeat(12)}`
		});
	});

	test('a pattern admitting every near-miss gets none', () => {
		const cases = generate_input_test_cases(
			s.object({ word: s.pipe(s.string, s.regex(/^[A-Za-z]*$/)) })
		);
		assert.deepEqual(values_of(cases, 'format', 'word'), {
			'pattern violation': "'; DROP TABLE --"
		});
	});

	test('a digit-only pattern gets no letter', () => {
		const cases = generate_input_test_cases(
			s.object({ code: s.pipe(s.string, s.regex(/^[0-9]{3}$/)) }),
			{ base: { code: '123' } }
		);
		assert.deepEqual(values_of(cases, 'format', 'code'), {
			'pattern violation': "'; DROP TABLE --",
			empty: '',
			'one character short': '12',
			'one character long': '1233'
		});
	});

	test('a near-miss splits no surrogate pair', () => {
		const cases = generate_input_test_cases(
			s.object({ mark: s.pipe(s.string, s.regex(/^a\u{1F600}{2}$/u)) }),
			{ base: { mark: 'a\u{1F600}\u{1F600}' } }
		);
		assert.strictEqual(values_of(cases, 'format', 'mark')['one character short'], 'a\u{1F600}');
	});

	test('a value a length boundary sends is not sent twice', () => {
		const cases = generate_input_test_cases(
			s.object({ name: s.pipe(s.string, s.regex(/^[a-d]*$/), s.min_length(4)) }),
			{ base: { name: 'abcd' } }
		);
		const values = cases
			.filter((c) => c.field === 'name')
			.map((c) => (c.body as Record<string, unknown>).name);
		assert.include(values, '');
		assert.include(values, 'abc');
		assert.strictEqual(new Set(values).size, values.length, JSON.stringify(values));
	});
});

describe('generate_input_test_cases — bad array items', () => {
	test('a bad item follows a valid one', () => {
		const cases = generate_input_test_cases(s.object({ ids: s.optional(s.array(Uuid)) }));
		assert.deepEqual(values_of(cases, 'item', 'ids'), {
			...Object.fromEntries(Object.entries(UUID_VIOLATIONS).map(([k, v]) => [k, [NIL, v]])),
			'number instead of string': [NIL, 42],
			null: [NIL, null]
		});
	});

	test('a full array has its last item replaced, so the count is not what refuses', () => {
		const cases = generate_input_test_cases(
			s.object({ ids: s.pipe(s.array(Uuid), s.min_length(2), s.max_length(2)) })
		);
		assert.deepEqual(values_of(cases, 'item', 'ids')['malformed uuid'], [NIL, 'not-a-uuid']);
	});

	test('an item no valid value can be generated for still gets the bad ones, alone', () => {
		const cases = generate_input_test_cases(
			s.object({ codes: s.array(s.pipe(s.string, s.regex(/^\d{3}$/))) })
		);
		assert.deepEqual(values_of(cases, 'item', 'codes'), {
			'pattern violation': ["'; DROP TABLE --"],
			'number instead of string': [42],
			null: [null]
		});
	});

	test('an array of unconstrained strings, and one whose item takes null, get no refused item', () => {
		const cases = generate_input_test_cases(
			s.object({ names: s.array(s.string), ids: s.array(s.nullable(Uuid)) })
		);
		assert.deepEqual(values_of(cases, 'item', 'names'), {});
		assert.notProperty(values_of(cases, 'item', 'ids'), 'null');
	});
});

describe('generate_input_test_cases — null and acting', () => {
	test('null goes to every field that refuses it', () => {
		const cases = generate_input_test_cases(
			s.object({
				required: s.string,
				optional: s.optional(s.string),
				defaulted: s.with_default(s.string, 'x'),
				nullable: s.optional(s.nullable(s.string))
			})
		);
		assert.deepEqual(
			cases.filter((c) => c.label.startsWith('null: ')).map((c) => c.field),
			['required', 'optional', 'defaulted']
		);
	});

	test('an undeclared acting is sent only where the input refuses it', () => {
		assert.ok(has(generate_input_test_cases(s.object({ a: s.string })), 'undeclared acting'));
		assert.notOk(
			has(generate_input_test_cases(s.object({ acting: ActingActor })), 'undeclared acting')
		);
		assert.notOk(
			has(generate_input_test_cases(s.loose_object({ a: s.string })), 'undeclared acting')
		);
	});
});
