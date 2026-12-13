import '../assert_dev_env.ts';

/**
 * Shared WebSocket client surface for cross-backend tests.
 *
 * `WsClient` is the interface every in-process or cross-process WS test
 * driver implements — `send` / `request` / `close` / `messages` /
 * `wait_for`. Two impls today:
 *
 * - **In-process** — `create_ws_test_harness` in `testing/ws_round_trip.ts`.
 *   Drives `register_action_ws` against a fake Hono upgrade so the
 *   dispatcher's full path runs without the wire upgrade.
 * - **Cross-process** — `create_ws_transport` in `testing/transports/ws_transport.ts`.
 *   Wraps the native `WebSocket` upgrade against a real running binary,
 *   threading the session cookie captured by `FetchTransport`.
 *
 * Wire-frame types + predicates also live here so both impls (and every
 * shared assertion helper) reference one source.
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
// Wire-frame types — describe a parsed wire message as observed on the
// client side in a test, with a type parameter for the `params` /
// `result` payload so assertions narrow without a cast. Distinct from
// the `JsonrpcNotification` / `JsonrpcResponse` / `JsonrpcErrorResponse`
// types inferred from the schemas in `http/jsonrpc.ts` — the runtime
// validation schemas intentionally keep `params` / `result` widened to
// `unknown`, since a generic parameter there would cost the inferred types
// for a benefit test code owns exclusively.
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
// Predicates — compose with `WsClient.wait_for` and
// `messages.filter(...)`. Both in-process and cross-process tests use
// the same names against the same shapes.
// ---------------------------------------------------------------------

/** Predicate matching a JSON-RPC notification with the given method name. */
export const is_notification =
	(method: string) =>
	(msg: unknown): boolean =>
		is_jsonrpc_notification(msg) && msg.method === method;

/**
 * Type-guard combinator: match a notification whose typed `params` satisfies
 * `match`. Collapses the common test pattern of casting `msg` to
 * `JsonrpcNotificationFrame<P>` in every predicate body.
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
// Inbound dispatch — the shared receive-and-classify core both the
// in-process harness and the cross-process transport call, so the
// `on_request` responder branch is written once, not twice.
// ---------------------------------------------------------------------

/** A pending `wait_for` entry — predicate + its resolver. */
export interface WsWaiter {
	predicate: (msg: unknown) => boolean;
	resolve: (msg: unknown) => void;
}

/**
 * What a `WsRequestResponder` returns for a server-initiated
 * request:
 * - `{result}` → reply with a JSON-RPC success
 * - `{error}` → reply with a JSON-RPC error envelope
 * - `undefined` → send nothing (models a never-replying peer — exercises
 *   the server-side `Timeout`)
 */
export type WsResponderOutcome =
	{ result: unknown } | { error: JsonrpcErrorResponseFrame['error'] } | undefined;

/**
 * Answers a **server-initiated** request (the server→client direction
 * ActionPeer adds). Passed at client construction so it's attached
 * before the upgrade completes — otherwise it races a connect-time ping.
 * Receives the parsed request frame and returns the reply outcome (or a
 * promise of it).
 */
export type WsRequestResponder = (
	request: JsonrpcRequest
) => WsResponderOutcome | Promise<WsResponderOutcome>;

/**
 * Deliver one parsed inbound frame to a client's receive sink — the
 * shared parse→(respond|push)→resolve core.
 *
 * A server-initiated **request** (`{method, id}`) is answered by
 * `on_request` when supplied (replying via `reply`) and is **not**
 * surfaced as a normal message; everything else — notifications, replies
 * to the client's own requests, and non-JSON frames — is pushed onto
 * `received` and resolves any matching `waiters`, exactly as before. With
 * no `on_request`, every frame (including a server-initiated request)
 * flows to the sink unchanged, so the seam is purely additive.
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
		// A throwing responder models a peer that fails to answer — swallow so
		// the test client surfaces no unhandled rejection; the server then sees
		// a never-reply (→ `Timeout`).
		return;
	}
	if (outcome === undefined) return; // swallow — never-replying peer
	reply(
		'error' in outcome
			? // Test wire-frames keep `code` a plain `number` (not the branded
				// `JsonrpcServerErrorCode`), so cast at the builder boundary.
				create_jsonrpc_error_response(request.id, outcome.error as never)
			: create_jsonrpc_response(request.id, outcome.result)
	);
};

// ---------------------------------------------------------------------
// WsClient — the test-driver surface every impl implements.
// ---------------------------------------------------------------------

/**
 * Default wait-for timeout shared across in-process + cross-process
 * impls. Tunable per-call via the `timeout_ms` parameter. Sized for an
 * in-process harness; a wait on a spawned backend passes
 * `WS_CROSS_PROCESS_TIMEOUT_MS`.
 */
export const WS_CLIENT_DEFAULT_TIMEOUT_MS = 1000;

/**
 * The bound on a cross-process suite's wait for a frame, a close, or a reply
 * from a spawned backend — a bound on a hang only, so a loaded machine
 * doesn't fail a correct backend. Under the cross projects' per-test timeout,
 * so a wait that never ends fails naming what it waited on. A wait that must
 * outlast a server deadline (a peer request's) sets its own.
 */
export const WS_CROSS_PROCESS_TIMEOUT_MS = 5000;

/**
 * The receive-side state both `WsClient` impls share: the inbound log and
 * pending `wait_for`s (`deliver_inbound`'s `received` and `waiters`), and the
 * close waiters the impl's close handler resolves.
 */
export interface WsWaiters {
	/** Every inbound message, in order — what `WsClient.messages` returns. */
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
 * Create the shared receive-side state for a `WsClient` impl. A timed-out
 * waiter is dropped, so a later message doesn't iterate it and the lists
 * don't grow across timed-out waits.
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

/** Options for `WsClient.request`. */
export interface WsClientRequestOptions {
	/** The request's id; omitted, one is generated, unique in the process. */
	readonly id?: JsonrpcRequestId;
	/** How long to wait for the answer; defaults to the client's own default. */
	readonly timeout_ms?: number;
}

/**
 * The params `WsClient.request` sends: what JSON-RPC allows — an object (an
 * array included), or none. A string or number is refused at compile time,
 * so an old `request(id, method, params)` call, whose second argument is a
 * method name, fails to typecheck rather than sending the id as the method.
 */
export type WsClientRequestParams = object | undefined;

let next_ws_client_request_id = 0;

/**
 * Send a JSON-RPC request over `client` and await its answer — the one
 * `WsClient.request` both drivers run.
 *
 * @param client - the driver's `send` and `wait_for`
 * @param method - the method
 * @param params - the params, sent as given
 * @param options - the id and the timeout
 * @returns the answer's `result`
 * @throws Error if `params` is a string or number — an old `request(id, method,
 *   params)` call an untyped caller made — before anything is sent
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

/** A test WS client: send requests, inspect / await incoming messages. */
export interface WsClient {
	/**
	 * Send a JSON-RPC message (request or notification) to the server.
	 *
	 * @throws Error if called after `close()` resolves — every impl
	 *   rejects sends on a closed socket so post-close test bugs surface
	 *   immediately rather than silently dropping.
	 */
	send: (message: unknown) => Promise<void>;
	/**
	 * Send a JSON-RPC request and await its response. Resolves with the
	 * `result`; throws a `ThrownJsonrpcError` on an error frame, carrying the
	 * frame's `code` and `data`, its message naming the request, the code, the
	 * text, and any `data` — without this, asserting on `result.foo` for a
	 * failed request throws `Cannot read property 'foo' of undefined`, hiding
	 * the real cause. Use `send` + `wait_for(is_response_for(id))` directly
	 * when the test needs to assert on the error frame itself.
	 *
	 * @throws ThrownJsonrpcError if the server returns a JSON-RPC error frame
	 *   for the request
	 * @throws Error if called after the socket closed, or if `wait_for` times
	 *   out before a matching response arrives
	 */
	request: <R = unknown>(
		method: string,
		params: WsClientRequestParams,
		options?: WsClientRequestOptions
	) => Promise<R>;
	/**
	 * Close the connection. Returns a promise that resolves once the
	 * transport's own cleanup (and any `on_socket_close` for the
	 * in-process driver) has completed — tests that assert on post-close
	 * state should await.
	 */
	close: (code?: number, reason?: string) => Promise<void>;
	/**
	 * Wait for the server to close the connection. Resolves `true` if the
	 * socket closed within `timeout_ms`, `false` on timeout. The signal for
	 * server-initiated close — used by close-on-revoke tests that fire a
	 * revocation over a side channel and assert the live socket drops.
	 *
	 * Resolves `true` immediately when the socket is already closed.
	 * Distinct from `close()` (client-initiated): this awaits a close the
	 * test did not request. Mirrors `wait_for_close` on the SSE frame reader
	 * in `testing/sse_round_trip.ts`.
	 */
	wait_for_close: (timeout_ms?: number) => Promise<boolean>;
	/**
	 * The close code of the connection once it has closed — the server's
	 * (e.g. `WS_CLOSE_MESSAGE_TOO_BIG`), the test's own, or `1006` when the
	 * connection dropped without a close frame. `null` while open.
	 */
	readonly close_code: number | null;
	/**
	 * The close reason of the connection once it has closed — the text sent
	 * with `close_code` (e.g. `'connection limit'` with
	 * `WS_CLOSE_CONNECTION_LIMIT`), empty when the close carried none. `null`
	 * while open.
	 */
	readonly close_reason: string | null;
	/** Every message the server has sent, in arrival order. */
	readonly messages: ReadonlyArray<unknown>;
	/**
	 * Wait until a message satisfies `predicate`. Matches are checked
	 * against already-received messages first, then new arrivals until
	 * the timeout (defaults to `WS_CLIENT_DEFAULT_TIMEOUT_MS`).
	 *
	 * When `predicate` is a type guard (e.g. `is_notification_with<P>`),
	 * the result is narrowed automatically and callers don't need to
	 * spell `<JsonrpcNotificationFrame<P>>` on the call site.
	 *
	 * @throws Error if `timeout_ms` elapses before a matching message
	 *   arrives — the pending waiter is dropped from the internal list so
	 *   later messages don't keep iterating it.
	 */
	wait_for: {
		<T>(predicate: (msg: unknown) => msg is T, timeout_ms?: number): Promise<T>;
		// eslint-disable-next-line @typescript-eslint/unified-signatures
		<T = unknown>(predicate: (msg: unknown) => boolean, timeout_ms?: number): Promise<T>;
	};
}
