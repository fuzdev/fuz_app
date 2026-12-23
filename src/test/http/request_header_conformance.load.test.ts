/**
 * The row shapes `load_request_header_conformance` refuses, over a stand-in
 * for the committed table's file.
 *
 * @module
 */

import { afterEach, assert, test, vi } from 'vitest';

import { load_request_header_conformance } from '#lib/testing/cross_backend/request_header_conformance.ts';

const file = vi.hoisted(() => ({ text: '' }));

vi.mock('node:fs', async (import_original) => ({
	...(await import_original<typeof import('node:fs')>()),
	readFileSync: () => file.text
}));

afterEach(() => {
	file.text = '';
});

/** Load a table of one row with these wire fields. */
const load_row = (fields: Record<string, unknown>): unknown => {
	const placeholder_names = [
		'cookie_name',
		'session_cookie',
		'api_token',
		'daemon_token',
		'host',
		'foreign_host',
		'origin',
		'foreign_origin'
	];
	file.text = JSON.stringify({
		unit_placeholders: Object.fromEntries(placeholder_names.map((name) => [name, name])),
		rows: [
			{
				name: 'a row',
				lines: [],
				read: { origin: 'absent', browser_context: false, host: 'absent', content_type: 'absent' },
				...fields
			}
		]
	});
	return load_request_header_conformance();
};

const SENT = { post: { authenticates: null }, upgrade: { authenticates: null } };
const REASON = { wire_reason: 'the runtime rewrites it' };

test('a row gives both wire outcomes, or a reason it is not sent', () => {
	load_row(SENT);
	load_row(REASON);
});

test('any other mix of outcomes and reason is refused, naming the row', () => {
	for (const fields of [
		{},
		{ post: SENT.post },
		{ upgrade: SENT.upgrade },
		{ post: SENT.post, ...REASON },
		{ ...SENT, ...REASON }
	]) {
		assert.throws(
			() => load_row(fields),
			/row 'a row': give both `post` and `upgrade`, or a `wire_reason` and neither/,
			JSON.stringify(fields)
		);
	}
});

test('runtime_refusals on a row the wire leg does not send is refused', () => {
	assert.throws(
		() => load_row({ ...REASON, runtime_refusals: ['empty_host'] }),
		/`runtime_refusals` on a row the wire leg doesn't send/
	);
});
