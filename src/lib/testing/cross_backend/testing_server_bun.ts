import '../assert_dev_env.ts';

/**
 * Bun runtime adapter for spawnable cross-process test server binaries, over `Bun.serve` and
 * `@hono/bun`. `testing/cross_backend/testing_server_core.ts` owns the rest, and
 * `testing/cross_backend/testing_server_node.ts` is the Node twin.
 *
 * `@hono/bun` is an optional peer dep. The adapter reuses `create_node_runtime`, since Bun
 * implements the `node:` modules it needs.
 *
 * @module
 */

import process from 'node:process';
import { getConnInfo, upgradeWebSocket, websocket } from '@hono/bun';

import { DEFAULT_WS_MAX_MESSAGE_BYTES } from '../../actions/transports.ts';
import { create_node_runtime } from '../../runtime/node.ts';
import type { ServeHandle, TestingServerAdapter } from './testing_server_core.ts';

/**
 * The part of Bun's API this adapter uses, declared here so the module typechecks without
 * Bun's types.
 */
declare const Bun: {
	serve: (options: {
		fetch: (request: Request, server: unknown) => Response | Promise<Response>;
		port: number;
		hostname: string;
		websocket?: object & { maxPayloadLength?: number };
	}) => { stop: (close_active_connections?: boolean) => Promise<void> | void };
};

/**
 * Bun's frame cap, as a multiple of the endpoint's message limit. The headroom leaves a
 * message just over the limit to `register_action_ws`, which closes with
 * `WS_CLOSE_MESSAGE_TOO_BIG_REASON`, where Bun gives a reason of its own. Bun's default cap is
 * 16 MiB. Twin of `NODE_WS_MAX_PAYLOAD_MULTIPLIER`.
 */
const BUN_WS_MAX_PAYLOAD_MULTIPLIER = 2;

/** Build the Bun `TestingServerAdapter`. */
export const create_bun_testing_adapter = (): TestingServerAdapter => {
	// set by `prepare_websocket`, read by `serve` — the core prepares before it serves
	let max_message_bytes = DEFAULT_WS_MAX_MESSAGE_BYTES;
	return {
		runtime_label: 'Bun',
		runtime: create_node_runtime(),
		get_connection_ip: (c) => getConnInfo(c).remote.address,
		// Bun's WS upgrade is module-level and stateless. The `websocket`
		// handler is threaded into `serve` below, where `Bun.serve` wants it,
		// carrying the frame cap.
		prepare_websocket: (options) => {
			max_message_bytes = options?.max_message_bytes ?? DEFAULT_WS_MAX_MESSAGE_BYTES;
			return upgradeWebSocket;
		},
		serve: ({ fetch, port, hostname }) => {
			const server = Bun.serve({
				fetch,
				port,
				hostname,
				// Harmless for HTTP-only binaries — Bun only invokes it for sockets
				// upgraded via `upgradeWebSocket`.
				websocket: {
					...websocket,
					maxPayloadLength: BUN_WS_MAX_PAYLOAD_MULTIPLIER * max_message_bytes
				}
			});
			const handle: ServeHandle = {
				// `false` stops accepting and lets the requests in flight finish, as
				// Node's `server.close()` does; `true` would reset them, losing a
				// response the shutdown drain is waiting to send. It settles once
				// those requests and the live WebSockets have ended: the core's
				// `built.close()` ends the sockets, and a shutdown that gave up skips
				// the wait.
				shutdown: () => Promise.resolve(server.stop(false))
			};
			return handle;
		},
		pid: process.pid,
		register_shutdown_signals: (handler) => {
			process.on('SIGINT', () => void handler());
			process.on('SIGTERM', () => void handler());
		},
		exit: (code) => process.exit(code)
	};
};
