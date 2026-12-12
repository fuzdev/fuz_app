/**
 * A fake `PresenceRpc` for the presence client tests: each verb call waits
 * until the test answers it, and the connection is an object the test swaps.
 *
 * @module
 */

import { assert } from 'vitest';

import type { JsonrpcErrorObject } from '#lib/http/jsonrpc.ts';
import { jsonrpc_error_messages } from '#lib/http/jsonrpc_errors.ts';
import type {
	PresenceSetIdsOutput,
	PresenceSnapshot,
	PresenceWatchOutput
} from '#lib/actions/presence_action_specs.ts';
import type { PresenceRpc } from '#lib/actions/presence_rpc.ts';
import type { WsRpcResult } from '#lib/actions/ws_request_rpc.ts';

export type FakePresenceMethod = keyof Omit<PresenceRpc, 'connection'>;

export interface FakePresenceCall {
	method: FakePresenceMethod;
	set_ids: Array<string>;
	input: Record<string, unknown>;
	resolve: (result: WsRpcResult<unknown>) => void;
	/** Answer as the server does for a caller allowed every set named. */
	answer_all: () => void;
}

export interface FakePresenceRpc {
	rpc: PresenceRpc;
	/** Calls not yet answered, oldest first. */
	readonly calls: Array<FakePresenceCall>;
	/** Every call made, as `method: set_ids`, in order. */
	readonly sent: Array<string>;
	/** Take the oldest call, asserting its method. */
	take: (method: FakePresenceMethod) => FakePresenceCall;
	/** A fresh connection (a socket that opened), or `null` (closed). */
	set_connection: (connection: object | null) => void;
}

/** A watch's answer for `set_ids`, each set's snapshot empty unless `snapshots` names it. */
export const watched = (
	set_ids: Array<string>,
	snapshots: Array<PresenceSnapshot> = []
): WsRpcResult<PresenceWatchOutput> => ({
	ok: true,
	value: {
		snapshots: set_ids.map(
			(set_id) => snapshots.find((s) => s.set_id === set_id) ?? { set_id, seq: 0, members: [] }
		)
	}
});

/** A hold's, unwatch's, or release's answer naming `set_ids`. */
export const named = (set_ids: Array<string>): WsRpcResult<PresenceSetIdsOutput> => ({
	ok: true,
	value: { set_ids }
});

export const refusal = (reason: string): { ok: false; error: JsonrpcErrorObject } => ({
	ok: false,
	error: jsonrpc_error_messages.conflict(reason, { reason })
});

export const rate_limited = (): { ok: false; error: JsonrpcErrorObject } => ({
	ok: false,
	error: jsonrpc_error_messages.rate_limited()
});

export const create_fake_presence_rpc = (): FakePresenceRpc => {
	const calls: Array<FakePresenceCall> = [];
	const sent: Array<string> = [];
	let connection: object | null = {};
	const call =
		(method: FakePresenceMethod) =>
		(input: unknown): Promise<WsRpcResult<any>> =>
			new Promise((resolve) => {
				const record = input as Record<string, unknown>;
				const set_ids = record.set_ids as Array<string>;
				sent.push(`${method}: ${set_ids.join(',')}`);
				calls.push({
					method,
					set_ids,
					input: record,
					resolve,
					answer_all: () => resolve(method === 'presence_watch' ? watched(set_ids) : named(set_ids))
				});
			});
	const rpc: PresenceRpc = {
		presence_watch: call('presence_watch'),
		presence_unwatch: call('presence_unwatch'),
		presence_hold: call('presence_hold'),
		presence_release: call('presence_release'),
		get connection() {
			return connection;
		}
	};
	return {
		rpc,
		calls,
		sent,
		take: (method) => {
			const next = calls.shift();
			assert.ok(next, `expected a ${method} call, got none`);
			assert.strictEqual(next.method, method);
			return next;
		},
		set_connection: (c) => {
			connection = c;
		}
	};
};
