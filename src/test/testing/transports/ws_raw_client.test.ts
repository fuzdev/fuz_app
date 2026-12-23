/**
 * Tests for `connect_raw_ws`'s failed upgrade: a refusal, and a connection the
 * server closes before it has sent a whole response head, both reject. Each
 * case runs against a local TCP server that answers by hand.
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
