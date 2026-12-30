import '../assert_dev_env.ts';

/**
 * A raw-socket WebSocket client for tests that need to misbehave, or to
 * control exactly which bytes reach the server when.
 *
 * A client library answers a close frame itself, sends nothing until its
 * `open` event, and reads whatever arrives, so three server behaviors can't be
 * reached through one: what the server does with a client that **withholds its
 * close frame**, with frames that arrive **with the handshake**, before the
 * connection can have been admitted, and with a client that **stops reading**.
 * This speaks just enough RFC 6455 over `node:net` to do all three — the upgrade
 * request, masked client text frames and pings, and unmasked server frames — and
 * deliberately never replies to a close, nor to a ping.
 *
 * Small unfragmented frames only: a server frame of 64 KiB or more throws from
 * the socket's handler, where no caller can catch it.
 *
 * @module
 */

import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';

/** RFC 6455 opcode of a text frame. */
export const RAW_WS_OPCODE_TEXT = 0x1;
/** RFC 6455 opcode of a close frame. */
const RAW_WS_OPCODE_CLOSE = 0x8;
/** RFC 6455 opcode of a ping. */
const RAW_WS_OPCODE_PING = 0x9;
/** RFC 6455 opcode of a pong. */
export const RAW_WS_OPCODE_PONG = 0xa;

/**
 * The headers that make a request a WebSocket upgrade, for a probe of how a
 * server answers one, such as a refusal at its origin, auth or role gate.
 * `fetch` refuses to send them: use `raw_http_send`. The key is RFC 6455's
 * sample nonce.
 */
export const RAW_WS_UPGRADE_HEADERS: Readonly<Record<string, string>> = {
	connection: 'Upgrade',
	upgrade: 'websocket',
	'sec-websocket-version': '13',
	'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ=='
};

/** One frame the server sent. */
export interface RawWsFrame {
	opcode: number;
	payload: Buffer;
}

/** A WebSocket client that sends frames and never answers a close. */
export interface RawWsClient {
	/**
	 * The server's `101` response head as it arrived, `latin1`-decoded, through
	 * its closing blank line — for reading the headers an accepted upgrade
	 * carries (`raw_http_header_values`).
	 */
	handshake: string;
	/** Every frame the server sent, in order. */
	frames: Array<RawWsFrame>;
	/**
	 * Send one masked text frame. Throws when `text` is 64 KiB or more in UTF-8.
	 * On a closed connection it sends nothing and doesn't throw.
	 */
	send_text: (text: string) => void;
	/**
	 * Send one masked ping for each payload, all in one TCP write. Throws when a
	 * payload is over 125 bytes in UTF-8, the most a ping may carry. On a closed
	 * connection it sends nothing and doesn't throw.
	 */
	send_pings: (payloads: ReadonlyArray<string>) => void;
	/**
	 * Stop reading the connection, for good: `frames` stays as it is, and what the
	 * server sends backs up in the kernel's buffers and then in the server.
	 */
	stop_reading: () => void;
	/**
	 * Resolves once the TCP connection has closed. A client that has stopped
	 * reading learns of it only by a write that fails, so keep sending.
	 */
	closed: Promise<void>;
	/**
	 * Resolves with the first frame, already received or not, matching
	 * `predicate`. Rejects after `timeout_ms`, 2000 by default.
	 */
	wait_for: (predicate: (frame: RawWsFrame) => boolean, timeout_ms?: number) => Promise<RawWsFrame>;
	/** Drop the TCP connection, with no close handshake. */
	destroy: () => void;
}

export interface RawWsConnectOptions {
	port: number;
	/** @default '127.0.0.1' */
	hostname?: string;
	/** The WebSocket endpoint path (e.g. `/api/ws`). */
	path: string;
	/**
	 * The `Host` line's value, or `null` to write none — for an upgrade whose
	 * `header_lines` carry the `Host` lines it means to send.
	 *
	 * @default `${hostname}:${port}`
	 */
	host?: string | null;
	/** Extra upgrade request headers — `Cookie`, `Origin`. */
	headers?: Record<string, string>;
	/**
	 * Header lines written after `headers`, each `Name: value`, in order and as
	 * given, `latin1` (one character a byte) — a name may repeat, and a byte
	 * above `0x7F` goes out as itself. For an upgrade whose credential lines
	 * must reach the server exactly as a test spells them.
	 */
	header_lines?: ReadonlyArray<string>;
	/**
	 * Text frames to write in the **same TCP write** as the upgrade request, so
	 * they are in the server's hands before the handshake is answered — and so
	 * before the connection can have been admitted.
	 */
	pipelined?: ReadonlyArray<string>;
}

/** Whether a frame is a close frame. */
export const is_raw_ws_close = (frame: RawWsFrame): boolean => frame.opcode === RAW_WS_OPCODE_CLOSE;

/** The close code a close frame carries, or `null` when it carries none. */
export const raw_ws_close_code = (frame: RawWsFrame): number | null =>
	frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : null;

/** Encode one masked, final client frame. */
const encode_client_frame = (opcode: number, text: string): Buffer => {
	const payload = Buffer.from(text, 'utf-8');
	if (payload.length >= 65_536) throw new Error('raw ws: payload too large for this test client');
	const first = 0x80 | opcode;
	const header =
		payload.length < 126
			? Buffer.from([first, 0x80 | payload.length])
			: Buffer.from([first, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
	const mask = randomBytes(4);
	const masked = Buffer.from(payload);
	for (let i = 0; i < masked.length; i++) masked[i]! ^= mask[i % 4]!;
	return Buffer.concat([header, mask, masked]);
};

/** Encode one masked client text frame. */
const encode_client_text = (text: string): Buffer => encode_client_frame(RAW_WS_OPCODE_TEXT, text);

/** Encode one masked client ping. */
const encode_client_ping = (text: string): Buffer => {
	if (Buffer.byteLength(text, 'utf-8') > 125) {
		throw new Error('raw ws: a ping carries at most 125 bytes');
	}
	return encode_client_frame(RAW_WS_OPCODE_PING, text);
};

/** Split complete server frames off the front of `buffer` (server frames are unmasked). */
const take_frames = (buffer: Buffer): { frames: Array<RawWsFrame>; rest: Buffer } => {
	const frames: Array<RawWsFrame> = [];
	let offset = 0;
	for (;;) {
		if (buffer.length - offset < 2) break;
		const opcode = buffer[offset]! & 0x0f;
		let length = buffer[offset + 1]! & 0x7f;
		let header = 2;
		if (length === 126) {
			if (buffer.length - offset < 4) break;
			length = buffer.readUInt16BE(offset + 2);
			header = 4;
		} else if (length === 127) {
			throw new Error('raw ws: 64-bit frame lengths are not supported by this test client');
		}
		if (buffer.length - offset < header + length) break;
		frames.push({ opcode, payload: buffer.subarray(offset + header, offset + header + length) });
		offset += header + length;
	}
	return { frames, rest: buffer.subarray(offset) };
};

/**
 * Upgrade a raw TCP socket to a WebSocket, resolving once the server answers
 * `101`. There is no timeout: a server that holds the connection and never
 * answers leaves this pending.
 *
 * @throws Error when the server answers with another status, or the connection
 *   fails or closes first
 */
export const connect_raw_ws = (options: RawWsConnectOptions): Promise<RawWsClient> =>
	new Promise((resolve, reject) => {
		const {
			port,
			hostname = '127.0.0.1',
			path,
			host = `${hostname}:${port}`,
			headers = {},
			header_lines = [],
			pipelined = []
		} = options;
		const socket = connect(port, hostname);
		const frames: Array<RawWsFrame> = [];
		const waiters: Array<{
			predicate: (frame: RawWsFrame) => boolean;
			resolve: (frame: RawWsFrame) => void;
		}> = [];
		let buffer: Buffer = Buffer.alloc(0);
		let upgraded = false;

		const client: RawWsClient = {
			handshake: '',
			frames,
			send_text: (text) => {
				socket.write(encode_client_text(text));
			},
			send_pings: (payloads) => {
				socket.write(Buffer.concat(payloads.map(encode_client_ping)));
			},
			stop_reading: () => {
				socket.pause();
			},
			closed: new Promise((resolve_closed) => socket.once('close', () => resolve_closed())),
			wait_for: (predicate, timeout_ms = 2000) => {
				const found = frames.find(predicate);
				if (found) return Promise.resolve(found);
				return new Promise((resolve_frame, reject_frame) => {
					const waiter = {
						predicate,
						resolve: (frame: RawWsFrame) => {
							clearTimeout(timer);
							resolve_frame(frame);
						}
					};
					const timer = setTimeout(() => {
						waiters.splice(waiters.indexOf(waiter), 1);
						reject_frame(new Error(`raw ws: no matching frame within ${timeout_ms}ms`));
					}, timeout_ms);
					waiters.push(waiter);
				});
			},
			destroy: () => socket.destroy()
		};

		socket.on('error', reject);
		// a server may close without an error and without a whole response head; once
		// the upgrade has settled this does nothing
		socket.on('close', () => reject(new Error('raw ws: connection closed before the upgrade')));
		socket.on('connect', () => {
			const request = [
				`GET ${path} HTTP/1.1`,
				...(host === null ? [] : [`Host: ${host}`]),
				'Upgrade: websocket',
				'Connection: Upgrade',
				`Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
				'Sec-WebSocket-Version: 13',
				...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
				''
			].join('\r\n');
			const raw_lines = header_lines.map((line) => `${line}\r\n`).join('') + '\r\n';
			// one write, so the pipelined frames can't trail the handshake
			socket.write(
				Buffer.concat([
					Buffer.from(request, 'utf-8'),
					Buffer.from(raw_lines, 'latin1'),
					...pipelined.map(encode_client_text)
				])
			);
		});
		socket.on('data', (chunk: Buffer) => {
			buffer = Buffer.concat([buffer, chunk]);
			if (!upgraded) {
				const end = buffer.indexOf('\r\n\r\n');
				if (end === -1) return;
				const status_line = buffer.subarray(0, end).toString('utf-8').split('\r\n')[0]!;
				if (!/^HTTP\/1\.1 101\b/u.test(status_line)) {
					reject(new Error(`raw ws: upgrade refused: ${status_line}`));
					socket.destroy();
					return;
				}
				upgraded = true;
				client.handshake = buffer.subarray(0, end + 4).toString('latin1');
				buffer = buffer.subarray(end + 4);
				resolve(client);
			}
			const taken = take_frames(buffer);
			buffer = taken.rest;
			for (const frame of taken.frames) {
				frames.push(frame);
				// Deliberately no reply to a close frame — this client withholds it.
				for (const waiter of waiters.slice()) {
					if (waiter.predicate(frame)) {
						waiters.splice(waiters.indexOf(waiter), 1);
						waiter.resolve(frame);
					}
				}
			}
		});
	});
