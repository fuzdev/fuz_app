import './assert_dev_env.ts';

/**
 * The daemon token's producer, for test servers only: one static token, written to
 * a file the cross-process harness reads at spawn.
 *
 * No production assembly mints daemon tokens, so this sits behind
 * `testing/assert_dev_env.ts`, as the Rust spine's is confined to `fuz_testing`.
 * The code that validates a presented token ships, in
 * `auth/daemon_token_middleware.ts`.
 *
 * @module
 */

import type { FsWriteDeps, FsRemoveDeps } from '../runtime/deps.ts';
import { write_file_atomic } from '../runtime/fs.ts';
import type { QueryDeps } from '../db/query_deps.ts';
import { generate_random_base64url } from '../crypto.ts';
import type { DaemonTokenState } from '../auth/daemon_token.ts';
import { resolve_keeper_account_id } from '../auth/daemon_token_middleware.ts';

/** Generate a daemon token, 256 random bits as 43 base64url characters (`DAEMON_TOKEN_REGEX`). */
export const generate_daemon_token = (): string => generate_random_base64url();

export type DaemonTokenWriteDeps = Pick<FsWriteDeps, 'mkdir' | 'write_text_file' | 'rename'>;

/**
 * Write a token to a file as the JSON `{"token": "…"}`, atomically and at mode
 * `0600` from its creation, so it is never readable by another user. The file's
 * directory must exist.
 *
 * The cross-process harness reads this shape, and the Rust spine's writer matches
 * it (`fuz_testing/src/daemon_token.rs`).
 */
export const write_daemon_token = async (
	runtime: DaemonTokenWriteDeps,
	token_path: string,
	token: string
): Promise<void> => {
	await write_file_atomic(runtime, token_path, JSON.stringify({ token }) + '\n', {
		mode: 0o600
	});
};

/** A daemon token written to its file, and the state the server reads. */
export interface DaemonTokenFile {
	/** The runtime state. Pass to `create_app_server` as `daemon_token_state`. */
	state: DaemonTokenState;
	/**
	 * Remove the token file, on shutdown. One already gone counts as removed, and any
	 * other failure rejects. A later call returns the first one's result.
	 */
	stop: () => Promise<void>;
}

/**
 * Generate a daemon token, write it to `token_path`, creating the parent
 * directory, and resolve the keeper account it authenticates as.
 *
 * The keeper is `null` before bootstrap (`DaemonTokenState.keeper_account_id`).
 *
 * @param token_path - absolute path of the token file
 */
export const create_daemon_token_file = async (
	runtime: DaemonTokenWriteDeps & FsRemoveDeps,
	deps: QueryDeps,
	token_path: string
): Promise<DaemonTokenFile> => {
	const last_slash = token_path.lastIndexOf('/');
	if (last_slash > 0) {
		await runtime.mkdir(token_path.slice(0, last_slash), { recursive: true });
	}

	const keeper_account_id = await resolve_keeper_account_id(deps);

	const token = generate_daemon_token();
	await write_daemon_token(runtime, token_path, token);

	const state: DaemonTokenState = {
		current_token: token,
		keeper_account_id
	};

	// one removal, however many callers stop; a file already gone is removed
	let stopped: Promise<void> | null = null;
	const stop = (): Promise<void> =>
		(stopped ??= runtime.remove(token_path).catch((error: unknown) => {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		}));

	return { state, stop };
};
