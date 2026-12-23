import './assert_dev_env.ts';

/**
 * Frontend test doubles for the throwing RPC client (`ThrowingApi`, what
 * `create_frontend_rpc_client` hands out as `api`).
 *
 * @module
 */

import { to_rpc_call_error } from '../actions/rpc_client.ts';
import type { JsonrpcErrorCode, JsonrpcErrorObject } from '../http/jsonrpc.ts';
import { JSONRPC_ERROR_CODES } from '../http/jsonrpc_errors.ts';

/**
 * An API object holding only `methods`, typed as the whole API. Calling another
 * of the API's methods throws synchronously, naming it, and reading one doesn't throw.
 * Symbol keys, `then` and `toJSON` read `undefined`, so awaiting the stub
 * doesn't treat it as a thenable and `JSON.stringify` doesn't throw.
 */
export const create_stub_api = <TApi extends object>(methods: Partial<TApi>): TApi =>
	new Proxy<Record<string | symbol, unknown>>(methods, {
		get: (target, key) => {
			if (key in target) return target[key];
			if (typeof key !== 'string' || key === 'then' || key === 'toJSON') return undefined;
			return () => {
				throw new Error(`create_stub_api: unexpected call to '${key}' — stub it`);
			};
		}
	}) as TApi;

/**
 * The error a `ThrowingApi` call throws for a refusal carrying `reason` —
 * `code`, `message` and `data: {reason}` as `to_rpc_call_error` copies them
 * from the wire, so a catch block reading `err.data?.reason` or `err.code`
 * reads it here as in production.
 *
 * @param reason - the refusal's `data.reason`, also the message
 * @param code - the JSON-RPC code; pass the one the code under test reads
 */
export const rpc_error = (
	reason: string,
	code: JsonrpcErrorCode = JSONRPC_ERROR_CODES.forbidden
): Error & Pick<JsonrpcErrorObject, 'code' | 'data'> =>
	to_rpc_call_error({ code, message: reason, data: { reason } });
