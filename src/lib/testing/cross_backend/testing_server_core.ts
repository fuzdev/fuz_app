import '../assert_dev_env.ts';

/**
 * Runtime-agnostic core for spawnable cross-process test server binaries: a fuz_app-derived
 * surface over a real HTTP socket, for the cross-backend suites to drive as they drive the
 * Rust spine.
 *
 * `start_testing_server` owns the lifecycle: the bind-host check, `daemon.json`, serving, and
 * the graceful shutdown. What differs by runtime is a `TestingServerAdapter`, from
 * `testing/cross_backend/testing_server_node.ts` or
 * `testing/cross_backend/testing_server_bun.ts`. The app itself is the caller's
 * `StartTestingServerOptions.build_app`, so nothing here knows its domain.
 *
 * Never ships in a release: `testing/assert_dev_env.ts` throws when a production bundle loads it.
 *
 * @module
 */

import type { Context, Hono } from 'hono';
import type { UpgradeWebSocket } from 'hono/ws';
import { Logger, type Logger as LoggerType } from '@fuzdev/fuz_util/log.ts';

import { write_daemon_info, read_daemon_info, is_daemon_running } from '../daemon_info.ts';
import { parse_ipv4_bits } from '../../http/ip_canonical.ts';
import type { RuntimeDeps } from '../../runtime/deps.ts';
import { shutdown_gave_up, type ShutdownDrainGivenUp } from '../../server/shutdown_drain.ts';

/**
 * Adapter-built handle to a bound HTTP server.
 *
 * `shutdown` stops accepting new connections at once, and settles when the requests in flight
 * and the live WebSockets have ended.
 */
export interface ServeHandle {
	shutdown: () => Promise<void>;
}

/** Options for `TestingServerAdapter.prepare_websocket`. */
export interface PrepareWebsocketOptions {
	/**
	 * Largest inbound WebSocket message, in bytes. Pass the largest
	 * `WsEndpointSpec.max_message_bytes` of the mounted endpoints, so a build
	 * that raises an endpoint's cap must raise this too.
	 *
	 * The runtime's own frame cap is twice this. A message past the frame cap
	 * closes the socket with `WS_CLOSE_MESSAGE_TOO_BIG` before it is buffered
	 * whole, even where the endpoint would accept it. One between an endpoint's
	 * limit and the frame cap is refused by the endpoint, with
	 * `WS_CLOSE_MESSAGE_TOO_BIG_REASON`.
	 *
	 * @default DEFAULT_WS_MAX_MESSAGE_BYTES
	 */
	max_message_bytes?: number;
}

/**
 * What `start_testing_server` needs of a runtime. `create_node_testing_adapter` and
 * `create_bun_testing_adapter` build one.
 */
export interface TestingServerAdapter {
	/** Runtime name for log output, such as `Node`. */
	runtime_label: string;
	runtime: RuntimeDeps;
	/** The raw TCP peer IP, which no forwarding header changes. */
	get_connection_ip: (c: Context) => string | undefined;
	/**
	 * Prepare WebSocket support for the next `serve` — the frame cap, and on
	 * Node the `ws` server — and return the runtime's `upgradeWebSocket`
	 * helper. Called before `serve`, at most once.
	 */
	prepare_websocket: (options?: PrepareWebsocketOptions) => UpgradeWebSocket;
	/** Bind `fetch` to `port` on `hostname`, an IPv6 one without brackets. */
	serve: (options: { fetch: Hono['fetch']; port: number; hostname: string }) => ServeHandle;
	pid: number;
	/**
	 * Call `handler` on every SIGINT and SIGTERM, not only the first: a second
	 * signal during a shutdown makes `start_testing_server` exit at once.
	 */
	register_shutdown_signals: (handler: () => Promise<void>) => void;
	/** End the process now. `start_testing_server` lists the codes it passes. */
	exit: (code: number) => never;
}

/** What the core hands a `StartTestingServerOptions.build_app` seam. */
export interface BuildTestingAppContext {
	/**
	 * Prepare the runtime's WebSocket support and return its `upgradeWebSocket`
	 * helper, to pass to `create_app_server` as `upgrade_websocket`. A build that
	 * mounts `ws_endpoints` needs nothing else.
	 *
	 * Call it at most once: the server takes one frame cap, the last
	 * preparation's. Don't call it in a build with no WebSocket endpoint: on Node
	 * it also changes plain HTTP routes, which answer an `Upgrade: websocket`
	 * request with their status and no body.
	 */
	prepare_websocket: (options?: PrepareWebsocketOptions) => UpgradeWebSocket;
}

/** What a `StartTestingServerOptions.build_app` seam returns. */
export interface BuiltTestingApp {
	app: Hono;
	/**
	 * Tear down what the build made: the backend, its database, and the
	 * daemon-token file. Called on the shutdown signal, after the listener stops
	 * accepting connections and before its drain is awaited, so it must end live
	 * WebSockets, as `AppServer.close` does.
	 *
	 * The exit waits for it to settle, unless a second signal comes. On `pg`,
	 * `pool.end()` waits for a client that a wedged handler holds, so the
	 * harness's SIGKILL can come first.
	 *
	 * @returns `AppServer.close`'s report. One that gave up on anything exits the
	 *   process `1`
	 */
	close: () => Promise<ShutdownDrainGivenUp>;
}

export interface StartTestingServerOptions {
	adapter: TestingServerAdapter;
	/**
	 * The app name `daemon.json` is written under, `~/.{name}/run/daemon.json`,
	 * and the default `log`'s label. That file is only for noticing a server
	 * already running. The daemon token isn't in it.
	 */
	daemon_name: string;
	/** A loopback host (`is_loopback_bind_host`), an IPv6 one with or without brackets. */
	host: string;
	port: number;
	/**
	 * Recorded in `daemon.json`.
	 *
	 * @default '0.0.0-test'
	 */
	app_version?: string;
	/** Build the app and its teardown. Called once, before the server binds. */
	build_app: (context: BuildTestingAppContext) => Promise<BuiltTestingApp>;
	/** @default a `Logger` labeled with `daemon_name` */
	log?: LoggerType;
}

/** Unwrap a bracketed IPv6 literal, `[::1]` to `::1`, the form a server binds. */
const unwrap_ipv6_host = (host: string): string => host.replace(/^\[(.*)\]$/, '$1');

/**
 * Whether a host is one the test binary may bind: `localhost`, `::1`, or an IPv4 address in
 * `127.0.0.0/8`, bracketed or not.
 *
 * The binary ships deterministic dev secrets (`testing/cross_backend/default_secrets.ts`), so
 * on a reachable interface anyone could forge a session cookie for it. An allowlist, since a
 * blocklist of `0.0.0.0` and `::` would pass a LAN address.
 */
export const is_loopback_bind_host = (host: string): boolean => {
	const h = unwrap_ipv6_host(host);
	if (h === 'localhost' || h === '::1') return true;
	const ipv4 = parse_ipv4_bits(h);
	return ipv4 !== null && ipv4 >>> 24 === 127;
};

/**
 * Build the app, serve it, and shut it down on SIGINT or SIGTERM. Resolves once the bind is
 * started, which on Node is before the port accepts. The process then runs until a signal.
 *
 * With the port in use, this rejects on Bun. On Node it resolves, and an `EADDRINUSE` follows
 * as an uncaught exception.
 *
 * - A bind host that isn't loopback logs an error and exits `1`, before the build
 *   (`is_loopback_bind_host`).
 * - A `daemon.json` left by an earlier server only logs a warning, whether or not its process
 *   still runs. The boot overwrites it.
 * - A shutdown exits `0` once `BuiltTestingApp.close` and the listener's drain are done. It
 *   exits `1` when `close` threw or gave up on work still running, without waiting for the
 *   drain.
 * - A second signal during a shutdown exits `1` at once, cutting off requests in flight.
 */
export const start_testing_server = async (options: StartTestingServerOptions): Promise<void> => {
	const { adapter, daemon_name, host, port, app_version, build_app } = options;
	const log = options.log ?? new Logger(`[${daemon_name}]`);
	const { runtime } = adapter;

	if (!is_loopback_bind_host(host)) {
		log.error(
			`FATAL: binding to '${host}' exposes the test binary (which ships deterministic ` +
				`dev secrets) beyond loopback. Use --host localhost (default), 127.0.0.1, or ::1 instead.`
		);
		adapter.exit(1);
	}

	const stale = await read_daemon_info(runtime, daemon_name);
	if (stale) {
		if (is_daemon_running(runtime, stale.pid)) {
			log.warn('found running server', stale);
		} else {
			log.warn(`stale daemon.json (pid ${stale.pid} not running), replacing`);
		}
	}

	const built = await build_app({
		prepare_websocket: (ws_options) => adapter.prepare_websocket(ws_options)
	});

	await write_daemon_info(runtime, daemon_name, {
		version: 1,
		pid: adapter.pid,
		port,
		started: new Date().toISOString(),
		app_version: app_version ?? '0.0.0-test'
	});

	const hostname = unwrap_ipv6_host(host);
	const url_host = hostname.includes(':') ? `[${hostname}]` : hostname;
	log.info(`Listening on http://${url_host}:${port} (${adapter.runtime_label}, test mode)`);
	const server = adapter.serve({
		fetch: built.app.fetch,
		port,
		hostname
	});

	let shutting_down = false;
	const shutdown = async (): Promise<void> => {
		if (shutting_down) adapter.exit(1);
		shutting_down = true;
		log.info('shutting down...');
		let failed = false;
		try {
			// Stop accepting first so no new request reaches a closed DB, but
			// don't await the drain yet: live WebSockets hold it open until
			// `built.close()` ends them (`AppServer.close`), so awaiting it
			// first would wait on sockets nothing is closing. A request already
			// in flight when the signal lands is waited for by `AppServer.close`
			// (behind `built.close()`), within its drain bound.
			const drained = server.shutdown();
			// awaited only on a clean close, below — never left unhandled
			drained.catch(() => {});
			const given_up = await built.close();
			// `AppServer.close` has logged what it gave up on
			failed = shutdown_gave_up(given_up);
			// a request the drain gave up on still holds its connection, which
			// the listener's close would wait on past teardown's SIGKILL — as
			// the Rust spine's one bound covers its listener drain too
			if (!failed) await drained;
		} catch (error) {
			log.error('shutdown error:', error);
			failed = true;
		}
		// a shutdown that went wrong is a failed exit, which the cross-backend
		// teardown reports — twin of the Rust spine's
		// `StartupError::ShutdownGivenUp`, which exits 1
		adapter.exit(failed ? 1 : 0);
	};

	adapter.register_shutdown_signals(shutdown);
};
