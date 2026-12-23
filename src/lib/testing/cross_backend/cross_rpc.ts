import '../assert_dev_env.ts';

/**
 * JSON-RPC calls for the cross-backend suites: `cross_rpc_call` sends one over a
 * `FetchTransport`, and `expect_output` parses a success `result` against the
 * verb's output schema.
 *
 * @module
 */

import { assert } from 'vitest';
import { type Schema, parse } from '@fuzdev/fuz_schema/schema.ts';

import { create_rpc_post_init } from '../rpc_helpers.ts';
import type { FetchTransport } from '../transports/fetch_transport.ts';

/** Minimal JSON-RPC envelope shape the suites read off responses. */
export interface RpcResult {
	/** The HTTP status the reply carried. */
	readonly status: number;
	/** Whether `status` is 2xx, not whether `error` is absent. */
	readonly ok: boolean;
	readonly result?: unknown;
	readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

/** How much of a non-envelope reply body `cross_rpc_call`'s error quotes. */
const BODY_HEAD_LENGTH = 200;

/**
 * POST a JSON-RPC call over a `FetchTransport` with the given auth headers.
 *
 * The reply's `result` and `error` aren't validated, unlike in `rpc_call`
 * (`testing/rpc_helpers.ts`), which throws on an invalid envelope.
 *
 * @param headers - auth and other headers, merged over the JSON defaults
 * @throws Error when the reply is not a JSON object — naming the method, the
 *   HTTP status and the head of the body, so a proxy page or a crash reads
 *   as what it is
 */
export const cross_rpc_call = async (
	transport: FetchTransport,
	path: string,
	method: string,
	params: unknown,
	headers: Record<string, string>
): Promise<RpcResult> => {
	const init = create_rpc_post_init(method, params);
	Object.assign(init.headers as Record<string, string>, headers);
	const res = await transport(path, init);
	const text = await res.text();
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		body = undefined;
	}
	if (body === null || typeof body !== 'object' || Array.isArray(body)) {
		throw new Error(
			`${method}: expected a JSON-RPC envelope, got status ${res.status} with body: ` +
				JSON.stringify(text.slice(0, BODY_HEAD_LENGTH))
		);
	}
	const envelope = body as { result?: unknown; error?: RpcResult['error'] };
	return { status: res.status, ok: res.ok, result: envelope.result, error: envelope.error };
};

/** Pull `error.data.reason` off an RPC error envelope (undefined if absent). */
export const error_reason = (r: RpcResult): unknown =>
	r.error && typeof r.error.data === 'object' && r.error.data !== null
		? (r.error.data as Record<string, unknown>).reason
		: undefined;

/**
 * Assert the call answered 2xx with a `result` that parses against the verb's
 * output schema, and return the parsed output.
 */
export const expect_output = <T>(r: RpcResult, schema: Schema<T, any>): T => {
	assert.ok(r.ok, `expected success, got ${JSON.stringify(r.error)}`);
	const parsed = parse(schema, r.result);
	assert.ok(
		parsed.ok,
		`result does not match output schema: ${
			parsed.ok ? '' : JSON.stringify(parsed.issues)
		} (got ${JSON.stringify(r.result)})`
	);
	return parsed.value;
};
