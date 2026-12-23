import './assert_dev_env.ts';

/**
 * The `~/.{name}/run/daemon.json` file a testing server writes at startup, and
 * reads first to find a server left running.
 *
 * @module
 */

import {
	format_issue,
	iso_datetime,
	number,
	object,
	parse,
	pipe,
	string,
	type Infer
} from '@fuzdev/fuz_schema/schema.ts';

import type {
	EnvDeps,
	FsReadDeps,
	FsWriteDeps,
	LogDeps,
	ProcessProbeDeps
} from '../runtime/deps.ts';
import { write_file_atomic } from '../runtime/fs.ts';
import { is_process_id } from '../runtime/process_id.ts';

/**
 * An app's directory under the home directory, `~/.{name}`, or `null` when
 * `$HOME` is unset or empty.
 */
export const get_app_dir = (runtime: Pick<EnvDeps, 'env_get'>, name: string): string | null => {
	const home = runtime.env_get('HOME');
	return home ? `${home}/.${name}` : null;
};

/** The contents of `~/.{name}/run/daemon.json`. An unknown key is refused. */
export const DaemonInfo = object({
	/** Schema version. */
	version: number,
	/** Server process ID. */
	pid: number,
	/** Port the server is listening on. */
	port: number,
	/** When the server started, in UTC, e.g. `2026-01-01T00:00:00.000Z` (`iso_datetime`). */
	started: pipe(string, iso_datetime),
	/** Package version of the application. */
	app_version: string
});
export type DaemonInfo = Infer<typeof DaemonInfo>;

/** The path of an app's `~/.{name}/run/daemon.json`, or `null` when `$HOME` is unset or empty. */
export const get_daemon_info_path = (
	runtime: Pick<EnvDeps, 'env_get'>,
	name: string
): string | null => {
	const app_dir = get_app_dir(runtime, name);
	return app_dir ? `${app_dir}/run/daemon.json` : null;
};

/**
 * Write an app's `daemon.json` atomically, creating `~/.{name}/run` when missing.
 *
 * @throws Error when `$HOME` is unset or empty
 */
export const write_daemon_info = async (
	runtime: Pick<EnvDeps, 'env_get'> & Pick<FsWriteDeps, 'mkdir' | 'write_text_file' | 'rename'>,
	name: string,
	info: DaemonInfo
): Promise<void> => {
	const app_dir = get_app_dir(runtime, name);
	if (!app_dir) {
		throw new Error('$HOME not set');
	}

	const run_dir = `${app_dir}/run`;
	await runtime.mkdir(run_dir, { recursive: true });

	const content = JSON.stringify(info, null, '\t');
	await write_file_atomic(runtime, `${run_dir}/daemon.json`, content + '\n');
};

/**
 * Read an app's `daemon.json`. It is `null` when there is none or `$HOME` is unset
 * or empty, and `null` with a warning when the file can't be read or its contents
 * are invalid.
 */
export const read_daemon_info = async (
	runtime: Pick<EnvDeps, 'env_get'> & Pick<FsReadDeps, 'stat' | 'read_text_file'> & LogDeps,
	name: string
): Promise<DaemonInfo | null> => {
	const daemon_path = get_daemon_info_path(runtime, name);
	if (!daemon_path) {
		return null;
	}

	const stat = await runtime.stat(daemon_path);
	if (!stat) {
		return null;
	}

	try {
		const content = await runtime.read_text_file(daemon_path);
		const parsed = JSON.parse(content);
		const result = parse(DaemonInfo, parsed);
		if (!result.ok) {
			runtime.warn(`Invalid daemon.json: ${result.issues.map(format_issue).join('; ')}`);
			return null;
		}
		return result.value;
	} catch {
		runtime.warn('Failed to parse daemon.json');
		return null;
	}
};

/**
 * Whether the daemon a `daemon.json` names is still running: its `pid` is a
 * process this process may signal (`probe_process`).
 *
 * A process this one may not signal, usually another user's, is taken for a reused
 * pid, not the daemon, and is `false`. So is a `pid` that can't name one process (`is_process_id`).
 */
export const is_daemon_running = (runtime: ProcessProbeDeps, pid: number): boolean =>
	is_process_id(pid) && runtime.probe_process(pid) === 'running';
