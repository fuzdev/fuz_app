/**
 * Node spawn entry for the domain-free TS spine test binary.
 *
 * Run via `node --conditions=development src/test/cross_backend/testing_spine_server_node.ts`
 * (the `cross_backend_ts_node` project's `globalSetup` spawns it — on plain
 * Node, since gro's CLI passes a SIGTERM on to the task's process but then
 * dies by the signal itself, without waiting for the server's exit code, so
 * teardown would see a signal exit whatever the shutdown exited with). Wires the
 * Node runtime adapter to the shared `build_spine_app`. **Never ships in a
 * release** — `src/test/` is excluded from the package build.
 *
 * @module
 */

import process from 'node:process';
import { join } from 'node:path';
import { configure_log_from_env } from '@fuzdev/fuz_util/log.ts';

import { start_testing_server } from '#lib/testing/cross_backend/testing_server_core.ts';
import { TS_SPINE_DIR_ENV } from '#lib/testing/cross_backend/spine_surface_constants.ts';
import { create_node_testing_adapter } from '#lib/testing/cross_backend/testing_server_node.ts';
import { build_spine_app, resolve_spine_server_config } from './testing_spine_server.ts';

const DAEMON_NAME = 'fuz_app_ts_spine_node';

const start = async (): Promise<void> => {
	// the harness's `PUBLIC_LOG_LEVEL` (`TS_BACKEND_LOG_LEVEL`) sets every `Logger` the binary builds
	configure_log_from_env(process.env, {
		get stdout() {
			return process.stdout.isTTY;
		},
		get stderr() {
			return process.stderr.isTTY;
		}
	});
	const adapter = create_node_testing_adapter();
	const { host, port } = resolve_spine_server_config(adapter.runtime);
	const dir = adapter.runtime.env_get(TS_SPINE_DIR_ENV);
	if (!dir) {
		throw new Error(
			`testing_spine_server_node: ${TS_SPINE_DIR_ENV} must point at the harness's backend root ` +
				'(its `{dir}/run/daemon_token` is where the cross-process harness reads the keeper token).'
		);
	}
	const daemon_token_path = join(dir, 'run', 'daemon_token');
	await start_testing_server({
		adapter,
		daemon_name: DAEMON_NAME,
		host,
		port,
		build_app: ({ prepare_websocket }) =>
			build_spine_app({
				runtime: adapter.runtime,
				get_connection_ip: adapter.get_connection_ip,
				daemon_token_path,
				prepare_websocket
			})
	});
};

start().catch((error: unknown) => {
	console.error('[testing_spine_server] Failed to start:', error);
	process.exit(1);
});
