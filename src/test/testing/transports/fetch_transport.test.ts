/**
 * Tests for `testing/transports/fetch_transport.ts` — the cookie jar the
 * cross-process suites thread their sessions through.
 *
 * @module
 */

import { afterEach, assert, describe, test, vi } from 'vitest';

import { create_fetch_transport } from '#lib/testing/transports/fetch_transport.ts';

const BASE_URL = 'http://localhost:1';

/** Stub `fetch` to answer each call with the next `Set-Cookie` list, recording the `Cookie` sent. */
const stub_fetch = (responses: Array<Array<string>>): Array<string | null> => {
	const sent: Array<string | null> = [];
	vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => {
		sent.push(new Headers(init?.headers).get('cookie'));
		const headers = new Headers();
		for (const set_cookie of responses.shift() ?? []) headers.append('set-cookie', set_cookie);
		return Promise.resolve(new Response(null, { headers }));
	});
	return sent;
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe('create_fetch_transport cookie jar', () => {
	test('a set cookie is kept and re-sent; a later one of its name replaces it', async () => {
		const sent = stub_fetch([['s=one; Path=/; Max-Age=60'], ['s=two; Path=/'], []]);
		const transport = create_fetch_transport({ base_url: BASE_URL });
		await transport('/a', {});
		await transport('/b', {});
		await transport('/c', {});
		assert.deepStrictEqual(sent, [null, 's=one', 's=two']);
		assert.deepStrictEqual(transport.cookies(), ['s=two']);
	});

	test('a cookie cleared with Max-Age=0 is dropped, not kept as an empty value', async () => {
		const sent = stub_fetch([
			['s=one; Path=/; Max-Age=60', 'other=1'],
			['s=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0'],
			[]
		]);
		const transport = create_fetch_transport({ base_url: BASE_URL });
		await transport('/login', {});
		await transport('/logout', {});
		await transport('/after', {});
		// an empty `s=` re-sent would read as an invalid session cookie
		assert.deepStrictEqual(sent, [null, 's=one; other=1', 'other=1']);
		assert.deepStrictEqual(transport.cookies(), ['other=1']);
	});

	test('a clear then a set in one response leaves the new cookie', async () => {
		const sent = stub_fetch([['s=; Max-Age=0', 's=fresh; Max-Age=60'], []]);
		const transport = create_fetch_transport({
			base_url: BASE_URL,
			initial_cookies: ['s=stale']
		});
		await transport('/login', {});
		await transport('/after', {});
		assert.deepStrictEqual(sent, ['s=stale', 's=fresh']);
	});

	const kept: Array<[label: string, set_cookie: string]> = [
		['a positive Max-Age', 's=v; Max-Age=1'],
		['no Max-Age', 's=v; Path=/'],
		['a Max-Age that is no integer', 's=v; Max-Age=soon'],
		['an empty value with no Max-Age', 's=; Path=/'],
		['a clear overridden by a later Max-Age', 's=v; Max-Age=0; Max-Age=60'],
		['a Max-Age with text after its digits', 's=v; Max-Age=0=1']
	];
	test.each(kept)('%s keeps the cookie', async (_label, set_cookie) => {
		stub_fetch([[set_cookie]]);
		const transport = create_fetch_transport({ base_url: BASE_URL });
		await transport('/a', {});
		assert.strictEqual(transport.cookies().length, 1);
	});

	test.each([
		's=v; Max-Age=0',
		's=v; max-age=0',
		's=v; Path=/; MAX-AGE = -1',
		's=v; Max-Age=-0',
		's=v; Max-Age=60; Max-Age=00',
		's=v; Max-Age=60; Max-Age=soon; Max-Age=0'
	])('%s deletes the cookie', async (set_cookie) => {
		stub_fetch([[set_cookie]]);
		const transport = create_fetch_transport({
			base_url: BASE_URL,
			initial_cookies: ['s=old', 'other=1']
		});
		await transport('/a', {});
		assert.deepStrictEqual(transport.cookies(), ['other=1']);
	});
});

describe('create_fetch_transport credential guard', () => {
	const jarred = () =>
		create_fetch_transport({ base_url: BASE_URL, initial_cookies: ['s=keeper'] });

	test('a credential header named in any case or input form, with no Cookie, throws while the jar holds a cookie', async () => {
		const sent = stub_fetch([]);
		const transport = jarred();
		for (const headers of [
			{ Authorization: 'Bearer dead' },
			{ authorization: 'Bearer dead' },
			{ 'x-daemon-token': 'dead' },
			{ 'X-DAEMON-TOKEN': 'dead' },
			[['AUTHORIZATION', 'Bearer dead']] as Array<[string, string]>,
			new Headers({ 'X-Daemon-Token': 'dead' }),
			{ authorization: '' }
		] as Array<HeadersInit>) {
			let message = '';
			try {
				await transport('/api/x', { headers });
			} catch (e) {
				message = String(e);
			}
			assert.include(message, 'names its own credential', JSON.stringify(headers));
		}
		assert.deepStrictEqual(sent, [], 'no request reached the wire');
	});

	test('a named Cookie, or an empty jar, sends the credential', async () => {
		const sent = stub_fetch([[], [], []]);
		await jarred()('/api/x', { headers: { authorization: 'Bearer t', cookie: 's=other' } });
		await jarred()('/api/x', { headers: { authorization: 'Bearer t', cookie: '' } });
		await create_fetch_transport({ base_url: BASE_URL })('/api/x', {
			headers: { authorization: 'Bearer t' }
		});
		assert.deepStrictEqual(sent, ['s=other', '', null]);
	});

	test('a jar filled by a response makes the next credentialed request throw', async () => {
		stub_fetch([['s=late; Max-Age=60'], []]);
		const transport = create_fetch_transport({ base_url: BASE_URL });
		await transport('/api/login', {});
		let threw = false;
		try {
			await transport('/api/x', { headers: { 'X-Daemon-Token': 't' } });
		} catch {
			threw = true;
		}
		assert.ok(threw);
	});
});
