import { assert, test } from 'vitest';

import { escape_unprintable } from '#lib/log_text.ts';

test('escape_unprintable writes each character that does not print as \\uXXXX', () => {
	for (const [text, escaped] of [
		['/a\nforged', '/a\\u000aforged'],
		['\u{1b}[31m', '\\u001b[31m'],
		['\u{7f}\u{9b}2J', '\\u007f\\u009b2J'],
		['\u{2028}\u{202e}\u{a0}\u{200b}', '\\u2028\\u202e\\u00a0\\u200b'],
		['\u{e0041}', '\\udb40\\udc41'],
		['\ud800', '\\ud800']
	] as const) {
		assert.strictEqual(escape_unprintable(text), escaped);
	}
});

test('escape_unprintable leaves text that prints as it is', () => {
	for (const text of ['', '/a b?c="d"\\', 'é 日本 👋 \u{ff9e}']) {
		assert.strictEqual(escape_unprintable(text), text);
	}
});
