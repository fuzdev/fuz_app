import { describe, test, assert } from 'vitest';

import { split_label } from '#lib/ui/fuz_app_labels.ts';

describe('split_label', () => {
	test('splits the text around one slot', () => {
		assert.deepEqual(
			split_label(({ module }: { module: string }) => `from ${module}`, ['module']),
			[{ text: 'from ' }, { slot: 'module' }]
		);
	});

	test('returns the slots in the order the label puts them', () => {
		assert.deepEqual(
			split_label(({ a, b }: { a: string; b: string }) => `${b} then ${a}.`, ['a', 'b']),
			[{ slot: 'b' }, { text: ' then ' }, { slot: 'a' }, { text: '.' }]
		);
	});

	test('adjacent slots have no empty text between them', () => {
		assert.deepEqual(
			split_label(({ a, b }: { a: string; b: string }) => a + b, ['a', 'b']),
			[{ slot: 'a' }, { slot: 'b' }]
		);
	});

	test('a label with no slot in its text is all text', () => {
		assert.deepEqual(
			split_label((_: { a: string }) => 'nothing here', ['a']),
			[{ text: 'nothing here' }]
		);
	});

	test('a slot the label repeats comes back each time', () => {
		assert.deepEqual(
			split_label(({ a }: { a: string }) => `${a} and ${a}`, ['a']),
			[{ slot: 'a' }, { text: ' and ' }, { slot: 'a' }]
		);
	});

	test('a slot whose marker the label alters is left out', () => {
		const pieces = split_label(({ a }: { a: string }) => `x ${a.toUpperCase()} y`, ['a']);
		assert.ok(pieces.every((piece) => piece.slot === undefined));
	});
});
