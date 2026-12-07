/**
 * Tests for `actions/peer_ping.ts` — the handler's refusals, each with the
 * code, message, and `data.reason` the Rust twin's `peer_ping.rs` answers
 * (its `*_MESSAGE` constants), the timeout clamp, and the responder's echo.
 *
 * @module
 */

import { describe, test, assert } from 'vitest';

import type { ActionContext } from '#lib/actions/action_types.ts';
import {
	PEER_PROTOCOL_VERSION,
	peer_ping_handler,
	peer_ping_responder
} from '#lib/actions/peer_ping.ts';
import {
	DEFAULT_PEER_REQUEST_TIMEOUT,
	type PeerRequestOutcome,
	type RequestClient
} from '#lib/actions/peer_request.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';

/** A context whose only seam is `request_client`, the one the handler reads. */
const ctx_with = (request_client: RequestClient | undefined): ActionContext =>
	({ request_client }) as unknown as ActionContext;

const answering =
	(outcome: PeerRequestOutcome): RequestClient =>
	async () =>
		outcome;

const refusal = async (
	ctx: ActionContext,
	input: Parameters<typeof peer_ping_handler>[0] = { nonce: 7 }
): Promise<ThrownJsonrpcError> => {
	try {
		await peer_ping_handler(input, ctx);
	} catch (e) {
		assert.instanceOf(e, ThrownJsonrpcError);
		return e;
	}
	assert.fail('expected a refusal');
};

const reason_of = (e: ThrownJsonrpcError): unknown => (e.data as { reason?: unknown }).reason;

describe('peer_ping_handler refusals, as the Rust twin answers them', () => {
	test('no return transport', async () => {
		const e = await refusal(ctx_with(undefined));
		assert.strictEqual(e.code, JSONRPC_ERROR_CODES.invalid_request);
		assert.strictEqual(e.message, 'peer/ping has no return transport');
		assert.strictEqual(reason_of(e), 'peer_no_transport');
	});

	for (const [kind, code, message, reason] of [
		['timeout', JSONRPC_ERROR_CODES.timeout, 'peer request timed out', 'peer_timeout'],
		[
			'connection_gone',
			JSONRPC_ERROR_CODES.service_unavailable,
			'peer connection gone',
			'peer_connection_gone'
		],
		[
			'too_many_in_flight',
			JSONRPC_ERROR_CODES.queue_overflow,
			'too many in-flight peer requests',
			'peer_too_many_in_flight'
		]
	] as const) {
		test(`a ${kind} transport failure`, async () => {
			const e = await refusal(ctx_with(answering({ ok: false, error: { kind } })));
			assert.strictEqual(e.code, code);
			assert.strictEqual(e.message, message);
			assert.strictEqual(reason_of(e), reason);
		});
	}

	test('a reply that fails validation', async () => {
		const e = await refusal(ctx_with(answering({ ok: true, value: { nonce: 'x' } })));
		assert.strictEqual(e.code, JSONRPC_ERROR_CODES.validation_error);
		assert.strictEqual(e.message, 'peer/ping reply failed validation');
		assert.strictEqual(reason_of(e), 'peer_ping_invalid_reply');
	});

	test('a reply echoing another nonce', async () => {
		const e = await refusal(
			ctx_with(
				answering({ ok: true, value: { nonce: 8, protocol_version: PEER_PROTOCOL_VERSION } })
			),
			{ nonce: 7 }
		);
		assert.strictEqual(e.code, JSONRPC_ERROR_CODES.validation_error);
		assert.strictEqual(e.message, 'peer/ping reply nonce mismatch');
		assert.strictEqual(reason_of(e), 'peer_ping_nonce_mismatch');
	});
});

describe('peer_ping_handler', () => {
	test('echoes the issued nonce and clamps the timeout down, never up', async () => {
		const seen: Array<number | undefined> = [];
		const echo: RequestClient = async (_method, params, options) => {
			seen.push(options?.timeout_ms);
			return {
				ok: true,
				value: {
					nonce: (params as { nonce: number }).nonce,
					protocol_version: PEER_PROTOCOL_VERSION
				}
			};
		};
		const ctx = ctx_with(echo);
		const reply = await peer_ping_handler({ nonce: 3, timeout_ms: 50 }, ctx);
		assert.deepStrictEqual(reply, { nonce: 3, protocol_version: PEER_PROTOCOL_VERSION });
		await peer_ping_handler({ nonce: 4, timeout_ms: DEFAULT_PEER_REQUEST_TIMEOUT * 10 }, ctx);
		await peer_ping_handler({ nonce: 5 }, ctx);
		assert.deepStrictEqual(seen, [50, DEFAULT_PEER_REQUEST_TIMEOUT, DEFAULT_PEER_REQUEST_TIMEOUT]);
	});
});

describe('peer_ping_responder', () => {
	test('echoes the request nonce', () => {
		assert.deepStrictEqual(peer_ping_responder({ nonce: 42 }), {
			nonce: 42,
			protocol_version: PEER_PROTOCOL_VERSION
		});
	});

	test('answers nonce 0 to a malformed request, which the server reads as a mismatch', () => {
		for (const params of [undefined, null, {}, { nonce: 'x' }]) {
			assert.deepStrictEqual(peer_ping_responder(params), {
				nonce: 0,
				protocol_version: PEER_PROTOCOL_VERSION
			});
		}
	});
});
