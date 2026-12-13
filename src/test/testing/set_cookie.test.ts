/**
 * Tests for `testing/set_cookie.ts` — the one `Set-Cookie` reader the test
 * helpers share, read as RFC 6265 §5.2 has a user agent read it.
 *
 * @module
 */

import { assert, describe, test } from 'vitest';

import {
	parse_set_cookie_line,
	set_cookie_attribute,
	set_cookie_max_age
} from '#lib/testing/set_cookie.ts';

const parse = (line: string) => {
	const cookie = parse_set_cookie_line(line);
	assert.ok(cookie, `parses: ${line}`);
	return cookie;
};

describe('parse_set_cookie_line', () => {
	test('the name-value pair is split at its first `=`, both halves trimmed', () => {
		const cookie = parse(' s = a=b ; Path=/');
		assert.strictEqual(cookie.name, 's');
		assert.strictEqual(cookie.value, 'a=b');
	});

	test('the attributes keep line order and duplicates, names lowercased, values trimmed', () => {
		assert.deepStrictEqual(parse('s=v; HttpOnly; PATH = /x ;; Max-Age=1; max-age=2').attributes, [
			{ name: 'httponly', value: '' },
			{ name: 'path', value: '/x' },
			{ name: 'max-age', value: '1' },
			{ name: 'max-age', value: '2' }
		]);
	});

	test.each(['s', '=v', ' =v; Path=/', 's; x=y', ''])('%j is ignored', (line) => {
		assert.isNull(parse_set_cookie_line(line));
	});
});

describe('set_cookie_attribute', () => {
	test('the last attribute of the name, in any case', () => {
		const cookie = parse('s=v; SameSite=Lax; samesite=Strict; Secure');
		assert.strictEqual(set_cookie_attribute(cookie, 'SameSite'), 'Strict');
		assert.strictEqual(set_cookie_attribute(cookie, 'secure'), '');
		assert.isUndefined(set_cookie_attribute(cookie, 'path'));
	});
});

describe('set_cookie_max_age', () => {
	const cases: Array<[line: string, expected: number | null]> = [
		['s=v', null],
		['s=v; Max-Age=60', 60],
		['s=v; max-age = 007', 7],
		['s=v; Max-Age=0', 0],
		['s=v; Max-Age=-0', 0],
		['s=v; Max-Age=-5', -5],
		['s=v; Max-Age=+5', null],
		['s=v; Max-Age=5s', null],
		['s=v; Max-Age=1e3', null],
		['s=v; Max-Age=-', null],
		['s=v; Max-Age=', null],
		['s=v; Max-Age=0=1', null],
		['s=v; Max-Age=0; Max-Age=60', 60],
		['s=v; Max-Age=60; Max-Age=soon', 60]
	];
	test.each(cases)('%s reads %s', (line, expected) => {
		assert.strictEqual(set_cookie_max_age(parse(line)), expected);
	});
});
