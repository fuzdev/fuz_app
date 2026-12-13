/**
 * The suite a name schema built on `name_schema.ts`'s grammar runs on one
 * corpus: each row's expected answer was frozen from the Zod copy of the
 * schema it replaced (`ZOD_ANSWERS`, in corpus order): the same verdict, the
 * same output, and the same wire issues, the message as the schema's custom
 * length or pattern message where Zod's was one. Two differences are
 * declared: a string both too long and outside the grammar gets the length
 * issue alone, where Zod added the grammar issue after it, and a value that
 * is no string gets fuz_schema's message.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';
import { is_schema, parse } from '@fuzdev/fuz_schema/schema.ts';
import { to_json_schema } from '@fuzdev/fuz_schema/json_schema.ts';

import { NAME_LENGTH_MAX, NAME_REGEX } from '#lib/auth/name_schema.ts';

import { outcome_of } from '../schema_test_helpers.ts';

/**
 * A refusal's issues as `[kind, expected, received, message]`, the message as
 * `'L'` (the length message), `'P'` (the pattern message) or `''` (the
 * library's default); `'accepted'` otherwise.
 */
export type NameAnswer =
	'accepted' | Array<[kind: string, expected: string, received: string, message: 'L' | 'P' | '']>;

/** Options for `describe_name_schema_tests`. */
export interface NameSchemaTestOptions {
	/** The `describe` title — the schema's name. */
	readonly name: string;
	readonly schema: Parameters<typeof parse>[0];
	readonly length_message: string;
	readonly pattern_message: string;
	/** The pattern message's text, pinned. */
	readonly pattern_message_text: string;
	/** A name of the grammar the corpus pads, prefixes and boxes. */
	readonly word: string;
	/** What one such name is, for the corpus's array row. */
	readonly noun: string;
	/** Rows of the schema's own, with the answers the Zod copy gave, after the two-letter row. */
	readonly named_rows: ReadonlyArray<[label: string, input: unknown, answer: NameAnswer]>;
}

/** Register the name-grammar suite for one schema. */
export const describe_name_schema_tests = (options: NameSchemaTestOptions): void => {
	const {
		name,
		schema,
		length_message,
		pattern_message,
		pattern_message_text,
		word,
		noun,
		named_rows
	} = options;

	/** Strings of the grammar and around it, and values that are no string. */
	const CORPUS: Array<[label: string, input: unknown]> = [
		['empty', ''],
		['one letter', 'a'],
		['one letter z', 'z'],
		['two letters', 'ab'],
		...named_rows.map(([label, input]): [string, unknown] => [label, input]),
		['inner underscore', 'a_b'],
		['inner underscores', 'a_b_c'],
		['double underscore', 'a__b'],
		['triple underscore', 'a___b'],
		['many underscores', 'a___________b'],
		['double underscore after single', 'a_b__c'],
		['double underscore leading', '__ab'],
		['double underscore trailing', 'ab__'],
		['at the cap', 'a'.repeat(NAME_LENGTH_MAX)],
		['at the cap with underscores', 'a_'.repeat(NAME_LENGTH_MAX / 2 - 1) + 'aa'],
		['at the cap with a run of underscores', 'a' + '_'.repeat(NAME_LENGTH_MAX - 2) + 'a'],
		['one past the cap with underscores', 'a_'.repeat(NAME_LENGTH_MAX / 2) + 'a'],
		['one past the cap', 'a'.repeat(NAME_LENGTH_MAX + 1)],
		['far past the cap', 'a'.repeat(1000)],
		['one past the cap, uppercase', 'A'.repeat(NAME_LENGTH_MAX + 1)],
		['one past the cap, leading underscore', '_' + 'a'.repeat(NAME_LENGTH_MAX)],
		['one past the cap, underscores', '_'.repeat(NAME_LENGTH_MAX + 1)],
		['at the cap, uppercase', 'A'.repeat(NAME_LENGTH_MAX)],
		['underscore', '_'],
		['two underscores', '__'],
		['leading underscore', `_${word}`],
		['trailing underscore', `${word}_`],
		['both underscores', `_${word}_`],
		['uppercase', 'A'],
		['capitalized', 'Admin'],
		['all caps', 'ADMIN'],
		['inner capital', 'adMin'],
		['trailing digit', `${word}2`],
		['leading digit', `2${word}`],
		['inner digit', 'a1b'],
		['digit', '1'],
		['hyphen', 'ad-min'],
		['dot', 'ad.min'],
		['inner space', 'ad min'],
		['leading space', ` ${word}`],
		['trailing space', `${word} `],
		['trailing newline', `${word}\n`],
		['leading newline', `\n${word}`],
		['inner newline', 'ad\nmin'],
		['trailing NUL', `${word}\u0000`],
		['zero-width space', 'ad​min'],
		['Cyrillic a', 'аdmin'],
		['fullwidth a', 'ａdmin'],
		['e acute', 'é'],
		['sharp s', 'ß'],
		['dotless i', 'admın'],
		['Kelvin sign', 'K'],
		['titlecase dz', 'ǅ'],
		['modifier apostrophe', 'ʼa'],
		['math bold a', '\u{1d41a}'],
		['astral past the cap', '\u{1d41a}'.repeat(33)],
		['lone surrogate', '\ud800'],
		['null', null],
		['undefined', undefined],
		['zero', 0],
		['number', 1],
		['NaN', NaN],
		['true', true],
		['bigint', 64n],
		['empty array', []],
		[`array of a ${noun}`, [word]],
		['empty object', {}],
		['object with length', { length: 1 }],
		// a boxed string, `new String` without the wrapper constructor
		['String object', Object(word)]
	];

	const ZOD_ANSWERS: Array<NameAnswer> = [
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		'accepted',
		'accepted',
		'accepted',
		...named_rows.map(([, , answer]) => answer),
		'accepted',
		'accepted',
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		'accepted',
		'accepted',
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['max_length', 'length <= 64', 'string', 'L']],
		[['max_length', 'length <= 64', 'string', 'L']],
		[['max_length', 'length <= 64', 'string', 'L']],
		[
			['max_length', 'length <= 64', 'string', 'L'],
			['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']
		],
		[
			['max_length', 'length <= 64', 'string', 'L'],
			['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']
		],
		[
			['max_length', 'length <= 64', 'string', 'L'],
			['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']
		],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[
			['max_length', 'length <= 64', 'string', 'L'],
			['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']
		],
		[['regex', '/^[a-z]+(?:_[a-z]+)*$/', 'string', 'P']],
		[['string', 'string', 'null', '']],
		[['string', 'string', 'undefined', '']],
		[['string', 'string', 'number', '']],
		[['string', 'string', 'number', '']],
		[['string', 'string', 'NaN', '']],
		[['string', 'string', 'boolean', '']],
		[['string', 'string', 'bigint', '']],
		[['string', 'string', 'array', '']],
		[['string', 'string', 'array', '']],
		[['string', 'string', 'object', '']],
		[['string', 'string', 'object', '']],
		[['string', 'string', 'object', '']]
	];

	describe(name, () => {
		test('is a fuz_schema schema', () => {
			assert.ok(is_schema(schema));
		});

		test('keeps the pattern message text', () => {
			assert.strictEqual(pattern_message, pattern_message_text);
		});

		test('gives every row the answer the Zod copy gave, but for the declared differences', () => {
			assert.strictEqual(ZOD_ANSWERS.length, CORPUS.length);
			let matched = 0;
			let custom = 0;
			let declared = 0;
			for (const [row, [label, input]] of CORPUS.entries()) {
				const answer = ZOD_ANSWERS[row]!;
				const fuz = outcome_of(schema, input);
				if (answer === 'accepted') {
					assert.ok(fuz.ok, label);
					assert.strictEqual(fuz.value, input, label);
					matched++;
					continue;
				}
				assert.ok(!fuz.ok, label);
				const too_long_off_grammar =
					typeof input === 'string' && input.length > NAME_LENGTH_MAX && !NAME_REGEX.test(input);
				// declared: a string too long and off the grammar gets the one length
				// issue, as fuz_schema's `pipe` stops at its first failing step
				const expected = too_long_off_grammar ? answer.slice(0, 1) : answer;
				if (too_long_off_grammar) {
					declared++;
					assert.deepStrictEqual(
						answer.map((i) => i[0]),
						['max_length', 'regex'],
						label
					);
				}
				assert.deepStrictEqual(
					fuz.issues.map((i) => [i.kind, i.expected, i.received]),
					expected.map((i) => i.slice(0, 3)),
					label
				);
				for (const [i, [, , received, message]] of expected.entries()) {
					const fuz_message = fuz.issues[i]!.message;
					if (message === 'L') {
						custom++;
						assert.strictEqual(fuz_message, length_message, label);
					} else if (message === 'P') {
						custom++;
						assert.strictEqual(fuz_message, pattern_message, label);
					} else {
						// declared: a value that is no string gets fuz_schema's message
						assert.notStrictEqual(typeof input, 'string', label);
						assert.strictEqual(fuz_message, `expected string, received ${received}`);
					}
				}
			}
			// the corpus reaches every branch
			assert.ok(matched >= 8, `${matched} matched`);
			assert.ok(custom >= 30, `${custom} custom messages`);
			assert.ok(declared >= 4, `${declared} too long and off the grammar`);
		});

		test('the length issue and the grammar issue carry their messages', () => {
			const long = parse(schema, 'a'.repeat(NAME_LENGTH_MAX + 1));
			assert.ok(!long.ok);
			assert.deepStrictEqual(
				long.issues.map((i) => [i.kind, i.expected, i.message]),
				[['max_length', `length <= ${NAME_LENGTH_MAX}`, length_message]]
			);
			const off = parse(schema, '_a');
			assert.ok(!off.ok);
			assert.deepStrictEqual(
				off.issues.map((i) => [i.kind, i.expected, i.message]),
				[['regex', String(NAME_REGEX), pattern_message]]
			);
			const both = parse(schema, 'A'.repeat(NAME_LENGTH_MAX + 1));
			assert.ok(!both.ok);
			assert.deepStrictEqual(
				both.issues.map((i) => i.kind),
				['max_length']
			);
		});

		test('its JSON Schema is the one the Zod copy wrote, byte for byte', () => {
			assert.strictEqual(
				JSON.stringify(to_json_schema(schema)),
				'{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"string","maxLength":64,"pattern":"^[a-z]+(?:_[a-z]+)*$"}'
			);
			assert.deepEqual<Record<string, unknown>>(to_json_schema(schema), {
				$schema: 'https://json-schema.org/draft/2020-12/schema',
				type: 'string',
				maxLength: NAME_LENGTH_MAX,
				pattern: NAME_REGEX.source
			});
		});
	});
};
