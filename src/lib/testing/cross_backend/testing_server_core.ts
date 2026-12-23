import '../assert_dev_env.ts';

/**
 * Runtime-agnostic core for spawnable cross-process **test** server
 * binaries.
 *
 * A test binary mounts a fuz_app-derived surface over a real HTTP socket so
 * the `cross_backend/*` suites (and the cross-impl bench) can drive it the
 * same way they drive the Rust spine. This module owns the runtime-neutral
 * orchestration — stale-daemon check, daemon-info write, serve, graceful
 * shutdown — and delegates the runtime-boundary primitives (HTTP serve, WS
 * upgrade, signals, pid, exit) to a `TestingServerAdapter`. The shipped
 * adapters are `testing/cross_backend/testing_server_node.ts` (`@hono/node-server` + `ws`)
 * and `testing/cross_backend/testing_server_bun.ts` (`Bun.serve` + `@hono/bun`).
 *
 * The app itself — routes, RPC, DB, `_testing_reset`, WS endpoints — is the
 * caller's `StartTestingServerOptions.build_app` seam, so this core
 * stays domain-free. WebSocket endpoints mount through `create_app_server`'s
 * `ws_endpoints`: `build_app` asks its context to prepare the runtime's
 * upgrade helper and passes it as `upgrade_websocket`; the adapter threads
 * the prepared frame cap into `serve`. fuz_app's own `testing_spine_server` passes a
 * no-domain build; consumers (fuz_forge) pass their domain build.
 *
 * **NEVER ships in a release.** This module lives under `cross_backend/` and
 * opens with `import '../assert_dev_env.ts';`, which throws on
 * production-bundle load. The runtime adapters reach for the optional
 * `@hono/node-server` / `ws` / `@hono/bun` peer deps; only test
 * binaries import them.
 *
 * @module
 */

import type { Context, Hono } from 'hono';
import type { UpgradeWebSocket } from 'hono/ws';
import { Logger, type Logger as LoggerType } from '@fuzdev/fuz_util/log.ts';

import { write_daemon_info, read_daemon_info, is_daemon_running } from '../daemon_info.ts';
import type { RuntimeDeps } from '../../runtime/deps.ts';
import { shutdown_gave_up, type ShutdownDrainGivenUp } from '../../server/shutdown_drain.ts';

/**
 * Adapter-built handle to a bound HTTP server.
 *
 * `shutdown` stops accepting new connections at once and settles when the
 * in-flight ones have drained — the core starts it, closes the app (which
 * ends live WebSockets), then awaits it.
 */
export interface ServeHandle {
	shutdown: () => Promise<void>;
}

/** Options for `TestingServerAdapter.prepare_websocket`. */
export interface PrepareWebsocketOptions {
	/**
	 * Largest inbound WebSocket message, in bytes — pass the largest
	 * `WsEndpointSpec.max_message_bytes` of the mounted endpoints; a smaller
	 * value refuses messages the endpoint would accept. Node and Bun take twice
	 * it as their frame cap (`ws`'s `maxPayload`, Bun's `maxPayloadLength`):
	 * past its cap `ws` closes with no reason and Bun drops the socket without a
	 * close frame, so the headroom leaves a message just over the limit to the
	 * per-message check `register_action_ws` makes, while a grossly oversized
	 * one is still refused before it is buffered whole. Both close a message
	 * just over the limit with `WS_CLOSE_MESSAGE_TOO_BIG`. The default sits far
	 * below `ws`'s own 100 MiB and Bun's 16 MiB, so a build raising an
	 * endpoint's cap must pass it here too.
	 *
	 * @default DEFAULT_WS_MAX_MESSAGE_BYTES
	 */
	max_message_bytes?: number;
}

/**
 * Runtime adapter contract for the test-binary entry. Each adapter
 * (`testing/cross_backend/testing_server_node.ts`,
 * `testing/cross_backend/testing_server_bun.ts`) implements this and hands the shape to
 * `start_testing_server`.
 */
export interface TestingServerAdapter {
	/** Human-readable runtime label for log output (e.g. `"Node"`, `"Bun"`). */
	runtime_label: string;
	/** `RuntimeDeps` capability bundle from `create_node_runtime`. */
	runtime: RuntimeDeps;
	/** Extract the raw TCP connection IP from a Hono context. */
	get_connection_ip: (c: Context) => string | undefined;
	/**
	 * Prepare WebSocket support for the next `serve` — the frame cap, and on
	 * Node the `ws` server — and return the runtime's `upgradeWebSocket`
	 * helper. Called before `serve`, at most once.
	 */
	prepare_websocket: (options?: PrepareWebsocketOptions) => UpgradeWebSocket;
	/** Bind `app.fetch` to `port` on `hostname`; return a `ServeHandle`. */
	serve: (options: { fetch: Hono['fetch']; port: number; hostname: string }) => ServeHandle;
	/** Current process pid (for `daemon.json`). */
	pid: number;
	/** Register SIGINT/SIGTERM listeners that invoke `handler` once each. */
	register_shutdown_signals: (handler: () => Promise<void>) => void;
	/**
	 * Forceful exit on graceful-shutdown completion or fatal error: `0` for a
	 * shutdown that drained everything, `1` for one that gave up or threw.
	 *
	 * A give-up's exit still waits for `BuiltTestingApp.close` to return, and
	 * that closes the database: on `pg`, `pool.end()` waits for a client a
	 * wedged handler holds, so the exit can wait past teardown's SIGKILL. The
	 * harness's default databases (pglet, PGlite) have no pool to wait on.
	 */
	exit: (code: number) => never;
}

/** What the core hands a `StartTestingServerOptions.build_app` seam. */
export interface BuildTestingAppContext {
	/**
	 * Prepare the runtime adapter's WebSocket support and return its
	 * `upgradeWebSocket` helper, to pass to `create_app_server` as
	 * `upgrade_websocket`; the adapter threads what it prepared into `serve`,
	 * so a build that mounts `ws_endpoints` needs nothing else. Call it only
	 * when mounting: on Node a prepared server routes every `Upgrade:
	 * websocket` request through the upgrade path, refusing one to a plain
	 * HTTP route with a bodiless status. Call it at most once per build: the server takes
	 * one frame cap, the last preparation's.
	 */
	prepare_websocket: (options?: PrepareWebsocketOptions) => UpgradeWebSocket;
}

/** The assembled app a `StartTestingServerOptions.build_app` seam returns. */
export interface BuiltTestingApp {
	/** The assembled Hono app (HTTP routes, RPC, and WS endpoints already mounted). */
	app: Hono;
	/**
	 * Tear down backend(s) + DB + the daemon-token file on graceful shutdown. Called
	 * after the listener stops accepting connections and before its drain is
	 * awaited, so it must end live WebSockets (`AppServer.close` does).
	 * Resolves what the shutdown gave up on — `AppServer.close`'s report — and
	 * a report that gave up on anything exits the process `1`.
	 */
	close: () => Promise<ShutdownDrainGivenUp>;
}

/** Options for `start_testing_server`. */
export interface StartTestingServerOptions {
	/** Runtime-boundary adapter (Node or Bun). */
	adapter: TestingServerAdapter;
	/**
	 * Daemon-info namespace — the app name the `daemon.json` is
	 * written under (e.g. `'fuz_app_spine'`). The cross-process harness
	 * reads the daemon token from its token file, not this; `daemon.json`
	 * is for stale-process detection + parity with production daemon
	 * lifecycle.
	 */
	daemon_name: string;
	/** Bind host (e.g. `'localhost'`). */
	host: string;
	/** Bind port. */
	port: number;
	/** App version recorded in `daemon.json`. */
	app_version?: string;
	/**
	 * Build the app. Closes over the entry's runtime + connection-IP getter
	 * + password deps + resolved config — so this core never touches the
	 * domain. Returns the assembled app and a `close` teardown.
	 */
	build_app: (context: BuildTestingAppContext) => Promise<BuiltTestingApp>;
	/** Optional logger; defaults to a `[daemon_name]`-namespaced `Logger`. */
	log?: LoggerType;
}

/** Unwrap a bracketed IPv6 literal, `[::1]` to `::1`, the form a server binds. */
const unwrap_ipv6_host = (host: string): string => host.replace(/^\[(.*)\]$/, '$1');

/**
 * Loopback bind hosts — the only ones the test binary may serve on. It ships
 * deterministic dev secrets (fixed cookie keys + bootstrap token in
 * `default_secrets.ts`), so binding any network-reachable interface would let
 * anyone who knows those fixed keys forge cookies against it. An allowlist
 * (not an `0.0.0.0`/`::` blocklist) closes the gap a concrete LAN/public
 * interface IP — e.g. `--host 192.168.1.50` — would otherwise slip through.
 * Covers `localhost`, the IPv4 loopback `127.0.0.0/8`, and IPv6 `::1`.
 */
export const is_loopback_bind_host = (host: string): boolean => {
	const h = unwrap_ipv6_host(host);
	return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
};

/**
 * Boot a test-mode server using the supplied runtime adapter.
 *
 * Mirrors a production `start_server` at the surface level — stale-daemon
 * check, daemon-info write, bind, graceful shutdown, exiting `1` when the
 * shutdown gave up on work still running or threw, without waiting for the
 * listener's drain behind a request it gave up on — but the app is the
 * caller's no-domain (or domain) `StartTestingServerOptions.build_app`
 * and the runtime boundary is the `TestingServerAdapter`. Refuses any
 * non-loopback bind host (the test binary must stay on loopback — see
 * `is_loopback_bind_host`).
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

	log.info(`Listening on http://${host}:${port} (${adapter.runtime_label}, test mode)`);
	const server = adapter.serve({
		fetch: built.app.fetch,
		port,
		hostname: unwrap_ipv6_host(host)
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
