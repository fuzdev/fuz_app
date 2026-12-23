import '../assert_dev_env.ts';

/**
 * The WebSocket client that tests drive, `WsClient`, and what its two implementations share:
 *
 * - `create_ws_test_harness` in `testing/ws_round_trip.ts`, in-process, with no wire
 * - `create_ws_transport` in `testing/transports/ws_transport.ts`, over a socket to a
 *   spawned backend
 *
 * @module
 */

import {
	create_jsonrpc_error_response,
	create_jsonrpc_request,
	create_jsonrpc_response,
	is_jsonrpc_error_response,
	is_jsonrpc_notification,
	is_jsonrpc_request,
	is_jsonrpc_response
} from '../../http/jsonrpc_helpers.ts';
import {
	JSONRPC_VERSION,
	type JsonrpcErrorCode,
	type JsonrpcRequest,
	type JsonrpcRequestId
} from '../../http/jsonrpc.ts';
import { ThrownJsonrpcError } from '../../http/jsonrpc_errors.ts';

// ---------------------------------------------------------------------
// Wire-frame types — a parsed message as the client sees it, generic over
// its payload so assertions narrow without a cast. Nothing validates the
// payload. The types in `http/jsonrpc.ts`, inferred from its schemas, leave
// it untyped.
// ---------------------------------------------------------------------

export interface JsonrpcNotificationFrame<P = unknown> {
	jsonrpc: typeof JSONRPC_VERSION;
	method: string;
	params: P;
}

export interface JsonrpcSuccessResponseFrame<R = unknown> {
	jsonrpc: typeof JSONRPC_VERSION;
	id: number | string;
	result: R;
}

export interface JsonrpcErrorResponseFrame<D = unknown> {
	jsonrpc: typeof JSONRPC_VERSION;
	id: number | string;
	error: { code: number; message: string; data?: D };
}

// ---------------------------------------------------------------------
// Predicates — for `WsClient.wait_for` and `messages.filter(...)`
// ---------------------------------------------------------------------

/** Predicate matching a JSON-RPC notification with the given method name. */
export const is_notification =
	(method: string) =>
	(msg: unknown): boolean =>
		is_jsonrpc_notification(msg) && msg.method === method;

/**
 * Type guard matching a notification of `method` whose `params` satisfy `match`. The
 * `params` are cast to `P`, not validated.
 *
 * ```ts
 * const match_roster_for = (id: Uuid) =>
 *   is_notification_with<RosterChangedParams>(
 *     WORLD_METHODS.roster_changed,
 *     (params) => params.character_id === id && !params.removed,
 *   );
 * const roster = await client.wait_for(match_roster_for(char_id));
 * ```
 */
export const is_notification_with =
	<P>(method: string, match: (params: P) => boolean) =>
	(msg: unknown): msg is JsonrpcNotificationFrame<P> =>
		is_jsonrpc_notification(msg) &&
		msg.method === method &&
		match((msg as JsonrpcNotificationFrame<P>).params);

/** Predicate matching a JSON-RPC response frame (success or error) for the given request id. */
export const is_response_for =
	(id: number | string) =>
	(msg: unknown): boolean =>
		(is_jsonrpc_response(msg) || is_jsonrpc_error_response(msg)) && msg.id === id;

// ---------------------------------------------------------------------
// Inbound dispatch
// ---------------------------------------------------------------------

/** A pending `wait_for`. */
export interface WsWaiter {
	predicate: (msg: unknown) => boolean;
	resolve: (msg: unknown) => void;
}

/**
 * What a `WsRequestResponder` returns for a server-initiated
 * request:
 * - `{result}` → reply with a JSON-RPC success
 * - `{error}` → reply with a JSON-RPC error envelope
 * - `undefined` → send nothing, as a peer that never replies, which runs the
 *   server into its timeout
 */
export type WsResponderOutcome =
	{ result: unknown } | { error: JsonrpcErrorResponseFrame['error'] } | undefined;

/**
 * Answers a **server-initiated** request, such as `peer/ping`. A throw or a
 * rejection is swallowed and sends nothing, as `undefined` does. Passed at
 * client construction, so that it is attached before a connect-time ping can
 * arrive.
 */
export type WsRequestResponder = (
	request: JsonrpcRequest
) => WsResponderOutcome | Promise<WsResponderOutcome>;

/**
 * Deliver one parsed inbound frame to a client.
 *
 * With an `on_request`, a server-initiated request (a `method` and an `id`) goes
 * to it alone, and what it returns is sent through `reply`. Every other frame,
 * and without an `on_request` a request too, is pushed onto `received`, and
 * resolves and removes the `waiters` it matches.
 */
export const deliver_inbound = (
	parsed: unknown,
	received: Array<unknown>,
	waiters: Array<WsWaiter>,
	on_request: WsRequestResponder | undefined,
	reply: (message: unknown) => void
): void => {
	if (on_request && is_jsonrpc_request(parsed)) {
		void answer_request(parsed, on_request, reply);
		return;
	}
	received.push(parsed);
	for (let i = waiters.length - 1; i >= 0; i--) {
		const waiter = waiters[i]!;
		if (waiter.predicate(parsed)) {
			waiter.resolve(parsed);
			waiters.splice(i, 1);
		}
	}
};

const answer_request = async (
	request: JsonrpcRequest,
	on_request: WsRequestResponder,
	reply: (message: unknown) => void
): Promise<void> => {
	let outcome: WsResponderOutcome;
	try {
		outcome = await on_request(request);
	} catch {
		return; // no reply (`WsRequestResponder`)
	}
	if (outcome === undefined) return;
	reply(
		'error' in outcome
			? // Test wire-frames keep `code` a plain `number` (not the branded
				// `JsonrpcServerErrorCode`), so cast at the builder boundary.
				create_jsonrpc_error_response(request.id, outcome.error as never)
			: create_jsonrpc_response(request.id, outcome.result)
	);
};

// ---------------------------------------------------------------------
// WsClient
// ---------------------------------------------------------------------

/**
 * How long a `WsClient` waits when neither the call nor the client's options
 * say. Sized for the in-process harness; a wait on a spawned backend passes
 * `WS_CROSS_PROCESS_TIMEOUT_MS`.
 */
export const WS_CLIENT_DEFAULT_TIMEOUT_MS = 1000;

/**
 * The bound on a cross-process suite's wait for a frame, a close, or a reply
 * from a spawned backend — a bound on a hang only, so a loaded machine
 * doesn't fail a correct backend. Under the cross projects' per-test timeout,
 * so a hung wait ends before the test does. A wait that must outlast a server
 * deadline (a peer request's) sets its own.
 */
export const WS_CROSS_PROCESS_TIMEOUT_MS = 5000;

/** The receive-side state both `WsClient` impls share. */
export interface WsWaiters {
	/** What `WsClient.messages` returns. */
	readonly received: Array<unknown>;
	/** The pending `wait_for`s, which `deliver_inbound` resolves. */
	readonly waiters: Array<WsWaiter>;
	/** `WsClient.wait_for`: an already-received match first, else the next one. */
	wait_for: <T = unknown>(predicate: (msg: unknown) => boolean, timeout_ms?: number) => Promise<T>;
	/** `WsClient.wait_for_close`: `true` once closed, `false` on timeout. */
	wait_for_close: (timeout_ms?: number) => Promise<boolean>;
	/** Resolve when `resolve_close` next runs, with no timeout. */
	next_close: () => Promise<void>;
	/** Resolve every close waiter — called from the impl's close handler. */
	resolve_close: () => void;
}

/**
 * Create the shared receive-side state for a `WsClient` impl.
 *
 * @param is_closed - whether the socket is closed already, read by `wait_for_close`
 * @param default_timeout_ms - the timeout when a call passes none
 */
export const create_ws_waiters = (
	is_closed: () => boolean,
	default_timeout_ms: number = WS_CLIENT_DEFAULT_TIMEOUT_MS
): WsWaiters => {
	const received: Array<unknown> = [];
	const waiters: Array<WsWaiter> = [];
	const close_waiters: Array<() => void> = [];

	const wait_for = <T = unknown>(
		predicate: (msg: unknown) => boolean,
		timeout_ms = default_timeout_ms
	): Promise<T> => {
		for (const msg of received) {
			if (predicate(msg)) return Promise.resolve(msg as T);
		}
		return new Promise<T>((resolve, reject) => {
			const waiter: WsWaiter = {
				predicate,
				resolve: (msg: unknown) => {
					clearTimeout(timer);
					resolve(msg as T);
				}
			};
			const timer = setTimeout(() => {
				const i = waiters.indexOf(waiter);
				if (i >= 0) waiters.splice(i, 1);
				reject(new Error(`wait_for timed out after ${timeout_ms}ms`));
			}, timeout_ms);
			waiters.push(waiter);
		});
	};

	const wait_for_close = (timeout_ms = default_timeout_ms): Promise<boolean> => {
		if (is_closed()) return Promise.resolve(true);
		return new Promise<boolean>((resolve) => {
			const on_close = (): void => {
				clearTimeout(timer);
				resolve(true);
			};
			const timer = setTimeout(() => {
				const i = close_waiters.indexOf(on_close);
				if (i >= 0) close_waiters.splice(i, 1);
				resolve(false);
			}, timeout_ms);
			close_waiters.push(on_close);
		});
	};

	return {
		received,
		waiters,
		wait_for,
		wait_for_close,
		next_close: () => new Promise<void>((resolve) => close_waiters.push(resolve)),
		resolve_close: () => {
			for (const resolve of close_waiters.splice(0)) resolve();
		}
	};
};

export interface WsClientRequestOptions {
	/**
	 * The request's id; omitted, one is generated. An id already answered on
	 * this client resolves with that earlier answer.
	 */
	readonly id?: JsonrpcRequestId;
	/** How long to wait for the answer once the request is sent; defaults to the client's own default. */
	readonly timeout_ms?: number;
}

/**
 * The params `WsClient.request` sends: an object, or `undefined` for none. An
 * array typechecks too, and a fuz server refuses it (`JsonrpcRequest`).
 */
export type WsClientRequestParams = object | undefined;

let next_ws_client_request_id = 0;

/**
 * Send a JSON-RPC request over `client` and await its answer's `result`: the
 * body of `WsClient.request` in both implementations.
 *
 * @throws Error if `params` is a string or number, before anything is sent
 * @throws ThrownJsonrpcError if the answer is an error frame, carrying its `code` and `data`
 * @throws Error if the send fails, or no answer arrives in time
 */
export const request_over_ws_client = async <R = unknown>(
	client: Pick<WsClient, 'send' | 'wait_for'>,
	method: string,
	params: WsClientRequestParams,
	options?: WsClientRequestOptions
): Promise<R> => {
	const params_type: string = typeof params;
	if (params_type === 'string' || params_type === 'number') {
		throw new Error(
			`request(method, params, options): params is a ${params_type} — an old request(id, method, params) call?`
		);
	}
	const id = options?.id ?? `ws_client_request_${++next_ws_client_request_id}`;
	await client.send(create_jsonrpc_request(method, params as never, id));
	const msg = await client.wait_for<JsonrpcSuccessResponseFrame<R> | JsonrpcErrorResponseFrame>(
		is_response_for(id),
		options?.timeout_ms
	);
	if ('error' in msg) {
		const { code, message, data } = msg.error;
		const detail = data === undefined ? '' : ` data=${JSON.stringify(data)}`;
		throw new ThrownJsonrpcError(
			code as JsonrpcErrorCode,
			`rpc #${id} failed: [${code}] ${message}${detail}`,
			data
		);
	}
	return msg.result;
};

/** A test WebSocket client: send messages, and inspect or await what the server sends. */
export interface WsClient {
	/**
	 * Send a JSON-RPC message (request or notification) to the server.
	 *
	 * @throws Error if either side has closed the socket
	 */
	send: (message: unknown) => Promise<void>;
	/**
	 * Send a JSON-RPC request and await its answer's `result`. To assert on an
	 * error frame itself, use `send` and `wait_for(is_response_for(id))`.
	 *
	 * A socket that closes first doesn't reject the request, which waits out its
	 * timeout.
	 *
	 * @throws ThrownJsonrpcError if the server answers with an error frame,
	 *   carrying its `code` and `data`, with both and the request's id in the message
	 * @throws Error if the socket is already closed, or no answer arrives in time
	 */
	request: <R = unknown>(
		method: string,
		params: WsClientRequestParams,
		options?: WsClientRequestOptions
	) => Promise<R>;
	/**
	 * Close the connection, resolving once it has closed, and in-process once
	 * `on_socket_close` has run. On a closed connection it does nothing more.
	 *
	 * @throws Error over a real socket, if the server sent an invalid frame. A
	 *   dropped connection doesn't throw (`close_code` tells)
	 */
	close: (code?: number, reason?: string) => Promise<void>;
	/**
	 * Wait for a close the test didn't request, such as a revocation's: `true`
	 * once the socket has closed, at once if it already has, and `false` on a
	 * timeout. A dropped connection is a close too (`close_code` tells).
	 */
	wait_for_close: (timeout_ms?: number) => Promise<boolean>;
	/**
	 * The close code of the connection once it has closed — the server's
	 * (e.g. `WS_CLOSE_MESSAGE_TOO_BIG`), the test's own, or `1006` when the
	 * connection dropped without a close frame. `null` while open. A close that
	 * gives no code reads `1005` over a real socket and `1000` in-process.
	 */
	readonly close_code: number | null;
	/**
	 * The close reason of the connection once it has closed — the text sent
	 * with `close_code` (e.g. `'connection limit'` with
	 * `WS_CLOSE_CONNECTION_LIMIT`), empty when the close carried none. `null`
	 * while open.
	 */
	readonly close_reason: string | null;
	/**
	 * Every message the server has sent, in arrival order, but for the requests an
	 * `on_request` took.
	 */
	readonly messages: ReadonlyArray<unknown>;
	/**
	 * Wait for a message satisfying `predicate`: the first already received that
	 * does, else the next to arrive. A type guard (e.g. `is_notification_with<P>`)
	 * narrows the result.
	 *
	 * @throws Error if none arrives within `timeout_ms`, which defaults to the
	 *   client's own default (`WS_CLIENT_DEFAULT_TIMEOUT_MS` unless set)
	 */
	wait_for: {
		<T>(predicate: (msg: unknown) => msg is T, timeout_ms?: number): Promise<T>;
		// eslint-disable-next-line @typescript-eslint/unified-signatures
		<T = unknown>(predicate: (msg: unknown) => boolean, timeout_ms?: number): Promise<T>;
	};
}
