/**
 * The `Transport` interface, the `Transports` registry that picks one for each call, and the
 * WebSocket close codes and message cap that the client and the server share.
 *
 * @module
 */

import type {
	JsonrpcMessageFromClientToServer,
	JsonrpcMessageFromServerToClient,
	JsonrpcNotification,
	JsonrpcRequest,
	JsonrpcResponseOrError,
	JsonrpcErrorResponse
} from '../http/jsonrpc.ts';

/**
 * WebSocket close code for a revoked credential, such as a session or an API token, and for one
 * that expired while the socket was open (`WS_CLOSE_CREDENTIAL_EXPIRED_REASON`).
 * `FrontendWebsocketClient` then stays closed until `connect()` (`revoked`). Reconnecting on its own
 * would be refused for as long as the credential is dead.
 *
 * Also the close for an upgrade refused at admission because its credential
 * was revoked, or its acting actor deleted, while the upgrade was in flight
 * (`register_action_ws`).
 */
export const WS_CLOSE_SESSION_REVOKED = 4001;
/**
 * The close reason sent with `WS_CLOSE_SESSION_REVOKED` — one definition, so a
 * socket revoked mid-life and an upgrade refused at admission are
 * indistinguishable on the wire. The Rust spine sends the same text.
 */
export const WS_CLOSE_SESSION_REVOKED_REASON = 'Session revoked';
/**
 * The close reason sent with `WS_CLOSE_SESSION_REVOKED` when the socket's
 * credential expired while it was open — its session or API token passed its
 * expiry (`ResolvedAuth.credential_deadline`). The code is the revocation's on
 * purpose: the client cannot reconnect on the credential either way, so
 * `FrontendWebsocketClient` enters the same `revoked` state. The Rust spine
 * sends the same text.
 */
export const WS_CLOSE_CREDENTIAL_EXPIRED_REASON = 'Credential expired';
/**
 * WebSocket close code — the client received nothing from the server for its heartbeat receive
 * timeout.
 */
export const WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT = 4002;
/**
 * The close reason `FrontendWebsocketClient` sends with
 * `WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT`. TS-only: the client is the same
 * against either spine.
 */
export const WS_CLOSE_CLIENT_HEARTBEAT_TIMEOUT_REASON = 'client heartbeat timeout';
/** WebSocket close code — server timed out with no incoming activity. */
export const WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT = 4003;
/**
 * The close reason sent with `WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT`. The Rust
 * spine sends the same text.
 */
export const WS_CLOSE_SERVER_HEARTBEAT_TIMEOUT_REASON = 'server heartbeat timeout';
/**
 * WebSocket close code — the server closed this socket to admit a newer
 * connection on the same account, past the per-account connection cap
 * (`ConnectionRegistry`'s `max_connections_per_account`, evict-oldest).
 *
 * `FrontendWebsocketClient` then stays closed until `connect()` (`superseded`). Reconnecting on its
 * own would supersede a newer socket in turn, and two tabs past the cap would close each other in a
 * loop. The twin of the Rust spine's `WS_CLOSE_CONNECTION_LIMIT`.
 */
export const WS_CLOSE_CONNECTION_LIMIT = 4004;
/**
 * The close reason sent with `WS_CLOSE_CONNECTION_LIMIT`. The Rust spine
 * sends the same text.
 */
export const WS_CLOSE_CONNECTION_LIMIT_REASON = 'connection limit';
/**
 * WebSocket close code — the server had more waiting to be written to this
 * socket than the connection's outbound budget holds
 * (`ConnectionRegistry`'s `outbound_queue_bytes`), because the client
 * is reading slower than the server is sending to it, or not at all. The
 * frame that did not fit and everything still waiting are dropped, so the
 * close is the client's notice that it missed messages.
 *
 * `FrontendWebsocketClient` reconnects under its ordinary backoff, and the
 * consumer re-reads whatever state it tracks. A client that reads nothing at
 * all may never see the frame — a socket whose write deadline passes is
 * dropped without one, which a browser reports as 1006. The twin of the Rust
 * spine's `WS_CLOSE_OUTBOUND_OVERFLOW`.
 */
export const WS_CLOSE_OUTBOUND_OVERFLOW = 4005;
/**
 * The close reason sent with `WS_CLOSE_OUTBOUND_OVERFLOW`. The Rust spine
 * sends the same text.
 */
export const WS_CLOSE_OUTBOUND_OVERFLOW_REASON = 'outbound queue overflow';
/**
 * WebSocket close code — a grant of a role the socket's endpoint is gated on was lost, while the
 * socket was open or while its upgrade was in flight (`RegisterActionWsOptions.required_roles` says
 * when).
 *
 * `FrontendWebsocketClient` then rejects its pending work as `forbidden` and stays closed until
 * `connect()`, which the role gate may refuse. The twin of the Rust spine's
 * `WS_CLOSE_PERMISSION_REVOKED`.
 */
export const WS_CLOSE_PERMISSION_REVOKED = 4006;
/**
 * The close reason sent with `WS_CLOSE_PERMISSION_REVOKED`, mid-life and at
 * admission alike. The Rust spine sends the same text.
 */
export const WS_CLOSE_PERMISSION_REVOKED_REASON = 'Permission revoked';
/**
 * WebSocket close code — the server is shutting down (RFC 6455 §7.4.1 "Going
 * Away"). Sent to every live socket by `close_all_connections`, which
 * `AppServer.close` runs, and to an upgrade the shutdown refuses — one
 * pending at the close-all, or born closed after it. The client reconnects
 * under its ordinary backoff.
 */
export const WS_CLOSE_GOING_AWAY = 1001;
/** The close reason sent with `WS_CLOSE_GOING_AWAY`. */
export const WS_CLOSE_GOING_AWAY_REASON = 'Server shutting down';
/**
 * WebSocket close code — an inbound message exceeded the receiver's size cap
 * (RFC 6455 §7.4.1 "Message Too Big").
 */
export const WS_CLOSE_MESSAGE_TOO_BIG = 1009;
/**
 * The close reason sent with `WS_CLOSE_MESSAGE_TOO_BIG`. The Rust spine sends
 * the same text.
 */
export const WS_CLOSE_MESSAGE_TOO_BIG_REASON = 'message too big';
/**
 * WebSocket close code — the server closed a socket that sent too much while
 * it was still opening: past `MAX_PRE_ADMISSION_FRAMES` frames or the
 * `PRE_ADMISSION_QUEUE_BYTES_FACTOR` byte budget, before its admission and
 * `on_socket_open` had completed (RFC 6455 §7.4.1 "Policy Violation"). The
 * client reconnects under its ordinary backoff.
 */
export const WS_CLOSE_POLICY_VIOLATION = 1008;
/**
 * The close reason sent with `WS_CLOSE_POLICY_VIOLATION` when a socket
 * overflows its pre-admission queue, by count or by bytes. TS-only: the Rust
 * spine sends no such close.
 */
export const WS_CLOSE_PRE_ADMISSION_OVERFLOW_REASON = 'too much sent before the socket opened';
/**
 * WebSocket close code — the server hit an unexpected condition (RFC 6455 §7.4.1 "Internal
 * Error"). The reason says which: `WS_CLOSE_INTERNAL_ERROR_REASON`,
 * `WS_CLOSE_SOCKET_OPEN_FAILED_REASON`, or `WS_CLOSE_CONNECTION_UNREGISTERED_REASON`. The client
 * reconnects under its ordinary backoff. The twin of the Rust spine's `WS_CLOSE_INTERNAL_ERROR`.
 */
export const WS_CLOSE_INTERNAL_ERROR = 1011;
/**
 * The close reason sent with `WS_CLOSE_INTERNAL_ERROR` when an upgraded
 * socket can't be admitted — its credential re-check failed, or opening it
 * threw. The Rust spine sends the same text.
 */
export const WS_CLOSE_INTERNAL_ERROR_REASON = 'internal error';
/**
 * The close reason sent with `WS_CLOSE_INTERNAL_ERROR` when an
 * `on_socket_open` hook throws. TS-only: the Rust spine sends no such close.
 */
export const WS_CLOSE_SOCKET_OPEN_FAILED_REASON = 'socket bootstrap failed';
/**
 * The close reason sent with `WS_CLOSE_INTERNAL_ERROR` when a frame arrives
 * on a socket whose connection was removed from the registry without a
 * close (a bare `remove_connection`). The Rust spine sends the same close
 * (its `WS_CLOSE_CONNECTION_UNREGISTERED_REASON`), at the removal rather than
 * on the next frame.
 */
export const WS_CLOSE_CONNECTION_UNREGISTERED_REASON = 'connection unregistered';

/**
 * Default cap on one WebSocket message, in UTF-8 bytes — equal to the default
 * HTTP body cap (`DEFAULT_BODY_LIMIT_BYTES`), so one JSON-RPC request is bounded
 * the same on both transports. The server closes the socket on a larger
 * inbound message with `WS_CLOSE_MESSAGE_TOO_BIG` (there's no per-message
 * error reply), and `FrontendWebsocketTransport` refuses to send one. The
 * twin of the Rust spine's `DEFAULT_WS_MAX_MESSAGE_BYTES`.
 */
export const DEFAULT_WS_MAX_MESSAGE_BYTES = 1024 * 1024;

const text_encoder = new TextEncoder();

/**
 * The UTF-8 byte length of `text` when it exceeds `max_bytes`, else `null`. Skips encoding when the
 * UTF-16 length alone rules it out: a code unit takes at most 3 UTF-8 bytes.
 */
export const utf8_length_over = (text: string, max_bytes: number): number | null => {
	if (text.length * 3 <= max_bytes) return null;
	const size = text_encoder.encode(text).byteLength;
	return size > max_bytes ? size : null;
};

/** The UTF-8 byte length of `text`. */
export const utf8_length = (text: string): number => text_encoder.encode(text).byteLength;

// TODO figure out the symmetry of frontend and backend transports (none/partial/full?) --
// we may also need orthogonal abstractions to clarify the transport role

/**
 * A transport's name. One that isn't registered is no error: `Transports.get_transport` falls back
 * to a ready transport.
 */
export type TransportName = string;

export interface TransportSendOptions {
	/**
	 * Aborting it cancels a request, which answers `request_cancelled`. Over a WebSocket, a request
	 * already sent also sends the `cancel` notification. Over HTTP it aborts the `fetch`. A
	 * WebSocket notification ignores it.
	 */
	signal?: AbortSignal;
	/**
	 * Whether a request may wait for a disconnected transport that `queues`, such as a WebSocket about
	 * to reconnect. Otherwise it goes out on a ready transport, or fails at once with
	 * `service_unavailable`.
	 *
	 * Unset is off, unless `ActionDispatcherOptions.default_send_options` turns it on. HTTP ignores
	 * this, and so does a WebSocket notification, which fails while disconnected.
	 */
	queue?: boolean;
}

export interface Transport {
	transport_name: TransportName;

	send(message: JsonrpcRequest, options?: TransportSendOptions): Promise<JsonrpcResponseOrError>;
	send(
		message: JsonrpcNotification,
		options?: TransportSendOptions
	): Promise<JsonrpcErrorResponse | null>;
	send(
		message: JsonrpcMessageFromClientToServer,
		options?: TransportSendOptions
	): Promise<JsonrpcMessageFromServerToClient | null>;
	is_ready: () => boolean;
	/**
	 * Whether `Transports.get_transport` may choose this transport while it isn't ready, for a request
	 * sent with `queue: true`. Its `send` then has to hold the request until it is ready. Read at each
	 * choice, so it can change. When unset, the transport is chosen only when ready.
	 */
	readonly queues?: boolean;
	dispose?: () => void;
}

export interface GetTransportOptions {
	/**
	 * Whether the call is a request sent with `queue: true`, which can wait for a preferred transport
	 * that `queues`.
	 */
	queue?: boolean;
}

/**
 * The transports a peer sends through, by name. The first registered is the
 * default a call that names none prefers.
 */
export class Transports {
	#default_transport: Transport | null = null;
	#transport_by_name: Map<TransportName, Transport> = new Map();

	/** Registers a transport. The first transport registered is the default. */
	register_transport(transport: Transport): void {
		this.#transport_by_name.set(transport.transport_name, transport); // TODO maybe ensure unregistering of any previous transport?

		if (!this.#default_transport) {
			this.#default_transport = transport;
		}
	}

	/**
	 * Resolve the transport a call goes out on: the preferred one — the named
	 * transport, or the default when no name is given — when it is ready, or
	 * when it is not but `options.queue` is set and it `queues` (the call
	 * waits for it); otherwise the first ready transport, the default first.
	 *
	 * @returns the resolved transport, or `null` when none can take the call
	 */
	get_transport(transport_name?: TransportName, options?: GetTransportOptions): Transport | null {
		const preferred = transport_name
			? this.#transport_by_name.get(transport_name)
			: this.#default_transport;
		if (preferred && (preferred.is_ready() || (options?.queue && preferred.queues))) {
			return preferred;
		}
		if (this.#default_transport?.is_ready()) return this.#default_transport;
		for (const transport of this.#transport_by_name.values()) {
			if (transport.is_ready()) return transport;
		}
		return null;
	}
}
