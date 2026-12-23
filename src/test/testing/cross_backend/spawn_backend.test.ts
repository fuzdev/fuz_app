/**
 * Tests for `spawn_backend`'s guards — the refusal of a port something already
 * holds, the stale daemon-token delete, the per-request health-probe timeout,
 * the exit reporting, teardown's hold on a clean exit, and the backend log's
 * tee and error-line check — driven by tiny `node -e` children standing in for a
 * backend, never a real spine binary.
 *
 * @module
 */

import { afterEach, assert, describe, test, vi } from 'vitest';
import { createServer, type Server } from 'node:net';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	create_output_tail,
	is_port_accepting,
	spawn_backend
} from '#lib/testing/cross_backend/spawn_backend.ts';
import type { BackendConfig } from '#lib/testing/cross_backend/backend_config.ts';
import { in_process_capabilities } from '#lib/testing/cross_backend/capabilities.ts';

import { free_port, is_process_running } from './process_test_helpers.ts';

/**
 * A stand-in backend: `MODE` picks its behavior, `PORT` its port,
 * `TOKEN_PATH` where it writes its daemon token.
 *
 * - `exit_early` — writes a stderr marker and exits 3 without listening
 * - `silent` — accepts TCP connections and never answers
 * - `healthy_late_token` — answers every request 200, writes the token 300 ms after listening
 * - `healthy_then_exit` — answers 200, writes the token, then exits 7 with a stderr marker
 * - `exit_before_token` — answers one request 200, writes its pid to `CHILD_PID_PATH`, then
 *   exits 0 without writing the token
 * - `healthy` — answers 200 and writes the token at once
 * - `ignore_sigterm` — `healthy`, but ignores SIGTERM, so only the SIGKILL escalation ends it
 * - `no_sigterm_handler` — `healthy`, with no SIGTERM handler, so it dies by the signal
 * - `stubborn_grandchild` — `healthy`, once it has spawned a grandchild left in its process
 *   group that ignores SIGTERM and writes its pid to `GRANDCHILD_PID_PATH`, so the child exits
 *   0 and the group outlives it
 * - `orphan_grandchild` — spawns a long-lived grandchild, left in the child's process group,
 *   and exits 5 without listening once the grandchild is ready: the grandchild writes its pid
 *   to `GRANDCHILD_PID_PATH`, and on SIGTERM writes `GRANDCHILD_SIGTERM_PATH` and exits
 *
 * `healthy`, `healthy_late_token`, `healthy_then_exit` and `stubborn_grandchild` exit on
 * SIGTERM with `SIGTERM_EXIT_CODE` (default `0`), writing a stderr marker first, and
 * `SHUTDOWN_LOG_LINE` to stdout when set. `healthy`, `ignore_sigterm`, `no_sigterm_handler` and
 * `stubborn_grandchild` write each `[stream, line]` of `LOG_LINES` (JSON) before the token.
 */

/**
 * The grandchild `stubborn_grandchild` leaves behind: it ignores SIGTERM, a
 * handler set before it reports its pid.
 */
const STUBBORN_GRANDCHILD = [
	"const fs = require('node:fs');",
	"process.on('SIGTERM', () => {});",
	'fs.writeFileSync(process.env.GRANDCHILD_PID_PATH, String(process.pid));',
	'setInterval(() => {}, 1000);'
].join(' ');

/** The grandchild `orphan_grandchild` leaves behind — its SIGTERM handler is set before it reports its pid. */
const GRANDCHILD = [
	"const fs = require('node:fs');",
	"process.on('SIGTERM', () => { fs.writeFileSync(process.env.GRANDCHILD_SIGTERM_PATH, ''); process.exit(0); });",
	'fs.writeFileSync(process.env.GRANDCHILD_PID_PATH, String(process.pid));',
	'setInterval(() => {}, 1000);'
].join(' ');
const STAND_IN = `
const GRANDCHILD = ${JSON.stringify(GRANDCHILD)};
const STUBBORN_GRANDCHILD = ${JSON.stringify(STUBBORN_GRANDCHILD)};
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const child_process = require('node:child_process');
const {MODE, PORT, TOKEN_PATH, GRANDCHILD_PID_PATH} = process.env;
const write_token = (token) => fs.writeFileSync(TOKEN_PATH, JSON.stringify({token}));
if (MODE === 'exit_early') {
	process.stderr.write('early-exit-marker');
	process.exit(3);
} else if (MODE === 'orphan_grandchild') {
	child_process.spawn(process.execPath, ['-e', GRANDCHILD], { stdio: 'ignore' });
	// exit only once the grandchild can hear a SIGTERM
	const tick = new Int32Array(new SharedArrayBuffer(4));
	while (!fs.existsSync(GRANDCHILD_PID_PATH)) Atomics.wait(tick, 0, 0, 10);
	process.exit(5);
} else if (MODE === 'exit_before_token') {
	const server = http.createServer((req, res) => {
		res.on('close', () => {
			fs.writeFileSync(process.env.CHILD_PID_PATH, String(process.pid));
			process.stderr.write('before-token-marker');
			setTimeout(() => process.exit(0), 50);
		});
		res.setHeader('connection', 'close');
		res.end('ok');
	});
	server.listen(Number(PORT), '127.0.0.1');
} else if (MODE === 'silent') {
	net.createServer(() => {}).listen(Number(PORT), '127.0.0.1');
} else {
	if (MODE === 'stubborn_grandchild') {
		child_process.spawn(process.execPath, ['-e', STUBBORN_GRANDCHILD], { stdio: 'ignore' });
		// listen only once the grandchild ignores SIGTERM, so teardown's
		// SIGTERM can't reach it before its handler is set
		const tick = new Int32Array(new SharedArrayBuffer(4));
		while (!fs.existsSync(GRANDCHILD_PID_PATH)) Atomics.wait(tick, 0, 0, 10);
	}
	if (MODE !== 'no_sigterm_handler') process.on('SIGTERM', () => {
		if (MODE === 'ignore_sigterm') return;
		process.stderr.write('sigterm-marker');
		if (process.env.SHUTDOWN_LOG_LINE) fs.writeSync(1, process.env.SHUTDOWN_LOG_LINE + '\\n');
		process.exit(Number(process.env.SIGTERM_EXIT_CODE ?? 0));
	});
	const server = http.createServer((req, res) => res.end('ok'));
	server.listen(Number(PORT), '127.0.0.1', () => {
		if (MODE === 'healthy_late_token') {
			setTimeout(() => write_token('fresh_token'), 300);
		} else if (['healthy', 'ignore_sigterm', 'no_sigterm_handler', 'stubborn_grandchild'].includes(MODE)) {
			for (const [stream, line] of JSON.parse(process.env.LOG_LINES ?? '[]')) process[stream].write(line + '\\n');
			write_token('fresh_token');
		} else {
			write_token('fresh_token');
			setTimeout(() => {
				process.stderr.write('late-exit-marker');
				process.exit(7);
			}, 300);
		}
	});
}
`;

let scratch_dirs: Array<string> = [];
let servers: Array<Server> = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const server of servers) await new Promise((resolve) => server.close(resolve));
	servers = [];
	for (const dir of scratch_dirs) await rm(dir, { recursive: true, force: true });
	scratch_dirs = [];
});

/** Listen on an ephemeral loopback port; the server stays open until the test ends. */
const listen = async (): Promise<number> => {
	const server = createServer((socket) => socket.end());
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	return (server.address() as { port: number }).port;
};

const make_config = async (
	port: number,
	mode: string,
	overrides?: Partial<BackendConfig>
): Promise<BackendConfig> => {
	const root = await mkdtemp(join(tmpdir(), 'spawn_backend_test_'));
	scratch_dirs.push(root);
	const daemon_token_path = join(root, 'run', 'daemon_token');
	await mkdir(join(root, 'run'), { recursive: true });
	return {
		name: `stand_in_${mode}`,
		start_command: [process.execPath, '-e', STAND_IN],
		base_url: `http://127.0.0.1:${port}`,
		rpc_path: '/api/rpc',
		ws_path: '/api/ws',
		health_path: '/health',
		bootstrap_path: '/api/account/bootstrap',
		cookie_name: '__Host-test_session',
		startup_timeout_ms: 5_000,
		env: {
			MODE: mode,
			PORT: String(port),
			TOKEN_PATH: daemon_token_path,
			CHILD_PID_PATH: join(root, 'child_pid'),
			GRANDCHILD_PID_PATH: join(root, 'grandchild_pid'),
			GRANDCHILD_SIGTERM_PATH: join(root, 'grandchild_sigterm')
		},
		bootstrap: {
			token_path: join(root, 'bootstrap_token'),
			token: 'bootstrap_token_value',
			username: 'keeper',
			password: 'keeper_password',
			daemon_token_path
		},
		capabilities: in_process_capabilities,
		...overrides
	};
};

/** This process's open descriptors on `path`, empty where `/proc` is missing. */
const open_files_named = async (path: string): Promise<Array<string>> => {
	const fds = await readdir('/proc/self/fd').catch(() => []);
	const targets = await Promise.all(
		fds.map((fd) => readlink(`/proc/self/fd/${fd}`).catch(() => ''))
	);
	return targets.filter((target) => target === path);
};

const rejection = async (promise: Promise<unknown>): Promise<Error> => {
	try {
		await promise;
	} catch (err) {
		assert.ok(err instanceof Error);
		return err;
	}
	assert.fail('expected a rejection');
};

describe('is_port_accepting', () => {
	test('reads a listening port as accepting and a released one as free', async () => {
		const port = await listen();
		assert.ok(await is_port_accepting(`http://127.0.0.1:${port}`));
		assert.ok(!(await is_port_accepting(`http://127.0.0.1:${await free_port()}`)));
	});
});

describe('create_output_tail', () => {
	test('keeps everything under the cap', () => {
		const tail = create_output_tail(16);
		tail.push(Buffer.from('abc'));
		tail.push(Buffer.from('def'));
		assert.strictEqual(tail.text(), 'abcdef');
	});

	test('keeps only the last max_bytes and marks the drop', () => {
		const tail = create_output_tail(4);
		tail.push(Buffer.from('abcdef'));
		tail.push(Buffer.from('gh'));
		assert.strictEqual(tail.text(), '[earlier output dropped]\nefgh');
	});
});

describe('spawn_backend', () => {
	test('refuses a port that already accepts connections, before spawning or writing anything', async () => {
		const port = await listen();
		const config = await make_config(port, 'healthy_late_token');
		const error = await rejection(spawn_backend(config));
		assert.include(error.message, `${config.base_url} already accepts connections`);
		assert.include(error.message, 'another cross run or a stale backend?');
		assert.ok(!existsSync(config.bootstrap.token_path), 'the bootstrap token was not written');
	});

	test('reports the exit code and stderr tail of a child that exits before it is healthy, once', async () => {
		const error_log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const config = await make_config(await free_port(), 'exit_early');
		const error = await rejection(spawn_backend(config));
		assert.include(error.message, 'exited (code=3) before becoming healthy');
		assert.include(error.message, 'early-exit-marker');
		// the rejection is the report; the after-startup exit log stays silent
		assert.strictEqual(error_log.mock.calls.length, 0);
	});

	test('fails startup when the child exits after it is healthy and before its token is read', async () => {
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const config = await make_config(await free_port(), 'exit_before_token');
		const spawned = spawn_backend(config).then(
			() => null,
			(err: unknown) => err as Error
		);
		await vi.waitFor(
			async () => {
				const pid = Number(await readFile(config.env.CHILD_PID_PATH!, 'utf-8'));
				assert.ok(pid > 0 && !is_process_running(pid), 'the child has exited');
			},
			{ timeout: 3_000 }
		);
		// a token to read, so a startup that ignores the exit would return a handle
		await writeFile(config.bootstrap.daemon_token_path, JSON.stringify({ token: 'dead_token' }));
		const error = await spawned;
		assert.ok(error, 'no handle on a backend that already exited');
		assert.include(error.message, 'exited (code=0)');
		assert.include(error.message, 'before-token-marker');
	});

	test('a listener that accepts and never answers fails at the startup deadline', async () => {
		// a deadline under one probe's own timeout, so the probe must be cut to
		// the time left
		const config = await make_config(await free_port(), 'silent', { startup_timeout_ms: 300 });
		const started_at = Date.now();
		const error = await rejection(spawn_backend(config));
		const elapsed = Date.now() - started_at;
		assert.include(error.message, 'timed out after 300ms');
		assert.ok(elapsed < 1_500, `took ${elapsed}ms`);
	});

	test("teardown takes the child's process group, a grandchild outliving the child included", async () => {
		const config = await make_config(await free_port(), 'orphan_grandchild');
		const pid_path = config.env.GRANDCHILD_PID_PATH!;
		const read_grandchild_pid = async (): Promise<number | null> => {
			try {
				return Number(await readFile(pid_path, 'utf-8'));
			} catch {
				return null;
			}
		};
		try {
			const error = await rejection(spawn_backend(config));
			assert.include(error.message, 'exited (code=5) before becoming healthy');
			const grandchild_pid = await read_grandchild_pid();
			assert.ok(grandchild_pid !== null && grandchild_pid > 0, 'the child spawned a grandchild');
			assert.ok(!is_process_running(grandchild_pid), 'the grandchild was torn down with the group');
			// by teardown's SIGTERM, not only the SIGKILL escalation
			assert.ok(existsSync(config.env.GRANDCHILD_SIGTERM_PATH!), 'the grandchild received SIGTERM');
		} finally {
			// never leave the grandchild running, whatever the assertions found
			const grandchild_pid = await read_grandchild_pid();
			if (grandchild_pid !== null && is_process_running(grandchild_pid)) {
				process.kill(grandchild_pid, 'SIGKILL');
			}
		}
	});

	test('a crashed backend whose group is empty is never signalled again', async () => {
		const config = await make_config(await free_port(), 'healthy_then_exit');
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const handle = await spawn_backend(config);
		await new Promise((resolve) => handle.child.once('exit', resolve));
		// the group's id is a pid the kernel may reuse by now
		const kill = vi.spyOn(process, 'kill');
		await rejection(handle.teardown());
		const group_signals = kill.mock.calls.filter(([pid]) => pid === -handle.child.pid!);
		assert.deepStrictEqual(group_signals, []);
	});

	test('a command that does not exist fails startup at once, naming it, and tears down at once', async () => {
		const command = join(tmpdir(), 'spawn_backend_test_no_such_command');
		const config = await make_config(await free_port(), 'exit_early', {
			start_command: [command]
		});
		const started_at = Date.now();
		const error = await rejection(spawn_backend(config));
		const elapsed = Date.now() - started_at;
		assert.include(error.message, 'failed to spawn');
		assert.include(error.message, command);
		// the health wait's next probe, and a teardown with nothing to wait for
		assert.ok(elapsed < 1_000, `took ${elapsed}ms`);
	});

	test('a command Node refuses to spawn fails startup naming the backend, its log closed', async () => {
		const base = await make_config(await free_port(), 'healthy', {
			start_command: [process.execPath, 'null\0byte']
		});
		const config = {
			...base,
			log: { path: join(base.bootstrap.token_path, '../backend.log'), allow_errors: [] }
		};
		const error = await rejection(spawn_backend(config));
		assert.ok(error.message.startsWith(`spawn_backend(${config.name}) failed: `), error.message);
		assert.include(error.message, 'null bytes');
		assert.deepStrictEqual(await open_files_named(config.log.path), []);
	});

	test("deletes a previous run's daemon token, so only the spawned binary's is read", async () => {
		const config = await make_config(await free_port(), 'healthy_late_token');
		await writeFile(config.bootstrap.daemon_token_path, JSON.stringify({ token: 'stale_token' }));
		const handle = await spawn_backend(config);
		try {
			assert.strictEqual(handle.daemon_token, 'fresh_token');
		} finally {
			await handle.teardown();
		}
	});

	test('logs an exit after startup that teardown did not cause, and not one it did', async () => {
		const error_log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const config = await make_config(await free_port(), 'healthy_then_exit');
		const handle = await spawn_backend(config);
		await new Promise((resolve) => handle.child.once('exit', resolve));
		await rejection(handle.teardown());
		assert.strictEqual(error_log.mock.calls.length, 1);
		const message = String(error_log.mock.calls[0]![0]);
		assert.include(message, 'backend exited unexpectedly (code=7)');
		assert.include(message, 'late-exit-marker');

		error_log.mockClear();
		const quiet = await spawn_backend(await make_config(await free_port(), 'healthy_late_token'));
		await quiet.teardown();
		assert.strictEqual(error_log.mock.calls.length, 0, 'a teardown exit is not logged');
	});

	test('teardown resolves for a backend that exits 0 on SIGTERM', async () => {
		const handle = await spawn_backend(await make_config(await free_port(), 'healthy'));
		await handle.teardown();
		assert.strictEqual(handle.child.exitCode, 0);
	});

	test('teardown rejects a backend whose shutdown exits 1, naming it, its exit and its stderr', async () => {
		const base = await make_config(await free_port(), 'healthy');
		const config = { ...base, env: { ...base.env, SIGTERM_EXIT_CODE: '1' } };
		const handle = await spawn_backend(config);
		const error = await rejection(handle.teardown());
		assert.include(error.message, `spawn_backend(${config.name}): exited (code=1) at teardown`);
		assert.include(error.message, 'sigterm-marker');
		// idempotent: a later call reports the same exit
		assert.strictEqual((await rejection(handle.teardown())).message, error.message);
	});

	test('teardown rejects a backend that exited during the run', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const config = await make_config(await free_port(), 'healthy_then_exit');
		const handle = await spawn_backend(config);
		await new Promise((resolve) => handle.child.once('exit', resolve));
		const error = await rejection(handle.teardown());
		assert.include(error.message, 'exited during the run (code=7), before teardown');
		assert.include(error.message, 'late-exit-marker');
	});

	test('teardown rejects a backend killed after the grace window, without hanging', async () => {
		const config = await make_config(await free_port(), 'ignore_sigterm');
		const handle = await spawn_backend(config);
		const started_at = Date.now();
		const error = await rejection(handle.teardown());
		assert.include(error.message, 'exited (signal=SIGKILL) at teardown');
		assert.include(error.message, 'so its group was killed');
		assert.ok(Date.now() - started_at < 6_000, 'bounded by the SIGKILL escalation');
	}, 10_000);

	test('teardown rejects a backend that dies by the SIGTERM, naming the unhandled signal', async () => {
		const config = await make_config(await free_port(), 'no_sigterm_handler');
		const handle = await spawn_backend(config);
		const error = await rejection(handle.teardown());
		assert.include(error.message, 'died by signal=SIGTERM at teardown');
		assert.include(error.message, 'did not handle SIGTERM');
	});

	test('teardown rejects a child that exited 0 when its process group outlived it and was killed', async () => {
		const config = await make_config(await free_port(), 'stubborn_grandchild');
		const grandchild_pid = async (): Promise<number> =>
			Number(await readFile(config.env.GRANDCHILD_PID_PATH!, 'utf-8'));
		try {
			const handle = await spawn_backend(config);
			const error = await rejection(handle.teardown());
			assert.include(
				error.message,
				'exited (code=0) at teardown, but its process group outlived it'
			);
			assert.strictEqual(handle.child.exitCode, 0);
			assert.ok(!is_process_running(await grandchild_pid()), 'the SIGKILL took the grandchild');
		} finally {
			// never leave the grandchild running, whatever the assertions found
			const pid = await grandchild_pid().catch(() => null);
			if (pid !== null && pid > 0 && is_process_running(pid)) process.kill(pid, 'SIGKILL');
		}
	}, 10_000);
});

describe('spawn_backend backend log', () => {
	const RUST_ERROR =
		'\u001b[2m2026-01-01T00:00:00.000000Z\u001b[0m \u001b[31mERROR\u001b[0m fuz_auth: a rust error';
	const LOGGER_ERROR = '🞩error🞩 [server] a logger error';

	const make_logged_config = async (
		log_lines: Array<[string, string]>,
		allow_errors: Array<{ pattern: string; reason: string }>,
		shutdown_line?: string
	): Promise<BackendConfig> => {
		const base = await make_config(await free_port(), 'healthy');
		return {
			...base,
			env: {
				...base.env,
				LOG_LINES: JSON.stringify(log_lines),
				...(shutdown_line === undefined ? {} : { SHUTDOWN_LOG_LINE: shutdown_line })
			},
			log: { path: join(base.bootstrap.daemon_token_path, '..', '..', 'backend.log'), allow_errors }
		};
	};

	test('tees stdout and stderr into the file, and resolves when every error line is allowed', async () => {
		const config = await make_logged_config(
			[
				['stdout', RUST_ERROR],
				['stderr', LOGGER_ERROR],
				['stdout', 'an info line']
			],
			[
				{ pattern: 'a rust error', reason: 'provoked' },
				{ pattern: 'a logger error', reason: 'provoked' }
			]
		);
		const handle = await spawn_backend(config);
		await handle.teardown();
		const text = await readFile(config.log!.path, 'utf-8');
		assert.include(text, RUST_ERROR);
		assert.include(text, LOGGER_ERROR);
		assert.include(text, 'an info line');
		assert.include(text, 'sigterm-marker');
	});

	test('rejects on an error line no allowance names, naming it, after a clean exit', async () => {
		const config = await make_logged_config(
			[
				['stdout', RUST_ERROR],
				['stderr', LOGGER_ERROR],
				['stderr', '⚑warn⚑ [server] a warning is not checked']
			],
			[{ pattern: 'a logger error', reason: 'provoked' }]
		);
		const handle = await spawn_backend(config);
		const error = await rejection(handle.teardown());
		assert.strictEqual(handle.child.exitCode, 0);
		assert.include(error.message, `spawn_backend(${config.name}): the backend logged an error`);
		assert.include(error.message, 'ERROR fuz_auth: a rust error');
		assert.notInclude(error.message, 'a logger error');
		assert.notInclude(error.message, 'a warning');
		assert.notInclude(error.message, '\u001b[');
	});

	test('reads what the backend logs during its shutdown', async () => {
		const config = await make_logged_config([], [], LOGGER_ERROR);
		const handle = await spawn_backend(config);
		const error = await rejection(handle.teardown());
		assert.include(error.message, 'a logger error');
	});

	test('a log that fails to write fails the teardown, never the process', async () => {
		const config = await make_logged_config([['stderr', LOGGER_ERROR]], []);
		// a directory at the path: the stream's open fails
		await mkdir(config.log!.path, { recursive: true });
		const handle = await spawn_backend(config);
		const error = await rejection(handle.teardown());
		assert.strictEqual(handle.child.exitCode, 0);
		assert.include(error.message, `its log ${config.log!.path} failed to write`);
	});

	test('keeps no file and checks nothing without a log config', async () => {
		const base = await make_config(await free_port(), 'healthy');
		const config = {
			...base,
			env: { ...base.env, LOG_LINES: JSON.stringify([['stderr', LOGGER_ERROR]]) }
		};
		const handle = await spawn_backend(config);
		await handle.teardown();
	});
});
