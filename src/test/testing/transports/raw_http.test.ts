import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

import { afterEach, assert, describe, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';

import {
	raw_http_count_responses,
	raw_http_exchange,
	raw_http_first_status,
	raw_http_header_values,
	raw_http_parse_response,
	raw_http_request,
	raw_http_send,
	raw_http_send_head
} from '#lib/testing/transports/raw_http.ts';

const RESPONSE_413 =
	'HTTP/1.1 413 Payload Too Large\r\n' +
	'Content-Type: application/json\r\n' +
	'Content-Length: 29\r\n' +
	'\r\n' +
	'{"error":"payload_too_large"}';

describe('raw_http_parse_response', () => {
	test('parses a Content-Length response', () => {
		const response = raw_http_parse_response(RESPONSE_413);
		assert.ok(response);
		assert.strictEqual(response.status, 413);
		assert.strictEqual(response.headers['content-type'], 'application/json');
		assert.strictEqual(response.body, '{"error":"payload_too_large"}');
	});

	test('stops the body at Content-Length, leaving a pipelined response behind', () => {
		const response = raw_http_parse_response(RESPONSE_413 + RESPONSE_413);
		assert.strictEqual(response?.body, '{"error":"payload_too_large"}');
	});

	test('answers null until the head is whole', () => {
		assert.strictEqual(raw_http_parse_response(''), null);
		assert.strictEqual(raw_http_parse_response('HTTP/1.1 413 Payload Too Large\r\nContent-'), null);
	});

	test('answers null until the declared body has arrived', () => {
		assert.strictEqual(raw_http_parse_response(RESPONSE_413.slice(0, -1)), null);
	});

	test('answers null for bytes that are not a response', () => {
		assert.strictEqual(raw_http_parse_response('GET / HTTP/1.1\r\nHost: a\r\n\r\n'), null);
	});

	test('decodes a chunked body once its terminating chunk has arrived', () => {
		const head = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: Chunked\r\n\r\n';
		const chunks = '5\r\nhello\r\n6;ext=1\r\n world\r\n';
		assert.strictEqual(raw_http_parse_response(head + chunks), null);
		assert.strictEqual(raw_http_parse_response(head + chunks + '0\r\n'), null);
		assert.strictEqual(raw_http_parse_response(head + chunks + '0\r\n\r\n')?.body, 'hello world');
	});

	test('answers null for a malformed chunk size', () => {
		const head = 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n';
		for (const size of ['-6', '', 'x']) {
			assert.strictEqual(raw_http_parse_response(`${head}${size}\r\nhello\r\n0\r\n\r\n`), null);
		}
	});

	test('takes what followed the head as the body when nothing frames it', () => {
		const response = raw_http_parse_response('HTTP/1.0 200 OK\r\nX-A: 1\r\n\r\npartial');
		assert.ok(response);
		assert.strictEqual(response.status, 200);
		assert.strictEqual(response.body, 'partial');
	});

	test('a status that carries no body is whole at its head, whatever its framing headers say', () => {
		for (const status of ['101 Switching Protocols', '204 No Content', '304 Not Modified']) {
			const response = raw_http_parse_response(`HTTP/1.1 ${status}\r\nContent-Length: 5\r\n\r\n`);
			assert.ok(response);
			assert.strictEqual(response.status, Number(status.slice(0, 3)));
			assert.strictEqual(response.body, '');
		}
	});
});

describe('raw_http_request', () => {
	test('writes the request line, Host, the lines in order, and the blank line', () => {
		assert.strictEqual(
			raw_http_request({
				method: 'GET',
				path: '/api/x',
				host: 'localhost:1',
				header_lines: ['Cookie: a=1', 'Cookie: b=2', 'Connection: close']
			}),
			'GET /api/x HTTP/1.1\r\nHost: localhost:1\r\nCookie: a=1\r\nCookie: b=2\r\nConnection: close\r\n\r\n'
		);
	});

	test('a body gets its Content-Length after the lines; an empty one a zero', () => {
		assert.strictEqual(
			raw_http_request({
				method: 'POST',
				path: '/p',
				host: 'h',
				header_lines: ['Content-Type: application/json'],
				body: '{"a":1}'
			}),
			'POST /p HTTP/1.1\r\nHost: h\r\nContent-Type: application/json\r\nContent-Length: 7\r\n\r\n{"a":1}'
		);
		assert.strictEqual(
			raw_http_request({ method: 'POST', path: '/p', host: 'h', header_lines: [], body: '' }),
			'POST /p HTTP/1.1\r\nHost: h\r\nContent-Length: 0\r\n\r\n'
		);
	});
});

describe('raw_http_header_values', () => {
	const RESPONSE =
		'HTTP/1.1 200 OK\r\n' +
		'Set-Cookie: s=; Max-Age=0\r\n' +
		'content-type: application/json\r\n' +
		'set-cookie:  s=new; Max-Age=60 \r\n' +
		'Content-Length: 22\r\n' +
		'\r\n' +
		'Set-Cookie: in-a-body\n';

	test('every value of the header, in order, whatever the name case', () => {
		assert.deepStrictEqual(raw_http_header_values(RESPONSE, 'set-cookie'), [
			's=; Max-Age=0',
			's=new; Max-Age=60'
		]);
		assert.deepStrictEqual(raw_http_header_values(RESPONSE, 'Content-Type'), ['application/json']);
	});

	test('nothing from the body, an absent header, or an incomplete head', () => {
		assert.deepStrictEqual(raw_http_header_values(RESPONSE, 'x-absent'), []);
		assert.deepStrictEqual(
			raw_http_header_values('HTTP/1.1 200 OK\r\nSet-Cookie: a=1\r\n', 'set-cookie'),
			[]
		);
	});
});

describe('raw_http_count_responses / raw_http_first_status', () => {
	test('counts a response concatenated straight after a body', () => {
		assert.strictEqual(raw_http_count_responses(''), 0);
		assert.strictEqual(raw_http_count_responses(RESPONSE_413), 1);
		assert.strictEqual(raw_http_count_responses(RESPONSE_413 + 'HTTP/1.0 200 OK\r\n\r\n'), 2);
	});

	test('reads the first status, or null when there is none', () => {
		assert.strictEqual(raw_http_first_status(''), null);
		assert.strictEqual(raw_http_first_status(RESPONSE_413 + 'HTTP/1.1 200 OK\r\n\r\n'), 413);
	});
});

/** A raw TCP server per test, closed after it. */
let server: Server | undefined;
const sockets: Array<Socket> = [];

/** Listen on a free loopback port with `on_data` handling each socket's first bytes. */
const listen = (on_data: (socket: Socket, data: string) => void): Promise<string> =>
	new Promise((resolve) => {
		server = createServer((socket) => {
			sockets.push(socket);
			socket.setEncoding('latin1');
			socket.on('error', () => {});
			socket.once('data', (data: string) => on_data(socket, data));
		});
		server.listen(0, '127.0.0.1', () => {
			resolve(`http://127.0.0.1:${(server!.address() as AddressInfo).port}`);
		});
	});

afterEach(async () => {
	for (const socket of sockets.splice(0)) socket.destroy();
	await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
	server = undefined;
});

describe('raw_http_exchange', () => {
	test('sends the bytes as given and reads until the server closes', async () => {
		let seen = '';
		const base_url = await listen((socket, data) => {
			seen = data;
			socket.end(RESPONSE_413);
		});
		const request = 'POST /x HTTP/1.1\r\nHost: a\r\nContent-Length: 5\r\n\r\n';
		const exchange = await raw_http_exchange(base_url, request, { read_timeout_ms: 2000 });
		assert.strictEqual(seen, request);
		assert.strictEqual(exchange.received, RESPONSE_413);
		assert.strictEqual(exchange.closed_by_server, true);
	});

	test('gives up at the read timeout when the server neither answers nor closes', async () => {
		const base_url = await listen(() => {});
		const exchange = await raw_http_exchange(base_url, 'GET / HTTP/1.1\r\n\r\n', {
			read_timeout_ms: 50
		});
		assert.deepEqual(exchange, { received: '', closed_by_server: false });
	});
});

describe('raw_http_send', () => {
	const GET = 'GET /x HTTP/1.1\r\nHost: a\r\n\r\n';

	test('sends the bytes as given and parses the response, on a connection the server keeps', async () => {
		let seen = '';
		const base_url = await listen((socket, data) => {
			seen = data;
			socket.write(RESPONSE_413);
		});
		const answer = await raw_http_send(base_url, GET, { read_timeout_ms: 5000 });
		assert.strictEqual(seen, GET);
		assert.deepStrictEqual(answer, {
			status: 413,
			headers: { 'content-type': 'application/json', 'content-length': '29' },
			body: '{"error":"payload_too_large"}',
			received: RESPONSE_413
		});
	});

	test('keeps reading a response that arrives in pieces', async () => {
		const base_url = await listen((socket) => {
			socket.write(RESPONSE_413.slice(0, 40));
			setTimeout(() => socket.write(RESPONSE_413.slice(40)), 30);
		});
		const answer = await raw_http_send(base_url, GET, { read_timeout_ms: 5000 });
		assert.strictEqual(answer.received, RESPONSE_413);
	});

	test('a response nothing frames, cut off by a reset, is not whole', async () => {
		const base_url = await listen((socket) => {
			socket.write('HTTP/1.1 200 OK\r\n\r\npart');
			setTimeout(() => socket.resetAndDestroy(), 30);
		});
		await assert_rejects(
			() => raw_http_send(base_url, GET),
			/the server reset the connection first\. Received: HTTP\/1\.1 200/
		);
	});

	test('reads a response nothing frames to the close', async () => {
		const base_url = await listen((socket) => {
			socket.write('HTTP/1.1 200 OK\r\n\r\nfirst ');
			setTimeout(() => socket.end('second'), 30);
		});
		assert.strictEqual((await raw_http_send(base_url, GET)).body, 'first second');
	});

	test('a response nothing frames, on a connection left open, is never whole', async () => {
		const base_url = await listen((socket) => socket.write('HTTP/1.1 200 OK\r\n\r\nfirst '));
		await assert_rejects(
			() => raw_http_send(base_url, GET, { read_timeout_ms: 50 }),
			/none arrived within 50ms.*Received: HTTP\/1\.1 200 OK/
		);
	});

	test('takes the answer to a HEAD as whole at its head', async () => {
		const base_url = await listen((socket) =>
			socket.write('HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\n')
		);
		const answer = await raw_http_send(base_url, 'HEAD /x HTTP/1.1\r\nHost: a\r\n\r\n', {
			read_timeout_ms: 5000
		});
		assert.strictEqual(answer.status, 200);
		assert.strictEqual(answer.body, '');
	});

	test('names the request and what came when no whole response does', async () => {
		const silent = await listen(() => {});
		await assert_rejects(
			() => raw_http_send(silent, GET, { read_timeout_ms: 50 }),
			/^expected a whole response to `GET \/x HTTP\/1\.1`: none arrived within 50ms.*Received: nothing$/
		);
	});

	test('names a close before any response, and one partway through', async () => {
		let answer = '';
		const base_url = await listen((socket) => socket.end(answer));
		await assert_rejects(
			() => raw_http_send(base_url, GET),
			/connection refused or closed before any response/
		);
		answer = RESPONSE_413.slice(0, -1);
		await assert_rejects(
			() => raw_http_send(base_url, GET),
			/the server closed the connection first\. Received: HTTP\/1\.1 413/
		);
	});
});

describe('raw_http_send_head', () => {
	test('sends the head alone and reads the response on a connection the server keeps', async () => {
		let seen = '';
		const base_url = await listen((socket, data) => {
			seen = data;
			socket.write(RESPONSE_413);
		});
		const response = await raw_http_send_head(base_url, {
			method: 'PATCH',
			path: '/x',
			headers: { origin: 'http://a' },
			content_length: 9
		});
		assert.strictEqual(
			seen,
			`PATCH /x HTTP/1.1\r\nHost: ${new URL(base_url).host}\r\norigin: http://a\r\n` +
				'Content-Length: 9\r\n\r\n'
		);
		assert.strictEqual(response.status, 413);
		assert.strictEqual(response.body, '{"error":"payload_too_large"}');
	});

	test('defaults to POST', async () => {
		let seen = '';
		const base_url = await listen((socket, data) => {
			seen = data;
			socket.write(RESPONSE_413);
		});
		await raw_http_send_head(base_url, { path: '/x', headers: {}, content_length: 1 });
		assert.ok(seen.startsWith('POST /x HTTP/1.1\r\n'), seen);
	});

	test("sends the given host in place of the base URL's", async () => {
		let seen = '';
		const base_url = await listen((socket, data) => {
			seen = data;
			socket.write(RESPONSE_413);
		});
		await raw_http_send_head(base_url, {
			path: '/x',
			headers: {},
			content_length: 0,
			host: 'other.invalid'
		});
		assert.strictEqual(
			seen,
			'POST /x HTTP/1.1\r\nHost: other.invalid\r\nContent-Length: 0\r\n\r\n'
		);
	});

	test('throws when no whole response arrives in time', async () => {
		const base_url = await listen(() => {});
		await assert_rejects(
			() =>
				raw_http_send_head(base_url, {
					path: '/x',
					headers: {},
					content_length: 1,
					read_timeout_ms: 50
				}),
			/none arrived within 50ms/
		);
	});

	test('throws when the server closes without answering', async () => {
		const base_url = await listen((socket) => socket.end());
		await assert_rejects(
			() => raw_http_send_head(base_url, { path: '/x', headers: {}, content_length: 1 }),
			/connection refused or closed before any response/
		);
	});

	test('throws, quoting what arrived, when the server closes partway through a response', async () => {
		const base_url = await listen((socket) => socket.end('HTTP/1.1 413 Payload Too Large\r\n'));
		await assert_rejects(
			() => raw_http_send_head(base_url, { path: '/x', headers: {}, content_length: 1 }),
			/the server closed the connection first\. Received: HTTP\/1\.1 413/
		);
	});

	test('throws a refused-or-closed error when nothing is listening', async () => {
		await assert_rejects(
			() =>
				raw_http_send_head('http://127.0.0.1:1', { path: '/x', headers: {}, content_length: 1 }),
			/connection refused or closed before any response/
		);
	});

	test('refuses a CR or LF in the host or a header name or value', async () => {
		const requests: Array<{ headers: Record<string, string>; host?: string }> = [
			{ headers: {}, host: 'a.invalid\r\nX-Smuggled: 1' },
			{ headers: { 'x-a\nb': '1' } },
			{ headers: { 'x-a': '1\r\n\r\nGET / HTTP/1.1' } }
		];
		for (const request of requests) {
			await assert_rejects(
				() =>
					raw_http_send_head('http://127.0.0.1:1', { path: '/x', content_length: 0, ...request }),
				/a CR or LF in a header name or value or the host/
			);
		}
	});

	test('refuses a Host or Content-Length in headers, in any casing', async () => {
		for (const name of ['Host', 'host', 'CONTENT-LENGTH', 'content-length']) {
			await assert_rejects(
				() =>
					raw_http_send_head('http://127.0.0.1:1', {
						path: '/x',
						headers: { [name]: '1' },
						content_length: 1
					}),
				new RegExp(`drop '${name}'`)
			);
		}
	});
});
