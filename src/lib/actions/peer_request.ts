/**
 * Server→client peer requests (ActionPeer) — the request/response direction a
 * backend initiates to a connected WebSocket client and awaits a typed reply.
 *
 * `PendingPeerRequests` correlates replies with requests, and
 * `ConnectionRegistry.request_connection` does the sending, the same split as the
 * Rust `fuz_realtime::peer`.
 *
 * @module
 */

import type { Logger } from '@fuzdev/fuz_util/log.ts';
import type { Uuid } from '../primitive_schemas.ts';

import type {
	JsonrpcErrorObject,
	JsonrpcErrorResponse,
	JsonrpcRequestId,
	JsonrpcRequestParams,
	JsonrpcResponse,
	JsonrpcResult
} from '../http/jsonrpc.ts';
import { is_jsonrpc_error_response } from '../http/jsonrpc_helpers.ts';
import { parse_inbound_jsonrpc_error } from '../http/jsonrpc_errors.ts';
import { PERIODIC_INTERVAL_MS_MAX } from '../periodic.ts';

/**
 * Default deadline (ms) for a server→client peer request before it resolves
 * `timeout`. Twin of the Rust spine's `DEFAULT_PEER_REQUEST_TIMEOUT`.
 */
export const DEFAULT_PEER_REQUEST_TIMEOUT = 10_000;

/**
 * Per-connection cap on concurrent in-flight server→client requests. A caller
 * past it gets `too_many_in_flight` instead of growing the pending map
 * unbounded. Twin of the Rust spine's
 * `DEFAULT_MAX_IN_FLIGHT_PEER_REQUESTS_PER_CONNECTION`.
 */
export const DEFAULT_MAX_IN_FLIGHT_PEER_REQUESTS_PER_CONNECTION = 256;

/**
 * Why a server→client peer request did not yield a client success reply.
 *
 * - `timeout` — the client did not answer within the deadline.
 * - `connection_gone` — the connection isn't registered or is still pending
 *   admission, it ended before a reply, or the request never went out: its
 *   `params` don't serialize, or the send wasn't accepted.
 * - `too_many_in_flight` — the per-connection in-flight cap was hit.
 * - `client_error` — the client answered with a JSON-RPC error; `error` is
 *   its envelope read by `parse_inbound_jsonrpc_error` (a base-set code, a
 *   string message, its `data` as sent), so the initiating handler can surface
 *   the client's own message and data.
 */
export type PeerRequestError =
	| { kind: 'timeout' }
	| { kind: 'connection_gone' }
	| { kind: 'too_many_in_flight' }
	| { kind: 'client_error'; error: JsonrpcErrorObject };

/** Outcome of a server→client peer request: the client's success `result`, or a `PeerRequestError`. */
export type PeerRequestOutcome =
	{ ok: true; value: JsonrpcResult } | { ok: false; error: PeerRequestError };

export interface PeerRequestOptions {
	/**
	 * Deadline (ms) before the request resolves `timeout`. Defaults to the
	 * registry's `default_timeout_ms` (`DEFAULT_PEER_REQUEST_TIMEOUT`). Capped at
	 * `PERIODIC_INTERVAL_MS_MAX`. Clamp an untrusted remote-supplied value
	 * **shorten-only**, so a client can't hold one of its connection's in-flight
	 * slots longer than the default — see `peer_ping_handler`.
	 */
	timeout_ms?: number;
}

/**
 * Initiate a JSON-RPC request to the connected client and await its reply — the
 * server→client direction of ActionPeer. A handler gets it as
 * `ActionContext.request_client`, which says when it is absent. Never throws:
 * each failure is a `PeerRequestError`.
 */
export type RequestClient = (
	method: string,
	params: JsonrpcRequestParams | undefined,
	options?: PeerRequestOptions
) => Promise<PeerRequestOutcome>;

/** A pending server→client request awaiting the client's reply. */
interface PendingPeerRequest {
	/** Resolves the `register` outcome promise with the settled outcome. */
	resolve: (outcome: PeerRequestOutcome) => void;
	/** Deadline timer — cleared on any settle (reply / drain / send failure). */
	timer: ReturnType<typeof setTimeout>;
}

export interface PendingPeerRequestsOptions {
	/**
	 * Per-connection in-flight cap.
	 *
	 * @default DEFAULT_MAX_IN_FLIGHT_PEER_REQUESTS_PER_CONNECTION
	 */
	max_in_flight_per_connection?: number;
	/**
	 * Deadline (ms) of a request that names none.
	 *
	 * @default DEFAULT_PEER_REQUEST_TIMEOUT
	 */
	default_timeout_ms?: number;
}

/**
 * Correlation registry for in-flight server→client requests, nested by
 * connection then by the server-issued request id.
 *
 * The per-connection nesting is the isolation boundary — a reply on connection B
 * can never settle a request issued on connection A (it lands in a different
 * inner map). An inner map is removed as soon as it empties, so an idle
 * connection holds no entry.
 * The registry never sends on the socket; the caller does the send between
 * `register` and the first `await`, and routes inbound replies back via
 * `resolve`.
 */
export class PendingPeerRequests {
	#pending: Map<Uuid, Map<JsonrpcRequestId, PendingPeerRequest>> = new Map();

	/**
	 * Monotonic counter for server-issued ids, serialized as `s{n}`. A client may
	 * send a request with the same id. Nothing collides, since only replies are
	 * looked up here.
	 */
	#next_id = 0;

	readonly #max_in_flight: number;
	readonly #default_timeout_ms: number;

	constructor(options?: PendingPeerRequestsOptions) {
		this.#max_in_flight =
			options?.max_in_flight_per_connection ?? DEFAULT_MAX_IN_FLIGHT_PEER_REQUESTS_PER_CONNECTION;
		this.#default_timeout_ms = options?.default_timeout_ms ?? DEFAULT_PEER_REQUEST_TIMEOUT;
	}

	/**
	 * Register a pending request for `connection_id` with a deadline, returning
	 * its server-issued `s{n}` id and the outcome promise (settled by a reply,
	 * the deadline, `settle`, or `drain`), or `null` when the connection is at its
	 * in-flight cap — the caller maps that to `too_many_in_flight`.
	 */
	register(
		connection_id: Uuid,
		timeout_ms?: number
	): { id: JsonrpcRequestId; outcome: Promise<PeerRequestOutcome> } | null {
		const existing = this.#pending.get(connection_id);
		if ((existing?.size ?? 0) >= this.#max_in_flight) return null;
		const conn_pending = existing ?? new Map<JsonrpcRequestId, PendingPeerRequest>();
		if (!existing) this.#pending.set(connection_id, conn_pending);

		const id: JsonrpcRequestId = `s${++this.#next_id}`;
		const ms = Math.min(timeout_ms ?? this.#default_timeout_ms, PERIODIC_INTERVAL_MS_MAX);
		const outcome = new Promise<PeerRequestOutcome>((resolve) => {
			const timer = setTimeout(
				() => this.settle(connection_id, id, { ok: false, error: { kind: 'timeout' } }),
				ms
			);
			conn_pending.set(id, { resolve, timer });
		});
		return { id, outcome };
	}

	/**
	 * Settle the pending request matching an inbound reply. A success response
	 * resolves `{ok: true, value: result}`; an error response resolves
	 * `{ok: false, error: {kind: 'client_error', error}}`, its `error` read by
	 * `parse_inbound_jsonrpc_error`, as the Rust twin reads it — the reply is
	 * remote-authored and unvalidated.
	 *
	 * Returns `false` when no entry matches — an unsolicited, cross-connection,
	 * or already-settled reply — so the caller drops it.
	 */
	resolve(connection_id: Uuid, response: JsonrpcResponse | JsonrpcErrorResponse): boolean {
		const { id } = response;
		if (id == null) return false;
		if (!this.#pending.get(connection_id)?.has(id)) return false;
		const outcome: PeerRequestOutcome = is_jsonrpc_error_response(response)
			? {
					ok: false,
					error: { kind: 'client_error', error: parse_inbound_jsonrpc_error(response.error) }
				}
			: { ok: true, value: response.result };
		this.settle(connection_id, id, outcome);
		return true;
	}

	/**
	 * Force-settle one pending request with an explicit outcome (the send-failure
	 * path uses this for `connection_gone`). Clears the timer, drops the entry,
	 * resolves the promise. Idempotent — a no-op if the entry is already gone.
	 */
	settle(connection_id: Uuid, id: JsonrpcRequestId, outcome: PeerRequestOutcome): void {
		const conn_pending = this.#pending.get(connection_id);
		const entry = conn_pending?.get(id);
		if (!entry || !conn_pending) return;
		clearTimeout(entry.timer);
		conn_pending.delete(id);
		if (conn_pending.size === 0) this.#pending.delete(connection_id);
		entry.resolve(outcome);
	}

	/** Settle every pending request on a closing connection as `connection_gone`. */
	drain(connection_id: Uuid): void {
		const conn_pending = this.#pending.get(connection_id);
		if (!conn_pending) return;
		for (const entry of conn_pending.values()) {
			clearTimeout(entry.timer);
			entry.resolve({ ok: false, error: { kind: 'connection_gone' } });
		}
		this.#pending.delete(connection_id);
	}

	/**
	 * In-flight request count — for `connection_id` when given, else across all
	 * connections. Telemetry / tests.
	 */
	size(connection_id?: Uuid): number {
		if (connection_id !== undefined) return this.#pending.get(connection_id)?.size ?? 0;
		let total = 0;
		for (const conn_pending of this.#pending.values()) total += conn_pending.size;
		return total;
	}
}

// Module-scope sampling counter for unmatched-response auditing.
let unmatched_peer_responses = 0;

/**
 * Warn about an inbound response that matched no pending request on its
 * connection. Only the first 8 in the process are logged, then one in 256, so a
 * junk flood can't flood the log. Twin of the Rust
 * `fuz_realtime::peer::audit_unmatched_response`.
 */
export const audit_unmatched_peer_response = (
	log: Logger,
	connection_id: Uuid,
	id: JsonrpcRequestId | null
): void => {
	const n = unmatched_peer_responses++;
	if (n < 8 || n % 256 === 0) {
		log.warn(
			'ws: dropped unmatched peer response (unsolicited, cross-connection, or already settled)',
			{ connection_id, id, total: n + 1 }
		);
	}
};
