import '../assert_dev_env.ts';

/**
 * One browser tab's socket, over the harness's real sockets: what a
 * cross-process test drives a frontend client through (a `RoomClient` over
 * `create_room_rpc`, a client over `create_presence_rpc`, a consumer's own).
 *
 * A `SocketTab` is a `WsRequestSocket`, so the RPC wrappers take it as they
 * take the browser's `FrontendWebsocketClient`. The socket it sends on is
 * swapped by hand (`connect`, `drop`), as the browser's reconnects would.
 * Notifications reach its sink only during a `pump`, `until`, `request` or
 * `drop`, in the order the socket heard them. Nothing follows the connection on
 * its own off the browser (`$effect.root` is a no-op there), so `connect` and
 * `drop` call the sink's `sync_connection`.
 *
 * Svelte-free: it imports no client, so a consumer's harness with no Svelte
 * in its test graph uses it too.
 *
 * ```ts
 * // the sink reads `rooms` only once the tab connects, after it is built
 * const tab = new SocketTab({
 *   receive: (method, params) => rooms.receive(method, params),
 *   sync_connection: () => rooms.sync_connection()
 * });
 * const rooms = new RoomClient(create_room_rpc(tab));
 * tab.connect(await open_session_ws(target, account, {admitted: true}));
 * ```
 *
 * @module
 */

import { assert } from 'vitest';

import type { JsonrpcErrorCode } from '../../http/jsonrpc.ts';
import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '../../http/jsonrpc_errors.ts';
import type { WsRequestSocket } from '../../actions/ws_request_rpc.ts';
import {
	is_response_for,
	type JsonrpcErrorResponseFrame,
	type WsClient
} from '../transports/ws_client.ts';

/** The default bound on a `SocketTab` request's answer and its `until` wait, in milliseconds. */
export const SOCKET_TAB_WAIT_MS = 5000;

/** Where a `SocketTab` hands what its socket hears. */
export interface SocketTabSink {
	/** A notification the socket heard, in order. */
	receive: (method: string, params: unknown) => void;
	/** Called after the tab's socket is swapped or dropped, so the client reads the new connection. */
	sync_connection?: () => void;
}

/** Options for a `SocketTab`. */
export interface SocketTabOptions {
	/**
	 * How long a request waits for its answer, and `until` for its condition, in
	 * milliseconds.
	 *
	 * @default SOCKET_TAB_WAIT_MS
	 */
	readonly wait_ms?: number;
	/**
	 * The prefix of the request ids the tab generates.
	 *
	 * @default 'tab'
	 */
	readonly id_prefix?: string;
}

/**
 * What `WsClient.send` throws on a closing or closed socket, in both
 * `testing/transports/ws_transport.ts` and `testing/ws_round_trip.ts`.
 */
const SEND_AFTER_CLOSE_MESSAGE = 'send after close';

let next_socket_tab_id = 0;

/** One tab's socket over the harness's sockets — see the module doc. */
export class SocketTab implements WsRequestSocket {
	/** The socket the tab sends on, open or not; `null` before the first `connect`. */
	socket: WsClient | null = null;
	readonly #sink: SocketTabSink;
	readonly #wait_ms: number;
	readonly #id_prefix: string;
	#cursor = 0;

	constructor(sink: SocketTabSink, options?: SocketTabOptions) {
		this.#sink = sink;
		this.#wait_ms = options?.wait_ms ?? SOCKET_TAB_WAIT_MS;
		this.#id_prefix = options?.id_prefix ?? 'tab';
	}

	/** Whether the tab has a socket that hasn't closed. Still `true` while it is closing. */
	get connected(): boolean {
		return this.socket !== null && this.socket.close_code === null;
	}

	/**
	 * The tab's socket, whose identity tells a client one connection from another.
	 * Still the closed socket after `drop`, where `connected` turns `false`.
	 */
	get ws(): WsClient | null {
		return this.socket;
	}

	/** Hand the sink every notification the current socket has heard. */
	pump(): void {
		const socket = this.socket;
		if (socket) this.#deliver(socket, socket.messages.length);
	}

	/**
	 * Send on `socket` from now on, and let the client see the new connection.
	 * Every notification `socket` has heard, before this call too, is still to be
	 * handed over, so connecting the same socket again repeats them.
	 *
	 * The old socket isn't closed. Its notifications not yet handed over are
	 * skipped, so `pump` first to get them.
	 */
	connect(socket: WsClient): void {
		this.socket = socket;
		this.#cursor = 0;
		this.#sink.sync_connection?.();
	}

	/** Hand over what the socket heard, close it, and let the client see it gone. */
	async drop(): Promise<void> {
		this.pump();
		await this.socket?.close();
		this.#sink.sync_connection?.();
	}

	/**
	 * Send a request on the current socket and return the answer's `result`, first
	 * handing the sink every notification heard ahead of the answer. When `connect`
	 * swapped the socket meanwhile, those are not handed over.
	 *
	 * @throws ThrownJsonrpcError on a refusal, with its code and `data`, as the
	 *   browser socket's `request` does, or with `service_unavailable` when the
	 *   tab has no socket, or it was closing already or closed before the answer
	 * @throws Error when no answer arrives within `SocketTabOptions.wait_ms`
	 */
	async request(method: string, params: unknown): Promise<unknown> {
		const socket = this.socket;
		if (socket === null || socket.close_code !== null) {
			throw new ThrownJsonrpcError(JSONRPC_ERROR_CODES.service_unavailable, 'the socket is down');
		}
		const id = `${this.#id_prefix}_${++next_socket_tab_id}`;
		try {
			await socket.send({ jsonrpc: '2.0', id, method, params });
		} catch (error) {
			// a closing socket has no `close_code` yet, so only its send tells
			if (error instanceof Error && error.message === SEND_AFTER_CLOSE_MESSAGE) {
				throw new ThrownJsonrpcError(
					JSONRPC_ERROR_CODES.service_unavailable,
					'the socket is closing'
				);
			}
			throw error;
		}
		const is_answer = is_response_for(id);
		await Promise.race([
			socket.wait_for(is_answer, this.#wait_ms),
			socket.wait_for_close(this.#wait_ms)
		]);
		const index = socket.messages.findIndex(is_answer);
		if (index === -1) {
			throw new ThrownJsonrpcError(JSONRPC_ERROR_CODES.service_unavailable, 'the socket closed');
		}
		if (socket === this.socket) this.#deliver(socket, index + 1);
		const frame = socket.messages[index] as {
			result?: unknown;
			error?: JsonrpcErrorResponseFrame['error'];
		};
		if (frame.error) {
			throw new ThrownJsonrpcError(
				frame.error.code as JsonrpcErrorCode,
				frame.error.message,
				frame.error.data
			);
		}
		return frame.result;
	}

	/**
	 * Wait until `done` holds, pumping the tab before each check, failing the
	 * test after `wait_ms`.
	 *
	 * @param done - the condition, read through the tab's client
	 * @param what - what is awaited, for the failure
	 * @param wait_ms - the bound; default the tab's own (`SocketTabOptions.wait_ms`)
	 */
	async until(done: () => boolean, what: string, wait_ms: number = this.#wait_ms): Promise<void> {
		const end = Date.now() + wait_ms;
		for (;;) {
			this.pump();
			if (done()) return;
			if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}

	#deliver(socket: WsClient, end: number): void {
		const messages = socket.messages;
		while (this.#cursor < end) {
			const frame = messages[this.#cursor++] as {
				method?: unknown;
				id?: unknown;
				params?: unknown;
			};
			if (typeof frame.method === 'string' && frame.id === undefined) {
				this.#sink.receive(frame.method, frame.params);
			}
		}
	}
}
