/**
 * `register_action_ws` over a real Node WebSocket server, against a client
 * that **withholds its close frame**.
 *
 * `@hono/node-server` keeps firing `onMessage` after the server calls
 * `ws.close(…)`, until the close handshake completes — and a client that
 * never answers the close holds the socket in that state for the `ws` close
 * timeout. A well-behaved client library answers the close itself, so the
 * window can't be reached through one; this file drives a raw-socket client
 * instead (`connect_raw_ws`), reads the server's close frame, and keeps
 * sending.
 *
 * The cases assert that a socket the server closed — revoked, or evicted by
 * the per-account cap — runs no further handler. The control case sends on a
 * socket the server did *not* close, through the same raw client, so the
 * "nothing ran" assertions are the close's doing. One more case writes frames
 * in the same TCP write as the upgrade request — before `onOpen` can have run —
 * and asserts they are queued and dispatched rather than lost.
 *
 * @module
 */

import { afterEach, assert, describe, test, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { Hono } from 'hono';
import { serve, upgradeWebSocket, type ServerType } from '@hono/node-server';
import { WebSocketServer } from 'ws';
import { object, string } from '@fuzdev/fuz_schema/schema.ts';
import { Logger } from '@fuzdev/fuz_util/log.ts';

import { register_action_ws } from '#lib/actions/register_action_ws.ts';
import { noop_notification_sender } from '#lib/actions/notification_sender.ts';
import type { RequestResponseActionSpec } from '#lib/actions/action_spec.ts';
import type { ConnectionRegistry } from '#lib/actions/connection_registry.ts';
import { WS_CLOSE_CONNECTION_LIMIT, WS_CLOSE_SESSION_REVOKED } from '#lib/actions/transports.ts';
import { REQUEST_CONTEXT_KEY } from '#lib/auth/request_context.ts';
import { create_session_middleware } from '#lib/auth/session_middleware.ts';
import {
	RESOLVED_AUTH_KEY,
	TEST_CONTEXT_PRESET,
	TEST_CONTEXT_PRESET_KEY
} from '#lib/hono_context.ts';
import { create_test_resolved_auth } from '#lib/testing/resolved_auth.ts';
import { create_test_account, create_test_actor } from '#lib/testing/entities.ts';
import { create_stub_db } from '#lib/testing/stubs.ts';
import {
	raw_http_exchange,
	raw_http_header_values,
	raw_http_parse_response,
	raw_http_request,
	RAW_HTTP_READ_TIMEOUT_MS
} from '#lib/testing/transports/raw_http.ts';
import {
	connect_raw_ws,
	is_raw_ws_close,
	raw_ws_close_code,
	RAW_WS_OPCODE_TEXT,
	RAW_WS_UPGRADE_HEADERS,
	type RawWsClient,
	type RawWsFrame
} from '#lib/testing/transports/ws_raw_client.ts';

import { create_test_keyring } from '../auth/session_test_helpers.ts';
import { InboundBytesBudget } from '#lib/http/inbound_budget.ts';

const log = new Logger('test', { level: 'off' });

const ACCOUNT_ID = 'acc_raw';

/** A side-effecting action — what a revoked socket must not be able to run. */
const record_spec: RequestResponseActionSpec = {
	method: 'record',
	kind: 'request_response',
	initiator: 'frontend',
	auth: { account: 'required', actor: 'none' },
	side_effects: false,
	input: object({ value: string }),
	output: object({ value: string }),
	async: true,
	description: 'record a value'
};

const is_response_to =
	(id: number) =>
	(frame: RawWsFrame): boolean =>
		frame.opcode === RAW_WS_OPCODE_TEXT && JSON.parse(frame.payload.toString('utf-8')).id === id;

const record_request = (id: number, value: string): string =>
	JSON.stringify({ jsonrpc: '2.0', id, method: 'record', params: { value } });

interface TestServer {
	port: number;
	registry: ConnectionRegistry;
	/** Values the `record` handler ran with, in order. */
	recorded: Array<string>;
	/**
	 * Resolves once the server has read `count` messages over all its sockets
	 * and a handler any of them dispatched has run. A test that a message runs
	 * nothing waits on this, so it can't pass on a message still in flight.
	 */
	received: (count: number) => Promise<void>;
	close: () => Promise<void>;
}

const session_cookie_name = '__Host-test_session';

/**
 * `session_middleware` mounts the session middleware on every path, ahead of
 * the pre-baked credential, with a layer outside it that marks every response
 * on the way out.
 */
const start_server = async (
	max_connections_per_account?: number,
	session_middleware = false
): Promise<TestServer> => {
	const app = new Hono();
	if (session_middleware) {
		app.use('*', async (c, next) => {
			await next();
			c.res.headers.set('X-Outbound-Probe', '1');
		});
		app.use('*', create_session_middleware(create_test_keyring(), session_cookie_name));
	}
	// Stand in for the auth middleware chain: a session credential on one
	// account, pre-baked (no database behind this test).
	app.use('/ws', async (c, next) => {
		c.set(
			RESOLVED_AUTH_KEY,
			create_test_resolved_auth({
				credential_type: 'session',
				account: create_test_account({ id: ACCOUNT_ID }),
				session_id: 'raw_session'
			})
		);
		c.set(REQUEST_CONTEXT_KEY, {
			account: create_test_account({ id: ACCOUNT_ID }),
			actor: create_test_actor({ account_id: ACCOUNT_ID }),
			role_grants: []
		});
		c.set('auth_session_id', 'raw_session');
		c.set(TEST_CONTEXT_PRESET_KEY, TEST_CONTEXT_PRESET);
		await next();
	});
	const recorded: Array<string> = [];
	const { registry } = register_action_ws({
		record_role_snapshot_refusal: null,
		inbound_budget: new InboundBytesBudget(),
		notification_sender: noop_notification_sender,
		action_ip_rate_limiter: null,
		action_account_rate_limiter: null,
		action_mutation_rate_limiter: null,
		action_method_rate_limiters: new Map(),
		path: '/ws',
		connection_closer: null,
		request_tracker: null,
		app,
		upgradeWebSocket,
		allowed_origins: [],
		actions: [
			{
				spec: record_spec,
				handler: (input) => {
					recorded.push((input as { value: string }).value);
					return input;
				}
			}
		],
		db: create_stub_db(),
		max_connections_per_account,
		receive_timeout: null,
		log
	});
	let received = 0;
	const wss = new WebSocketServer({ noServer: true });
	wss.on('connection', (socket) => {
		socket.on('message', () => {
			received++;
		});
	});
	const server: ServerType = await new Promise((resolve) => {
		const s = serve(
			{
				fetch: app.fetch,
				port: 0,
				hostname: '127.0.0.1',
				websocket: { server: wss }
			},
			() => resolve(s)
		);
	});
	return {
		port: (server.address() as AddressInfo).port,
		registry,
		recorded,
		received: async (count) => {
			await vi.waitFor(() => assert.strictEqual(received, count), { timeout: 2000, interval: 5 });
			// a dispatch reaches its handler in microtasks, all run by the next turn
			await new Promise((resolve) => setImmediate(resolve));
		},
		close: () =>
			new Promise((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			})
	};
};

describe('register_action_ws on Node — a client that withholds its close frame', () => {
	const clients: Array<RawWsClient> = [];
	let server: TestServer | null = null;

	const open = async (): Promise<RawWsClient> => {
		const client = await connect_raw_ws({ port: server!.port, path: '/ws' });
		clients.push(client);
		return client;
	};

	afterEach(async () => {
		for (const client of clients.splice(0)) client.destroy();
		await server?.close();
		server = null;
	});

	test('control: an open socket dispatches every frame the raw client sends', async () => {
		server = await start_server();
		const client = await open();

		client.send_text(record_request(1, 'first'));
		await client.wait_for(is_response_to(1));
		client.send_text(record_request(2, 'second'));
		await client.wait_for(is_response_to(2));

		assert.deepStrictEqual(server.recorded, ['first', 'second']);
	});

	test('frames sent with the handshake dispatch in order once the socket is open', async () => {
		server = await start_server();
		// in the server's hands before `onOpen` has run, let alone admitted
		const client = await connect_raw_ws({
			port: server.port,
			path: '/ws',
			pipelined: [record_request(1, 'first'), record_request(2, 'second')]
		});
		clients.push(client);

		await client.wait_for(is_response_to(1));
		await client.wait_for(is_response_to(2));

		assert.deepStrictEqual(server.recorded, ['first', 'second']);
	});

	test('a revoked socket runs no further handler', async () => {
		server = await start_server();
		const client = await open();
		client.send_text(record_request(1, 'before revocation'));
		await client.wait_for(is_response_to(1));

		assert.strictEqual(
			server.registry.close_connections({ kind: 'account', account_id: ACCOUNT_ID as never }),
			1
		);
		const close = await client.wait_for(is_raw_ws_close);
		assert.strictEqual(raw_ws_close_code(close), WS_CLOSE_SESSION_REVOKED);

		// the close frame goes unanswered and the client keeps sending — the
		// server still reads these frames while its close handshake is pending
		client.send_text(record_request(2, 'after revocation'));
		client.send_text(record_request(3, 'and again'));
		await server.received(3);

		assert.deepStrictEqual(server.recorded, ['before revocation']);
		assert.strictEqual(
			client.frames.filter((frame) => frame.opcode === RAW_WS_OPCODE_TEXT).length,
			1,
			'no reply after the close either'
		);
	});

	test('a socket evicted by the connection cap runs no further handler', async () => {
		server = await start_server(1);
		const oldest = await open();
		oldest.send_text(record_request(1, 'oldest, before eviction'));
		await oldest.wait_for(is_response_to(1));

		const newest = await open();
		newest.send_text(record_request(1, 'newest'));
		await newest.wait_for(is_response_to(1));
		const close = await oldest.wait_for(is_raw_ws_close);
		assert.strictEqual(raw_ws_close_code(close), WS_CLOSE_CONNECTION_LIMIT);

		oldest.send_text(record_request(2, 'oldest, after eviction'));
		await server.received(3);

		assert.deepStrictEqual(server.recorded, ['oldest, before eviction', 'newest']);
	});
});

describe('register_action_ws on Node — the session cookie clear on an upgrade', () => {
	const CLEAR = '__Host-test_session=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0';
	const STALE_COOKIE_LINE = 'Cookie: __Host-test_session=stale.invalidsignature';
	const clients: Array<RawWsClient> = [];
	let server: TestServer | null = null;

	afterEach(async () => {
		for (const client of clients.splice(0)) client.destroy();
		await server?.close();
		server = null;
	});

	test('an accepted upgrade carries no clear, though the adapter copies response headers onto its 101', async () => {
		server = await start_server(undefined, true);
		const client = await connect_raw_ws({
			port: server.port,
			path: '/ws',
			header_lines: [STALE_COOKIE_LINE]
		});
		clients.push(client);
		// what a layer writes onto the placeholder response reaches the client
		assert.deepStrictEqual(raw_http_header_values(client.handshake, 'x-outbound-probe'), ['1']);
		assert.deepStrictEqual(raw_http_header_values(client.handshake, 'set-cookie'), []);
		// and the socket is live
		client.send_text(record_request(1, 'after the upgrade'));
		await client.wait_for(is_response_to(1));
	});

	test('a refused upgrade carries the clear', async () => {
		server = await start_server(undefined, true);
		const host = `127.0.0.1:${server.port}`;
		const { received } = await raw_http_exchange(
			`http://${host}`,
			raw_http_request({
				method: 'GET',
				path: '/unrouted',
				host,
				header_lines: [
					...Object.entries(RAW_WS_UPGRADE_HEADERS).map(([name, value]) => `${name}: ${value}`),
					STALE_COOKIE_LINE
				]
			}),
			{ read_timeout_ms: RAW_HTTP_READ_TIMEOUT_MS, until: 'response' }
		);
		assert.strictEqual(raw_http_parse_response(received)?.status, 404);
		assert.deepStrictEqual(raw_http_header_values(received, 'set-cookie'), [CLEAR]);
	});
});
