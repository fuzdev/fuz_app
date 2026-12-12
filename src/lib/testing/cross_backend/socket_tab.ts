import '../assert_dev_env.ts';

/**
 * One browser tab's socket, over the harness's real sockets: what a
 * cross-process test drives a frontend client through (a `RoomClient` over
 * `create_room_rpc`, a client over `create_presence_rpc`, a consumer's own).
 *
 * A `SocketTab` is a `WsRequestSocket`, so the RPC wrappers take it as they
 * take the browser's `FrontendWebsocketClient`. The socket it sends on is
 * swapped by hand (`connect`, `drop`), as the browser's reconnects would.
 * Notifications reach its sink in the order the socket heard them: `pump`
 * hands over every one heard so far, and `request` hands over every one heard
 * ahead of its answer before it resolves, as a socket's frames arrive in a
 * browser. Nothing follows the connection on its own off the browser
 * (`$effect.root` is a no-op there), so `connect` and `drop` call the sink's
 * `sync_connection`.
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
	/** How long a request waits for its answer. Default `SOCKET_TAB_WAIT_MS`. */
	readonly wait_ms?: number;
	/** The prefix of the request ids the tab generates. Default `'tab'`. */
	readonly id_prefix?: string;
}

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

	/** Whether the tab's socket is open. */
	get connected(): boolean {
		return this.socket !== null && this.socket.close_code === null;
	}

	/** The tab's socket, the connection's identity; a new one on each `connect`. */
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
	 *
	 * @param socket - the tab's new socket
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
	 * Send a request on the current socket and read its answer, handing the
	 * sink every notification ahead of it first. A refusal rejects as the
	 * browser socket's `request` does, with a `ThrownJsonrpcError` carrying the
	 * code and `data`; a socket that is down, or that closes before the answer,
	 * with `service_unavailable`.
	 *
	 * @param method - the method
	 * @param params - the params
	 * @returns the answer's `result`
	 * @throws ThrownJsonrpcError on a refusal or a socket down
	 */
	async request(method: string, params: unknown): Promise<unknown> {
		const socket = this.socket;
		if (socket === null || socket.close_code !== null) {
			throw new ThrownJsonrpcError(JSONRPC_ERROR_CODES.service_unavailable, 'the socket is down');
		}
		const id = `${this.#id_prefix}_${++next_socket_tab_id}`;
		await socket.send({ jsonrpc: '2.0', id, method, params });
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
