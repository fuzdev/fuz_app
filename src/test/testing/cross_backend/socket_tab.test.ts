/**
 * Tests for `SocketTab.request` on a socket that can't carry it, over a real
 * `ws` server.
 *
 * @module
 */

import type { AddressInfo } from 'node:net';
import { afterEach, assert, beforeEach, describe, test } from 'vitest';
import { assert_rejects } from '@fuzdev/fuz_util/testing.ts';
import { WebSocketServer } from 'ws';

import { JSONRPC_ERROR_CODES, ThrownJsonrpcError } from '#lib/http/jsonrpc_errors.ts';
import { SocketTab } from '#lib/testing/cross_backend/socket_tab.ts';
import { create_ws_transport } from '#lib/testing/transports/ws_transport.ts';

let server: WebSocketServer;

beforeEach(async () => {
	server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
	await new Promise((resolve) => server.once('listening', resolve));
});

afterEach(async () => {
	for (const client of server.clients) client.terminate();
	await new Promise((resolve) => server.close(resolve));
});

const open_tab = async (): Promise<SocketTab> => {
	const { port } = server.address() as AddressInfo;
	const tab = new SocketTab({ receive: () => {} }, { wait_ms: 500 });
	tab.connect(
		await create_ws_transport({ base_url: `http://127.0.0.1:${port}`, ws_path: '/', cookies: [] })
	);
	return tab;
};

const assert_unavailable = async (tab: SocketTab): Promise<void> => {
	const error = await assert_rejects(() => tab.request('x', {}));
	assert.instanceOf(error, ThrownJsonrpcError);
	assert.strictEqual(error.code, JSONRPC_ERROR_CODES.service_unavailable);
};

describe('SocketTab.request', () => {
	test('rejects with service_unavailable while the socket is closing, as once it has closed', async () => {
		const tab = await open_tab();
		const dropped = tab.drop();
		assert.isNull(tab.socket!.close_code, 'still closing');
		await assert_unavailable(tab);
		await dropped;
		assert.isNotNull(tab.socket!.close_code, 'closed');
		await assert_unavailable(tab);
	});

	test('a send that fails on an open socket rejects with its own error', async () => {
		const tab = await open_tab();
		const error = await assert_rejects(() => tab.request('x', { value: 1n }));
		assert.instanceOf(error, TypeError);
	});
});
