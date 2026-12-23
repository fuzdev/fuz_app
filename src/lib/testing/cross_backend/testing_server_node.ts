import '../assert_dev_env.ts';

/**
 * Node runtime adapter for spawnable cross-process test server binaries, over
 * `@hono/node-server` and `ws`. `testing/cross_backend/testing_server_core.ts` owns the rest,
 * and `testing/cross_backend/testing_server_bun.ts` is the Bun twin.
 *
 * Both packages are optional peer deps.
 *
 * @module
 */

import process from 'node:process';
import { serve, upgradeWebSocket, type ServerType } from '@hono/node-server';
import { getConnInfo } from '@hono/node-server/conninfo';
import { WebSocketServer } from 'ws';

import { DEFAULT_WS_MAX_MESSAGE_BYTES } from '../../actions/transports.ts';
import { create_node_runtime } from '../../runtime/node.ts';
import type { ServeHandle, TestingServerAdapter } from './testing_server_core.ts';

const node_serve_handle = (server: ServerType): ServeHandle => ({
	shutdown: () =>
		new Promise((resolve, reject) => {
			// `close` ends the connections idle now. One whose request is still in flight
			// goes idle after its response, and would then hold the close for its
			// keep-alive, seconds. `0` would mean no timeout.
			if ('keepAliveTimeout' in server) {
				server.keepAliveTimeout = 1;
				server.keepAliveTimeoutBuffer = 0;
			}
			server.close((err) => (err ? reject(err) : resolve()));
		})
});

/**
 * The `ws` frame cap, as a multiple of the endpoint's message limit. The headroom leaves a
 * message just over the limit to `register_action_ws`, which closes with
 * `WS_CLOSE_MESSAGE_TOO_BIG_REASON`, where `ws` gives no reason. `ws`'s default cap is 100 MiB.
 * Twin of `BUN_WS_MAX_PAYLOAD_MULTIPLIER`.
 */
const NODE_WS_MAX_PAYLOAD_MULTIPLIER = 2;

/** Build the Node `TestingServerAdapter`. */
export const create_node_testing_adapter = (): TestingServerAdapter => {
	// set by `prepare_websocket`, read by `serve` — the core prepares before it serves
	let wss: WebSocketServer | undefined;
	return {
		runtime_label: 'Node',
		runtime: create_node_runtime(),
		get_connection_ip: (c) => getConnInfo(c).remote.address,
		// `@hono/node-server` upgrades only on a server given a `ws` one, so `serve`
		// passes on what this builds
		prepare_websocket: (options) => {
			wss = new WebSocketServer({
				noServer: true,
				maxPayload:
					NODE_WS_MAX_PAYLOAD_MULTIPLIER *
					(options?.max_message_bytes ?? DEFAULT_WS_MAX_MESSAGE_BYTES)
			});
			return upgradeWebSocket;
		},
		serve: ({ fetch, port, hostname }) =>
			node_serve_handle(
				serve({ fetch, port, hostname, websocket: wss ? { server: wss } : undefined })
			),
		pid: process.pid,
		register_shutdown_signals: (handler) => {
			process.on('SIGINT', () => void handler());
			process.on('SIGTERM', () => void handler());
		},
		exit: (code) => process.exit(code)
	};
};
