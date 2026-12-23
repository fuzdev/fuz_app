import '../assert_dev_env.ts';

/**
 * A `WsClient` over a real WebSocket to a spawned test backend.
 *
 * It uses the `ws` package, an optional peer dependency of fuz_app, so a project
 * running cross-process tests installs it (`npm install --save-dev ws`).
 *
 * @module
 */

import type { ClientRequest, IncomingMessage } from 'node:http';
import { WebSocket, type RawData } from 'ws';

import {
	create_ws_waiters,
	deliver_inbound,
	request_over_ws_client,
	type WsClient,
	type WsRequestResponder
} from './ws_client.ts';
import { heartbeat_action_spec } from '../../actions/heartbeat.ts';

/**
 * A cross-process `WsClient` that can also send what a JSON-serializing `send`
 * can't: a frame that isn't JSON, or a binary one.
 */
export interface WsTransportClient extends WsClient {
	/**
	 * Send `text` as one text frame, unserialized.
	 *
	 * @throws Error if called after the socket closed
	 */
	send_text: (text: string) => Promise<void>;
	/**
	 * Send `bytes` as one binary frame.
	 *
	 * @throws Error if called after the socket closed
	 */
	send_binary: (bytes: Uint8Array) => Promise<void>;
}

/**
 * How long a refused upgrade's body may take to arrive before the transport
 * closes the connection and rejects with what came — a refusal whose body
 * never ends would otherwise leave the open pending forever.
 */
export const WS_REFUSAL_BODY_TIMEOUT_MS = 1000;

/**
 * A WebSocket upgrade the server answered with an HTTP response instead of
 * `101` — the refusal's status and body, so a test can tell an origin refusal
 * (403) from a missing credential (401) instead of accepting any failure.
 */
export class WsUpgradeRefusedError extends Error {
	/** The refusal's HTTP status. */
	readonly status: number;
	/** The refusal's body as text, or what arrived of it within `WS_REFUSAL_BODY_TIMEOUT_MS`. */
	readonly body: string;

	constructor(url: string, status: number, body: string) {
		super(`ws upgrade to ${url} refused: Unexpected server response: ${status}`);
		this.name = 'WsUpgradeRefusedError';
		this.status = status;
		this.body = body;
	}
}

export interface WsTransportOptions {
	/** Base URL the binary is reachable at — e.g. `http://localhost:8788`. Converted to `ws://` for the upgrade. */
	readonly base_url: string;
	/** WebSocket endpoint path on the binary (e.g. `/api/ws`). */
	readonly ws_path: string;
	/**
	 * The upgrade's `Cookie` as `name=value` pairs, as `FetchTransport.cookies`
	 * returns them. When empty, a credential has to come in `headers`: a backend
	 * refuses an anonymous upgrade with a 401.
	 */
	readonly cookies: ReadonlyArray<string>;
	/**
	 * The upgrade's `Origin`. `null` adds none, which a daemon-token or bearer
	 * upgrade needs: both spines ignore either token beside an `Origin`.
	 *
	 * @default base_url
	 */
	readonly origin?: string | null;
	/**
	 * The timeout of a `wait_for`, `wait_for_close` or `request` that passes none.
	 *
	 * @default WS_CLIENT_DEFAULT_TIMEOUT_MS
	 */
	readonly default_timeout_ms?: number;
	/**
	 * Answers server-initiated requests, such as `peer/ping`. Without it they go
	 * unanswered and appear in `messages`.
	 */
	readonly on_request?: WsRequestResponder;
	/**
	 * Extra headers for the upgrade request, such as an `X-Forwarded-For`. A `Cookie` here is
	 * replaced by a non-empty `cookies`, and an `Origin` by `origin` unless that is `null`.
	 */
	readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Open a WebSocket to `options.base_url` + `ws_path`, resolving once the upgrade succeeds.
 * Each incoming frame, binary ones included, is parsed as JSON, and kept as a string when it
 * isn't JSON.
 *
 * An open socket is not yet an **admitted** connection: both spines answer
 * the handshake first and admit the connection a credential re-check later,
 * and deliver no server-initiated message to it until then. Requests sent
 * meanwhile are queued and answered, so a suite that only round-trips can
 * use this directly; one that waits for a push (a broadcast, a targeted
 * notification) opens with `create_admitted_ws_transport` instead.
 *
 * @throws WsUpgradeRefusedError if the server answers the upgrade with an
 *   HTTP response, carrying its status and body
 * @throws Error if the connection fails before the upgrade
 */
export const create_ws_transport = async (
	options: WsTransportOptions
): Promise<WsTransportClient> => {
	const { base_url, ws_path, cookies, origin, default_timeout_ms, on_request } = options;

	const ws_url = `${base_url.replace(/^http/i, 'ws')}${ws_path}`;
	const headers: Record<string, string> = { ...options.headers };
	if (cookies.length > 0) headers.Cookie = cookies.join('; ');

	const socket = new WebSocket(ws_url, {
		headers,
		// `ws` sends no `Origin` header when the option is undefined
		origin: origin === null ? undefined : (origin ?? base_url)
	});

	const { received, waiters, wait_for, wait_for_close, next_close, resolve_close } =
		create_ws_waiters(() => socket.readyState === WebSocket.CLOSED, default_timeout_ms);
	let close_error: Error | null = null;

	socket.on('message', (data: RawData) => {
		// `ws` may deliver Buffer / ArrayBuffer / Buffer[]; normalize to string.
		const text = Array.isArray(data)
			? Buffer.concat(data).toString('utf-8')
			: data instanceof ArrayBuffer
				? Buffer.from(data).toString('utf-8')
				: data.toString('utf-8');
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			// Non-JSON frame — store the raw string so tests that inspect
			// it still see the payload.
			parsed = text;
		}
		deliver_inbound(parsed, received, waiters, on_request, (message) => {
			if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
		});
	});

	let close_code: number | null = null;
	let close_reason: string | null = null;
	socket.on('close', (code: number, reason: Buffer) => {
		close_code = code;
		close_reason = reason.toString('utf-8');
		resolve_close();
	});

	await new Promise<void>((resolve, reject) => {
		let settled = false;
		const on_open = (): void => {
			settled = true;
			socket.on('error', (err) => {
				// rethrown by `close()`; a 'close' event follows
				close_error = err;
			});
			resolve();
		};
		const on_error = (err: Error): void => {
			if (settled) return;
			settled = true;
			reject(new Error(`ws upgrade to ${ws_url} failed: ${err.message}`));
		};
		// A listener here takes the refused response over from `ws`, which would
		// otherwise abort with only the status in an error message; read the
		// body, then close the connection. The socket is captured on entry: a
		// finished response drops its `socket`, so `req.destroy()` alone would
		// leave the connection open.
		const on_unexpected_response = (req: ClientRequest, res: IncomingMessage): void => {
			const tcp = res.socket;
			const chunks: Array<Buffer> = [];
			const finish = (): void => {
				clearTimeout(body_timer);
				req.destroy();
				tcp?.destroy();
				if (settled) return;
				settled = true;
				const body = Buffer.concat(chunks).toString('utf-8');
				reject(new WsUpgradeRefusedError(ws_url, res.statusCode ?? 0, body));
			};
			const body_timer = setTimeout(finish, WS_REFUSAL_BODY_TIMEOUT_MS);
			res.on('data', (chunk: Buffer) => chunks.push(chunk));
			res.once('end', finish);
			res.once('close', finish);
			res.once('error', finish);
		};
		socket.once('open', on_open);
		socket.on('error', on_error);
		socket.once('unexpected-response', on_unexpected_response);
	});

	const is_closed = (): boolean =>
		socket.readyState === WebSocket.CLOSING || socket.readyState === WebSocket.CLOSED;

	const send_text_impl = async (text: string): Promise<void> => {
		if (is_closed() || socket.readyState !== WebSocket.OPEN) throw new Error('send after close');
		socket.send(text);
	};
	const send_binary_impl = async (bytes: Uint8Array): Promise<void> => {
		if (is_closed() || socket.readyState !== WebSocket.OPEN) throw new Error('send after close');
		socket.send(bytes);
	};
	const send_impl = (message: unknown): Promise<void> => send_text_impl(JSON.stringify(message));

	return {
		get messages() {
			return received;
		},
		get close_code() {
			return close_code;
		},
		get close_reason() {
			return close_reason;
		},
		send: send_impl,
		send_text: send_text_impl,
		send_binary: send_binary_impl,
		request: (method, params, options) =>
			request_over_ws_client({ send: send_impl, wait_for }, method, params, options),
		async close(code, reason) {
			if (!is_closed()) socket.close(code, reason);
			if (socket.readyState !== WebSocket.CLOSED) {
				await next_close();
			}
			if (close_error) throw close_error;
		},
		wait_for,
		wait_for_close
	};
};

/** The request id `create_admitted_ws_transport` round-trips `heartbeat` under. */
export const WS_ADMISSION_PROBE_ID = 'admitted';

/**
 * Open a WebSocket and round-trip `heartbeat` on it, so the backend has
 * **admitted** the connection by the time this resolves.
 *
 * Open through this to wait for a server-initiated message
 * (`create_ws_transport`), or to register connections in a known order. A
 * request is answered only after admission.
 *
 * The endpoint must serve `heartbeat` (`protocol_actions`). Its response frame
 * (id `WS_ADMISSION_PROBE_ID`) stays in the client's `messages`.
 *
 * @throws WsUpgradeRefusedError if the server refuses the upgrade
 * @throws Error if the connection fails, or the heartbeat is refused or not
 *   answered within `default_timeout_ms`. The last two close the socket first,
 *   which takes up to 30 seconds when the server doesn't answer the close
 */
export const create_admitted_ws_transport = async (
	options: WsTransportOptions
): Promise<WsTransportClient> => {
	const client = await create_ws_transport(options);
	try {
		await client.request(heartbeat_action_spec.method, {}, { id: WS_ADMISSION_PROBE_ID });
	} catch (error) {
		await client.close().catch(() => {});
		throw error;
	}
	return client;
};
