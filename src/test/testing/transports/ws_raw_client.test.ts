/**
 * Tests for `connect_raw_ws`: a failed upgrade rejects, whether the server
 * refuses it or closes before it has sent a whole response head, and the pings
 * and the close an upgraded client has. Each case runs against a local TCP
 * server that answers by hand.
 *
 * @module
 */

import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';

import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import { afterEach, assert, describe, test } from 'vitest';

import { connect_raw_ws } from '#lib/testing/transports/ws_raw_client.ts';

const servers: Array<Server> = [];

afterEach(async () => {
	await Promise.all(
		servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve())))
	);
});

/** A server handing each connection to `respond` once a request has arrived on it. */
const start_server = async (respond: (socket: Socket) => void): Promise<number> => {
	const server = createServer((socket) => {
		socket.on('error', () => {});
		socket.once('data', () => respond(socket));
	});
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return (server.address() as AddressInfo).port;
};

describe('connect_raw_ws failed upgrade', () => {
	test('a status other than 101 rejects, naming the status line', async () => {
		const port = await start_server((socket) => {
			socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
		});
		const error = await assert_rejects(() => connect_raw_ws({ port, path: '/ws' }));
		assert.include(error.message, 'HTTP/1.1 403 Forbidden');
	});

	test('a connection closed with no answer rejects', async () => {
		const port = await start_server((socket) => socket.end());
		const error = await assert_rejects(() => connect_raw_ws({ port, path: '/ws' }));
		assert.include(error.message, 'closed');
	});

	test('a connection closed partway through the response head rejects', async () => {
		const port = await start_server((socket) => {
			socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: web');
		});
		const error = await assert_rejects(() => connect_raw_ws({ port, path: '/ws' }));
		assert.include(error.message, 'closed');
	});
});

describe('connect_raw_ws after the upgrade', () => {
	const ACCEPT = 'HTTP/1.1 101 Switching Protocols\r\n\r\n';

	/** The opcode and unmasked payload of each frame in `bytes`, all of them short. */
	const read_client_frames = (bytes: Buffer): Array<[opcode: number, payload: string]> => {
		const frames: Array<[number, string]> = [];
		for (let at = 0; at < bytes.length;) {
			assert.strictEqual(bytes[at]! & 0x80, 0x80, 'a final frame');
			assert.strictEqual(bytes[at + 1]! & 0x80, 0x80, 'a masked frame');
			const length = bytes[at + 1]! & 0x7f;
			const mask = bytes.subarray(at + 2, at + 6);
			const payload = Buffer.from(bytes.subarray(at + 6, at + 6 + length));
			for (let i = 0; i < length; i++) payload[i]! ^= mask[i % 4]!;
			frames.push([bytes[at]! & 0x0f, payload.toString('utf-8')]);
			at += 6 + length;
		}
		return frames;
	};

	test('send_pings writes a masked ping for each payload, in order', async () => {
		const received = Promise.withResolvers<Buffer>();
		const port = await start_server((socket) => {
			let bytes = Buffer.alloc(0);
			socket.on('data', (chunk) => {
				bytes = Buffer.concat([bytes, chunk]);
			});
			socket.on('end', () => {
				received.resolve(bytes);
				socket.end();
			});
			socket.write(ACCEPT);
		});
		const client = await connect_raw_ws({ port, path: '/ws' });
		const longest = 'x'.repeat(125);
		client.send_pings(['a', '', longest]);
		assert.throws(() => client.send_pings(['b', `${longest}x`]), /at most 125 bytes/);
		client.destroy();
		await client.closed;
		assert.deepStrictEqual(read_client_frames(await received.promise), [
			[0x9, 'a'],
			[0x9, ''],
			[0x9, longest]
		]);
	});

	test('closed resolves for a client that stopped reading, once a write fails', async () => {
		const port = await start_server((socket) => {
			socket.write(ACCEPT);
			setImmediate(() => socket.resetAndDestroy());
		});
		const client = await connect_raw_ws({ port, path: '/ws' });
		client.stop_reading();
		const sending = setInterval(() => client.send_pings(['still here']), 5);
		try {
			await client.closed;
		} finally {
			clearInterval(sending);
		}
		assert.deepStrictEqual(client.frames, []);
	});
});
