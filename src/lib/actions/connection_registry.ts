/**
 * The server's live WebSocket connections: registered in two phases, closed when what admitted
 * them is revoked, capped per account, and each held to a byte budget on what waits to be sent.
 *
 * ## Two-phase registration
 *
 * A revocation closes only the connections already registered. If an upgrade checked its
 * credential and then registered in one step, a revocation between the two would close nothing,
 * and the connection would stay open. So an upgrade takes three steps:
 *
 * 1. `ConnectionRegistry.register_pending` inserts the entry un-admitted. From then on a
 *    revocation or the shutdown closes it. It receives no message, evicts nothing, and doesn't
 *    count toward the cap.
 * 2. The caller re-reads the credential (`revalidate_resolved_auth`).
 * 3. `ConnectionRegistry.admit` admits the entry, or refuses when it was closed meanwhile.
 *
 * A message the server sends before admission isn't queued for the connection, so it never
 * arrives. Why no revocation slips through: `docs/security.md` §Connection Admission.
 *
 * ## Outbound bound
 *
 * Every frame the registry sends goes through the connection's `WsOutboundWriter`, which holds
 * the frames waiting for the socket to a byte budget (`outbound_queue_bytes`). A send never
 * waits, so a client that stopped reading can't slow a producer or another recipient.
 *
 * A frame that doesn't fit closes the connection with `WS_CLOSE_OUTBOUND_OVERFLOW` before the
 * send returns: the connection is removed, its controller aborted, and what was waiting
 * discarded. Nothing is sent after that, not even the response to the request whose handler
 * overflowed it. A stalled write (`WS_WRITE_STALL_TIMEOUT`) removes the connection too, and cuts
 * its socket with no close frame where the runtime can.
 *
 * What a close does with the frames still waiting, its deadline, and where the Rust spine
 * differs: `docs/security.md` §Outbound Bounds.
 *
 * ## Shutdown
 *
 * `ConnectionRegistry.close_all_connections` leaves the registry closing for good. A later
 * registration is born closed: nothing is inserted, the caller's controller is aborted, and the
 * socket is closed with `WS_CLOSE_GOING_AWAY`. So an upgrade in flight at the shutdown can't
 * outlive it.
 *
 * The twin of the Rust spine's `fuz_realtime/src/connection_registry.rs`.
 *
 * @module
 */

import type { WSContext } from 'hono/ws';
import { Logger } from '@fuzdev/fuz_util/log.ts';
import { UnreachableError } from '@fuzdev/fuz_util/error.ts';
import { create_uuid, type Uuid } from '../primitive_schemas.ts';

import type {
	JsonrpcMessageFromServerToClient,
	JsonrpcNotification,
	JsonrpcRequestParams,
	JsonrpcResponse,
	JsonrpcErrorResponse
} from '../http/jsonrpc.ts';
import { create_jsonrpc_request } from '../http/jsonrpc_helpers.ts';
import {
	WS_CLOSE_CONNECTION_LIMIT,
	WS_CLOSE_CONNECTION_LIMIT_REASON,
	WS_CLOSE_GOING_AWAY,
	WS_CLOSE_GOING_AWAY_REASON,
	WS_CLOSE_OUTBOUND_OVERFLOW,
	WS_CLOSE_OUTBOUND_OVERFLOW_REASON,
	WS_CLOSE_PERMISSION_REVOKED,
	WS_CLOSE_PERMISSION_REVOKED_REASON,
	WS_CLOSE_SESSION_REVOKED,
	WS_CLOSE_SESSION_REVOKED_REASON,
	utf8_length
} from './transports.ts';
import {
	PendingPeerRequests,
	type PeerRequestOptions,
	type PeerRequestOutcome
} from './peer_request.ts';
import {
	WsOutboundWriter,
	type WsOutboundBacklog,
	type WsOutboundStall
} from './ws_outbound_writer.ts';
import type { OutboundOverflow } from '../realtime/outbound_budget.ts';
import type { ConnectionCloseTarget } from './connection_closer.ts';

/**
 * Who one WebSocket connection is, which every close target and the per-account cap match on.
 * A daemon-token connection has neither `session_hash` nor `api_token_id`, so no `session` or
 * `token` target reaches it.
 */
export interface ConnectionIdentity {
	/** Blake3 hash of the session token, or null for a credential that isn't a session. */
	session_hash: string | null;
	account_id: Uuid;
	/** `api_token.id` of the bearer token, or null for any other credential. */
	api_token_id: string | null;
	/**
	 * The roles the endpoint required at the upgrade (any-of), or empty for an ungated endpoint.
	 * What a `role` close target matches on. Kept per connection because endpoints with different
	 * gates can share one registry.
	 */
	required_roles: ReadonlyArray<string>;
}

/**
 * Whether `target` names the connection `identity` belongs to, as
 * `ConnectionRegistry.close_connections` decides it.
 *
 * A `role` target needs both the account and a role in `required_roles`, so it never matches
 * an ungated connection.
 *
 * `create_sse_connection_closer` matches by rules of its own. Twin of `ConnectionIdentity::matches`
 * in the Rust spine's `fuz_realtime/src/connection.rs`.
 */
export const connection_identity_matches = (
	identity: ConnectionIdentity,
	target: ConnectionCloseTarget
): boolean => {
	switch (target.kind) {
		case 'session':
			return identity.session_hash === target.session_hash;
		case 'token':
			return identity.api_token_id === target.api_token_id;
		case 'account':
			return identity.account_id === target.account_id;
		case 'role':
			return (
				identity.account_id === target.account_id && identity.required_roles.includes(target.role)
			);
		default:
			throw new UnreachableError(target);
	}
};

/**
 * Default of `ConnectionRegistryOptions.max_connections_per_account`.
 *
 * Matches the account-wide ceiling the audit SSE cap implies: the default session cap
 * (`DEFAULT_MAX_SESSIONS`) times `AUDIT_LOG_SSE_MAX_PER_SCOPE` streams per session. The twin of
 * the Rust spine's `DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT`.
 */
export const DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT = 50;

/**
 * Default of `ConnectionRegistryOptions.outbound_queue_bytes`: 4 MiB.
 *
 * It doesn't move with the inbound message cap. A consumer whose server sends one client more
 * than this in a burst sets its own. Same value as the Rust spine's
 * `DEFAULT_WS_OUTBOUND_QUEUE_BYTES`.
 */
export const DEFAULT_WS_OUTBOUND_QUEUE_BYTES = 4 * 1024 * 1024;

export interface ConnectionRegistryOptions {
	/**
	 * Max concurrent connections per `account_id`, across every credential type, or `null` for no
	 * cap. A connection past it is still admitted, and the account's oldest admitted ones, by
	 * registration order, are closed with `WS_CLOSE_CONNECTION_LIMIT` to make room. Why evict
	 * rather than refuse: `docs/security.md` §WebSocket Connection Cap.
	 *
	 * The cap is per registry, so endpoints sharing one share one count per account.
	 *
	 * @default DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT
	 */
	max_connections_per_account?: number | null;
	/**
	 * Byte budget of the frames waiting to be written to one connection. Each waiting frame is
	 * charged its UTF-8 length plus `OUTBOUND_FRAME_OVERHEAD_BYTES`. One that doesn't fit closes
	 * the connection with `WS_CLOSE_OUTBOUND_OVERFLOW`. A frame is always accepted when nothing is
	 * waiting, so a single message larger than the whole budget is still deliverable.
	 *
	 * @default DEFAULT_WS_OUTBOUND_QUEUE_BYTES
	 */
	outbound_queue_bytes?: number;
	/**
	 * Logger for cap evictions (info), outbound overflows and stalls (warn), and a socket's `send`
	 * that throws (error). Unset falls back to a `[ws]` logger, and `null` silences it.
	 */
	log?: Logger | null;
}

interface ConnectionEntry {
	ws: WSContext;
	identity: ConnectionIdentity;
	/** `false` between `register_pending` and `admit`. */
	admitted: boolean;
	abort_controller: AbortController | null;
	/** The connection's outbound queue and write pump — every send goes through it. */
	writer: WsOutboundWriter;
}

export class ConnectionRegistry {
	readonly #max_connections_per_account: number | null;
	readonly #outbound_queue_bytes: number;
	readonly #log: Logger | null;

	/**
	 * One entry per registered connection, pending or admitted, in registration order (Map
	 * iteration is insertion order — the cap's "oldest"). Adding a new identity scope (e.g.
	 * `device_id`) means adding a field to `ConnectionIdentity`, not a parallel map.
	 */
	#connections: Map<Uuid, ConnectionEntry> = new Map();

	/**
	 * Writers of connections the registry has closed, until their socket's close arrives
	 * (`remove_connection`) or the close deadline passes — so the deadline timer is cleared when
	 * the socket goes.
	 */
	#closing_writers: Map<Uuid, WsOutboundWriter> = new Map();

	/**
	 * The close code each registration the registry closed while it was still pending got, until
	 * `take_pending_close_code` or `remove_connection` drops it — so a refused admission can say
	 * why it was refused.
	 */
	#pending_close_codes: Map<Uuid, number> = new Map();

	/**
	 * Set once by `close_all_connections`, never cleared — every later registration is born closed
	 * (module doc, "Shutdown").
	 */
	#closing = false;

	/**
	 * Server→client request correlation (ActionPeer). The registry owns the sockets + the send;
	 * `PendingPeerRequests` owns the pending map, id allocation, deadlines, and the per-connection
	 * in-flight cap.
	 */
	#pending: PendingPeerRequests = new PendingPeerRequests();

	/**
	 * @throws Error when `max_connections_per_account` is neither `null` nor a positive integer, or
	 *   `outbound_queue_bytes` is not a positive safe integer
	 */
	constructor(options?: ConnectionRegistryOptions) {
		const max =
			options?.max_connections_per_account === undefined
				? DEFAULT_MAX_CONNECTIONS_PER_ACCOUNT
				: options.max_connections_per_account;
		if (max !== null && (!Number.isInteger(max) || max < 1)) {
			throw new Error(
				`ConnectionRegistry: max_connections_per_account must be a positive integer or null, got ${max}`
			);
		}
		this.#max_connections_per_account = max;
		const outbound_queue_bytes = options?.outbound_queue_bytes ?? DEFAULT_WS_OUTBOUND_QUEUE_BYTES;
		if (!Number.isSafeInteger(outbound_queue_bytes) || outbound_queue_bytes < 1) {
			// zero would close a connection for the first frame queued behind one
			// still waiting
			throw new Error(
				`ConnectionRegistry: outbound_queue_bytes must be a positive integer, got ${outbound_queue_bytes}`
			);
		}
		this.#outbound_queue_bytes = outbound_queue_bytes;
		this.#log = options?.log === undefined ? new Logger('[ws]') : options.log;
	}

	/**
	 * Register a connection un-admitted, the first phase of an upgrade's registration (module doc,
	 * "Two-phase registration").
	 *
	 * Until it is admitted, a close that reaches it removes it, aborts `abort_controller` and
	 * closes `ws`, and `admit` then refuses it. The caller owns the entry until then: a refusal
	 * closes it with `close_connection`, and `remove_connection` drops it once its socket has
	 * closed.
	 *
	 * Once the registry is closing, the registration is born closed (module doc, "Shutdown"), and
	 * the id returned names nothing.
	 *
	 * @param identity - copied, so changing it later changes nothing here
	 * @param abort_controller - the socket-scoped controller, aborted whenever the registry ends the
	 *   connection: any close, an overflow, a stalled write
	 * @returns the new `connection_id`
	 */
	register_pending(
		ws: WSContext,
		identity: ConnectionIdentity,
		abort_controller: AbortController | null = null
	): Uuid {
		if (this.#closing) return this.#close_born_closed(ws, abort_controller);
		return this.#insert(ws, identity, abort_controller, false);
	}

	/**
	 * Why `admit` refused: the close code the registry gave the registration while it was pending.
	 * That is `WS_CLOSE_SESSION_REVOKED`, `WS_CLOSE_PERMISSION_REVOKED`, `WS_CLOSE_GOING_AWAY`, or
	 * the code `close_connection` was given.
	 *
	 * `null` when the registry didn't close it while pending, which includes a registration born
	 * closed, and once the code is gone: this call drops it, and so does `remove_connection`.
	 *
	 * The twin of the reason the Rust `ConnectionRegistry::admit` refuses with.
	 *
	 * @mutates this - drops the recorded code
	 */
	take_pending_close_code(connection_id: Uuid): number | null {
		const code = this.#pending_close_codes.get(connection_id);
		if (code === undefined) return null;
		this.#pending_close_codes.delete(connection_id);
		return code;
	}

	/**
	 * Admit a pending connection, the second phase of an upgrade's registration (module doc,
	 * "Two-phase registration"). It now receives messages, counts toward the per-account cap, and
	 * can itself be evicted. One already admitted answers `true` and nothing changes.
	 *
	 * @returns `false` when the connection is no longer registered, and then nothing is evicted. If
	 *   the registry closed it, it closed the socket too (`take_pending_close_code`). If
	 *   `remove_connection` dropped it, such as when the client left, a socket still open is the
	 *   caller's to close.
	 * @mutates this - past the cap, closes the account's oldest admitted connections with
	 *   `WS_CLOSE_CONNECTION_LIMIT`
	 */
	admit(connection_id: Uuid): boolean {
		const entry = this.#connections.get(connection_id);
		if (!entry) return false;
		if (entry.admitted) return true;
		// the entry itself is un-admitted, so the eviction neither counts nor
		// removes it
		if (this.#max_connections_per_account !== null) {
			this.#evict_oldest_for_account(entry.identity.account_id, this.#max_connections_per_account);
		}
		entry.admitted = true;
		return true;
	}

	/**
	 * Register a connection, admitted at once.
	 *
	 * **Not for an upgrade that authenticated a revocable credential.** A revocation landing
	 * between the credential check and this call closes nothing, and the connection stays open on a
	 * dead credential. Such an upgrade uses `register_pending` and `admit`.
	 *
	 * Once the registry is closing, the connection is born closed (module doc, "Shutdown"), and the
	 * id returned names nothing.
	 *
	 * @param identity - copied, so changing it later changes nothing here
	 * @param abort_controller - the socket-scoped controller, aborted whenever the registry ends the
	 *   connection: any close, an overflow, a stalled write
	 * @returns the new `connection_id`
	 * @mutates this - past the cap, closes the account's oldest admitted connections with
	 *   `WS_CLOSE_CONNECTION_LIMIT`
	 */
	add_connection(
		ws: WSContext,
		identity: ConnectionIdentity,
		abort_controller: AbortController | null = null
	): Uuid {
		if (this.#closing) return this.#close_born_closed(ws, abort_controller);
		if (this.#max_connections_per_account !== null) {
			this.#evict_oldest_for_account(identity.account_id, this.#max_connections_per_account);
		}
		return this.#insert(ws, identity, abort_controller, true);
	}

	#insert(
		ws: WSContext,
		identity: ConnectionIdentity,
		abort_controller: AbortController | null,
		admitted: boolean
	): Uuid {
		const connection_id = create_uuid();
		this.#connections.set(connection_id, {
			ws,
			// a copy, as the Rust registry takes it by value: a caller (or a socket
			// hook handed the same record) changing its own later moves nothing
			// the close targets match on
			identity: { ...identity, required_roles: [...identity.required_roles] },
			admitted,
			abort_controller,
			writer: new WsOutboundWriter({
				ws,
				max_bytes: this.#outbound_queue_bytes,
				on_stall: (stall) => this.#drop_stalled(connection_id, stall),
				log: this.#log
			})
		});
		return connection_id;
	}

	/**
	 * Remove a connection, pending or admitted, whose socket has closed (an adapter's close event).
	 * A no-op for an unknown id, and safe after the registry closed the connection itself.
	 *
	 * Removal only: the socket is not closed and the registered `abort_controller` is not aborted,
	 * so the caller that ends a socket does both. Call it only once the socket has closed: on a
	 * connection the registry closed, it also cancels the deadline that cuts a client that isn't
	 * reading.
	 *
	 * Keyed by id rather than by `WSContext` because a runtime adapter may hand each socket event
	 * its own context object (`@hono/bun` does), so the one a close event carries can't identify
	 * the connection.
	 *
	 * @mutates this - drops the connection's waiting frames and its recorded close code, and settles
	 *   its pending peer requests as `connection_gone`
	 */
	remove_connection(connection_id: Uuid): void {
		this.#pending_close_codes.delete(connection_id);
		this.#connections.get(connection_id)?.writer.dispose();
		// a connection the registry closed: its socket is gone now
		const closing = this.#closing_writers.get(connection_id);
		if (closing) {
			closing.dispose();
			this.#closing_writers.delete(connection_id);
		}
		this.#cleanup_connection(connection_id);
	}

	/**
	 * Close one connection, pending or admitted, with `code` and `reason`. `close_connections`
	 * closes every connection a target names.
	 *
	 * The connection is removed and its controller aborted at once. Frames still waiting go to the
	 * socket ahead of the close frame while its buffer has room, and are discarded otherwise.
	 *
	 * @returns `false` when the connection is not registered, and nothing was closed. `true`
	 *   otherwise, even when the socket's `close` threw, which is logged.
	 */
	close_connection(connection_id: Uuid, code: number, reason: string): boolean {
		const entry = this.#connections.get(connection_id);
		if (!entry) return false;
		try {
			this.#end_connection(connection_id, entry, code, reason);
		} catch (error) {
			this.#log?.error(`error closing client with ${code}:`, error);
		}
		return true;
	}

	/**
	 * Close every connection whose identity matches the predicate, pending or admitted. Never
	 * filter on admission here: reaching a registration in flight is the point of the pending
	 * phase, and `admit` then refuses it.
	 *
	 * @throws Error the first one a socket's `close` threw, after every match was attempted. That
	 *   connection is removed and its controller aborted like the rest.
	 */
	#close_where(
		predicate: (identity: Readonly<ConnectionIdentity>) => boolean,
		code: number = WS_CLOSE_SESSION_REVOKED,
		reason: string = WS_CLOSE_SESSION_REVOKED_REASON
	): number {
		let count = 0;
		let failed = false;
		let first_error: unknown;
		// deleting the current entry during Map iteration is safe
		for (const [connection_id, entry] of this.#connections) {
			if (predicate(entry.identity)) {
				try {
					this.#end_connection(connection_id, entry, code, reason);
					count++;
				} catch (error) {
					if (!failed) {
						failed = true;
						first_error = error;
					}
				}
			}
		}
		if (failed) throw first_error;
		return count;
	}

	/**
	 * Close every connection `target` names (`connection_identity_matches`), pending or admitted.
	 * `close_connection` closes one by id.
	 *
	 * A `role` target closes with `WS_CLOSE_PERMISSION_REVOKED`, and any other with
	 * `WS_CLOSE_SESSION_REVOKED`. On an endpoint gated on several roles, losing any one closes the
	 * connection (`ConnectionCloseTarget`).
	 *
	 * @returns the number of sockets closed
	 * @throws Error the first one a socket's `close` threw, after every match was attempted
	 */
	close_connections(target: ConnectionCloseTarget): number {
		const matches = (identity: ConnectionIdentity) => connection_identity_matches(identity, target);
		return target.kind === 'role'
			? this.#close_where(matches, WS_CLOSE_PERMISSION_REVOKED, WS_CLOSE_PERMISSION_REVOKED_REASON)
			: this.#close_where(matches);
	}

	/**
	 * Close every connection, pending or admitted, with `WS_CLOSE_GOING_AWAY`, for the server's
	 * shutdown. It isn't a revocation, so a client reconnects under its ordinary backoff.
	 *
	 * Leaves the registry closing for good: every later registration is born closed (module doc,
	 * "Shutdown"). A second call closes nothing.
	 *
	 * @returns the number of sockets closed
	 * @throws Error the first one a socket's `close` threw, after every connection was attempted
	 */
	close_all_connections(): number {
		// before any close, so it is set even when a socket's close throws
		this.#closing = true;
		return this.#close_where(() => true, WS_CLOSE_GOING_AWAY, WS_CLOSE_GOING_AWAY_REASON);
	}

	/** Whether `close_all_connections` has run, so every later registration is born closed. */
	is_closing(): boolean {
		return this.#closing;
	}

	/**
	 * Close a registration that arrived after `close_all_connections`, without inserting it. A
	 * socket whose `close` throws is logged, not thrown: the registration is refused either way,
	 * and its caller sees the aborted controller.
	 *
	 * @returns a fresh id that names no entry
	 */
	#close_born_closed(ws: WSContext, abort_controller: AbortController | null): Uuid {
		abort_controller?.abort();
		try {
			ws.close(WS_CLOSE_GOING_AWAY, WS_CLOSE_GOING_AWAY_REASON);
		} catch (error) {
			this.#log?.error('error closing a socket registered during shutdown:', error);
		}
		return create_uuid();
	}

	#cleanup_connection(connection_id: Uuid): void {
		this.#connections.delete(connection_id);
		// Wake any handler still awaiting a reply on this socket — the peer is
		// gone, so the request can never complete.
		this.#pending.drain(connection_id);
	}

	#end_connection(
		connection_id: Uuid,
		entry: ConnectionEntry,
		code: number,
		reason: string,
		backlog: WsOutboundBacklog = 'flush'
	): void {
		this.#cleanup_connection(connection_id);
		if (!entry.admitted) this.#pending_close_codes.set(connection_id, code);
		// abort before the close so a handler observing `ctx.signal` bails out
		// without waiting for the close handshake
		entry.abort_controller?.abort();
		this.#closing_writers.set(connection_id, entry.writer);
		entry.writer.close(code, reason, backlog, () => {
			this.#closing_writers.delete(connection_id);
		});
	}

	/**
	 * Hand one frame to a connection's writer. An overflow closes the
	 * connection before this returns (module doc, "Outbound bound").
	 *
	 * @param bytes - the frame's UTF-8 length, when the caller measured it once
	 *   for several recipients
	 * @returns whether the frame was accepted
	 */
	#deliver(connection_id: Uuid, entry: ConnectionEntry, frame: string, bytes?: number): boolean {
		const pushed = entry.writer.push(frame, bytes);
		if (pushed.kind === 'accepted') return true;
		if (pushed.kind === 'overflow') {
			this.#close_overflowed(connection_id, entry, pushed.overflow);
		}
		return false;
	}

	#close_overflowed(connection_id: Uuid, entry: ConnectionEntry, overflow: OutboundOverflow): void {
		// same line as the Rust spine's registry, so one grep finds either
		this.#log?.warn('ws: outbound queue overflow, closing the connection', {
			connection_id,
			account_id: entry.identity.account_id,
			...overflow
		});
		try {
			this.#end_connection(
				connection_id,
				entry,
				WS_CLOSE_OUTBOUND_OVERFLOW,
				WS_CLOSE_OUTBOUND_OVERFLOW_REASON,
				'discard'
			);
		} catch (error) {
			// the producer that overflowed this connection must not fail for it
			this.#log?.error('error closing overflowed client:', error);
		}
	}

	/**
	 * A connection's write deadline passed: remove it and abort its controller. Its writer has
	 * discarded what was waiting and ends the socket next.
	 */
	#drop_stalled(connection_id: Uuid, stall: WsOutboundStall): void {
		const entry = this.#connections.get(connection_id);
		if (!entry) return;
		this.#cleanup_connection(connection_id);
		this.#log?.warn('ws: write stalled, dropping the connection', {
			connection_id,
			account_id: entry.identity.account_id,
			...stall
		});
		entry.abort_controller?.abort();
	}

	/**
	 * Make room for one more admitted connection on `account_id`: when the
	 * account already holds `max`, close its oldest so that `max - 1` remain.
	 * Pending registrations are neither counted nor closed — a connection that
	 * may yet be refused must not cost a live one its slot.
	 */
	#evict_oldest_for_account(account_id: Uuid, max: number): void {
		// Map iteration is insertion order, so `owned` is oldest-first
		const owned: Array<[Uuid, ConnectionEntry]> = [];
		for (const [connection_id, entry] of this.#connections) {
			if (entry.admitted && entry.identity.account_id === account_id) {
				owned.push([connection_id, entry]);
			}
		}
		const excess = owned.length + 1 - max;
		if (excess <= 0) return;
		for (let i = 0; i < excess; i++) {
			const [connection_id, entry] = owned[i]!;
			this.#supersede_connection(connection_id, entry);
		}
		// same line as the Rust spine's registry, so one grep finds either
		this.#log?.info('ws: connection cap closed oldest', { account_id, closed: excess, max });
	}

	#supersede_connection(connection_id: Uuid, entry: ConnectionEntry): void {
		try {
			this.#end_connection(
				connection_id,
				entry,
				WS_CLOSE_CONNECTION_LIMIT,
				WS_CLOSE_CONNECTION_LIMIT_REASON
			);
		} catch (error) {
			// the evicted socket is another connection's — a failure closing it
			// must not fail the connection being admitted
			this.#log?.error('error closing superseded client:', error);
		}
	}

	/**
	 * Broadcast a notification to every admitted connection. `request_connection` sends a request,
	 * to one.
	 *
	 * @returns the number of connections that accepted the message, which is no receipt. One the
	 *   message overflows is closed and not counted (module doc, "Outbound bound").
	 * @throws Error when `message` doesn't serialize to JSON, before anything is sent
	 */
	broadcast(message: JsonrpcNotification): number {
		const serialized = JSON.stringify(message);
		// measured once, not once per recipient that has to queue it
		const bytes = utf8_length(serialized);
		let count = 0;
		// deleting the current entry during Map iteration is safe — an overflow
		// removes its connection
		for (const [connection_id, entry] of this.#connections) {
			if (!entry.admitted) continue;
			if (this.#deliver(connection_id, entry, serialized, bytes)) count++;
		}
		return count;
	}

	/**
	 * Broadcast to the admitted connections whose identity satisfies `predicate`. For one
	 * account, use `send_to_account`.
	 *
	 * @returns the number of connections that accepted the message, which is no receipt. One the
	 *   message overflows is closed and not counted (module doc, "Outbound bound").
	 * @throws Error when `message` doesn't serialize to JSON, before anything is sent. What
	 *   `predicate` throws escapes too, and ends the fan-out partway.
	 */
	broadcast_filtered(
		message: JsonrpcMessageFromServerToClient,
		predicate: (identity: Readonly<ConnectionIdentity>) => boolean
	): number {
		const serialized = JSON.stringify(message);
		// measured once, not once per recipient that has to queue it
		const bytes = utf8_length(serialized);
		let count = 0;
		for (const [connection_id, entry] of this.#connections) {
			if (!entry.admitted || !predicate(entry.identity)) continue;
			if (this.#deliver(connection_id, entry, serialized, bytes)) count++;
		}
		return count;
	}

	/**
	 * Send a message to every admitted connection of an account, whatever credential opened it.
	 *
	 * @returns the number of connections that accepted the message, which is no receipt. One the
	 *   message overflows is closed and not counted (module doc, "Outbound bound").
	 * @throws Error when `message` doesn't serialize to JSON, before anything is sent
	 */
	send_to_account(account_id: Uuid, message: JsonrpcMessageFromServerToClient): number {
		return this.broadcast_filtered(message, (id) => id.account_id === account_id);
	}

	/**
	 * Send one frame to a single admitted connection. Never waits and never throws.
	 *
	 * @param frame - the frame's text, already serialized
	 * @returns `false` when the frame was not accepted: the connection is not registered or is still
	 *   pending admission, the socket's `send` threw at once (logged, and the connection stays
	 *   registered), or the frame overflowed the outbound budget, which closes the connection
	 *   (module doc, "Outbound bound"). `true` is no receipt: a queued frame's `send` can still
	 *   throw later, which is only logged.
	 */
	send_to(connection_id: Uuid, frame: string): boolean {
		const entry = this.#connections.get(connection_id);
		if (!entry?.admitted) return false;
		return this.#deliver(connection_id, entry, frame);
	}

	/**
	 * Send a JSON-RPC request to one connected client and await its reply, the server→client
	 * direction (ActionPeer). A reply on another connection doesn't settle it.
	 *
	 * Never throws: each failure is a `PeerRequestError`. Its `connection_gone` covers a connection
	 * not registered, still pending admission, or ended before the reply. It also covers a request
	 * that never went out on a live one, because `params` don't serialize to JSON or the socket's
	 * `send` threw at once. When the frame was queued and `send` throws later, that is only logged,
	 * and the request waits out its deadline.
	 */
	request_connection(
		connection_id: Uuid,
		method: string,
		params: JsonrpcRequestParams | undefined,
		options?: PeerRequestOptions
	): Promise<PeerRequestOutcome> {
		const entry = this.#connections.get(connection_id);
		if (!entry?.admitted) {
			return Promise.resolve({ ok: false, error: { kind: 'connection_gone' } });
		}

		const registered = this.#pending.register(connection_id, options?.timeout_ms);
		if (!registered) return Promise.resolve({ ok: false, error: { kind: 'too_many_in_flight' } });
		const { id, outcome } = registered;

		let frame: string;
		try {
			frame = JSON.stringify(create_jsonrpc_request(method, params, id));
		} catch {
			// params that are not JSON reach no client
			this.#pending.settle(connection_id, id, { ok: false, error: { kind: 'connection_gone' } });
			return outcome;
		}
		if (!this.#deliver(connection_id, entry, frame)) {
			// Not accepted — the socket refused it, or the frame overflowed the
			// connection and closed it; settle now so the caller isn't left
			// awaiting until the deadline.
			this.#pending.settle(connection_id, id, { ok: false, error: { kind: 'connection_gone' } });
		}
		return outcome;
	}

	/**
	 * Route an inbound client reply to the pending server→client request it answers on
	 * `connection_id`.
	 *
	 * @returns `false` when none matches, for the caller to drop the reply: it was unsolicited,
	 *   arrived on another connection, or came after its request settled
	 */
	resolve_peer_response(
		connection_id: Uuid,
		response: JsonrpcResponse | JsonrpcErrorResponse
	): boolean {
		return this.#pending.resolve(connection_id, response);
	}

	/**
	 * Whether a connection is registered and admitted. One still pending admission answers `false`.
	 *
	 * Check it before dispatching an inbound frame: an adapter can keep delivering frames from a
	 * socket the server has closed until the close handshake completes. The twin of the Rust
	 * `ConnectionRegistry::is_registered`.
	 */
	is_registered(connection_id: Uuid): boolean {
		return this.#connections.get(connection_id)?.admitted === true;
	}

	/**
	 * The signal of the `abort_controller` an admitted connection was registered with. The
	 * registry aborts it when it ends the connection, and `register_action_ws` when the socket
	 * closes. `remove_connection` doesn't, so a caller that registers its own socket aborts it on
	 * that close.
	 *
	 * `null` once the connection is gone, while it is still pending admission, and for one
	 * registered without a controller. Twin of the Rust `ConnectionRegistry::socket_signal`, which
	 * is crate-private.
	 */
	socket_signal(connection_id: Uuid): AbortSignal | null {
		const entry = this.#connections.get(connection_id);
		if (!entry?.admitted) return null;
		return entry.abort_controller?.signal ?? null;
	}

	/**
	 * Number of admitted connections. `pending_connection_count` counts the rest. One whose client
	 * has gone counts until it is removed (`remove_connection`).
	 */
	connection_count(): number {
		let count = 0;
		for (const entry of this.#connections.values()) {
			if (entry.admitted) count++;
		}
		return count;
	}

	/**
	 * Number of registrations awaiting admission. Each should last one credential re-read, so a
	 * count that stays high means upgrades are stalling there.
	 */
	pending_connection_count(): number {
		let count = 0;
		for (const entry of this.#connections.values()) {
			if (!entry.admitted) count++;
		}
		return count;
	}
}
