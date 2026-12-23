import '../assert_dev_env.ts';

/**
 * Cross-backend request-smuggling probe for connections the server must not
 * reuse: after a request whose body it left unread, or whose framing is
 * ambiguous, leftover body bytes could parse as the next request.
 *
 * Each probe writes its request and a pipelined `GET` to a raw socket in one
 * write, then counts the responses. The fixture transports can't pipeline and
 * there is no socket in-process, so the suite is cross-process only.
 *
 * - **An oversized `POST`** gets at most one response, so the `GET` was never
 *   served. Not "exactly the 413": a server that resets the connection can drop
 *   the 413 before the client reads it. `describe_body_size_cross_tests` pins
 *   the 413 itself.
 * - **`Content-Length` beside `Transfer-Encoding`** gets at most one response
 *   too, and the server must close the connection. The response's status is the
 *   implementation's: Node and Bun refuse the request with `400`, and hyper
 *   answers the chunked body.
 * - **The control**, two plain pipelined requests, gets both responses. Without
 *   it a server that never reuses a connection, or a matcher that undercounts,
 *   would pass the other two.
 *
 * What makes Node and Bun close after the 413 is in `http/body_limit.ts`, and
 * the runtime versions the suite needs are in `docs/security.md` §Body Size
 * Limiting.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import {
	raw_http_count_responses,
	raw_http_exchange,
	RAW_HTTP_READ_TIMEOUT_MS
} from '../transports/raw_http.ts';
import { SPINE_BODY_LIMIT_DEFAULT_BYTES, SPINE_RPC_PATH } from './spine_surface_constants.ts';

export interface BodySizeSmugglingCrossTestOptions {
	/** Base URL the spawned backend is reachable at (e.g. `http://localhost:1178`). */
	readonly base_url: string;
	/**
	 * RPC endpoint path to target.
	 *
	 * @default '/api/rpc'
	 */
	readonly rpc_path?: string;
	/**
	 * The backend's request-body cap on `rpc_path`, in bytes; the oversized
	 * `POST` declares a length past it.
	 *
	 * @default SPINE_BODY_LIMIT_DEFAULT_BYTES
	 */
	readonly rpc_max_body_bytes?: number;
}

export const describe_body_size_smuggling_cross_tests = (
	options: BodySizeSmugglingCrossTestOptions
): void => {
	const { base_url } = options;
	const rpc_path = options.rpc_path ?? SPINE_RPC_PATH;
	const host = new URL(base_url).host;

	describe('body-size limit — request-smuggling resistance', () => {
		test('control: two pipelined requests → ≥2 responses (connection reuse is real)', async () => {
			const two_requests =
				`GET ${rpc_path} HTTP/1.1\r\nHost: ${host}\r\n\r\n` +
				`GET ${rpc_path} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`;
			const { received: response } = await raw_http_exchange(base_url, two_requests, {
				read_timeout_ms: RAW_HTTP_READ_TIMEOUT_MS
			});
			const n = raw_http_count_responses(response);
			assert.ok(
				n >= 2,
				`expected ≥2 responses on one keep-alive connection (got ${n}); without ` +
					`connection reuse — or with an undercounting matcher — the smuggling ` +
					`assertion below is not a real signal. Raw head: ${response.slice(0, 120)}`
			);
		});

		test('oversized POST + pipelined GET → no request smuggled', async () => {
			const oversized_len = (options.rpc_max_body_bytes ?? SPINE_BODY_LIMIT_DEFAULT_BYTES) + 1024;
			const pipelined_get = `GET ${rpc_path} HTTP/1.1\r\nHost: ${host}\r\n\r\n`;
			const payload =
				`POST ${rpc_path} HTTP/1.1\r\n` +
				`Host: ${host}\r\n` +
				`Content-Type: application/json\r\n` +
				`Content-Length: ${oversized_len}\r\n` +
				`\r\n` +
				'x'.repeat(oversized_len) +
				pipelined_get;

			const { received: response } = await raw_http_exchange(base_url, payload, {
				read_timeout_ms: RAW_HTTP_READ_TIMEOUT_MS
			});
			const n = raw_http_count_responses(response);

			assert.ok(
				n <= 1,
				`expected at most one response (oversized reject closes the connection; the ` +
					`pipelined GET must not be reached). Saw ${n}. Raw head: ${response.slice(0, 120)}`
			);
		});

		// A request carrying both `Content-Length` and `Transfer-Encoding`, with
		// a GET pipelined behind it. The body is a small JSON-RPC envelope,
		// chunked and terminated, so a backend that frames on
		// `Transfer-Encoding` reads a whole request. `Content-Length` disagrees
		// with the chunked length in both cases: framing on it instead would
		// leave body bytes to be parsed as the next request.
		const envelope = JSON.stringify({ jsonrpc: '2.0', id: 'cl-te', method: 'heartbeat' });
		const chunked_envelope = `${envelope.length.toString(16)}\r\n${envelope}\r\n0\r\n\r\n`;
		const framing_cases: ReadonlyArray<readonly [name: string, framing_headers: string]> = [
			[
				'Content-Length ahead of Transfer-Encoding',
				`Content-Length: 5\r\nTransfer-Encoding: chunked\r\n`
			],
			[
				'Transfer-Encoding ahead of Content-Length',
				`Transfer-Encoding: chunked\r\nContent-Length: 5\r\n`
			]
		];
		for (const [name, framing_headers] of framing_cases) {
			test(`${name} + pipelined GET → connection closed, GET never served`, async () => {
				const payload =
					`POST ${rpc_path} HTTP/1.1\r\n` +
					`Host: ${host}\r\n` +
					`Content-Type: application/json\r\n` +
					framing_headers +
					`\r\n` +
					chunked_envelope +
					`GET ${rpc_path} HTTP/1.1\r\nHost: ${host}\r\n\r\n`;

				const { received, closed_by_server } = await raw_http_exchange(base_url, payload, {
					read_timeout_ms: RAW_HTTP_READ_TIMEOUT_MS
				});
				const n = raw_http_count_responses(received);
				assert.ok(
					n <= 1,
					`expected at most one response to a request carrying both Content-Length ` +
						`and Transfer-Encoding (the pipelined GET must not be served). Saw ${n}. ` +
						`Raw head: ${received.slice(0, 120)}`
				);
				assert.ok(
					closed_by_server,
					`expected the server to close the connection after a request carrying both ` +
						`Content-Length and Transfer-Encoding; it was still open after ` +
						`${RAW_HTTP_READ_TIMEOUT_MS}ms. Raw head: ${received.slice(0, 120)}`
				);
			});
		}
	});
};
