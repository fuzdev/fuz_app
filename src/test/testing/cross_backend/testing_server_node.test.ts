/**
 * The Node test-server adapter's `ServeHandle.shutdown` over a real server and
 * a client that keeps its connections alive.
 *
 * Node's `server.close()` ends the connections idle when it is called, not one
 * that goes idle later, which stays open for its keep-alive. The shutdown must
 * not wait that out: the cross-backend teardown would kill the server first.
 *
 * @module
 */

import { assert, test } from 'vitest';
import { Agent, get, type IncomingMessage } from 'node:http';
import { createServer, type AddressInfo } from 'node:net';
import { wait } from '@fuzdev/fuz_util/async.ts';

import { create_node_testing_adapter } from '#lib/testing/cross_backend/testing_server_node.ts';

/** Under the client's and the server's keep-alive, which are seconds long. */
const SETTLE_TIMEOUT_MS = 2_000;

const find_free_port = (): Promise<number> =>
	new Promise((resolve, reject) => {
		const server = createServer();
		server.on('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as AddressInfo;
			server.close(() => resolve(port));
		});
	});

test('shutdown waits for the request in flight and not for its connection to time out', async () => {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const port = await find_free_port();
	const handle = create_node_testing_adapter().serve({
		fetch: async () => {
			reached.resolve();
			await gate.promise;
			return new Response('done');
		},
		port,
		hostname: '127.0.0.1'
	});
	const agent = new Agent({ keepAlive: true });
	try {
		const body = new Promise<string>((resolve, reject) => {
			get({ port, host: '127.0.0.1', agent }, (response: IncomingMessage) => {
				let text = '';
				response.setEncoding('utf8');
				response.on('data', (chunk: string) => (text += chunk));
				response.on('end', () => resolve(text));
				response.on('error', reject);
			}).on('error', reject);
		});
		await reached.promise;

		let settled = false;
		const shutdown = handle.shutdown().then(() => {
			settled = true;
		});
		await wait(100);
		assert.ok(!settled, 'the request in flight holds the shutdown');

		gate.resolve();
		assert.strictEqual(await body, 'done');
		await Promise.race([shutdown, wait(SETTLE_TIMEOUT_MS)]);
		assert.ok(settled, 'the shutdown settles once the response is done');
	} finally {
		agent.destroy();
	}
});

test('shutdown sends all of a response its client is still reading', async () => {
	// more than the socket buffers hold, so the end of it waits in the server
	const size = 32 * 1024 * 1024;
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const port = await find_free_port();
	const handle = create_node_testing_adapter().serve({
		fetch: async () => {
			reached.resolve();
			await gate.promise;
			return new Response(new Uint8Array(size));
		},
		port,
		hostname: '127.0.0.1'
	});
	const agent = new Agent({ keepAlive: true });
	try {
		const received = new Promise<number>((resolve, reject) => {
			get({ port, host: '127.0.0.1', agent }, (response: IncomingMessage) => {
				let length = 0;
				// left unread for a while after the handler has answered
				setTimeout(() => {
					response.on('data', (chunk: Buffer) => (length += chunk.length));
				}, 200);
				response.on('end', () => resolve(length));
				response.on('error', reject);
			}).on('error', reject);
		});
		await reached.promise;
		const shutdown = handle.shutdown();
		gate.resolve();
		assert.strictEqual(await received, size);
		await shutdown;
	} finally {
		agent.destroy();
	}
});
