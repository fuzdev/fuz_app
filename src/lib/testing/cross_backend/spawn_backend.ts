import '../assert_dev_env.ts';

/**
 * Spawns a test backend binary and returns a handle once it is ready.
 *
 * The child leads its own process group, and teardown signals the group, so the
 * signal reaches what the binary spawned too, unless that left the group (a PTY's
 * child does, by `setsid`). The group also gets a `SIGTERM`, with no `SIGKILL`
 * after it, when this process exits or gets a `SIGINT`, `SIGTERM` or `SIGHUP`
 * (`testing/cross_backend/exit_cleanup.ts`).
 *
 * Bootstrapping the keeper is the caller's: `bootstrap`
 * (`testing/transports/bootstrap.ts`), or `bootstrap_backend` for both steps.
 *
 * @module
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, type WriteStream } from 'node:fs';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { connect } from 'node:net';
import { dirname } from 'node:path';
import { wait } from '@fuzdev/fuz_util/async.ts';

import type { BackendConfig } from './backend_config.ts';
import {
	create_log_line_splitter,
	find_unexpected_backend_errors,
	format_unexpected_backend_errors
} from './backend_log.ts';
import { register_exit_cleanup } from './exit_cleanup.ts';

/* eslint-disable @typescript-eslint/no-base-to-string */

/** A running test backend, returned by `spawn_backend`. */
export interface BackendHandle {
	readonly config: BackendConfig;
	/** The child process, for diagnostics. Stop the backend with `teardown`, not through this. */
	readonly child: ChildProcess;
	/**
	 * The daemon token this boot wrote to `BackendBootstrapConfig.daemon_token_path`,
	 * which authenticates the `_testing_*` calls. They answer 401 until the backend
	 * has found a keeper account (`bootstrap`).
	 */
	readonly daemon_token: string;
	/**
	 * SIGTERM the child's process group, even when the child itself has exited,
	 * and await the group's exit. A group still running after 3 seconds gets a
	 * SIGKILL. Later calls return the same promise. A descendant that left the
	 * group (spawned detached, or one that called `setsid`) isn't signalled.
	 *
	 * A backend's own shutdown bound should be under those 3 seconds. A shutdown
	 * that gives up later than that is killed before it can log why and exit `1`.
	 *
	 * Rejects, naming the backend and quoting its stderr tail, on:
	 *
	 * - an exit code other than `0` (a shutdown that gave up or failed), or an
	 *   exit by a signal
	 * - an exit before teardown, `0` included (already logged when it happened)
	 * - a group that needed the SIGKILL, whatever the child's own exit code
	 * - a group still running when teardown gave up
	 *
	 * With `BackendConfig.log`, it also rejects when the log failed to write, or
	 * holds an error line that no `BackendLogConfig.allow_errors` entry names.
	 */
	readonly teardown: () => Promise<void>;
}

/** The wait between one health probe's end and the next (ms). */
const HEALTH_PROBE_INTERVAL_MS = 100;

/**
 * Upper bound on one health-probe request (ms), further capped by the time
 * left before `startup_timeout_ms`, so a listener that accepts and never
 * responds can't outlast the deadline.
 */
const HEALTH_PROBE_REQUEST_TIMEOUT_MS = 2_000;

/** How long the pre-spawn port check waits for a TCP connection (ms). */
const PORT_PROBE_TIMEOUT_MS = 1_000;

/**
 * How much of the child's stderr is kept (bytes) — the tail a startup failure
 * or an unexpected exit reports. Bounded so a backend that logs to stderr for
 * a whole suite doesn't grow the runner's memory with it.
 */
export const STDERR_TAIL_MAX_BYTES = 16 * 1024;

/**
 * How long teardown waits after its SIGTERM before it sends the process group a
 * SIGKILL, and after the SIGKILL before it gives up (ms).
 *
 * `BackendHandle.teardown` states this figure, and the spine test binaries keep
 * their shutdown bounds under it (`shutdown_drain_timeout_ms` in
 * `src/test/cross_backend/testing_spine_server.ts`, `drain_timeout` in fuz's
 * `testing_spine_stub/src/main.rs`): change them together.
 */
const TEARDOWN_SIGKILL_GRACE_MS = 3_000;

/** How long teardown waits for the child's stdio to end before reading its log (ms). */
const LOG_DRAIN_WAIT_MS = 1_000;

/** How often teardown checks whether the process group has exited (ms). */
const TEARDOWN_POLL_INTERVAL_MS = 20;

/**
 * Poll `url` until it answers 2xx. A network error or another status is retried.
 *
 * @param exit_status - how the child ended, or `null` while it runs
 * @throws Error when the child has ended, or `timeout_ms` elapses
 */
const wait_for_health = async (
	url: string,
	timeout_ms: number,
	exit_status: () => string | null
): Promise<void> => {
	const deadline = Date.now() + timeout_ms;
	let last_error: unknown;
	while (Date.now() < deadline) {
		const exited = exit_status();
		if (exited !== null) {
			throw new Error(
				`backend process ${exited} before becoming healthy${
					last_error
						? ` (last probe error: ${(last_error as Error).message ?? String(last_error)})`
						: ''
				}`
			);
		}
		try {
			const request_timeout_ms = Math.max(
				1,
				Math.min(HEALTH_PROBE_REQUEST_TIMEOUT_MS, deadline - Date.now())
			);
			const response = await fetch(url, { signal: AbortSignal.timeout(request_timeout_ms) });
			if (response.ok) {
				// Drain the body so the connection can be released back to
				// the agent pool — unconsumed bodies keep the socket open.
				await response.arrayBuffer().catch(() => undefined);
				return;
			}
			last_error = new Error(`status=${response.status}`);
		} catch (err) {
			last_error = err;
		}
		await wait(HEALTH_PROBE_INTERVAL_MS);
	}
	throw new Error(
		`health probe to ${url} timed out after ${timeout_ms}ms (last error: ${
			last_error ? ((last_error as Error).message ?? String(last_error)) : 'none'
		})`
	);
};

/**
 * Whether something accepts TCP connections at `base_url`'s host and port.
 * A refused connection, an unresolvable host or no answer within a second
 * (`PORT_PROBE_TIMEOUT_MS`) all read as free.
 *
 * @param base_url - an `http://` or `https://` URL; a missing port is the scheme's default
 */
export const is_port_accepting = (base_url: string): Promise<boolean> => {
	const url = new URL(base_url);
	const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
	// `URL` keeps an IPv6 literal's brackets, which `connect` doesn't take
	const host = url.hostname.replace(/^\[(.*)\]$/, '$1');
	return new Promise((resolve) => {
		const socket = connect({ host, port });
		const settle = (accepting: boolean): void => {
			socket.destroy();
			resolve(accepting);
		};
		socket.setTimeout(PORT_PROBE_TIMEOUT_MS, () => settle(false));
		socket.once('connect', () => settle(true));
		socket.once('error', () => settle(false));
	});
};

/**
 * A byte-bounded tail of a stream's output: keeps the last `max_bytes`
 * written, dropping the oldest.
 */
export interface OutputTail {
	readonly push: (chunk: Buffer) => void;
	/** The kept bytes as UTF-8, prefixed with a marker when older output was dropped. */
	readonly text: () => string;
}

export const create_output_tail = (max_bytes: number): OutputTail => {
	let chunks: Array<Buffer> = [];
	let size = 0;
	let dropped = false;
	return {
		push: (chunk) => {
			chunks.push(chunk);
			size += chunk.length;
			if (size <= max_bytes) return;
			dropped = true;
			const joined = Buffer.concat(chunks).subarray(size - max_bytes);
			chunks = [joined];
			size = joined.length;
		},
		text: () => {
			const text = Buffer.concat(chunks).toString('utf-8');
			return dropped ? `[earlier output dropped]\n${text}` : text;
		}
	};
};

/**
 * How teardown's wait on the process group ended: the group was gone before a
 * SIGKILL was sent, exited only after one, or was still running when the wait
 * gave up.
 */
type GroupExitWait = 'exited' | 'killed' | 'gave_up';

/** `code=N` or `signal=SIG` for a child's exit, as `ChildProcess`'s `'exit'` reports it. */
const format_exit = (code: number | null, signal: NodeJS.Signals | null): string =>
	signal !== null ? `signal=${signal}` : `code=${code}`;

/**
 * Read the daemon token file, JSON `{"token": "<value>"}`. Retries for about a
 * second, since a binary may answer its health probe before it has written the
 * file.
 *
 * @throws Error if the file never becomes readable as `{token: string}` within
 *   the retry window, or if the child has exited, whatever the file holds
 */
const read_daemon_token = async (
	path: string,
	exit_status: () => string | null
): Promise<string> => {
	const attempt_count = 50; // 50 × 20ms = 1s window
	const attempt_interval_ms = 20;
	let last_error: unknown;
	for (let i = 0; i < attempt_count; i++) {
		let token: string | null = null;
		try {
			const raw = (await readFile(path, 'utf-8')).trim();
			if (raw.length > 0) {
				const parsed = JSON.parse(raw) as unknown;
				if (
					typeof parsed !== 'object' ||
					parsed === null ||
					!('token' in parsed) ||
					typeof parsed.token !== 'string'
				) {
					throw new Error(`expected {token: string}, got ${raw}`);
				}
				token = parsed.token;
			}
		} catch (err) {
			last_error = err;
		}
		// after the read, so a token never hides an exit that came before it
		const exited = exit_status();
		if (exited !== null) {
			throw new Error(`backend process ${exited} before its daemon token was read`);
		}
		if (token !== null) return token;
		await wait(attempt_interval_ms);
	}
	throw new Error(
		`daemon token file ${path} never became readable as {token: string} (last error: ${
			last_error ? ((last_error as Error).message ?? String(last_error)) : 'none'
		})`
	);
};

/**
 * Spawn `config.start_command` and return a handle once the backend answers its
 * health probe with a 2xx and has written its daemon token.
 *
 * A failure after the spawn tears the child's group down before it rejects.
 *
 * @throws Error before anything is spawned, when `config.start_command` is empty
 *   or `config.base_url`'s port already accepts connections (another cross run,
 *   or a stale backend)
 * @throws Error with the stderr tail, when the command can't be spawned, the child
 *   exits before its daemon token is read, no probe answers 2xx within
 *   `config.startup_timeout_ms`, or the daemon token file stays unreadable
 */
export const spawn_backend = async (config: BackendConfig): Promise<BackendHandle> => {
	if (config.start_command.length === 0) {
		throw new Error(`spawn_backend(${config.name}): start_command is empty`);
	}

	// a process already on the port would answer the health probe and every
	// request after it, so the run would drive it instead of this spawn
	if (await is_port_accepting(config.base_url)) {
		throw new Error(
			`spawn_backend(${config.name}): ${config.base_url} already accepts connections — ` +
				'another cross run or a stale backend?'
		);
	}

	// Write the bootstrap token file before spawn so the binary reads it
	// at boot.
	await mkdir(dirname(config.bootstrap.token_path), { recursive: true });
	await writeFile(config.bootstrap.token_path, config.bootstrap.token, { mode: 0o600 });
	// a token a previous run left would read as this binary's
	await rm(config.bootstrap.daemon_token_path, { force: true });

	// the log file, rewritten per spawn, opened before the child so no output is missed
	let log_stream: WriteStream | null = null;
	let log_write_error: Error | null = null;
	if (config.log) {
		await mkdir(dirname(config.log.path), { recursive: true });
		log_stream = createWriteStream(config.log.path, { flags: 'w' });
		// a failed open or write (a full disk) fails teardown, never the process
		log_stream.on('error', (error) => {
			log_write_error ??= error;
		});
	}
	// whole lines only, per stream (`create_log_line_splitter`)
	const log_line_writer = (): { write: (chunk: Buffer) => void; flush: () => void } => {
		const splitter = create_log_line_splitter();
		return {
			write: (chunk) => {
				if (!log_stream || log_stream.writableEnded || log_write_error) return;
				const lines = splitter.push(chunk);
				if (lines !== '') log_stream.write(lines);
			},
			flush: () => {
				const rest = splitter.end();
				if (log_stream && !log_stream.writableEnded && !log_write_error && rest !== '') {
					log_stream.write(rest);
				}
			}
		};
	};
	const stdout_log = log_line_writer();
	const stderr_log = log_line_writer();
	let log_stream_closing: Promise<void> | null = null;
	const log_stream_closed = (): Promise<void> =>
		(log_stream_closing ??= new Promise((resolve) => {
			if (!log_stream || log_stream.closed || log_stream.destroyed) {
				resolve();
				return;
			}
			stdout_log.flush();
			stderr_log.flush();
			// `'close'` follows a failed stream too
			log_stream.once('close', () => resolve());
			log_stream.end();
		}));

	const [command, ...args] = config.start_command;
	const spawned_at = performance.now();
	let child: ChildProcess;
	try {
		child = spawn(command!, args, {
			env: { ...process.env, ...config.env },
			// own process group, so a signal to the negative pid reaches the
			// descendants still in it
			detached: true,
			stdio: ['ignore', 'pipe', 'pipe']
		});
	} catch (err) {
		// some failures throw here (an argument too long, a null byte), where a
		// missing command emits `'error'`
		await log_stream_closed();
		throw new Error(`spawn_backend(${config.name}) failed: ${(err as Error).message}`);
	}

	const stderr_tail = create_output_tail(STDERR_TAIL_MAX_BYTES);
	// `'close'` follows the exit once the child's stdio has ended, so its last
	// output is in the log file before teardown reads it
	const child_closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
	child.stderr?.on('data', (chunk: Buffer) => {
		stderr_tail.push(chunk);
		stderr_log.write(chunk);
	});
	const format_stderr_tail = (): string => {
		const text = stderr_tail.text();
		return text.length > 0 ? `\nstderr:\n${text}` : '';
	};

	// The read is mandatory even with no log to write to: with `stdio: 'pipe'` an
	// unread stdout fills its OS buffer, and the child's next blocking write to it
	// parks in the kernel. A backend that logs synchronously to stdout (the default
	// `tracing_subscriber::fmt()` writer) then wedges whole: the writer holds
	// stdout's lock while parked, and every other thread that logs waits behind it.
	// It takes a long run to fill the buffer, so short ones hide it. Stdout is not
	// kept in memory, unlike stderr's tail, and goes to the log file if there is one.
	child.stdout?.on('data', (chunk: Buffer) => {
		stdout_log.write(chunk);
	});

	// how the child ended: an exit, or a spawn that never produced a process
	// (a command that doesn't exist emits `'error'` and never `'exit'`)
	let exit_info:
		| { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }
		| { kind: 'spawn_error'; message: string }
		| null = null;
	let started = false;
	let teardown_invoked = false;
	// an exit after startup that teardown didn't cause — a teardown failure
	let exited_during_run = false;

	// The child leads its own process group (`detached: true`), so its pid is
	// the group id; a descendant stays in the group after the child exits. Once
	// the group is seen empty it is never signalled again: its id is a pid the
	// kernel may hand to an unrelated process, whose new group a later
	// `kill(-pid)` would hit — say a backend that crashed mid-run, torn down
	// minutes later. One window stays open: a crash that left a descendant
	// running keeps the flag false, and if that descendant exits on its own,
	// the next signal goes out before its ESRCH sets the flag. Closing it needs
	// a pidfd, which Node lacks.
	let group_gone = false;
	const signal_group = (signal: NodeJS.Signals | 0): boolean => {
		if (child.pid === undefined || group_gone) return false;
		try {
			// Negative pid → process group.
			process.kill(-child.pid, signal);
			return true;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			// ESRCH: no process is left in the group; EPERM: one is, but not ours
			// to signal
			if (code === 'ESRCH') group_gone = true;
			return code === 'EPERM';
		}
	};

	child.on('exit', (code, signal) => {
		exit_info = { kind: 'exit', code, signal };
		// a crash that left no descendant marks the group gone now, before its
		// id can be reused
		signal_group(0);
		// a startup failure is reported by the throw below; an exit teardown
		// caused is expected
		if (started && !teardown_invoked) {
			exited_during_run = true;
			console.error(
				`spawn_backend(${config.name}): backend exited unexpectedly (${format_exit(code, signal)})` +
					format_stderr_tail()
			);
		}
	});
	child.on('error', (err) => {
		if (child.pid === undefined) {
			// never spawned — the health wait below reports it
			exit_info ??= { kind: 'spawn_error', message: err.message };
		} else {
			// on a spawned child, Node emits `'error'` for a failed `child.kill()` or
			// `child.send()`, or an aborted `signal` option, none of which this module
			// uses (it signals the group through `process.kill`), so this branch is not
			// expected to run; it logs rather than recording an exit, since `'exit'` still follows
			console.error(`spawn_backend(${config.name}): ${err.message}`);
		}
	});

	const exit_status = (): string | null => {
		if (exit_info === null) return null;
		return exit_info.kind === 'spawn_error'
			? `failed to spawn (${exit_info.message})`
			: `exited (${format_exit(exit_info.code, exit_info.signal)})`;
	};

	/** Whether the child or any process left in its group is still running. */
	const is_group_running = (): boolean =>
		child.pid !== undefined && (exit_info === null || signal_group(0));

	const teardown_sync = (): void => {
		if (teardown_invoked) return;
		teardown_invoked = true;
		// the group, not just the child: a descendant outlives a child that has
		// already exited, and would hold the port or the database
		signal_group('SIGTERM');
	};

	let stopped: Promise<GroupExitWait> | null = null;
	/** Tear the group down, resolving how the wait ended; never rejects. */
	const stop = (): Promise<GroupExitWait> => {
		teardown_sync();
		unregister_exit_cleanup();
		return (stopped ??= wait_for_group_exit());
	};

	/** Why the child's exit was not the clean one teardown requires, or `null`. */
	const describe_unclean_exit = (wait: GroupExitWait): string | null => {
		if (wait === 'gave_up') {
			return `teardown gave up with the process group still running ${TEARDOWN_SIGKILL_GRACE_MS}ms after SIGKILL`;
		}
		if (exit_info === null) return 'never exited';
		if (exit_info.kind === 'spawn_error') return `failed to spawn (${exit_info.message})`;
		const exit = format_exit(exit_info.code, exit_info.signal);
		if (exited_during_run) return `exited during the run (${exit}), before teardown`;
		const clean = exit_info.signal === null && exit_info.code === 0;
		// ahead of the clean check: a child that exited 0 can leave its group
		// running, and the SIGKILL that ended the group is still a failure
		if (wait === 'killed') {
			return clean
				? `exited (${exit}) at teardown, but its process group outlived it and was killed ` +
						`${TEARDOWN_SIGKILL_GRACE_MS}ms after SIGTERM — a descendant that did not exit on SIGTERM`
				: `exited (${exit}) at teardown — its shutdown did not finish within ` +
						`${TEARDOWN_SIGKILL_GRACE_MS}ms of SIGTERM, so its group was killed`;
		}
		if (clean) return null;
		if (exit_info.signal !== null) {
			return (
				`died by ${exit} at teardown — the process did not handle SIGTERM ` +
				'(or a wrapper around it died by the signal first)'
			);
		}
		return `exited (${exit}) at teardown, not code=0 — a shutdown that gave up on work still running or failed`;
	};

	let teardown_done: Promise<void> | null = null;
	/** Why the log fails teardown, as a message (a failed write, else its unexpected error lines), or `null`. */
	const check_log = async (): Promise<string | null> => {
		if (!config.log) return null;
		// bounded: a descendant that left the group can hold the pipe open
		await Promise.race([child_closed, wait(LOG_DRAIN_WAIT_MS)]);
		await log_stream_closed();
		if (log_write_error) {
			return `spawn_backend(${config.name}): its log ${config.log.path} failed to write: ${log_write_error.message}`;
		}
		const unexpected = find_unexpected_backend_errors(
			await readFile(config.log.path, 'utf-8'),
			config.log.allow_errors
		);
		return unexpected.length === 0
			? null
			: format_unexpected_backend_errors(config.name, config.log.path, unexpected);
	};

	const teardown = (): Promise<void> =>
		(teardown_done ??= stop().then(async (wait) => {
			const unclean = describe_unclean_exit(wait);
			const log_problem = await check_log();
			const problems = [
				...(unclean === null
					? []
					: [`spawn_backend(${config.name}): ${unclean}${format_stderr_tail()}`]),
				...(log_problem === null ? [] : [log_problem])
			];
			if (problems.length > 0) throw new Error(problems.join('\n\n'));
		}));

	/**
	 * Wait for the child and every process left in its group to exit, so the port
	 * is free, sending the SIGKILL when they don't. Bounded
	 * (`TEARDOWN_SIGKILL_GRACE_MS`), so a wedged process can't strand the run.
	 */
	const wait_for_group_exit = async (): Promise<GroupExitWait> => {
		const kill_at = Date.now() + TEARDOWN_SIGKILL_GRACE_MS;
		const give_up_at = kill_at + TEARDOWN_SIGKILL_GRACE_MS;
		let killed = false;
		while (is_group_running()) {
			const now = Date.now();
			if (now >= give_up_at) return 'gave_up';
			if (!killed && now >= kill_at) {
				killed = true;
				signal_group('SIGKILL');
			}
			await wait(TEARDOWN_POLL_INTERVAL_MS);
		}
		return killed ? 'killed' : 'exited';
	};

	const unregister_exit_cleanup = register_exit_cleanup(teardown_sync);

	try {
		await wait_for_health(
			`${config.base_url}${config.health_path}`,
			config.startup_timeout_ms,
			exit_status
		);
		const daemon_token = await read_daemon_token(config.bootstrap.daemon_token_path, exit_status);
		started = true;
		console.log(
			`spawn_backend(${config.name}): healthy in ${Math.round(performance.now() - spawned_at)}ms`
		);
		return { config, child, daemon_token, teardown };
	} catch (err) {
		// the startup failure is the report, whatever the exit
		await stop();
		await log_stream_closed();
		throw new Error(
			`spawn_backend(${config.name}) failed: ${(err as Error).message}${format_stderr_tail()}`
		);
	}
};
