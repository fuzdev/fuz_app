/**
 * Tests for `to_request_error` and `to_request_error_from_response` — every
 * failure a request can throw, built as the transports and the throwing RPC
 * client build it, mapped to the `RequestError` a slot holds.
 *
 * @module
 */

import { describe, assert, test, vi, afterEach } from 'vitest';

import {
	ThrownRequestError,
	to_request_error,
	to_request_error_from_response,
	type RequestError
} from '#lib/ui/request_error.ts';
import { FrontendHttpTransport } from '#lib/actions/transports_http.ts';
import { to_rpc_call_error } from '#lib/actions/rpc_client.ts';
import {
	ERROR_CONNECTION_FAILED,
	JSONRPC_ERROR_CODES,
	jsonrpc_error_messages,
	jsonrpc_errors
} from '#lib/http/jsonrpc_errors.ts';
import { is_jsonrpc_error_response } from '#lib/http/jsonrpc_helpers.ts';
import type { JsonrpcErrorCode } from '#lib/http/jsonrpc.ts';
import { rpc_error } from '#lib/testing/stub_api.ts';
import { ERROR_ROLE_GRANT_OFFER_SELF_TARGET } from '#lib/auth/role_grant_offer_action_specs.ts';

afterEach(() => {
	vi.restoreAllMocks();
});

/**
 * What a `ThrowingApi` call throws after the HTTP transport answered with
 * `fetch` stubbed by `stub` — the production path from the wire to a slot.
 */
const thrown_through_http = async (stub: () => void): Promise<unknown> => {
	stub();
	const transport = new FrontendHttpTransport({
		url: '/api/rpc',
		lookup_action_spec: () => undefined
	});
	const response = await transport.send({ jsonrpc: '2.0', id: 'req-1', method: 'thing_do' });
	assert.ok(is_jsonrpc_error_response(response));
	return to_rpc_call_error(response.error);
};

const respond_with = (body: string, status: number, status_text = ''): (() => void) => {
	return () => {
		vi.spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response(body, { status, statusText: status_text })
		);
	};
};

const error_body = (code: number, message: string, data?: unknown): string =>
	JSON.stringify({ jsonrpc: '2.0', id: 'req-1', error: { code, message, data } });

describe('to_request_error over the HTTP transport', () => {
	test('a refusal keeps its reason as the code and its status', async () => {
		const e = await thrown_through_http(
			respond_with(
				error_body(JSONRPC_ERROR_CODES.forbidden, 'You cannot offer a role to yourself.', {
					reason: ERROR_ROLE_GRANT_OFFER_SELF_TARGET
				}),
				403
			)
		);
		assert.deepStrictEqual(to_request_error(e), {
			kind: 'response',
			status: 403,
			code: ERROR_ROLE_GRANT_OFFER_SELF_TARGET,
			message: 'You cannot offer a role to yourself.'
		});
	});

	test('an error with no reason takes its code name', async () => {
		const e = await thrown_through_http(
			respond_with(error_body(JSONRPC_ERROR_CODES.not_found, 'thing not found'), 404)
		);
		assert.deepStrictEqual(to_request_error(e), {
			kind: 'response',
			status: 404,
			code: 'not_found',
			message: 'thing not found'
		});
	});

	test('a rate limit carries its wait', async () => {
		const e = await thrown_through_http(
			respond_with(
				error_body(JSONRPC_ERROR_CODES.rate_limited, 'rate limited', { retry_after: 30 }),
				429
			)
		);
		assert.deepStrictEqual(to_request_error(e), { kind: 'rate_limited', retry_after: 30 });
	});

	test('a rate limit without a usable wait has none', async () => {
		for (const retry_after of [undefined, 0, -1, 'soon', Infinity]) {
			const e = to_rpc_call_error(
				jsonrpc_error_messages.rate_limited('rate limited', { retry_after })
			);
			assert.deepStrictEqual(to_request_error(e), { kind: 'rate_limited', retry_after: null });
		}
	});

	test('a network failure is a connection failure, not a server 500', async () => {
		const e = await thrown_through_http(() => {
			vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));
		});
		assert.deepStrictEqual(to_request_error(e), {
			kind: 'connection',
			message: 'Failed to fetch'
		});
	});

	test('a failed response without a JSON-RPC body keeps its status', async () => {
		const e = await thrown_through_http(
			respond_with('<html>bad gateway</html>', 502, 'Bad Gateway')
		);
		assert.deepStrictEqual(to_request_error(e), {
			kind: 'response',
			status: 502,
			code: null,
			message: 'HTTP error: 502 Bad Gateway'
		});
	});

	test('a mapped status without a body keeps the status, not the code made from it', async () => {
		const e = await thrown_through_http(respond_with('', 404));
		assert.deepStrictEqual(to_request_error(e), {
			kind: 'response',
			status: 404,
			code: null,
			message: 'HTTP error: 404'
		});
	});

	test('a server 500 is a response, not a connection failure', async () => {
		const e = await thrown_through_http(
			respond_with(error_body(JSONRPC_ERROR_CODES.internal_error, 'internal server error'), 500)
		);
		assert.deepStrictEqual(to_request_error(e), {
			kind: 'response',
			status: 500,
			code: 'internal_error',
			message: 'internal server error'
		});
	});
});

describe('to_request_error', () => {
	test('a ThrownJsonrpcError, as the WebSocket client rejects with', () => {
		assert.deepStrictEqual(
			to_request_error(jsonrpc_errors.service_unavailable('[socket] not connected')),
			{
				kind: 'response',
				status: 503,
				code: 'service_unavailable',
				message: '[socket] not connected'
			}
		);
	});

	test('the testing stub rejects as production does', () => {
		assert.deepStrictEqual(to_request_error(rpc_error('role_not_web_grantable')), {
			kind: 'response',
			status: 403,
			code: 'role_not_web_grantable',
			message: 'role_not_web_grantable'
		});
	});

	test('a consumer code has no name, and the status it registered or 500', () => {
		const e = to_rpc_call_error({ code: -32077 as JsonrpcErrorCode, message: 'provider down' });
		assert.deepStrictEqual(to_request_error(e), {
			kind: 'response',
			status: 500,
			code: null,
			message: 'provider down'
		});
	});

	test('a data.http_status out of range is ignored', () => {
		for (const http_status of [200, 600, 404.5, '502']) {
			const e = to_rpc_call_error({
				code: JSONRPC_ERROR_CODES.not_found,
				message: 'x',
				data: { http_status }
			});
			assert.strictEqual((to_request_error(e) as { status: number }).status, 404);
		}
	});

	test('a blank reason falls back to the code name', () => {
		const e = to_rpc_call_error({
			code: JSONRPC_ERROR_CODES.conflict,
			message: '',
			data: { reason: '' }
		});
		assert.deepStrictEqual(to_request_error(e), {
			kind: 'response',
			status: 409,
			code: 'conflict',
			message: null
		});
	});

	test('the connection marker wins over the code', () => {
		const e = to_rpc_call_error({
			code: JSONRPC_ERROR_CODES.internal_error,
			message: 'error sending request',
			data: { reason: ERROR_CONNECTION_FAILED }
		});
		assert.deepStrictEqual(to_request_error(e), {
			kind: 'connection',
			message: 'error sending request'
		});
	});

	test('a ThrownRequestError gives its RequestError as it is', () => {
		const request_error: RequestError = {
			kind: 'response',
			status: 413,
			code: 'payload_too_large',
			message: null
		};
		const e = new ThrownRequestError(request_error);
		assert.strictEqual(to_request_error(e), request_error);
		assert.strictEqual(e.message, 'HTTP 413: payload_too_large');
	});

	test('what fetch rejects with is a connection failure keeping its message', () => {
		assert.deepStrictEqual(to_request_error(new TypeError('NetworkError')), {
			kind: 'connection',
			message: 'NetworkError'
		});
		// `AbortError` and `TimeoutError` carry legacy numeric codes (20, 23)
		for (const name of ['AbortError', 'TimeoutError']) {
			assert.deepStrictEqual(to_request_error(new DOMException('gave up', name)), {
				kind: 'connection',
				message: 'gave up'
			});
		}
	});

	test('any other throw is unexpected, keeping its message', () => {
		assert.deepStrictEqual(to_request_error(new Error('a bug')), {
			kind: 'unexpected',
			message: 'a bug'
		});
		assert.deepStrictEqual(to_request_error(new SyntaxError('Unexpected token <')), {
			kind: 'unexpected',
			message: 'Unexpected token <'
		});
		assert.deepStrictEqual(to_request_error('weird'), { kind: 'unexpected', message: null });
		assert.deepStrictEqual(to_request_error(null), { kind: 'unexpected', message: null });
		assert.deepStrictEqual(to_request_error({ code: '403' }), {
			kind: 'unexpected',
			message: null
		});
	});

	test('a numeric code outside the JSON-RPC range is no JSON-RPC error', () => {
		// a `DOMException`'s legacy code (`DataCloneError` is 25)
		assert.deepStrictEqual(to_request_error(new DOMException('no clone', 'DataCloneError')), {
			kind: 'unexpected',
			message: 'no clone'
		});
		for (const code of [403, -1, -31999, -32769]) {
			assert.strictEqual(
				to_request_error(Object.assign(new Error('x'), { code })).kind,
				'unexpected'
			);
		}
		for (const code of [-32000, -32099, -32768]) {
			assert.strictEqual(
				to_request_error(Object.assign(new Error('x'), { code })).kind,
				'response'
			);
		}
	});

	test("a server's connection_failed reason is no client connection failure", () => {
		const e = to_rpc_call_error({
			code: JSONRPC_ERROR_CODES.forbidden,
			message: 'upstream refused',
			data: { reason: ERROR_CONNECTION_FAILED }
		});
		assert.deepStrictEqual(to_request_error(e), {
			kind: 'response',
			status: 403,
			code: ERROR_CONNECTION_FAILED,
			message: 'upstream refused'
		});
	});

	test('a ThrownRequestError from another copy of fuz_app is recognized by its brand', () => {
		const request_error: RequestError = { kind: 'connection', message: null };
		/** Another class, as a second copy's module defines it, with the realm-global brand. */
		class SecondCopyThrownRequestError extends Error {
			request_error = request_error;
		}
		Object.defineProperty(
			SecondCopyThrownRequestError.prototype,
			Symbol.for('@fuzdev/fuz_app/ThrownRequestError'),
			{ value: true }
		);
		assert.strictEqual(to_request_error(new SecondCopyThrownRequestError('x')), request_error);
	});
});

describe('to_request_error_from_response', () => {
	const json = (body: unknown, status: number): Response =>
		new Response(JSON.stringify(body), { status });

	test('the body error code and message, the message kept for a log', async () => {
		assert.deepStrictEqual(
			await to_request_error_from_response(
				json({ error: 'file_not_found', message: 'No file at that path.' }, 404)
			),
			{ kind: 'response', status: 404, code: 'file_not_found', message: 'No file at that path.' }
		);
	});

	test('a body with neither, or a non-JSON body, leaves the status', async () => {
		const expected: RequestError = { kind: 'response', status: 500, code: null, message: null };
		assert.deepStrictEqual(
			await to_request_error_from_response(json({ detail: 'oops' }, 500)),
			expected
		);
		assert.deepStrictEqual(
			await to_request_error_from_response(new Response('<html>500</html>', { status: 500 })),
			expected
		);
		assert.deepStrictEqual(await to_request_error_from_response(json(['error'], 500)), expected);
	});

	test('a non-string or blank code or message is none', async () => {
		for (const value of [42, '', null]) {
			assert.deepStrictEqual(
				await to_request_error_from_response(json({ error: value, message: value }, 409)),
				{ kind: 'response', status: 409, code: null, message: null }
			);
		}
	});

	test('a 429 is a rate limit with its wait', async () => {
		assert.deepStrictEqual(
			await to_request_error_from_response(
				json({ error: 'rate_limit_exceeded', retry_after: 90 }, 429)
			),
			{ kind: 'rate_limited', retry_after: 90 }
		);
		assert.deepStrictEqual(
			await to_request_error_from_response(new Response('', { status: 429 })),
			{ kind: 'rate_limited', retry_after: null }
		);
	});
});
